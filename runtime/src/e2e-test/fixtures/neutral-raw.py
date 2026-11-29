"""Real JSONL producer for controlled protocol, seal and startup cases."""
import json
import sys
from pathlib import Path
from time import monotonic, sleep

mode = sys.argv[1]
def send(**packet):
    print(json.dumps(packet, ensure_ascii=False), flush=True)

def reply(id_, status, **data):
    send(type="reply", id=id_, status=status, **data)

def verify_seal(open_id):
    table = [{"name": "File", "multiplicity": "single"}, {"name": "Later", "multiplicity": "multiple"}]
    def publish(seq, types, mode, declarations=None, error=None, final=False):
        views = [dict(id="v"+str(i), viewInstanceId="m:"+str(seq*10+i), type=t, name=t,
                      region="dynamic", body="repaired", tools=[]) for i, t in enumerate(types)]
        frame = dict(sourceEpoch=seq, producerSeq=seq, healthySince=1, views=views, refs=[], tools=[])
        args = {} if declarations is None else {"viewTypes": declarations}
        if final:
            args["requestId"] = open_id
        send(type="publish", id="p"+str(seq), mode=mode, frame=frame, **args)
        result = json.loads(sys.stdin.readline())
        assert result["type"] == "publishResult" and result["id"] == "p"+str(seq), result
        if error:
            assert result["status"] == "rejected", result
            assert (result["issue"]["code"], result["issue"]["path"]) == ("SNAPSHOT_INVALID", error), result
        else:
            assert result["status"] == "accepted", result
        return result
    publish(1, ["File"], "candidate", [{"name":"Discarded","multiplicity":"single"}], "$.views[0].type")
    publish(1, ["File"], "candidate", table)
    publish(2, [], "candidate", table, "$.viewTypes")
    publish(2, ["File", "File"], "candidate", error="$.views[1].type")
    publish(2, [], "candidate")
    publish(3, ["Unknown"], "authoritative", error="$.views[0].type")
    publish(4, [], "candidate", [{"name":"Unknown","multiplicity":"single"}], "$.viewTypes")
    accepted = publish(4, ["Later"], "candidate", final=True)
    reply(open_id, "done", publication=accepted["publication"])

hello = json.loads(sys.stdin.readline())
if mode == "late-hello":
    assert json.loads(sys.stdin.readline())["type"] == "release-hello"
send(type="hello", protocol="aotui-app", major=1 if mode == "wrong-protocol" else 2,
     capabilities=[] if mode == "missing-retained" else ["retained-observation"], requires=[])
original = None
owner = None
sampled = set()
faulted = False
for line in sys.stdin:
    req = json.loads(line)
    kind, id_ = req["type"], req.get("id")
    if kind == "initialize":
        assert mode != "missing-retained", "Legacy peer initialized despite missing retained-observation"
        owner = req
        if mode == "record-limits":
            Path(req["config"]["trace"]).write_text(json.dumps(req))
        if mode == "init-held":
            original = id_
        elif mode in ("init-failed", "long-message", "long-path", "forged"):
            issue = {"code": "PROTOCOL_UNSUPPORTED" if mode == "forged" else "APP_INIT_PROBE", "message": "original init failure", "path": "$.probe"}
            if mode == "long-message":
                issue["message"] = "x" * 2047 + "😀" + "end"
            if mode == "long-path":
                issue["path"] = "$." + "x" * 511
            reply(id_, "failed", issue=issue)
        else:
            reply(id_, "ready")
    elif kind == "open":
        if mode == "seal-retry":
            verify_seal(id_)
        elif mode == "open-held":
            original = id_
        else:
            frame = dict(sourceEpoch=1, producerSeq=1, healthySince=1, views=[], refs=[], tools=[])
            stamp = dict(appId=owner["appId"], instanceId=owner["instanceId"], sourceEpoch=1, producerSeq=1)
            send(type="publish", id="frame-1", requestId=id_, mode="authoritative", frame=frame, viewTypes=owner.get("config", {}).get("types", []))
            reply(id_, "done", publication=stamp)
    elif kind == "stop":
        reply(id_, "done", cleanup={"state": "stopped", "issues": []})
        if original:
            if mode == "init-held":
                reply(original, "ready")
            else:
                reply(original, "failed", issue={"code": "APP_STOPPED", "message": "original open stopped"})
            original = None
    elif kind == "close":
        if mode == "close-held":
            folder = Path(owner["config"]["folder"])
            (folder / "cleanup-entered").touch()
            deadline = monotonic() + 5
            while not (folder / "release-cleanup").exists():
                if monotonic() > deadline:
                    raise TimeoutError("test did not release cleanup")
                sleep(.01)
        reply(id_, "done", cleanup={"state": "completed", "issues": []})
        break
    elif kind == "observe":
        if mode != "handoff":
            send(type="projectionCurrent", id=id_, publication=req.get("known"))
        elif req.get("retain"):
            assert id_ not in sampled and "known" not in req
            sampled.add(id_)
            frame = {**frame, "producerSeq": frame["producerSeq"] + 1}
            stamp = {**stamp, "producerSeq": frame["producerSeq"]}
            packets = [
                dict(type="publish", id="sample-"+id_, requestId=id_, mode="authoritative", frame=frame),
                dict(type="reply", id=id_, status="done", publication=stamp),
            ]
            if not faulted:
                faulted = True
                packets.append(dict(type="projectionFailed", producerSeq=frame["producerSeq"]+1,
                                    sourceEpoch=frame["sourceEpoch"], issue=dict(code="SNAPSHOT_INVALID", message="handoff fault")))
                frame = {**frame, "producerSeq": frame["producerSeq"]+2,
                         "sourceEpoch": frame["sourceEpoch"]+1, "healthySince": frame["sourceEpoch"]+1}
                stamp = {**stamp, "producerSeq": frame["producerSeq"], "sourceEpoch": frame["sourceEpoch"]}
                packets.append(dict(type="publish", id="recovered", mode="authoritative", frame=frame))
            sys.stdout.write("".join(json.dumps(packet) + "\n" for packet in packets))
            sys.stdout.flush()
        else:
            assert req.get("known") == stamp
            Path(owner["config"]["trace"]).write_text(json.dumps(sorted(sampled)))
            send(type="projectionCurrent", id=id_, publication=stamp)
    elif kind == "releaseSample":
        sampled.discard(id_)
    elif kind == "publishResult":
        pass
