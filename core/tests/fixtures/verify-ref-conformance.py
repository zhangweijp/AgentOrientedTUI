#!/usr/bin/env python3
"""Independent verifier for the published Ref vectors using the Python standard library."""

import json
import re
import sys
from pathlib import Path

MAX_REF_ADDRESS_BYTES = 4096
MAX_REF_PATH_SEGMENTS = 44
MAX_SAFE_INTEGER = 9007199254740991  # 2^53 - 1

ASCII_INSTANCE_HAS_NONDIGIT = re.compile(r"[A-Za-z_]")
ASCII_INSTANCE_ONLY = re.compile(r"^[A-Za-z0-9_]+$")
ASCII_REF_ID = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ASCII_DOT_PROP = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")
DECIMAL_INDEX = re.compile(r"^(0|[1-9][0-9]*)$")
REF_LITERAL_ENCODE = re.compile(r"^\$+ref\.")
REF_LITERAL_DECODE = re.compile(r"^\$\$+ref\.")


def is_well_formed_scalar_sequence(s: str) -> bool:
    """Reject any unpaired UTF-16 surrogate code point U+D800..U+DFFF; allow noncharacters like U+FDD0."""
    return not any(0xD800 <= ord(ch) <= 0xDFFF for ch in s)


def is_instance_name(s: str) -> bool:
    return bool(ASCII_INSTANCE_ONLY.fullmatch(s) and ASCII_INSTANCE_HAS_NONDIGIT.search(s))


def is_ref_id(s: str) -> bool:
    return bool(ASCII_REF_ID.fullmatch(s))


def scan_rfc8259_string(text: str, start_quote: int) -> tuple[str, int] | None:
    """Scan a strict RFC 8259 §7 JSON string starting at `text[start_quote] == '"'`.
    Returns `(decoded_string, index_after_closing_quote)` or `None` on invalid syntax / lone surrogates.
    """
    n = len(text)
    if start_quote >= n or text[start_quote] != '"':
        return None
    i = start_quote + 1
    while i < n:
        ch = text[i]
        code = ord(ch)
        if code < 0x20:
            # RFC 8259 §7: unescaped control characters U+0000..U+001F are forbidden.
            return None
        if ch == '"':
            raw_json_str = text[start_quote : i + 1]
            try:
                decoded = json.loads(raw_json_str)
            except ValueError:
                return None
            if not isinstance(decoded, str) or not is_well_formed_scalar_sequence(decoded):
                return None
            return decoded, i + 1
        if ch == "\\":
            i += 1
            if i >= n:
                return None
            esc = text[i]
            if esc in ('"', "\\", "/", "b", "f", "n", "r", "t"):
                i += 1
            elif esc == "u":
                hex_part = text[i + 1 : i + 5]
                if len(hex_part) != 4 or not all(c in "0123456789abcdefABCDEF" for c in hex_part):
                    return None
                i += 5
            else:
                return None
        else:
            i += 1
    return None


def parse_ref_address(address: str) -> dict | None:
    """Pure ABNF grammar parser for AOTUI `$ref.` addresses (zero JS/Acorn dependency)."""
    if not isinstance(address, str) or not is_well_formed_scalar_sequence(address):
        return None
    if len(address.encode("utf-8")) > MAX_REF_ADDRESS_BYTES:
        return None
    if not address.startswith("$ref."):
        return None

    # Parse app-id . view-id . ref-id
    rest = address[5:]
    d1 = rest.find(".")
    if d1 <= 0:
        return None
    app_id = rest[:d1]
    rest2 = rest[d1 + 1 :]
    d2 = rest2.find(".")
    if d2 <= 0:
        return None
    view_id = rest2[:d2]
    tail = rest2[d2 + 1 :]
    if not tail:
        return None

    # ref-id runs up to the first '.' or '[' (or end of string); ']' inside ref-id is invalid.
    pos = 0
    while pos < len(tail) and tail[pos] not in (".", "["):
        if tail[pos] == "]":
            return None
        pos += 1
    ref_id = tail[:pos]
    if not (is_instance_name(app_id) and is_instance_name(view_id) and is_ref_id(ref_id)):
        return None

    path: list[str | int] = []
    n = len(tail)
    while pos < n:
        if len(path) >= MAX_REF_PATH_SEGMENTS:
            return None
        sep = tail[pos]
        if sep == ".":
            pos += 1
            start = pos
            while pos < n and tail[pos] not in (".", "["):
                pos += 1
            prop = tail[start:pos]
            if not ASCII_DOT_PROP.fullmatch(prop):
                return None
            path.append(prop)
        elif sep == "[":
            pos += 1
            if pos >= n:
                return None
            if tail[pos] == '"':
                scanned = scan_rfc8259_string(tail, pos)
                if scanned is None:
                    return None
                decoded, next_pos = scanned
                if next_pos >= n or tail[next_pos] != "]":
                    return None
                path.append(decoded)
                pos = next_pos + 1
            else:
                end_bracket = tail.find("]", pos)
                if end_bracket == -1:
                    return None
                digits = tail[pos:end_bracket]
                if not DECIMAL_INDEX.fullmatch(digits):
                    return None
                idx = int(digits, 10)
                if idx > MAX_SAFE_INTEGER:
                    return None
                path.append(idx)
                pos = end_bracket + 1
        else:
            return None

    return {"appId": app_id, "viewId": view_id, "refId": ref_id, "path": path}


SHORT_CONTROLS = {
    0x08: "\\b",
    0x09: "\\t",
    0x0A: "\\n",
    0x0C: "\\f",
    0x0D: "\\r",
}


def canonical_json_string(s: str) -> str:
    """Deterministic canonical JSON string encoder per Issue 02.2 §3."""
    out = ['"']
    for ch in s:
        code = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif code in SHORT_CONTROLS:
            out.append(SHORT_CONTROLS[code])
        elif code < 0x20:
            out.append(f"\\u{code:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def format_ref_path(path: list[str | int]) -> str:
    parts = []
    for seg in path:
        if isinstance(seg, int) and not isinstance(seg, bool):
            parts.append(f"[{seg}]")
        elif isinstance(seg, str):
            if ASCII_DOT_PROP.fullmatch(seg):
                parts.append(f".{seg}")
            else:
                parts.append(f"[{canonical_json_string(seg)}]")
        else:
            raise TypeError(f"Unsupported segment {seg!r}")
    return "".join(parts)


def encode_ref_literal(value: str) -> str:
    return "$" + value if REF_LITERAL_ENCODE.match(value) else value


def decode_ref_literal(value: str) -> str:
    return value[1:] if value.startswith("$$") and REF_LITERAL_DECODE.match(value) else value


def format_slot_path(param: str, index: int | None = None) -> str:
    key = f".{param}" if ASCII_DOT_PROP.fullmatch(param) else f"[{canonical_json_string(param)}]"
    suffix = "" if index is None else f"[{index}]"
    return (f"${key}{suffix}")[:512]


def check_simple_schema(value, schema: dict | None, path: str) -> str | None:
    """Minimal JSON Schema subset validator sufficient for the shared slot conformance vectors."""
    if not schema:
        return None
    if "x-aotui-ref-value" in schema:
        return check_simple_schema(value, schema["x-aotui-ref-value"], path)
    if "enum" in schema and value not in schema["enum"]:
        return path
    t = schema.get("type")
    if t == "string" and not isinstance(value, str):
        return path
    if t == "boolean" and not isinstance(value, bool):
        return path
    if t == "integer" and (isinstance(value, bool) or not isinstance(value, int)):
        return path
    if t == "number" and (isinstance(value, bool) or not isinstance(value, (int, float))):
        return path
    if t == "object":
        if not isinstance(value, dict):
            return path
        props = schema.get("properties", {})
        for req in schema.get("required", []):
            if req not in value:
                return f"{path}.{req}"
        if schema.get("additionalProperties") is False:
            for k in value:
                if k not in props:
                    return path
        for k, sub in props.items():
            if k in value:
                err = check_simple_schema(value[k], sub, f"{path}.{k}")
                if err:
                    return err
    if t == "array":
        if not isinstance(value, list):
            return path
        if "minItems" in schema and len(value) < schema["minItems"]:
            return path
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            return path
        prefix = schema.get("prefixItems", [])
        items_schema = schema.get("items")
        if items_schema is False and len(value) > len(prefix):
            return path
        for idx, elem in enumerate(value):
            elem_schema = prefix[idx] if idx < len(prefix) else (items_schema if isinstance(items_schema, dict) else None)
            err = check_simple_schema(elem, elem_schema, f"{path}[{idx}]")
            if err:
                return err
    return None


def evaluate_slot_case(fixture: dict, case: dict) -> dict:
    """Independent Python evaluator of AOTUI slot dispatch, nominal refParam, scope, and path rules."""
    raw_input = case["input"]
    if "view_id" in raw_input:
        return {"status": "rejected", "code": "TOOL_INVALID_ARGS", "path": "$.view_id"}

    refs_by_key = {(r["viewId"], r["viewInstanceId"], r["id"]): r for r in fixture["refs"]}
    visible = fixture["visibleRefs"]
    recv_inst = case["receiverViewInstanceId"]
    schema = {"additionalProperties": False, **case["schema"]}
    props = schema.get("properties", {})
    addl = schema.get("additionalProperties") if isinstance(schema.get("additionalProperties"), dict) else None

    used_slots: list[str] = []

    def resolve_one(val, param: str, index: int | None, slot_schema: dict | None):
        slot_path = format_slot_path(param, index)
        expected_kind = slot_schema.get("x-aotui-ref-kind") if isinstance(slot_schema, dict) else None
        if not isinstance(val, str) or not val.startswith("$ref."):
            if expected_kind is not None:
                return None, {"status": "rejected", "code": "REF_TYPE_MISMATCH", "path": slot_path}
            return (decode_ref_literal(val) if isinstance(val, str) else val), None

        parsed = parse_ref_address(val)
        if parsed is None:
            return None, {"status": "rejected", "code": "TOOL_INVALID_ARGS", "path": slot_path}

        if parsed["appId"] != fixture["appId"]:
            return None, {"status": "rejected", "code": "REF_NOT_VISIBLE", "path": slot_path}
        owner = next((v for v in visible if v["viewId"] == parsed["viewId"] and v["refId"] == parsed["refId"]), None)
        if owner is None:
            return None, {"status": "rejected", "code": "REF_NOT_VISIBLE", "path": slot_path}
        ref_desc = refs_by_key.get((parsed["viewId"], owner["viewInstanceId"], parsed["refId"]))
        if ref_desc is None:
            return None, {"status": "rejected", "code": "REF_NOT_FOUND", "path": slot_path}

        scope = ref_desc["scope"]
        allowed = scope == "public" or scope == "protected" or (scope == "private" and owner["viewInstanceId"] == recv_inst)
        if not allowed:
            return None, {"status": "rejected", "code": "TOOL_PERMISSION_DENIED", "path": slot_path}

        p = parsed["path"]
        is_array_elem = len(p) == 1 and isinstance(p[0], int) and not isinstance(p[0], bool)
        eff_type = ref_desc.get("refType") if not p else ref_desc.get("itemType") if is_array_elem else None
        if expected_kind is not None and eff_type != expected_kind:
            return None, {"status": "rejected", "code": "REF_TYPE_MISMATCH", "path": slot_path}

        # Traverse JSON target strictly by own keys / array bounds (no coercion, no prototype):
        cur = ref_desc["value"]
        for seg in p:
            if isinstance(seg, int) and not isinstance(seg, bool):
                if not isinstance(cur, list) or seg < 0 or seg >= len(cur):
                    return None, {"status": "rejected", "code": "REF_TARGET_UNSUPPORTED", "path": slot_path}
                cur = cur[seg]
            else:
                if not isinstance(cur, dict) or seg not in cur:
                    return None, {"status": "rejected", "code": "REF_TARGET_UNSUPPORTED", "path": slot_path}
                cur = cur[seg]

        used_slots.append(slot_path)
        return cur, None

    effective = {}
    for param, value in raw_input.items():
        p_schema = props[param] if param in props else addl
        if (
            isinstance(value, str)
            and value.startswith("$ref.")
            and isinstance(p_schema, dict)
            and p_schema.get("type") == "array"
            and isinstance(p_schema.get("items"), dict)
            and "x-aotui-ref-kind" in p_schema["items"]
        ):
            return {"status": "rejected", "code": "TOOL_INVALID_ARGS", "path": format_slot_path(param)}

        if not isinstance(value, list) or (isinstance(p_schema, dict) and "x-aotui-ref-kind" in p_schema):
            resolved, err = resolve_one(value, param, None, p_schema)
            if err:
                return err
            effective[param] = resolved
        else:
            prefix = p_schema.get("prefixItems") if isinstance(p_schema, dict) else None
            items_s = p_schema.get("items") if isinstance(p_schema, dict) else None
            arr_out = []
            for idx, item in enumerate(value):
                item_s = prefix[idx] if isinstance(prefix, list) and idx < len(prefix) else (items_s if isinstance(items_s, dict) else None)
                resolved, err = resolve_one(item, param, idx, item_s)
                if err:
                    return err
                arr_out.append(resolved)
            effective[param] = arr_out

    err_path = check_simple_schema(effective, schema, "$")
    if err_path is not None:
        from_ref = any(err_path == s or err_path.startswith(s + ".") or err_path.startswith(s + "[") for s in used_slots)
        return {"status": "rejected", "code": "REF_VALUE_UNSUPPORTED" if from_ref else "TOOL_INVALID_ARGS", "path": err_path}

    return {"status": "prepared", "effectiveArgs": effective}


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: python3 verify-ref-conformance.py <vectors.json>")
    suite = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))

    for v in suite["parseRefAddress"]:
        actual = parse_ref_address(v["input"])
        assert actual == v["expected"], f"Python parse_ref_address failed on {v['name']}: got {actual!r}, expected {v['expected']!r}"

    root_address_sizes = ((4095, True), (4096, True), (4097, False))
    prefix = "$ref.files.File."
    for size, accepted in root_address_sizes:
        ref_id = "r" * (size - len(prefix))
        address = prefix + ref_id
        assert len(address.encode("utf-8")) == size
        expected = {"appId": "files", "viewId": "File", "refId": ref_id, "path": []} if accepted else None
        assert parse_ref_address(address) == expected, f"Python parse_ref_address failed on a {size}-byte ASCII root address"

    for v in suite["formatRefPath"]:
        actual = format_ref_path(v["path"])
        assert actual == v["expected"], f"Python format_ref_path failed on {v['name']}: got {actual!r}, expected {v['expected']!r}"
        if "roundTripRoot" in v:
            r = v["roundTripRoot"]
            full = f"$ref.{r['appId']}.{r['viewId']}.{r['refId']}{actual}"
            parsed = parse_ref_address(full)
            assert parsed == {**r, "path": v["path"]}, f"Python round-trip failed on {v['name']}"
            assert format_ref_path(parsed["path"]) == actual, f"Python idempotency failed on {v['name']}"

    assert format_ref_path(["\u00e9"]) != format_ref_path(["e\u0301"])

    for v in suite["literalEscaping"]:
        assert encode_ref_literal(v["rawLiteral"]) == v["encoded"], f"Python encode_ref_literal failed on {v['name']}"
        assert decode_ref_literal(encode_ref_literal(v["rawLiteral"])) == v["rawLiteral"]
        assert decode_ref_literal(v["decodeInput"]) == v["decoded"], f"Python decode_ref_literal failed on {v['name']}"

    fx = suite["slotResolution"]["fixture"]
    for c in suite["slotResolution"]["cases"]:
        res = evaluate_slot_case(fx, c)
        exp = c["expected"]
        if exp["status"] == "prepared":
            assert res == exp, f"Python slot failed on {c['name']}: got {res!r}, expected {exp!r}"
        else:
            assert res["status"] == "rejected" and res["code"] == exp["code"], (
                f"Python slot code failed on {c['name']}: got {res!r}, expected {exp!r}"
            )
            if "path" in exp:
                assert res.get("path") == exp["path"], f"Python slot path failed on {c['name']}: got {res!r}, expected {exp!r}"

    print(json.dumps({
        "runner": "python",
        "pythonVersion": sys.version.split()[0],
        "counts": {
            "parseRefAddress": len(suite["parseRefAddress"]) + len(root_address_sizes),
            "formatRefPath": len(suite["formatRefPath"]),
            "literalEscaping": len(suite["literalEscaping"]),
            "slotResolution": len(suite["slotResolution"]["cases"]),
        },
        "status": "ALL_PASSED",
    }))


if __name__ == "__main__":
    main()
