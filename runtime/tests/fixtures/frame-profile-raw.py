#!/usr/bin/env python3
"""Independent v9 Command fixture; intentionally noncompliant negative modes."""
import json, sys
from pathlib import Path
from runpy import run_path

reference = run_path(sys.argv[1])
check = reference["check_frame_profile"]
MIB = 1024 * 1024
TYPE = "T" * 512
NAMES = [f"t{i}" for i in range(100)]
SCHEMA = {"type": "object", "properties": {}, "additionalProperties": False, "required": []}


def declarations(mode):
    return [
        {"name": "Guide", "id": "guide", "staticText": "s" * (4*MIB if mode == "bad-declarations" else 2*MIB-32*1024)},
        {"name": "Page", "multiplicity": "multiple", "contextual": True, "hasClose": False, "tools": []},
        {"name": TYPE, "multiplicity": "multiple", "contextual": False, "hasClose": False,
         "tools": [{"name": name, "description": "Read", "inputSchema": SCHEMA} for name in NAMES]},
    ]


def frame(mode):
    def page(body="", context=None, mount=1):
        return {"id": f"p_{mount}", "type": "Page", "viewInstanceId": f"m:{mount}",
                "name": "Page", "body": body, "tools": [], "canClose": False, "context": context or {}}

    def routes(count):
        return [{"id": f"r_{i+1}", "type": TYPE, "viewInstanceId": f"m:{i+1}",
                 "name": "Route", "body": "b", "tools": NAMES, "canClose": False} for i in range(count)]

    if mode == "cjk":
        views = [page("汉" * 3_490_000)]
    elif mode == "static":
        views = [{"id": "guide", "type": "Guide", "viewInstanceId": "m:1"}, page("汉" * 2_750_000, mount=2)]
    elif mode == "dense":
        views = [page(context={"dense": [[] for _ in range(199_500)]})]
    elif mode == "routes":
        views = routes(175)
    elif mode == "bad-frame":
        views = [page("x" * 10*MIB)]
    elif mode == "bad-dense":
        views = [page(context={"dense": [[] for _ in range(200_001)]})]
    elif mode == "bad-routes":
        views = routes(800)
    elif mode == "bad-raw-line":
        views = [page("汉" * 5_600_000)]
    else:
        views = [page("ready")]
    return {"sourceEpoch": 1, "views": views, "refs": []}


def measure(value):
    nodes, depth = 0, 0

    def walk(item, level):
        nonlocal nodes, depth
        nodes += 1
        depth = max(depth, level)
        if isinstance(item, dict):
            for child in item.values():
                walk(child, level + 1)
        elif isinstance(item, list):
            for child in item:
                walk(child, level + 1)

    walk(value, 0)
    return {"bytes": len(reference["encode"](value)), "nodes": nodes, "depth": depth}


def send(packet):
    if packet.get("status") == "done" and "viewTypes" in packet:
        metrics_file.write_text(json.dumps({k: measure(v) for k, v in
            (("frame", packet["frame"]), ("viewTypes", packet["viewTypes"]), ("packet", packet))}))
    print(json.dumps(packet, ensure_ascii=False, separators=(",", ":"), allow_nan=False), flush=True)


for line in sys.stdin:
    p = json.loads(line)
    kind = p["type"]
    if kind == "hello":
        assert p["major"] == 9
        send({"type":"hello","protocol":"aotui-app","major":9,"capabilities":[],"requires":[]})
        continue
    if kind == "initialize":
        identity = {key: p[key] for key in ("appId", "instanceId")}
        mode = p["config"]["mode"]
        metrics_file = Path(p["config"]["metricsFile"])
    reply = {"type":"reply","id":p["id"],**identity}
    if kind == "initialize":
        send({**reply,"status":"ready"})
    elif kind == "open":
        f, vt = frame(mode), declarations(mode)
        if not mode.startswith("bad-"):
            check(f, vt, identity["appId"], identity["instanceId"])
        send({**reply,"status":"done","frame":f,"viewTypes":vt})
    elif kind == "observe":
        send({**reply,"status":"done","frame":frame(mode)})
    elif kind == "stop":
        send({**reply,"status":"done"})
    elif kind == "close":
        send({**reply,"status":"done","cleanup":{"status":"completed"}})
        break
    else:
        raise AssertionError("Unexpected independent producer request")
