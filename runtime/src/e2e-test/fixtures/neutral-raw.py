"""Real JSONL peer for startup, receipt drain and receiver-only cases."""

from copy import deepcopy
import json
import os
from pathlib import Path
import sys
from time import monotonic, sleep


mode = sys.argv[1]
vectors = json.loads((Path(__file__).resolve().parents[3] / "examples" / "app-protocol-v9-vectors.json").read_text())
identity = {}
original = None


def send(**packet):
    print(json.dumps(packet, ensure_ascii=False), flush=True)


def reply(id_, status, **data):
    send(type="reply", id=id_, status=status, **identity, **data)


def wait_for(path):
    deadline = monotonic() + 10
    while not path.exists():
        if monotonic() > deadline:
            raise TimeoutError(f"The fixture did not release {path.name}")
        sleep(.01)


hello = json.loads(sys.stdin.readline())
assert hello["type"] == "hello"
send(type="hello", protocol="aotui-app", major=vectors["incompatibleMajor"] if mode == "wrong-major" else vectors["hello"]["major"],
     capabilities=[vectors["unknownOptional"], "attention"],
     requires=[vectors["unknownRequired"]] if mode == "required-capability" else [])

frame, declarations = deepcopy(vectors["frame"]), vectors["viewTypes"]
projection_fault = False
touch_count = 0
if mode == "c1-round-trip":
    schema = declarations[1]["tools"][0]["inputSchema"]
    schema["properties"] = {"value": {}}
    schema["required"] = ["value"]
if mode in ("private-malformed", "private-capacity", "tool-pressure"):
    frame["refs"] = [{"viewId": "work", "id": "text", "valueSchema": {"type": "string"}, "value": "pre-fault-ref"}]
if mode == "private-capacity":
    declarations[0]["staticText"] = "x" * (1024 * 1024)
if mode == "tool-pressure":
    large_type = "A" * (400 * 1024)
    enabled_names = [f"tool_{index}" for index in range(62)]
    declarations.append(dict(name=large_type, id="large", multiplicity="single", contextual=False, hasClose=False, tools=[
        dict(name=name, description="Bound derived Tool IDs", inputSchema=vectors["viewTypes"][1]["tools"][0]["inputSchema"])
        for name in enabled_names
    ]))
    frame["views"].append(dict(id="large", type=large_type, name="Large routes", viewInstanceId="m:3", body="small", tools=[], canClose=False))
for line in sys.stdin:
    req = json.loads(line)
    kind, id_ = req["type"], req.get("id")
    if kind == "initialize":
        identity = {key: req[key] for key in ("appId", "instanceId")}
        config = req.get("config", {})
        folder = Path(config["folder"]) if "folder" in config else None
        if folder is not None:
            (folder / "initialize.json").write_text(json.dumps(req))
            if mode == "late-sample":
                (folder / "command-pid").write_text(str(os.getpid()))
        if mode == "init-held":
            original = id_
        elif mode in ("init-failed", "long-message", "long-path", "forged"):
            issue = {"code": "PROTOCOL_UNSUPPORTED" if mode == "forged" else "APP_INIT_PROBE",
                     "message": "original init failure", "path": "$.probe"}
            if mode == "long-message":
                issue["message"] = "x" * 2047 + "😀" + "end"
            if mode == "long-path":
                issue["path"] = "$." + "x" * 511
            reply(id_, "failed", issue=issue)
        else:
            reply(id_, "ready")
    elif kind == "open":
        if mode == "malformed-open-projection":
            reply(id_, "projection_failed", issue={"code": "SNAPSHOT_INVALID", "message": "Missing epoch"})
            continue
        if mode == "malformed-open-failure":
            reply(id_, "failed", issue=False)
            continue
        if mode == "open-held":
            original = id_
            assert folder is not None
            (folder / "open-held").touch()
            continue
        if mode == "static-body":
            frame["views"][0]["body"] = declarations[0]["staticText"]
        elif mode == "static-ref":
            frame["refs"] = [{"viewId": "guide", "id": "text", "valueSchema": {"type": "string"}, "value": ""}]
        elif mode == "wrong-static-id":
            frame["views"][0]["id"] = "wrong"
        elif mode == "wrong-type":
            frame["views"][1]["type"] = "Undeclared"
        elif mode == "long-static":
            declarations[0]["staticText"] = "x" * (1024 * 1024)
        elif mode == "missing-context":
            del frame["views"][1]["context"]
        elif mode == "bad-context":
            frame["views"][1]["context"] = []
        elif mode == "static-context":
            frame["views"][0]["context"] = {}
        elif mode in ("parser-depth", "parser-density"):
            packet = dict(type="reply", id=id_, status="done", **identity, frame=frame, viewTypes=declarations)
            value = "[" * 165 + "0" + "]" * 165 if mode == "parser-depth" else "[" + "0," * 1_048_576 + "0]"
            print('{"_allocation_probe":' + value + "," + json.dumps(packet)[1:], flush=True)
            break
        elif mode == "parser-quoted":
            frame["views"][1]["body"] = "[" * 170 + (chr(92) + '\"[,]{:}雪🙂') * 180_000 + chr(92)
        elif mode in ("line-at-boundary", "line-over-boundary"):
            packet = dict(type="reply", id=id_, status="done", **identity, frame=frame, viewTypes=declarations)
            wire = json.dumps(packet, ensure_ascii=False).encode("utf-8")
            limit = int(sys.argv[2]) if len(sys.argv) > 2 else 16 * 1024 * 1024
            size = limit + int(mode == "line-over-boundary")
            sys.stdout.buffer.write(wire + b" " * (size - len(wire)) + b"\n")
            sys.stdout.buffer.flush()
            if mode == "line-over-boundary":
                break
            continue
        reply(id_, "done", frame=frame, viewTypes=declarations)
    elif kind == "observe":
        assert set(req).issubset({"type", "id", "knownSourceEpoch"}) and {"type", "id"}.issubset(req)
        if mode in ("abandoned-observe-done", "abandoned-observe-failed"):
            if original is None:
                original = id_
                (folder / "sample-held").touch()
                continue
            current = deepcopy(frame)
            current["sourceEpoch"] += 1
            current["views"][1]["body"] = "current original"
            if mode == "abandoned-observe-done":
                late = deepcopy(current)
                late["sourceEpoch"] += 1
                late["views"][1]["body"] = "abandoned original"
                reply(original, "done", frame=late)
                reply(id_, "done", frame=current)
            else:
                reply(id_, "done", frame=current)
                reply(original, "failed", issue={"code": "APP_PROJECTION_FAILED", "message": "abandoned original failed"})
            original = None
            continue
        if mode == "tool-pressure":
            frame["views"][2]["tools"] = enabled_names if projection_fault else []
        elif projection_fault:
            frame["views"][1]["context"] = {
                "PRIVATE_CONTEXT_COMMAND_KEY": {"PRIVATE_CONTEXT_COMMAND_VALUE": 1e308} if mode == "private-malformed"
                else "PRIVATE_CONTEXT_COMMAND_VALUE" + "x" * (13 * 1024 * 1024),
            }
            if mode == "private-malformed":
                # Legal JSON syntax with a number the receiver cannot represent as finite JSON.
                packet = dict(type="reply", id=id_, status="done", **identity, frame=frame)
                print(json.dumps(packet).replace("1e+308", "1e400"), flush=True)
                continue
        if mode == "late-sample":
            (folder / "sample-held").touch()
            wait_for(folder / "release-sample")
        args = {"viewTypes": declarations} if mode == "duplicate-declarations" else {}
        reply(id_, "done", frame=frame, **args)
        if mode == "late-sample":
            (folder / "sample-returned").touch()
    elif kind == "invoke":
        assert all(req[key] == value for key, value in identity.items())
        assert (req["viewId"], req["viewInstanceId"], req["viewType"], req["operation"], req["tool"], req["context"]) == (
            "work", "m:2", "Workspace", "tool", "touch", {}
        )
        assert folder is not None
        (folder / "entered").touch()
        if mode in ("private-malformed", "private-capacity", "tool-pressure"):
            touch_count += 1
            (folder / "writes").write_text(str(touch_count))
            projection_fault = not projection_fault
            frame["sourceEpoch"] += 1
            frame["views"][1]["context"] = {}
        terminal = {"status": "completed", "result": {"success": True}}
        if mode == "c1-round-trip":
            touch_count += 1
            (folder / "writes").write_text(str(touch_count))
            terminal["result"]["data"] = {"value": req["input"]["value"], "entered": touch_count}
        if mode == "command-grace":
            (folder / "pid").write_text(str(os.getpid()))
            wait_for(folder / "release-exit")
        if mode == "stdout-ended-live":
            os.close(1)
            (folder / "stdout-closed").touch()
            wait_for(folder / "release-exit")
            os._exit(0)
        if mode == "exit-tail":
            terminal["result"]["data"] = {"text": vectors["text"] * 1000}
            wire = json.dumps(dict(type="reply", id=id_, status="tool", terminal=terminal, **identity), ensure_ascii=False).encode("utf-8")
            split = wire.index("🙂".encode("utf-8")) + 1
            sys.stdout.buffer.write(wire[:split])
            sys.stdout.buffer.flush()
            sleep(.02)
            sys.stdout.buffer.write(wire[split:])
            sys.stdout.buffer.flush()
            os._exit(0)
        if mode == "wrong-reply-first":
            bogus = {"status": "completed", "result": {"success": False, "error": {"code": "WRONG", "message": "incorrect report"}}}
            send(type="reply", id=id_, status="tool", terminal=bogus, **{**identity, "instanceId": "wrong"})
            reply("unrelated", "tool", terminal=bogus)
        reply(id_, "tool", terminal=terminal)
    elif kind == "stop":
        reply(id_, "done")
        if original:
            if mode == "init-held":
                reply(original, "ready")
            else:
                reply(original, "done", frame=frame, viewTypes=declarations)
            original = None
    elif kind == "close":
        reply(id_, "done", cleanup={"status": "not-required"})
        break
