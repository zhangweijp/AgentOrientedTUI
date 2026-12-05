#!/usr/bin/env python3
"""Independent Python verifier for AOTUI Backlog 12 cross-language compact JSON metering vectors."""
import json
import math
import sys
from pathlib import Path

MAX_SAFE_INT = 9007199254740991


def json_string_utf8_bytes(s: str) -> int:
    """Exact UTF-8 byte length of compact JSON string encoding (RFC 8259 / JS JSON.stringify rules)."""
    total = 2  # surrounding quotes
    for ch in s:
        cp = ord(ch)
        if 0xD800 <= cp <= 0xDFFF:
            raise ValueError("Lone UTF-16 surrogate forbidden")
        if cp < 0x80:
            if ch in ('"', '\\', '\b', '\f', '\n', '\r', '\t'):
                total += 2
            elif cp < 0x20:
                total += 6  # \u00xx
            else:
                total += 1
        elif cp < 0x800:
            total += 2
        elif cp < 0x10000:
            total += 3
        else:
            total += 4
    return total


def normalize_number_js(value) -> str:
    """Reference numeric normalization aligning integer-valued finite floats & -0 with JS."""
    if isinstance(value, bool):
        raise TypeError("bool is not a number")
    if not isinstance(value, (int, float)):
        raise TypeError("expected number")
    if isinstance(value, float):
        if not math.isfinite(value) or abs(value) > MAX_SAFE_INT:
            raise ValueError("Number out of safe finite range")
        if value == 0.0:
            return "0"
        if value.is_integer():
            return str(int(value))
        return json.dumps(value)
    if abs(value) > MAX_SAFE_INT:
        raise ValueError("Integer out of safe range")
    return str(value)


def measure_compact_json(value):
    """Return (compact_utf8_bytes, nodes, max_depth) matching Core's wire walker definitions."""
    nodes = 0
    max_depth = 0

    def walk(v, depth: int) -> int:
        nonlocal nodes, max_depth
        nodes += 1
        if depth > max_depth:
            max_depth = depth
        if v is None:
            return 4
        if isinstance(v, bool):
            return 4 if v else 5
        if isinstance(v, (int, float)):
            return len(normalize_number_js(v).encode("utf-8"))
        if isinstance(v, str):
            return json_string_utf8_bytes(v)
        if isinstance(v, list):
            b = 2 + max(len(v) - 1, 0)
            for elem in v:
                b += walk(elem, depth + 1)
            return b
        if isinstance(v, dict):
            b = 2 + max(len(v) - 1, 0)
            for k, child in v.items():
                if not isinstance(k, str):
                    raise TypeError("Object keys must be strings")
                b += json_string_utf8_bytes(k) + 1
                b += walk(child, depth + 1)
            return b
        raise TypeError(f"Unsupported JSON type: {type(v)}")

    total_bytes = walk(value, 0)
    return total_bytes, nodes, max_depth


def parse_strict_jsonl(raw_line: str):
    """Reject BOM, duplicate object keys, non-finite constants, and unsafe numbers."""
    raw_bytes = raw_line.encode("utf-8")
    if raw_bytes.startswith(b"\xef\xbb\xbf"):
        raise ValueError("Leading UTF-8 BOM forbidden")

    def reject_duplicate_keys(pairs):
        obj = {}
        for k, v in pairs:
            if k in obj:
                raise ValueError(f"Duplicate key forbidden: {k}")
            obj[k] = v
        return obj

    def reject_constant(c):
        raise ValueError(f"Non-finite constant forbidden: {c}")

    return json.loads(raw_line, object_pairs_hook=reject_duplicate_keys, parse_constant=reject_constant)


def main():
    vectors_path = Path(__file__).with_name("measure-capacity-vectors.json")
    vectors = json.loads(vectors_path.read_text(encoding="utf-8"))

    compact_results = []
    for item in vectors["compactVectors"]:
        b, n, d = measure_compact_json(item["value"])
        encoded = json.dumps(item["value"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        assert b == item["expectedBytes"] == len(encoded), (
            f"{item['id']}: walker={b}, dumps={len(encoded)}, expected={item['expectedBytes']}"
        )
        assert n == item["expectedNodes"], f"{item['id']}: nodes={n}, expected={item['expectedNodes']}"
        assert d == item["expectedDepth"], f"{item['id']}: depth={d}, expected={item['expectedDepth']}"
        compact_results.append({"id": item["id"], "compactUtf8Bytes": b, "nodes": n, "depth": d})

    number_results = []
    for item in vectors["crossLanguageNumberCases"]:
        val = json.loads(item["rawJson"])
        if item["id"] == "neg-zero-raw":
            # Python json.loads('-0') yields int 0; explicitly check float('-0.0') too
            raw_py = json.dumps(float("-0.0"))
        else:
            raw_py = json.dumps(val)
        assert raw_py == item["pythonRawDumps"], f"{item['id']}: py raw={raw_py}, expected={item['pythonRawDumps']}"
        norm_py = normalize_number_js(float("-0.0") if item["id"] == "neg-zero-raw" else val)
        number_results.append({
            "id": item["id"],
            "rawJson": item["rawJson"],
            "pythonRawDumps": raw_py,
            "pythonRawBytes": len(raw_py.encode("utf-8")),
            "pythonNormalized": norm_py,
            "pythonNormalizedBytes": len(norm_py.encode("utf-8")),
            "jsNormalized": item["jsNormalized"],
            "jsBytes": item["jsBytes"],
            "diffBytesRawVsJs": len(raw_py.encode("utf-8")) - item["jsBytes"],
            "diffBytesNormVsJs": len(norm_py.encode("utf-8")) - item["jsBytes"],
        })

    raw_line_results = []
    for item in vectors["rawLineVsCanonicalCases"]:
        raw_bytes = len(item["rawLine"].encode("utf-8"))
        assert raw_bytes == item["expectedRawBytes"]
        parsed = parse_strict_jsonl(item["rawLine"])
        canon_bytes, nodes, depth = measure_compact_json(parsed)
        assert canon_bytes == item["expectedCanonicalBytes"]
        assert nodes == item["expectedNodes"]
        assert depth == item["expectedDepth"]
        raw_line_results.append({
            "id": item["id"],
            "rawLineBytes": raw_bytes,
            "canonicalBytes": canon_bytes,
            "inflationRatio": round(raw_bytes / canon_bytes, 2),
        })

    invalid_results = []
    for item in vectors["invalidCases"]:
        rejected = False
        try:
            if item["kind"] == "special_number":
                val = {"NaN": float("nan"), "Infinity": float("inf"), "-Infinity": float("-inf")}[item["value"]]
                measure_compact_json(val)
            elif item["kind"] == "raw_json":
                measure_compact_json(json.loads(item["rawJson"]))
            elif item["kind"] == "lone_surrogate":
                measure_compact_json(chr(item["codeUnit"]))
            elif item["kind"] == "raw_jsonl":
                parse_strict_jsonl(item["rawLine"])
        except (ValueError, TypeError):
            rejected = True
        assert rejected, f"{item['id']} was not rejected!"
        invalid_results.append({"id": item["id"], "rejected": True})

    print(json.dumps({
        "runner": "python",
        "pythonVersion": sys.version.split()[0],
        "status": "ALL_PASSED",
        "counts": {
            "compactVectors": len(compact_results),
            "crossLanguageNumberCases": len(number_results),
            "rawLineVsCanonicalCases": len(raw_line_results),
            "invalidCases": len(invalid_results),
        },
        "numberResults": number_results,
        "rawLineResults": raw_line_results,
        "invalidResults": invalid_results,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
