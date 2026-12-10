"""Exercise an independently installed AOTUI Host bridge and its Python reference client."""

import argparse
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from xml.etree import ElementTree


def load_example(consumer):
    examples = consumer / "node_modules" / "@aotui" / "runtime" / "examples"
    spec = importlib.util.spec_from_file_location("python_host", examples / "python-host.py")
    example = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(example)
    return example, examples


def rejected(example, client, code, method, **params):
    try:
        client.call(method, **params)
    except example.ProtocolError as failure:
        assert failure.code == code, failure.reply
        return failure.reply["error"]
    raise AssertionError(f"{method} accepted an invalid request")


def assert_duplicate(result):
    assert result["status"] == "rejected" and not result["admitted"], result
    assert result["issue"]["code"] == "INVOCATION_ALREADY_ADMITTED", result


def timed_value(check, seconds=5):
    deadline = monotonic() + seconds
    while True:
        value = check()
        if value:
            return value
        assert monotonic() < deadline, "Runtime fixture did not reach the expected boundary"
        sleep(0.01)


def selected(snapshot, *, views=(), tools=(), refs=(), close=()):
    return {"appId": snapshot["appId"], "instanceId": snapshot["instanceId"],
            "views": [{"viewId": view_id, "toolIds": list(tools)} for view_id in views],
            "refs": list(refs), "closeViewIds": list(close)}


def released(outcome):
    assert outcome["status"] == "settled" and outcome["report"]["resourcesReleased"], outcome
    return outcome["report"]


def verify_stream(example, executable, examples):
    vectors = json.loads((examples / "stdio-v12-vectors.json").read_text(encoding="utf-8"))
    required = {"id": 2, "method": "initialize", "params": vectors["initialize"]["params"]}
    wire = b'{"id":1,"method":"listApps"}\n' + json.dumps(required).encode() + b"\r\n"
    wire += b'\xff\n' + b'x' * (1024 * 1024 + 1) + b'\n{"id":3,"method":"desktop"}'
    run = subprocess.run([executable], input=wire, capture_output=True, timeout=10, check=True)
    replies = [json.loads(line) for line in run.stdout.splitlines()]
    by_id = {reply["id"]: reply for reply in replies if reply["id"] is not None}
    assert by_id[1]["error"]["code"] == "PROTOCOL_UNSUPPORTED"
    assert by_id[2]["result"] == vectors["initialize"]["result"]
    assert isinstance(by_id[3]["result"]["id"], str)
    assert [reply["error"]["code"] for reply in replies if reply["id"] is None] == ["INVALID_JSON", "REQUEST_CAPACITY"]
    for options in ({"major_version": vectors["unsupportedMajor"]}, {"required": ["missing-host-feature"]}):
        try:
            example.RuntimeClient(executable, **options)
        except example.ProtocolError as failure:
            assert failure.code == "PROTOCOL_UNSUPPORTED"
        else:
            raise AssertionError("The Python client accepted an unsupported handshake")
    with example.RuntimeClient(executable) as client:
        rejected(example, client, "METHOD_NOT_FOUND", vectors["unknownMethod"])
        turn = None
        for step in vectors["emptyTurn"]:
            params = dict(step["params"])
            if "turnId" in params:
                params["turnId"] = turn
            if isinstance(params.get("selection"), dict) and "turnId" in params["selection"]:
                params["selection"] = {**params["selection"], "turnId": turn}
            if step["method"] == "adoptTurn" and "lowLevelSelectionOrigin" in vectors:
                origin = vectors["lowLevelSelectionOrigin"]
                for key in ("missingTurnId", "foreignTurnId"):
                    case = origin[key]
                    bad = client.call("adoptTurn", turnId=turn, selection=case["selection"])
                    assert bad["status"] == "rejected" and bad["issue"]["code"] == case["errorCode"] and bad["issue"].get("path") == case["path"], bad
                unexpected = origin["unexpectedField"]
                err = rejected(example, client, unexpected["errorCode"], "adoptTurn", turnId=turn,
                               selection={**unexpected["selection"], "turnId": turn})
                assert err.get("path") == unexpected["path"], err
            result = client.call(step["method"], **params)
            if step["method"] == "beginTurn":
                turn = result["turnId"]
                assert isinstance(turn, str) and turn
            expected = dict(step["result"])
            if "turnId" in expected:
                expected["turnId"] = turn
            assert result == expected, result
        assert client.current_turn is None
    # LT-01: Verify Python RuntimeClient survives uncorrelated id:null diagnostics and timed-out late replies without breaking unrelated pending calls.
    with example.RuntimeClient(executable) as client:
        with client._lock:
            client.process.stdin.write('{"id":1.0000000000000001,"method":"desktop"}\n')
            client.process.stdin.flush()
        uncorr = client.next_uncorrelated(timeout=5)
        assert uncorr["id"] is None and uncorr["error"]["code"] == "INVALID_REQUEST", uncorr
        assert isinstance(client.call("desktop", timeout=5)["id"], str)
    return len(replies) + 3 + len(vectors["emptyTurn"])


def fixture_app(consumer, source):
    temporary = TemporaryDirectory(prefix="aotui-stdio-app-", dir=consumer)
    package = Path(temporary.name)
    if source.is_dir():
        copyfile(source / "app.mjs", package / "app.mjs")
        copyfile(source / "aoapp.json", package / "aoapp.json")
    else:
        copyfile(source, package / "app.mjs")
        manifest = {"app_name": "contract", "version": "0.1.0", "entry": {"main": "./app.mjs"}}
        (package / "aoapp.json").write_text(json.dumps(manifest), encoding="utf-8")
    return temporary, package


def catalog_choices(client, *names):
    available = {entry["installationId"]: entry["registrationId"] for entry in client.call("listApps")}
    return [{"installationId": name, "registrationId": available[name]} for name in names]


def comparable_presentation(presentation, instance_id, turn_id=None):
    def normalize(value):
        if isinstance(value, list):
            return [normalize(item) for item in value]
        if not isinstance(value, dict):
            return value
        if "instanceId" in value:
            assert value["instanceId"] == instance_id
        return {key: normalize(item) for key, item in value.items() if key != "instanceId"}

    adoption = dict(presentation["adoption"])
    if turn_id is not None:
        assert adoption.pop("turnId") == turn_id
    assert set(adoption) == {"entrances", "apps", "systemRoutes"}
    return normalize({**presentation, "adoption": adoption})


def verify_files(example, executable, consumer, fixtures):
    vectors = json.loads((fixtures / "stdio-fixture" / "vectors.json").read_text(encoding="utf-8"))
    installed, module = fixture_app(consumer, fixtures / "stdio-fixture")
    with installed, TemporaryDirectory(prefix="aotui-stdio-data-") as scratch, \
            example.RuntimeClient(executable, required=["output-events", "standard-presentation"], optional=["future-output"]) as client:
        folder = Path(scratch)
        a_file, b_file = folder / "A.txt", folder / "B.txt"
        a_file.write_bytes(vectors["source"].encode())
        b_file.write_text("Bravo", encoding="utf-8")
        assert client.capabilities == {"output-events", "standard-presentation"}
        # Wave 2 AC-GD-1: empty desktop with zero optional capabilities returns the same generic instruction
        # for both ['native'] and ['native', 'ptc'] without run_code or undelivered system tool tutorials,
        # and omits instruction completely when includeInstruction=False.
        with example.turn_scope(client) as empty_turn:
            assert client.call("observe", turnId=empty_turn, apps=[]) == {"status": "observed", "apps": []}
            empty_base = {"turnId": empty_turn, "apps": [], "catalog": [], "capabilities": []}
            empty_native = client.call("presentTurn", **empty_base, entrances=["native"])
            empty_dual = client.call("presentTurn", **empty_base, entrances=["native", "ptc"])
            empty_off = client.call("presentTurn", **empty_base, entrances=["native", "ptc"], includeInstruction=False)
            assert empty_native["status"] == empty_dual["status"] == empty_off["status"] == "ready"
            assert empty_native["instruction"] == empty_dual["instruction"]
            assert "instruction" not in empty_off
            for forbidden in ("run_code", "imports", "refs.", "system-inspect_ref", "system-collapse_", "system-expand_"):
                assert forbidden not in empty_native["instruction"], f"Unexpected {forbidden!r} in default instruction"
        assert example.register_module(client, "files", module, config={"folder": scratch}) is None
        registration, = client.call("listApps")
        assert registration.pop("registrationId")
        assert registration == {"installationId": "files", "name": "stdio_files", "status": "registered"}
        app = client.call("openApp", installationId="files")
        assert app["app"] == app["instanceId"]
        assert client.call("getRunningApp", appId=app["appId"], instanceId=app["instanceId"]) == {"status": "ready", **app}
        assert client.call("subscribeOutput", apps=[app["app"]]) is None
        (folder / "attention").touch()
        event = client.next_event(timeout=5)
        assert event["event"] == "output" and "id" not in event
        assert event["signal"]["reason"] == "attention_requested" and event["signal"]["instanceId"] == app["instanceId"]

        original = example.prepare_turn(client, app)
        turn, snapshot, messages, tools = original
        tool_name = f"{app['appId']}-File-edit"
        edit, = [tool for tool in tools if tool["name"] == tool_name]
        assert edit["multiplicity"] == "multiple" and edit["schema"]["properties"]["view_id"]["type"] == "string"
        assert edit["appId"] == app["appId"] and "observationId" not in edit
        a, b = [next(view for view in snapshot["views"] if view["name"] == file)
                for file in ("A.txt", "B.txt")]
        a_address = f"{app['appId']}.{a['id']}.content"
        item = f'{app["appId"]}.{a["id"]}.people[0]["display.name"]'
        assert client.call("inspectRef", turnId=turn, address=item, mode="value") == {"status": "ready", "value": vectors["dataPath"]}
        assert (client.call("readRefs", turnId=turn, addresses=[item, item])["refs"][0]["value"] == vectors["dataPath"])
        assert client.call("readRefs", turnId=turn, addresses=[]) == {"status": "ready", "refs": []}
        xml = [row["content"] for row in messages if row["content"].startswith("<view ")]
        assert xml[0] == vectors["staticXml"]
        a_view = ElementTree.fromstring(xml[1])
        assert set(a_view.attrib) == {"view_id", "view_type", "view_name", "app_id", "app_name", "tools"}
        assert a_view.attrib["view_name"] == "A.txt"
        assert a_view.attrib["tools"] == "edit,refresh"
        assert a_view.text == "\n" + vectors["source"] + "\n[小梅](people[0]:object)\n"
        assert all("value" not in ref for ref in snapshot["refs"])
        people, = [ref for ref in snapshot["refs"] if ref["viewId"] == a["id"] and ref["refId"] == "people"]
        assert people["valueSchema"]["type"] == "array"
        bad = example.invoke(client, original, tool_name, "no-view", args={"text": "wrong"})
        assert bad["status"] == "rejected" and not bad["admitted"] and bad["issue"]["path"] == "$.view_id"

        # This layout action only changes the next presentation; the actual old Turn remains executable.
        assert example.apply_window_tool(client, original, "system-collapse_view", app_id=app["appId"], view_id=a["id"],
                                         invocation_id="fold-a", note=vectors["foldedNote"]) == {"status": "succeeded"}
        assert client.call("inspectRef", turnId=turn, address=a_address, mode="value")["value"] == vectors["source"]
        locator = {"appId": app["appId"], "instanceId": app["instanceId"],
                   "turnId": turn, "invocationId": example.invocation_id(client.desktop_id, turn, "held")}
        held = {"turnId": turn, "name": tool_name, "callId": "held",
                "args": {"view_id": a["id"], "args": {"text": vectors["literal"], "wait": True}}}
        deferred = client.send("invokeNative", **held, timeoutMs=300)
        timed_value(lambda: (folder / "edit-entered").exists())
        assert_duplicate(example.native_result(client.call("invokeNative", **held)))
        busy = example.invoke(client, original, tool_name, "busy", view_id=b["id"], args={"text": "never"})
        assert busy["status"] == "rejected" and not busy["admitted"] and busy["issue"]["code"] == "INVOCATION_BUSY"
        pending = example.native_result(deferred.result(timeout=5))
        assert pending["status"] == "pending" and pending["admitted"]
        (folder / "edit-release").touch()
        assert pending["turnId"] == turn and pending["invocationId"] == locator["invocationId"]
        timed_value(lambda: a_file.read_text() == vectors["literal"] and
                    len((folder / "writes.jsonl").read_text().splitlines()) == 1)
        assert b_file.read_text() == "Bravo"
        for text in (vectors["literal"], "changed retry"):
            assert_duplicate(example.invoke(client, original, tool_name, "held", view_id=a["id"], args={"text": text}))
        assert len((folder / "writes.jsonl").read_text().splitlines()) == 1

        projector = module / "project.mjs"
        copyfile(fixtures / "project-stdio-turn.mjs", projector)
        rejected(example, client, "TURN_ACTIVE_EXISTS", "beginTurn")
        assert client.current_turn == turn
        assert client.call("releaseTurn", turnId=turn) == {"cleanupIssues": []}
        with example.turn_scope(client, keep_active=True) as folded_turn:
            rejected(example, client, "TURN_PREPARING_EXISTS", "beginTurn")
            sample = example.observe_app(client, folded_turn, app)
            identity = {"appId": sample["appId"], "instanceId": sample["instanceId"]}
            layout = {**identity, "views": [{"viewInstanceId": a["viewInstanceId"], "kind": "collapsed", "note": vectors["foldedNote"]},
                                           {"viewInstanceId": b["viewInstanceId"], "kind": "hint"}]}
            plan = {"turnId": folded_turn, "apps": [layout], "catalog": catalog_choices(client, "files"),
                    "capabilities": ["collapseView", "expandView", "inspectRef", "closeView"]}
            presented = client.call("presentTurn", **plan)
            compact = client.call("presentTurn", **plan, compact=True)
            without_instruction = client.call("presentTurn", **plan, includeInstruction=False)
            assert presented["status"] == compact["status"] == without_instruction["status"] == "ready"
            assert presented["instruction"]
            assert "instruction" not in compact and "instruction" not in without_instruction
            assert without_instruction == {key: value for key, value in presented.items() if key != "instruction"}
            assert not compact["adoption"]["apps"][0]["views"] and not compact["views"]
            foreign = {**plan, "apps": [{**identity, "views": [{"viewInstanceId": "foreign", "kind": "body"}]}]}
            rejected(example, client, "TURN_SELECTION_INVALID", "presentTurn", **foreign)
            with TemporaryDirectory(prefix="aotui-stdio-direct-") as direct:
                copyfile(a_file, Path(direct) / a_file.name)
                copyfile(b_file, Path(direct) / b_file.name)
                projection = json.loads(subprocess.check_output(["node", projector], input=json.dumps({
                    "folder": direct, "plan": plan,
                }).encode(), timeout=10))
            assert projection["instanceId"] != app["instanceId"]
            assert comparable_presentation(projection["presentation"], projection["instanceId"]) == comparable_presentation(
                presented, app["instanceId"], folded_turn)
            assert presented["adoption"]["turnId"] == folded_turn
            assert presented["adoption"]["entrances"] == ["native"]
            assert presented["adoption"]["apps"] == [{**identity, "views": [{"viewId": "Index", "toolIds": []}],
                                                       "refs": [], "closeViewIds": [a["id"], b["id"]]}]
            a_presented = next(view["content"] for view in presented["views"] if view["viewId"] == a["id"])
            assert vectors["foldedNote"] in ElementTree.fromstring(a_presented).text and not "Available references" in a_presented
            assert all("toolId" not in tool for tool in presented["tools"])
            assert client.current_turn is None
            adopted = client.call("adoptTurn", turnId=folded_turn, presentation=presented["adoption"])
            assert adopted == {"status": "adopted", "turnId": folded_turn, "cleanupIssues": []}
        assert client.call("releaseTurn", turnId=turn) == {"cleanupIssues": []}
        assert client.current_turn == folded_turn
        assert client.call("inspectRef", turnId=folded_turn, address=a_address, mode="value")["issue"]["code"] == "REF_NOT_VISIBLE"
        folded_snapshot = {**sample, "adoption": presented["adoption"]}
        prepared_folded = folded_turn, folded_snapshot, [], presented["tools"]
        call = client.call

        def change_layout(method, **params):
            response = call(method, **params)
            if method == "invokeNative" and params.get("callId") == "expand-a-conflict":
                with client.layout_lock:
                    client.window_notes[app["instanceId"]][example.view_key(b)] = "changed during preview"
                    client.layout_revision += 1
            return response

        client.call = change_layout
        try:
            changed = example.apply_window_tool(client, prepared_folded, "system-expand_view", app_id=app["appId"],
                                                view_id=a["id"], invocation_id="expand-a-conflict")
            assert changed["issue"]["code"] == "VIEW_STATE_CHANGED"
        finally:
            client.call = call
        with client.layout_lock:
            notes = client.window_notes[app["instanceId"]]
            assert example.view_key(a) in notes and example.view_key(b) in notes
            del notes[example.view_key(b)]
            client.layout_revision += 1
        assert example.apply_window_tool(client, prepared_folded, "system-expand_view", app_id=app["appId"],
                                         view_id=a["id"], invocation_id="expand-a") == {"status": "succeeded"}
        assert app["instanceId"] not in client.window_notes
        assert client.call("inspectRef", turnId=folded_turn, address=a_address, mode="value")["issue"]["code"] == "REF_NOT_VISIBLE"
        assert client.call("releaseTurn", turnId=folded_turn) == {"cleanupIssues": []}
        try:
            example.prepare_turn(client, app, fits=lambda _plan: False)
        except RuntimeError as error:
            assert "exceeds the Host budget" in str(error)
        else:
            raise AssertionError("The next model request ignored its budget")
        assert client.current_turn is None
        full = example.prepare_turn(client, app)
        # Wave 2 AC-GD-2: fold both A and B (zero extra observe/preview), close A, then verify:
        # 1) failed observation preserves B's collapse preference;
        # 2) App minimization skips observe and preserves B's collapse preference;
        # 3) budget hints preserve B's collapse preference;
        # 4) complete successful observation prunes closed A while keeping B folded!
        assert example.apply_window_tool(client, full, "system-collapse_view", app_id=app["appId"],
                                         view_id=a["id"], invocation_id="fold-a-before-close", note="stale-a") == {"status": "succeeded"}
        assert example.apply_window_tool(client, full, "system-collapse_view", app_id=app["appId"],
                                         view_id=b["id"], invocation_id="fold-b-survive", note="keep-b") == {"status": "succeeded"}
        rejected_blank = example.apply_window_tool(client, full, "system-close_view", app_id=app["appId"],
                                                   view_id=a["id"], invocation_id="close-a-blank", retained_note="   ")
        assert rejected_blank["status"] == "rejected" and rejected_blank["issue"]["code"] == "INVALID_SYSTEM_INPUT"
        closed = example.completed(example.apply_window_tool(client, full, "system-close_view", app_id=app["appId"],
                                                              view_id=a["id"], invocation_id="close-a",
                                                              retained_note="Keep literal text from A.txt"))
        assert closed["result"]["data"]["closed"] == "A.txt" and closed["removal"] == "unconfirmed"
        assert_duplicate(example.apply_window_tool(client, full, "system-close_view", app_id=app["appId"], view_id=a["id"],
                                                  invocation_id="close-a", retained_note="Keep literal text from A.txt"))
        assert closed["turnId"] == full[0]
        assert client.call("inspectRef", turnId=full[0], address=a_address, mode="value")["value"] == vectors["literal"]
        revoked = example.invoke(client, full, tool_name, "stale", view_id=a["id"], args={"text": "forbidden"})
        assert revoked["status"] == "rejected" and revoked["admitted"] and revoked["issue"]["code"] == "VIEW_INSTANCE_REVOKED"

        # A business write can finish while its next projection is explicitly unavailable.
        (folder / "projection-fault").touch()
        written = example.completed(example.invoke(client, full, tool_name, "projection-fails", view_id=b["id"], args={"text": "written once"}))
        assert b_file.read_text() == "written once" and written["result"]["data"]["projectionIssue"]
        failure = client.call("preview", app=app["app"])
        assert failure["status"] == "rejected"
        assert failure["issue"]["code"] == written["result"]["data"]["projectionIssue"]
        assert_duplicate(example.invoke(client, full, tool_name, "projection-fails", view_id=b["id"], args={"text": "written once"}))
        (folder / "projection-fault").unlink()
        example.completed(example.invoke(client, full, f"{app['appId']}-File-refresh", "refresh", view_id=b["id"], args={}))
        assert client.call("releaseTurn", turnId=full[0]) == {"cleanupIssues": []}
        # Complete successful observation prunes closed A while preserving still-open B's collapse preference.
        repaired = example.prepare_turn(client, app)
        assert example.view_key(a) not in client.window_notes.get(app["instanceId"], {})
        assert client.window_notes.get(app["instanceId"], {}).get(example.view_key(b)) == "keep-b"
        assert any("keep-b" in message["content"] for message in repaired[2])
        # Minimizing App skips observe and preserves nested view collapse preferences.
        assert example.apply_window_tool(client, repaired, "system-collapse_app", app_id=app["appId"],
                                         invocation_id="fold-app", note="app-min") == {"status": "succeeded"}
        assert client.call("releaseTurn", turnId=repaired[0]) == {"cleanupIssues": []}
        minimized = example.prepare_turn(client, app)
        assert client.window_notes[app["instanceId"]].get(example.view_key(b)) == "keep-b"
        assert any("app-min" in message["content"] for message in minimized[2])
        assert example.apply_window_tool(client, minimized, "system-expand_app", app_id=app["appId"],
                                         invocation_id="expand-app") == {"status": "succeeded"}
        assert client.call("releaseTurn", turnId=minimized[0]) == {"cleanupIssues": []}
        # Budget hints preserve surviving collapse preferences; expanding B removes the now-empty instance dict.
        after_app = example.prepare_turn(client, app, budget_hints=(b["id"],))
        assert any("keep-b" in message["content"] for message in after_app[2])
        assert example.apply_window_tool(client, after_app, "system-expand_view", app_id=app["appId"],
                                         view_id=b["id"], invocation_id="expand-b") == {"status": "succeeded"}
        assert app["instanceId"] not in client.window_notes
        assert client.call("releaseTurn", turnId=after_app[0]) == {"cleanupIssues": []}
        shown_b = example.prepare_turn(client, app)
        assert any("written once" in message["content"] for message in shown_b[2])
        # Failed observation during prepare_turn must NOT prune surviving view collapse preferences.
        assert example.apply_window_tool(client, shown_b, "system-collapse_view", app_id=app["appId"],
                                         view_id=b["id"], invocation_id="fold-b-fault", note="keep-on-fault") == {"status": "succeeded"}
        (folder / "projection-fault").touch()
        example.invoke(client, shown_b, f"{app['appId']}-File-refresh", "fault-again", view_id=b["id"], args={})
        assert client.call("preview", app=app["app"])["status"] == "rejected"
        assert client.call("releaseTurn", turnId=shown_b[0]) == {"cleanupIssues": []}
        try:
            example.prepare_turn(client, app)
        except RuntimeError:
            pass
        else:
            raise AssertionError("Expected degraded observation to fail prepare_turn")
        assert client.window_notes.get(app["instanceId"], {}).get(example.view_key(b)) == "keep-on-fault"
        (folder / "projection-fault").unlink()
        assert len((folder / "writes.jsonl").read_text().splitlines()) == 2
        (folder / "close-hold").touch()
        waiting = client.call("shutdown", timeoutMs=0)
        assert waiting["status"] == "deadline" and not waiting["report"]["resourcesReleased"]
        timed_value(lambda: (folder / "close-entered").exists())
        (folder / "close-release").touch()
        final = released(client.call("shutdown"))
        assert final["ok"] and (folder / "close-finished").exists()
        return {"alias": tool_name, "writes": 2, "closeReport": final, "frozenValue": vectors["literal"]}


def verify_chosen_routes(example, executable, consumer, fixtures):
    installed, module = fixture_app(consumer, fixtures / "stdio-fixture")
    with installed, TemporaryDirectory(prefix="aotui-stdio-route-choice-") as scratch, \
            example.RuntimeClient(executable, required=["standard-presentation"]) as client:
        folders = {name: Path(scratch) / name for name in ("alpha", "beta")}
        for name, folder in folders.items():
            folder.mkdir()
            (folder / "A.txt").write_text(name + ":A")
            (folder / "B.txt").write_text(name + ":B")
            example.register_module(client, name, module, config={"folder": str(folder)})

        def present(turn, apps, *entries, **options):
            result = client.call("presentTurn", turnId=turn, apps=apps, capabilities=[],
                                 catalog=catalog_choices(client, *entries), **options)
            assert result["status"] == "ready", result
            return result

        def activate(plan):
            turn = plan["adoption"]["turnId"]
            result = client.call("adoptTurn", turnId=turn, presentation=plan["adoption"])
            assert result == {"status": "adopted", "turnId": turn, "cleanupIssues": []}, result

        def invoke(plan, name, call_id, **args):
            return example.native_result(client.call("invokeNative", turnId=plan["adoption"]["turnId"], name=name,
                                                    callId=call_id, args=args))

        def ref_for(snapshot, page):
            return f"{snapshot['appId']}.{page['id']}.content"

        with example.turn_scope(client) as turn:
            assert client.call("observe", turnId=turn, apps=[]) == {"status": "observed", "apps": []}
            candidate_a = present(turn, [], "alpha")
            candidate_b = present(turn, [], "beta")
            assert candidate_a["tools"] == candidate_b["tools"] and candidate_a["adoption"]["apps"] == candidate_b["adoption"]["apps"]
            activate(candidate_a)
            assert invoke(candidate_a, "system-open_app", "open", installation_id="beta")["issue"]["code"] == "INVALID_APP_TARGET"
            alpha = invoke(candidate_a, "system-open_app", "open", installation_id="alpha")
            assert invoke(candidate_a, "system-open_app", "open", installation_id="alpha") == alpha
        beta = client.call("openApp", installationId="beta")

        with example.turn_scope(client) as turn:
            observed = client.call("observe", turnId=turn, apps=[alpha["app"], beta["app"]])
            assert all(app["status"] == "observed" for app in observed["apps"])
            left, right = [app["observation"] for app in observed["apps"]]
            [left_a, left_b], [right_a, right_b] = [[next(view for view in snapshot["views"] if view["name"] == file)
                                                    for file in ("A.txt", "B.txt")] for snapshot in (left, right)]
            app_choice = lambda app, **grants: {"appId": app["appId"], "instanceId": app["instanceId"], "views": [], **grants}
            grant = lambda view: {"viewId": view["id"], "toolIds": view["toolIds"]}
            left_name = f"{left['appId']}-File-edit"
            right_name = f"{right['appId']}-File-edit"
            invalid = [app_choice(left, viewGrants=[grant(left_a)], unexpected=True),
                       app_choice(right, viewGrants=[grant(right_b)])]
            error = rejected(example, client, "TURN_SELECTION_INVALID", "presentTurn", turnId=turn, apps=invalid,
                             capabilities=[], catalog=catalog_choices(client, "alpha", "beta"), entrances=["native", "ptc"])
            assert error["path"] == "$.apps[0].unexpected"
            assert client.current_turn is None
            allowed = present(turn, [app_choice(left, viewGrants=[grant(left_a)]),
                                     app_choice(right, viewGrants=[grant(right_b)])],
                              "alpha", "beta", entrances=["native", "ptc"])
            assert allowed["adoption"]["entrances"] == ["native", "ptc"]
            ptc_names = [tool["name"] for tool in allowed["ptcTools"]]
            native_names = [tool["name"] for tool in allowed["tools"] if "toolId" in tool]
            assert ptc_names == native_names and left_name in ptc_names and right_name in ptc_names
            for tool in allowed["ptcTools"]:
                matching = next(item for item in allowed["tools"] if item["name"] == tool["name"])
                assert matching["description"] == tool["description"] and "Receiving view_id" not in tool["description"]
            choice = allowed["adoption"]["apps"][0]
            forged = {
                **allowed["adoption"],
                "apps": [{**choice, "views": [{**view, "unexpected": True} for view in choice["views"]]},
                         *allowed["adoption"]["apps"][1:]],
            }
            assert client.call("adoptTurn", turnId=turn, presentation=forged)["issue"]["code"] == "TURN_SELECTION_INVALID"
            assert client.current_turn is None
            assert invoke(candidate_a, "system-open_app", "open", installation_id="alpha")["issue"]["code"] == "TURN_NOT_ACTIVE"
            wrong_turn = client.call("adoptTurn", turnId=turn, presentation=candidate_a["adoption"])
            assert wrong_turn["status"] == "rejected" and client.current_turn is None
            activate(allowed)
            # Unauthorized pages (left_b, right_a) are rejected by BOTH Native and PTC, leaving disk untouched.
            assert invoke(allowed, left_name, "wrong-native-left", view_id=left_b["id"], args={"text": "bad"})["issue"]["code"] == "TOOL_UNAVAILABLE"
            assert invoke(allowed, right_name, "wrong-native-right", view_id=right_a["id"], args={"text": "bad"})["issue"]["code"] == "TOOL_UNAVAILABLE"
            left_binding = next(tool for tool in allowed["ptcTools"] if tool["name"] == left_name)
            right_binding = next(tool for tool in allowed["ptcTools"] if tool["name"] == right_name)
            denied_ptc = client.call("invoke", turnId=turn, kind="tool", appId=left_binding["appId"], toolId=left_binding["toolId"],
                                     invocationId=example.invocation_id(client.desktop_id, turn, "wrong-ptc-left", 1),
                                     viewId=left_b["id"], args={"text": "bad"})
            assert denied_ptc["status"] == "rejected" and not denied_ptc["admitted"]
            assert (folders["alpha"] / "B.txt").read_text() == "alpha:B" and (folders["beta"] / "A.txt").read_text() == "beta:A"
            old_input = client.call("invoke", turnId=turn, kind="tool", toolId=left_a["toolIds"][0],
                                    appId=left["appId"], viewId=left_a["id"], invocationId="old", input={"text": "bad"})
            assert old_input["issue"]["code"] == "INVOCATION_INVALID"
            call_id = "call_0 é🙂"
            native = example.completed(invoke(allowed, left_name, call_id, view_id=left_a["id"], args={"text": ref_for(right, right_a)}, refSlots=["text"]))
            assert native["invocationId"] == example.invocation_id(client.desktop_id, turn, call_id)
            assert_duplicate(invoke(allowed, left_name, call_id, view_id=left_a["id"],
                                    args={"text": ref_for(right, right_a)}, refSlots=["text"]))
            assert (folders["alpha"] / "A.txt").read_text() == "beta:A"

            # Both Native and PTC work on authorized right_b under the same shared grant.
            projected = next(app for app in allowed["adoption"]["apps"] if app["appId"] == right["appId"])
            receiver = next(view for view in projected["views"] if right_binding["toolId"] in view["toolIds"])
            assert receiver["viewId"] == right_b["id"]
            example.completed(invoke(allowed, right_name, "native-right-b", view_id=right_b["id"], args={"text": "native:B"}))
            assert (folders["beta"] / "B.txt").read_text() == "native:B"
            child = example.invocation_id(client.desktop_id, turn, call_id, 1)
            example.completed(client.call("invoke", turnId=turn, kind="tool", appId=right_binding["appId"], toolId=right_binding["toolId"],
                                          invocationId=child, viewId=receiver["viewId"], args={"text": "$ref.literal"}))

        with example.turn_scope(client) as next_turn:
            fresh = example.observe_app(client, next_turn, alpha)
            second = present(next_turn, [app_choice(fresh)], "alpha")
            activate(second)
            next_receipt = example.completed(invoke(second, left_name, call_id, view_id=left_a["id"], args={"text": "$$ref.kept"}))
            assert native["turnId"] == turn and next_receipt["turnId"] == next_turn and next_turn != turn
            assert next_receipt["invocationId"] != native["invocationId"]
            assert next_receipt["invocationId"] == example.invocation_id(client.desktop_id, next_turn, call_id)
            assert native["invocationId"] == example.invocation_id(client.desktop_id, turn, call_id)
            assert (folders["alpha"] / "A.txt").read_text() == "$$ref.kept" and (folders["beta"] / "B.txt").read_text() == "$ref.literal"
            assert [len((folder / "writes.jsonl").read_text().splitlines()) for folder in folders.values()] == [2, 2]
        # Pure low-level Python Host chain (no presentTurn / invokeNative) + LT-06 inspectRef active vs expired parity.
        with example.turn_scope(client) as low_level:
            low_obs = client.call("observe", turnId=low_level, apps=[alpha["app"], beta["app"]])
            assert all(item["status"] == "observed" for item in low_obs["apps"])
            low_left, low_right = [item["observation"] for item in low_obs["apps"]]
            low_left_a = next(view for view in low_left["views"] if view["name"] == "A.txt")
            low_right_a = next(view for view in low_right["views"] if view["name"] == "A.txt")
            low_selection = {"turnId": low_level, "apps": [
                {"appId": low_left["appId"], "instanceId": low_left["instanceId"],
                 "views": [{"viewId": low_left_a["id"], "toolIds": low_left_a["toolIds"]}],
                 "refs": [], "closeViewIds": []},
                {"appId": low_right["appId"], "instanceId": low_right["instanceId"],
                 "views": [{"viewId": low_right_a["id"], "toolIds": []}],
                 "refs": [{"viewId": low_right_a["id"], "refId": "content"}], "closeViewIds": []},
            ]}
            bare = client.call("adoptTurn", turnId=low_level, selection={"apps": low_selection["apps"]})
            assert bare["status"] == "rejected" and bare["issue"]["code"] == "TURN_SELECTION_INVALID" and bare["issue"].get("path") == "$.selection.turnId", bare
            foreign = client.call("adoptTurn", turnId=low_level, selection={"turnId": "foreign-turn", "apps": low_selection["apps"]})
            assert foreign["status"] == "rejected" and foreign["issue"]["code"] == "TURN_SELECTION_INVALID" and foreign["issue"].get("path") == "$.selection.turnId", foreign
            assert client.call("adoptTurn", turnId=low_level, selection=low_selection)["status"] == "adopted"
            unused = client.call("invokeNative", turnId=low_level, name="system-open_app", callId="low", args={"installation_id": "alpha"})
            assert unused["issue"]["code"] == "TOOL_UNAVAILABLE"
            # LT-06: active Turn bad address -> REF_INSPECTION_INVALID; cross-App low-level refSlots invoke + receipt.
            assert client.call("inspectRef", turnId=low_level, address="not-valid", mode="value")["issue"]["code"] == "REF_INSPECTION_INVALID"
            low_receipt = example.completed(client.call(
                "invoke", turnId=low_level, kind="tool", appId=low_left["appId"], toolId=low_left_a["toolIds"][0],
                viewId=low_left_a["id"], invocationId="low-cross-app",
                args={"text": ref_for(low_right, low_right_a)}, refSlots=["text"],
            ))
            assert low_receipt["turnId"] == low_level and low_receipt["invocationId"] == "low-cross-app"
            assert (folders["alpha"] / "A.txt").read_text() == "beta:A"
        assert client.call("inspectRef", turnId=low_level, address="not-valid", mode="value")["issue"]["code"] == "TURN_NOT_ACTIVE"
        assert released(client.call("shutdown"))["ok"]
    return {"apps": len(folders), "writes": [3, 2], "recoveredSharedCallIdAcrossTurns": True, "lowLevelCrossApp": True}


def verify_numeric(example, executable, consumer, fixtures):
    installed, module = fixture_app(consumer, fixtures / "stdio-number-ref.mjs")
    outcomes = []
    with installed, example.RuntimeClient(executable, required=["standard-presentation"]) as client:
        for compatible in (True, False):
            key = "numeric" if compatible else "text"
            example.register_module(client, key, module, config={"compatible": compatible})
            app = client.call("openApp", installationId=key)
            prepared = example.prepare_turn(client, app)
            name = f"{app['appId']}-page-echo"
            schema, = [tool["schema"] for tool in prepared[3] if tool["name"] == name]
            param = schema["properties"]["args"]["properties"]["value"]
            assert [choice["type"] for choice in param["anyOf"]] == ["integer", "string"]
            assert param["anyOf"][-1] == {"type": "string"}
            addr = f"{app['appId']}.page.label"
            result = example.invoke(client, prepared, name, key, args={"value": addr}, refSlots=["value"])
            if not compatible:
                assert result["status"] == "rejected" and not result["admitted"]
                result = example.invoke(client, prepared, name, "literal", args={"value": 7})
            data = example.completed(result)["result"]["data"]
            assert type(data["value"]) is int and data["value"] == 7 and data["frozen"] and data["threadId"] > 0
            outcomes.append(data)
            assert client.call("releaseTurn", turnId=prepared[0]) == {"cleanupIssues": []}
            released(client.call("closeApp", appId=app["appId"], instanceId=app["instanceId"]))
        released(client.call("shutdown"))
    return outcomes


def verify_command(example, executable, examples):
    program = examples / "python-files.py"
    vectors = json.loads((examples / "app-protocol-v9-vectors.json").read_text(encoding="utf-8"))
    command = [sys.executable, "-B", "-u", str(program)]
    with example.RuntimeClient(executable) as client:
        rejected(example, client, "PROTOCOL_UNSUPPORTED", "registerApp", installationId="never", name="python_files", command=command)
        assert client.call("listApps") == []
    with TemporaryDirectory(prefix="aotui-stdio-command-") as scratch, \
            example.RuntimeClient(executable, required=["command-apps", "standard-presentation"]) as client:
        folder = Path(scratch)
        for name, text in (("A.txt", "Alpha"), ("B.txt", "Bravo")):
            (folder / name).write_text(text)
        for key, expression, code, path in (("incompatible-major", f'major={vectors["incompatibleMajor"]}', "PROTOCOL_UNSUPPORTED", "$.major"),
                                             ("missing-capability", "requires=('fixture-extra',)", "CAPABILITY_REQUIRED", "$.requires")):
            wrapper = folder / (key + ".py")
            wrapper.write_text('import runpy, sys\nrunpy.run_path(sys.argv[1])["run"](' + expression + ')\n')
            client.call("registerApp", installationId=key, name="python_files", config={"folder": scratch},
                        command=[sys.executable, "-B", str(wrapper), str(program)])
            assert rejected(example, client, code, "openApp", installationId=key)["path"] == path
        schema_cases = [
            ("title", {"title": "Unsupported annotation"}, ".title", "PARAMETER_DECLARATION_UNSUPPORTED"),
            ("maximum", {"properties": {"name": {"type": "number", "minimum": 2, "maximum": 1}}},
             ".properties.name.maximum", "PARAMETER_DECLARATION_INVALID"),
            ("pattern", {"properties": {"name": {"type": "string", "pattern": "a"}}},
             ".properties.name.pattern", "PARAMETER_DECLARATION_UNSUPPORTED"),
            ("capacity", {"description": "x" * (70 * 1024)}, "", "TOOL_SCHEMA_CAPACITY"),
            ("outer", {"additionalProperties": None}, ".additionalProperties", "SNAPSHOT_INVALID"),
        ]
        schema_probe = folder / "schema-probe.py"
        schema_probe.write_text(
            'import json, os, runpy, sys\n'
            'from pathlib import Path\n'
            'run = runpy.run_path(sys.argv[1])["run"]\n'
            'run.__globals__["VIEW_TYPES"][0]["tools"][0]["inputSchema"].update(json.loads(sys.argv[2]))\n'
            'Path(sys.argv[3]).write_text(str(os.getpid()))\n'
            'run()\n')
        schema_failures = {}
        for name, field, leaf, code in schema_cases:
            pid_file = folder / (name + ".pid")
            client.call("registerApp", installationId=name, name="python_files", config={"folder": scratch},
                        command=[sys.executable, "-B", str(schema_probe), str(program), json.dumps(field), str(pid_file)])
            issue = rejected(example, client, "INSTALL_FAILED", "openApp", installationId=name)
            startup = issue["startup"]
            assert startup["phase"] == "OPEN" and startup["code"] == code, issue
            prefix = "$.viewTypes[0].tools[0].inputSchema"
            if name == "capacity":
                assert startup["path"].startswith(prefix), startup
            else:
                assert startup["path"] == prefix + leaf, startup
            assert issue["closeReport"]["resourcesReleased"], issue
            try:
                os.kill(int(pid_file.read_text()), 0)
            except ProcessLookupError:
                pass
            else:
                raise AssertionError(f"The rejected {name} producer still exists")
            schema_failures[name] = startup
        assert all(row["status"] == "registered" for row in client.call("listApps"))
        rejected(example, client, "INVALID_REQUEST", "registerApp", installationId="mixed", name="python_files",
                 command=command, modulePath=str(folder / "app.mjs"))
        wrapper = folder / "arguments.py"
        wrapper.write_text('import runpy, sys\nassert sys.argv[2:] == ["", "literal & text"]\nrunpy.run_path(sys.argv[1])["run"]()\n')
        client.call("registerApp", installationId="files", name="python_files", config={"folder": scratch},
                    command=[sys.executable, "-B", str(wrapper), str(program), "", "literal & text"])
        app = client.call("openApp", installationId="files")
        base = example.prepare_turn(client, app)
        open_name = f"{app['appId']}-directory-open_file"
        example.completed(example.invoke(client, base, open_name, "a", args={"name": "A.txt"}))
        example.completed(example.invoke(client, base, open_name, "b", args={"name": "B.txt"}))
        assert client.call("releaseTurn", turnId=base[0]) == {"cleanupIssues": []}
        plan = example.prepare_turn(client, app)
        a, b = [next(view for view in plan[1]["views"] if view["name"] == name) for name in ("A.txt", "B.txt")]
        address = f"{app['appId']}.{a['id']}.content"
        example.completed(example.apply_window_tool(client, plan, "system-close_view", app_id=app["appId"],
                                                    view_id=a["id"], invocation_id="close-a",
                                                    retained_note="A.txt content is Alpha"))
        assert client.call("inspectRef", turnId=plan[0], address=address, mode="value")["value"] == "Alpha"
        receipt = example.completed(example.invoke(client, plan, f"{app['appId']}-file-edit", "copy", view_id=b["id"], args={"text": address}, refSlots=["text"]))
        assert (folder / "A.txt").read_text() == (folder / "B.txt").read_text() == "Alpha"
        assert receipt["turnId"] == plan[0] and receipt["invocationId"] == example.invocation_id(client.desktop_id, plan[0], "copy")
        close = released(client.call("closeApp", appId=app["appId"], instanceId=app["instanceId"]))
        assert client.call("inspectRef", turnId=plan[0], address=address, mode="value")["value"] == "Alpha"
        return {"receipt": receipt, "closeReport": close, "schemaFailures": schema_failures,
                "shutdown": released(client.call("shutdown"))}


def verify_turn_race(example, executable, fixtures):
    gate = fixtures.parents[1] / "runtime" / "src" / "e2e-test" / "fixtures" / "neutral-raw.py"
    command = [sys.executable, "-B", "-u", str(gate)]
    with TemporaryDirectory(prefix="aotui-stdio-race-") as scratch:
        folder = Path(scratch)
        with example.RuntimeClient(executable, required=["command-apps"]) as client:
            client.call("registerApp", installationId="slow", name="slow", command=[*command, "late-sample"], config={"folder": scratch})
            client.call("registerApp", installationId="fast", name="fast", command=[*command, "private-malformed"])
            slow = client.call("openApp", installationId="slow")
            fast = client.call("openApp", installationId="fast")
            old_turn = client.call("beginTurn")["turnId"]
            waiting = client.send("observe", turnId=old_turn, apps=[slow["app"]])
            try:
                timed_value(lambda: (folder / "sample-held").exists())
                assert not waiting.done()
                immature = client.call("adoptTurn", turnId=old_turn, selection={"turnId": old_turn, "apps": []})
                assert immature["status"] == "rejected" and immature["issue"]["code"] == "TURN_OBSERVE_INCOMPLETE"
                assert client.call("releaseTurn", turnId=old_turn) == {"cleanupIssues": []}
                with example.turn_scope(client) as new_turn:
                    assert new_turn != old_turn
                    assert not (folder / "sample-returned").exists()
                    snapshot = example.observe_app(client, new_turn, fast)
                    assert snapshot["instanceId"] == fast["instanceId"]
                    assert client.call("releaseTurn", turnId=old_turn) == {"cleanupIssues": []}
                    choice = selected(snapshot, views=[view["id"] for view in snapshot["views"]], refs=[
                        {"viewId": ref["viewId"], "refId": ref["refId"]} for ref in snapshot["refs"]
                    ])
                    assert client.call("adoptTurn", turnId=new_turn, selection={"turnId": new_turn, "apps": [choice]}) == {
                        "status": "adopted", "turnId": new_turn, "cleanupIssues": [],
                    }
                    address = f"{fast['appId']}.work.text"
                    frozen = {"status": "ready", "value": "pre-fault-ref"}
                    assert client.call("inspectRef", turnId=new_turn, address=address, mode="value") == frozen
                    assert not (folder / "sample-returned").exists()
                    (folder / "release-sample").touch()
                    reply = waiting.result(timeout=5)
                    assert reply["status"] == "rejected" and reply["issue"]["code"] == "TURN_NOT_ACTIVE", reply
                    timed_value(lambda: (folder / "sample-returned").exists())
                    assert client.current_turn == new_turn
                    assert client.call("inspectRef", turnId=new_turn, address=address, mode="value") == frozen
                    retired = client.call("inspectRef", turnId=old_turn, address=address, mode="value")
                    assert retired["status"] == "rejected" and retired["issue"]["code"] == "TURN_NOT_ACTIVE"
                assert client.current_turn is None
            finally:
                (folder / "release-sample").touch()
            pid = int((folder / "command-pid").read_text(encoding="utf-8"))
            report = released(client.call("shutdown"))
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return {"lateIssue": reply["issue"]["code"], "newTurnPreparedBeforeReply": True,
                    "frozenRef": frozen["value"], "commandExited": True, "shutdown": report}
        raise AssertionError(f"Command App still exists after shutdown (PID {pid})")


def verify_abandoned_reply_isolation(example, executable, fixtures):
    peer = fixtures.parents[1] / "runtime" / "src" / "e2e-test" / "fixtures" / "neutral-raw.py"
    outcomes = {}
    for mode, late_code in (("abandoned-observe-done", "TURN_NOT_ACTIVE"),
                            ("abandoned-observe-failed", "TURN_NOT_ACTIVE")):
        with TemporaryDirectory(prefix="aotui-stdio-same-app-") as scratch, \
                example.RuntimeClient(executable, required=["command-apps"]) as client:
            client.call("registerApp", installationId="files", name="files", config={"folder": scratch},
                        command=[sys.executable, "-B", "-u", str(peer), mode])
            app = client.call("openApp", installationId="files")
            old = client.call("beginTurn")["turnId"]
            pending = client.send("observe", turnId=old, apps=[app["app"]])
            timed_value(lambda: (Path(scratch) / "sample-held").exists())
            assert not pending.done()
            assert client.call("releaseTurn", turnId=old) == {"cleanupIssues": []}
            with example.turn_scope(client) as turn:
                current = client.call("observe", turnId=turn, apps=[app["app"]])
                late = pending.result(timeout=5)
                assert late["status"] == "rejected" and late["issue"]["code"] == late_code, late
                [outcome] = current["apps"]
                assert outcome["status"] == "observed", outcome
                observation = outcome["observation"]
                assert [view["body"] for view in observation["views"] if view["id"] == "work"] == ["current original"]
                assert "issue" not in client.call("listApps")[0], client.call("listApps")
                assert client.call("adoptTurn", turnId=turn, selection={"turnId": turn, "apps": [selected(observation, views=["work"])]}) == {
                    "status": "adopted", "turnId": turn, "cleanupIssues": [],
                }
            outcomes[mode] = {"lateIssue": late["issue"]["code"], "body": "current original",
                              "shutdown": released(client.call("shutdown"))}
    return outcomes


def verify_timeout_recovery(example, executable):
    with TemporaryDirectory(prefix="aotui-stdio-timeout-") as scratch:
        folder = Path(scratch)
        hold_gate = folder / "hold-begin-turn"
        release_gate = folder / "release-begin-turn"
        drop_gate = folder / "drop-requests"
        proxy = folder / "stdio-proxy.py"
        proxy.write_text(f"""#!{sys.executable}
import json, subprocess, sys, threading, time
from pathlib import Path

child = subprocess.Popen([{str(executable)!r}], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")
hold_gate = Path({str(hold_gate)!r})
release_gate = Path({str(release_gate)!r})
drop_gate = Path({str(drop_gate)!r})
held_ids = set()
held_once = False
lock = threading.Lock()

def pump_in():
    global held_once
    for line in sys.stdin:
        if drop_gate.exists():
            continue
        msg = json.loads(line)
        if not held_once and msg.get("method") == "beginTurn" and hold_gate.exists():
            held_once = True
            with lock:
                held_ids.add(msg["id"])
        child.stdin.write(line)
        child.stdin.flush()
    child.stdin.close()

def pump_out():
    held_lines = []
    out_lock = threading.Lock()
    def flush_held():
        while not release_gate.exists():
            time.sleep(0.005)
        with out_lock:
            for item in held_lines:
                sys.stdout.write(item)
            held_lines.clear()
            sys.stdout.flush()
    flusher = None
    for line in child.stdout:
        msg = json.loads(line)
        with lock:
            should_hold = msg.get("id") in held_ids
            if should_hold:
                held_ids.discard(msg["id"])
        if should_hold:
            with out_lock:
                held_lines.append(line)
            if flusher is None:
                flusher = threading.Thread(target=flush_held, daemon=True)
                flusher.start()
            continue
        with out_lock:
            sys.stdout.write(line)
            sys.stdout.flush()
    if flusher is not None:
        flusher.join(timeout=5)

t_in = threading.Thread(target=pump_in, daemon=True)
t_out = threading.Thread(target=pump_out, daemon=True)
t_in.start()
t_out.start()
t_in.join()
t_out.join()
sys.exit(child.wait(timeout=10))
""", encoding="utf-8")
        os.chmod(proxy, 0o755)
        with example.RuntimeClient(str(proxy)) as client:
            hold_gate.touch()
            timed_out_id = None
            try:
                client.call("beginTurn", timeout=0.05)
            except TimeoutError as error:
                timed_out_id = getattr(error, "request_id", None)
            else:
                raise AssertionError("Expected beginTurn to time out while reply was withheld")
            assert isinstance(timed_out_id, int), timed_out_id
            # Concurrent desktop call settles normally while the timed-out beginTurn reply is still held.
            assert client.call("desktop", timeout=5)["id"] == client.desktop_id
            # Runtime really created the Preparing Turn for the timed-out request.
            rejected(example, client, "TURN_PREPARING_EXISTS", "beginTurn")
            # Release the late reply and recover the original turnId via next_uncorrelated().
            release_gate.touch()
            late = client.next_uncorrelated(timeout=5)
            assert late["id"] == timed_out_id and isinstance(late["result"]["turnId"], str), late
            recovered_turn = late["result"]["turnId"]
            assert client.call("releaseTurn", turnId=recovered_turn, timeout=5) == {"cleanupIssues": []}
            # After releasing the recovered turn, opening a new Preparing Turn succeeds on the same connection.
            hold_gate.unlink()
            next_turn = client.call("beginTurn", timeout=5)["turnId"]
            assert isinstance(next_turn, str) and next_turn != recovered_turn
            assert client.call("releaseTurn", turnId=next_turn, timeout=5) == {"cleanupIssues": []}
            # Unanswered timed-out calls must not retain abandoned request IDs.
            drop_gate.touch()
            dropped_ids = []
            for _ in range(32):
                try:
                    client.call("desktop", timeout=0.005)
                except TimeoutError as error:
                    dropped_ids.append(error.request_id)
                else:
                    raise AssertionError("Expected silently dropped request to time out")
            drop_gate.unlink()
            assert len(dropped_ids) == 32 and len(set(dropped_ids)) == 32
            assert len(client._pending) == 0 and not hasattr(client, "_abandoned")
            assert client.call("desktop", timeout=5)["id"] == client.desktop_id
            report = released(client.call("shutdown", timeout=5))
        return {
            "timedOutRequestId": timed_out_id,
            "recoveredAndReleased": True,
            "reopenedTurn": True,
            "droppedTimeouts": len(dropped_ids),
            "pendingAfterDrops": 0,
            "shutdown": report,
        }


def compare(python, product):
    def views(messages):
        required = {"view_id", "view_type", "view_name", "app_id", "app_name"}
        out = []
        for message in messages:
            content = message["content"]
            if message["role"] != "user" or not isinstance(content, str):
                continue
            if content.startswith("<view "):
                blocks = [content]
            elif content.startswith("<aotui_projection>\n"):
                assert content.endswith("\n</aotui_projection>")
                # Standard presentation escapes the View body. Keep each original block for byte comparison.
                blocks = re.findall(r"^<view [^\n]*>\n.*?^</view>$", content, re.MULTILINE | re.DOTALL)
            else:
                continue
            for block in blocks:
                view = ElementTree.fromstring(block)
                assert set(view.attrib) in (required, required | {"tools"})
                out.append((view.attrib["view_id"], block))
        return out

    captured, = [event for event in product["requests"] if event["label"] == "edit-b"]
    request = json.loads(captured["raw"])
    assert request == captured["body"]
    snapshot = views(python["messages"])
    assert len(snapshot) == len({id for id, _ in snapshot}) == 3
    assert views(request["messages"]) == snapshot
    business = [(tool["name"], tool["description"], tool["schema"]) for tool in python["tools"] if "toolId" in tool]
    product_business = [(entry["name"], entry["description"], entry["parameters"]) for entry in
                        (tool["function"] for tool in request["tools"]) if entry["name"].startswith("turn_files-")]
    assert product_business == business
    assert python["files"] == product["files"] == {"a.txt": "Alpha", "b.txt": "Bravo updated"}
    # Compare the actual direct Core result with the ToolResult delivered to the
    # Driver. Their invocation identities and result envelopes are different;
    # neither side requires a historical receipt lookup.
    direct = python["receipt"]
    assert direct["status"] == "completed" and direct["admitted"] is True, direct
    business_result = direct["result"]
    assert business_result["success"] is True, business_result
    delivered = product["toolResults"]["edit-b"]
    assert delivered["toolCallId"] == "edit-b" and delivered["toolName"] == "turn_files-File-edit", delivered
    assert delivered["outcomeStatus"] == "succeeded" and "error" not in delivered, delivered
    data = business_result.get("data")
    assert delivered["result"] == ({"success": True} if data is None else data), delivered
    assert product["writes"] == [{"name": "b.txt", "text": "Bravo updated"}]
    assert product["shutdown"]["ok"] and product["shutdown"]["resourcesReleased"]
    assert python["closeReport"]["ok"] and python["closeReport"]["resourcesReleased"]
    return {"views": [id for id, _ in snapshot], "businessTools": [name for name, _, _ in business], "files": python["files"]}


def verify_assemblies(example, executable, consumer, fixtures):
    with TemporaryDirectory(prefix="aotui-stdio-assemblies-", dir=consumer) as working:
        folder = Path(working)
        module = folder / "app.mjs"
        copyfile(fixtures / "stdio-fixture" / "app.mjs", module)
        (folder / "A.txt").write_text("Alpha")
        (folder / "B.txt").write_text("Bravo")
        pure = folder / "pure.mjs"
        pure.write_text("""#!/usr/bin/env node
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.includes('/@aotui/runtime/dist/adapters/')) throw Error(result.url);
    return result;
} });
const { createRuntime } = await import('@aotui/runtime');
const { runStdio } = await import('@aotui/runtime/stdio');
const report = await runStdio({ runtime: createRuntime(), input: process.stdin, output: process.stdout });
process.stdin.pause();
if (!report.ok) process.exitCode = 1;
""")
        pure.chmod(0o755)
        try:
            example.RuntimeClient(pure, required=["standard-presentation"], default_timeout=8)
        except example.ProtocolError as error:
            assert error.code == "PROTOCOL_UNSUPPORTED"
        else:
            raise AssertionError("The pure bridge accepted a required presentation adapter")
        semantic_receipts = {}
        for bridge, optional, label in ((pure, ["standard-presentation"], "purePythonReceipt"),
                                        (executable, [], "unnegotiatedPythonReceipt")):
            with example.RuntimeClient(bridge, optional=optional, default_timeout=8) as client:
                assert not client.capabilities
                client.call("registerApp", installationId="files", name="stdio_files", modulePath=str(module), config={"folder": working})
                app = client.call("openApp", installationId="files")
                with example.turn_scope(client) as turn:
                    snapshot = example.observe_app(client, turn, app)
                    a, b = [next(view for view in snapshot["views"] if view["name"] == name) for name in ("A.txt", "B.txt")]
                    for method, extra in (("presentTurn", {}), ("adoptTurn", {"presentation": {}}), ("invokeNative", {})):
                        rejected(example, client, "PROTOCOL_UNSUPPORTED", method, turnId=turn, **extra)
                    selection = selected(snapshot, views=[b["id"]], tools=b["toolIds"],
                                         refs=[{"viewId": a["id"], "refId": "people"}])
                    selection["views"].insert(0, {"viewId": a["id"], "toolIds": []})
                    adopted = client.call("adoptTurn", turnId=turn, selection={"turnId": turn, "apps": [selection]})
                    assert adopted["status"] == "adopted", adopted
                    address = f'{app["appId"]}.{a["id"]}.people[0]["display.name"]'
                    described = client.call("inspectRef", turnId=turn, address=address, mode="schema")
                    assert described["status"] == "ready" and described["schema"]["type"] == "array"
                    assert described["path"] == [0, "display.name"], described
                    tool = next(item for item in snapshot["tools"] if item["name"] == "edit")
                    receipt = example.completed(client.call("invoke", turnId=turn, kind="tool", appId=app["appId"],
                        toolId=tool["id"], viewId=b["id"], invocationId="pure-write",
                        args={"text": address}, refSlots=["text"]))
                    assert receipt["result"]["data"]["saved"] == "B.txt"
                    assert (folder / "B.txt").read_text() == "小梅 & Team"
                assert released(client.call("closeApp", appId=app["appId"], instanceId=app["instanceId"]))["ok"]
                assert (folder / "close-finished").exists()
                (folder / "close-finished").unlink()
                semantic_receipts[label] = receipt
                client.call("unregisterApp", installationId="files")
                assert client.call("listApps") == []
        with example.RuntimeClient(executable, required=["standard-presentation"], default_timeout=8) as client:
            def register():
                client.call("registerApp", installationId="files", name="stdio_files", modulePath=str(module), config={"folder": working})
                return catalog_choices(client, "files")

            def replace():
                client.call("unregisterApp", installationId="files")
                return register()

            original = register()
            with example.turn_scope(client) as turn:
                assert client.call("observe", turnId=turn, apps=[])["status"] == "observed"
                parameters = {"turnId": turn, "apps": [], "capabilities": ["open", "close"]}
                old = client.call("presentTurn", **parameters, catalog=original)
                assert old["status"] == "ready"
                second = replace()
                assert second != original
                for catalog in (original, [{"installationId": "files"}]):
                    issue = rejected(example, client, "TURN_SELECTION_INVALID", "presentTurn", **parameters, catalog=catalog)
                    assert issue["path"] == "$.catalog[0].registrationId"
                assert client.call("adoptTurn", turnId=turn, presentation=old["adoption"])["status"] == "rejected"
                fresh = client.call("presentTurn", **parameters, catalog=second)
                assert client.call("adoptTurn", turnId=turn, presentation=fresh["adoption"])["status"] == "adopted"
                third = replace()
                assert client.call("invokeNative", turnId=turn, name="system-open_app", callId="stale",
                                   args={"installation_id": "files"})["issue"]["code"] == "APP_STATE_CHANGED"
                rejected(example, client, "APP_STATE_CHANGED", "openApp", **second[0])
                assert client.call("listApps")[0]["status"] == "registered"
            with example.turn_scope(client) as turn:
                client.call("observe", turnId=turn, apps=[])
                ready = client.call("presentTurn", turnId=turn, apps=[], catalog=third, capabilities=[])
                client.call("adoptTurn", turnId=turn, presentation=ready["adoption"])
                opened = client.call("invokeNative", turnId=turn, name="system-open_app", callId="new", args={"installation_id": "files"})
                assert opened["kind"] == "openApp"
                assert client.call("openApp", **third[0]) == opened["result"]
                assert client.call("invokeNative", turnId=turn, name="system-open_app", callId="new",
                                   args={"installation_id": "files"}) == opened
                original = opened["result"]
                close = client.call("closeApp", appId=original["appId"], instanceId=original["instanceId"])
                assert released(close)["resourcesReleased"]
                assert client.call("invokeNative", turnId=turn, name="system-open_app", callId="new",
                                   args={"installation_id": "files"})["issue"]["code"] == "APP_STATE_CHANGED"
                replacement = client.call("invokeNative", turnId=turn, name="system-open_app", callId="reopen",
                                          args={"installation_id": "files"})
                assert replacement["kind"] == "openApp" and replacement["result"]["instanceId"] != original["instanceId"]
                assert client.call("invokeNative", turnId=turn, name="system-open_app", callId="new",
                                   args={"installation_id": "files"})["issue"]["code"] == "APP_STATE_CHANGED"
            assert released(client.call("shutdown"))["ok"]
        return {**semantic_receipts, "staleCatalogRejected": True, "sameNameReplacementOpenedFromNewTurn": True,
                "repeatedOpenRetainsOriginalRun": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("consumer", type=Path)
    parser.add_argument("python_turn", type=Path, nargs="?")
    parser.add_argument("product_turn", type=Path, nargs="?")
    args = parser.parse_args()
    assert (args.python_turn is None) == (args.product_turn is None), "Provide both actual request artifacts for comparison."
    consumer = args.consumer.resolve()
    executable = consumer / "node_modules" / ".bin" / "aotui-stdio"
    example, examples = load_example(consumer)
    fixtures = Path(__file__).resolve().parent
    report = {"stream": verify_stream(example, executable, examples), "files": verify_files(example, executable, consumer, fixtures),
              "chosenRoutes": verify_chosen_routes(example, executable, consumer, fixtures),
              "numeric": verify_numeric(example, executable, consumer, fixtures), "command": verify_command(example, executable, examples),
              "turnRace": verify_turn_race(example, executable, fixtures),
              "abandonedReplyIsolation": verify_abandoned_reply_isolation(example, executable, fixtures),
              "timeoutRecovery": verify_timeout_recovery(example, executable),
              "assemblies": verify_assemblies(example, executable, consumer, fixtures)}
    if args.python_turn is not None:
        report["comparison"] = compare(json.loads(args.python_turn.read_text()), json.loads(args.product_turn.read_text()))
    print(json.dumps(report))


if __name__ == "__main__":
    main()
