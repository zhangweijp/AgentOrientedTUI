"""Real JSONL peer for startup, receipt drain and receiver-only cases."""

from copy import deepcopy
import json
import os
from pathlib import Path
import sys
from time import monotonic, sleep


mode = sys.argv[1]
vectors = json.loads((Path(__file__).resolve().parents[3] / "examples" / "app-protocol-v3-vectors.json").read_text())
identity = {}
sampled = set()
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
for line in sys.stdin:
    req = json.loads(line)
    kind, id_ = req["type"], req.get("id")
    if kind == "initialize":
        identity = {key: req[key] for key in ("appId", "instanceId")}
        config = req.get("config", {})
        folder = Path(config["folder"]) if "folder" in config else None
        if folder is not None:
            (folder / "initialize.json").write_text(json.dumps(req))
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
        if mode == "open-held":
            original = id_
            assert folder is not None
            (folder / "open-held").touch()
            continue
        if mode == "static-body":
            frame["views"][0]["body"] = declarations[0]["staticText"]
        elif mode == "static-ref":
            frame["refs"] = [{"viewId": "guide", "id": "text", "scope": "public", "valueSchema": {"type": "string"}, "value": ""}]
        elif mode == "wrong-static-id":
            frame["views"][0]["id"] = "wrong"
        elif mode == "wrong-type":
            frame["views"][1]["type"] = "Undeclared"
        elif mode == "oversized":
            frame["views"][1]["body"] = "x" * (8 * 1024 * 1024)
        elif mode == "long-static":
            declarations[0]["staticText"] = "x" * (1024 * 1024)
        elif mode == "expanded-static-over-budget":
            declarations[0]["staticText"] = "x" * (5 * 1024 * 1024)
        elif mode == "oversized-static":
            declarations[0]["staticText"] = "x" * (8 * 1024 * 1024)
        elif mode in ("line-at-boundary", "line-over-boundary"):
            packet = dict(type="reply", id=id_, status="done", **identity, frame=frame, viewTypes=declarations)
            wire = json.dumps(packet, ensure_ascii=False).encode("utf-8")
            size = 16 * 1024 * 1024 + int(mode == "line-over-boundary")
            sys.stdout.buffer.write(wire + b" " * (size - len(wire)) + b"\n")
            sys.stdout.buffer.flush()
            if mode == "line-over-boundary":
                break
            continue
        reply(id_, "done", frame=frame, viewTypes=declarations)
    elif kind == "observe":
        if req["retain"]:
            assert id_ not in sampled
            sampled.add(id_)
            if mode == "late-sample":
                (folder / "sample-held").touch()
                wait_for(folder / "release-sample")
        args = {"viewTypes": declarations} if mode == "duplicate-declarations" else {}
        reply(id_, "done", frame=frame, **args)
    elif kind == "releaseSample":
        sampled.discard(id_)
        if folder is not None:
            (folder / "samples.json").write_text(json.dumps(sorted(sampled)))
    elif kind == "invoke":
        assert req["sampleId"] in sampled and all(req[key] == value for key, value in identity.items())
        assert req["viewId"] == "work" and req["operation"] == "tool" and req["tool"]["name"] == "touch"
        assert folder is not None
        (folder / "entered").touch()
        terminal = {"status": "completed", "result": {"success": True}}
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
