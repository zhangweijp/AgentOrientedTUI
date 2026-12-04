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
    """Pure ABNF grammar parser for bare AOTUI Ref addresses."""
    if not isinstance(address, str) or not is_well_formed_scalar_sequence(address):
        return None
    if len(address.encode("utf-8")) > MAX_REF_ADDRESS_BYTES:
        return None
    # Parse app-id . view-id . ref-id
    d1 = address.find(".")
    if d1 <= 0:
        return None
    app_id = address[:d1]
    rest2 = address[d1 + 1 :]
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

    path = scan_path(tail, pos, [], MAX_REF_PATH_SEGMENTS)
    if path is None:
        return None
    return {"appId": app_id, "viewId": view_id, "refId": ref_id, "path": path}


def scan_path(tail: str, pos: int, path: list, max_segments: int) -> list | None:
    n = len(tail)
    while pos < n:
        if len(path) >= max_segments:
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

    return path


def parse_target(slot: str) -> list | None:
    if slot.startswith('["'):
        scanned = scan_rfc8259_string(slot, 1)
        if scanned is None or slot[scanned[1]:scanned[1] + 1] != "]":
            return None
        return scan_path(slot, scanned[1] + 1, [scanned[0]], 160)
    root = re.match(r"[A-Za-z_$][A-Za-z0-9_$]*", slot)
    return scan_path(slot, root.end(), [root[0]], 160) if root else None


SHORT_CONTROLS = {
    0x08: "\\b",
    0x09: "\\t",
    0x0A: "\\n",
    0x0C: "\\f",
    0x0D: "\\r",
}


def canonical_json_string(s: str) -> str:
    """Deterministic canonical JSON string encoder."""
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


def check_simple_schema(value, schema: dict | None, path: str) -> str | None:
    """Minimal JSON Schema subset validator sufficient for the shared slot conformance vectors."""
    if not schema:
        return None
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
    from copy import deepcopy

    missing = object()

    def get_at(value, path):
        for part in path:
            if isinstance(part, str) and isinstance(value, dict) and part in value:
                value = value[part]
            elif isinstance(part, int) and isinstance(value, list) and part < len(value):
                value = value[part]
            else:
                return missing
        return value

    def reject(code, path):
        return {"status": "rejected", "code": code, "path": path}

    paths = []
    for index, slot in enumerate(case.get("refSlots", [])):
        path = parse_target(slot)
        if path is None:
            return reject("TOOL_INVALID_ARGS", f"$.refSlots[{index}]")
        paths.append(path)
    paths.sort(key=lambda path: [(0, part) if isinstance(part, int) else (1, part.encode("utf-16-be")) for part in path])
    for parent, child in zip(paths, paths[1:]):
        if child[:len(parent)] == parent:
            return reject("TOOL_INVALID_ARGS", "$.args" + format_ref_path(child))

    original = case["args"]
    effective = deepcopy(original)
    ref_sources = []
    identity = {"appId": fixture["appId"], "instanceId": fixture["instanceId"], "viewId": case["receiverViewId"],
                "viewInstanceId": case["receiverViewInstanceId"]}
    for path in paths:
        diagnostic = "$.args" + format_ref_path(path)
        value = get_at(original, path)
        address = parse_ref_address(value) if isinstance(value, str) else None
        if address is None:
            return reject("TOOL_INVALID_ARGS", diagnostic)
        grant = next((r for r in fixture["visibleRefs"] if r["viewId"] == address["viewId"] and r["refId"] == address["refId"]), None)
        if address["appId"] != fixture["appId"] or grant is None or ("consumers" in grant and identity not in grant["consumers"]):
            return reject("REF_NOT_VISIBLE", diagnostic)
        root = next((r["value"] for r in fixture["refs"] if r["id"] == grant["refId"] and
                     r["viewId"] == grant["viewId"] and r["viewInstanceId"] == grant["viewInstanceId"]), missing)
        selected = get_at(root, address["path"])
        if selected is missing:
            return reject("REF_TARGET_UNSUPPORTED", diagnostic)
        get_at(effective, path[:-1])[path[-1]] = selected
        ref_sources.append({"targetPath": path, "address": value})

    err_path = check_simple_schema(effective, {"additionalProperties": False, **case["schema"]}, "$.args")
    if err_path is not None:
        slots = ["$.args" + format_ref_path(path) for path in paths]
        from_ref = any(err_path == slot or err_path.startswith(slot + ".") or err_path.startswith(slot + "[") for slot in slots)
        return reject("REF_VALUE_UNSUPPORTED" if from_ref else "TOOL_INVALID_ARGS", err_path)

    return {"status": "prepared", "effectiveArgs": effective, "refSources": ref_sources}


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: python3 verify-ref-conformance.py <vectors.json>")
    suite = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))

    for v in suite["parseRefAddress"]:
        actual = parse_ref_address(v["input"])
        assert actual == v["expected"], f"Python parse_ref_address failed on {v['name']}: got {actual!r}, expected {v['expected']!r}"

    root_address_sizes = ((4095, True), (4096, True), (4097, False))
    prefix = "files.File."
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
            full = f"{r['appId']}.{r['viewId']}.{r['refId']}{actual}"
            parsed = parse_ref_address(full)
            assert parsed == {**r, "path": v["path"]}, f"Python round-trip failed on {v['name']}"
            assert format_ref_path(parsed["path"]) == actual, f"Python idempotency failed on {v['name']}"

    assert format_ref_path(["\u00e9"]) != format_ref_path(["e\u0301"])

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
            "slotResolution": len(suite["slotResolution"]["cases"]),
        },
        "status": "ALL_PASSED",
    }))


if __name__ == "__main__":
    main()
