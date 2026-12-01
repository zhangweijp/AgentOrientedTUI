"""Exercise an independently installed AOTUI Host bridge and its Python reference client."""

import argparse
import importlib.util
import json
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


def timed_value(check, seconds=5):
    deadline = monotonic() + seconds
    while True:
        value = check()
        if value:
            return value
        assert monotonic() < deadline, "Runtime fixture did not reach the expected boundary"
        sleep(0.01)


def selected(snapshot, *, views=(), tools=(), refs=(), close=()):
    return {"snapshotId": snapshot["id"], "viewIds": list(views), "toolIds": list(tools),
            "refs": list(refs), "closeViewIds": list(close)}


def released(outcome):
    assert outcome["status"] == "settled" and outcome["report"]["resourcesReleased"], outcome
    return outcome["report"]


def verify_stream(example, executable):
    required = {"id": 2, "method": "initialize", "params": {"protocol": "aotui-stdio", "majorVersion": 4}}
    wire = b'{"id":1,"method":"listApps"}\n' + json.dumps(required).encode() + b"\r\n"
    wire += b'\xff\n' + b'x' * (1024 * 1024 + 1) + b'\n{"id":3,"method":"desktop"}'
    run = subprocess.run([executable], input=wire, capture_output=True, timeout=10, check=True)
    replies = [json.loads(line) for line in run.stdout.splitlines()]
    by_id = {reply["id"]: reply for reply in replies if reply["id"] is not None}
    assert by_id[1]["error"]["code"] == "PROTOCOL_UNSUPPORTED"
    assert by_id[2]["result"] == {"protocol": "aotui-stdio", "majorVersion": 4, "capabilities": []}
    assert isinstance(by_id[3]["result"]["id"], str)
    assert [reply["error"]["code"] for reply in replies if reply["id"] is None] == ["INVALID_JSON", "INVALID_REQUEST"]
    for options in ({"major_version": 3}, {"required": ["missing-host-feature"]}):
        try:
            example.RuntimeClient(executable, **options)
        except example.ProtocolError as failure:
            assert failure.code == "PROTOCOL_UNSUPPORTED"
        else:
            raise AssertionError("The Python client accepted an unsupported handshake")
    return len(replies) + 2


def fixture_app(consumer, source):
    temporary = TemporaryDirectory(prefix="aotui-stdio-app-", dir=consumer)
    package = Path(temporary.name)
    if source.is_dir():
        copyfile(source / "app.mjs", package / "app.mjs")
        copyfile(source / "aoapp.json", package / "aoapp.json")
    else:
        copyfile(source, package / "app.mjs")
        manifest = {"app_name": "contract", "version": "0.1.0", "toolAuthoringProtocol": "view-type-tools-v11",
                    "appLifecycleSupport": "app-lifecycle-v4", "entry": {"main": "./app.mjs"}}
        (package / "aoapp.json").write_text(json.dumps(manifest), encoding="utf-8")
    return temporary, package


def verify_files(example, executable, consumer, fixtures):
    vectors = json.loads((fixtures / "stdio-v4" / "vectors.json").read_text(encoding="utf-8"))
    installed, module = fixture_app(consumer, fixtures / "stdio-v4")
    with installed, TemporaryDirectory(prefix="aotui-stdio-data-") as scratch, \
            example.RuntimeClient(executable, required=["output-events"], optional=["future-output"]) as client:
        folder = Path(scratch)
        a_file, b_file = folder / "A.txt", folder / "B.txt"
        a_file.write_bytes(vectors["source"].encode())
        b_file.write_text("Bravo", encoding="utf-8")
        assert client.capabilities == {"output-events"}
        assert example.register_module(client, "files", module, config={"folder": scratch}) is None
        assert client.call("listApps") == [{"installationId": "files", "name": "stdio_files", "status": "registered"}]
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
        a_address = f"$ref.{app['appId']}.{a['id']}.content"
        item = f'$ref.{app["appId"]}.{a["id"]}.people[0]["display.name"]'
        assert client.call("inspectRef", turn=turn, address=item, mode="value") == {"status": "ready", "value": vectors["dataPath"]}
        assert (client.call("readPublicRefs", turn=turn, addresses=[item, item])["refs"][0]["value"] == vectors["dataPath"])
        assert client.call("readPublicRefs", turn=turn, addresses=[]) == {"status": "ready", "refs": []}
        xml = [row["content"] for row in messages if row["content"].startswith("<view ")]
        assert xml[0] == vectors["staticXml"]
        a_view = ElementTree.fromstring(xml[1])
        assert set(a_view.attrib) == {"view_id", "view_type", "app_id", "app_name"}
        assert a_view.text.startswith("\n" + vectors["source"] + "\n")
        assert "shape array, element type Person" in a_view.text
        assert all("value" not in ref for ref in snapshot["refs"])
        bad = example.route_native_tool(tools, tool_name, {"text": "wrong"}, "no-view")
        assert bad["status"] == "rejected" and not bad["admitted"] and bad["issue"]["path"] == "$.view_id"

        # This layout action only changes the next presentation; the actual old Turn remains executable.
        assert example.apply_window_tool(client, app, original, "system-collapse_view", app_id=app["appId"], view_id=a["id"],
                                         note=vectors["foldedNote"]) == {"status": "succeeded"}
        assert client.call("inspectRef", turn=turn, address=a_address, mode="value")["value"] == vectors["source"]
        deferred = client.send("invoke", turn=turn, kind="tool", appId=app["appId"], toolId=edit["toolId"],
                               viewId=a["id"], invocationId="held", input={"text": "$" + vectors["literal"], "wait": True},
                               timeoutMs=300)
        timed_value(lambda: (folder / "edit-entered").exists())
        assert client.call("readReceipt", app=app["app"], invocationId="held")["status"] == "pending"
        busy = example.invoke(client, original, tool_name, "busy", view_id=b["id"], text="never")
        assert busy["status"] == "rejected" and not busy["admitted"] and busy["issue"]["code"] == "INVOCATION_BUSY"
        pending = deferred.result(timeout=5)
        assert pending["status"] == "pending" and pending["admitted"]
        (folder / "edit-release").touch()
        def finished():
            receipt = client.call("readReceipt", appId=app["appId"], instanceId=app["instanceId"], invocationId="held")
            return receipt if receipt["status"] == "completed" else None
        written = example.completed(timed_value(finished))
        assert written["result"]["data"]["saved"] == "A.txt"
        assert a_file.read_text() == vectors["literal"] and b_file.read_text() == "Bravo"
        assert example.invoke(client, original, tool_name, "held", view_id=a["id"], text="$" + vectors["literal"], wait=True) == written
        assert len((folder / "writes.jsonl").read_text().splitlines()) == 1

        projector = module / "project.mjs"
        copyfile(fixtures / "project-stdio-turn.mjs", projector)
        with example.app_sample(client, app) as sample:
            layout = {"snapshotId": sample["id"], "views": [{"viewInstanceId": a["viewInstanceId"], "kind": "collapsed", "note": vectors["foldedNote"]},
                                                              {"viewInstanceId": b["viewInstanceId"], "kind": "hint"}]}
            plan = {"apps": [layout], "catalog": ["files"], "capabilities": ["collapseView", "expandView", "inspectRef", "closeView"]}
            presented = client.call("presentTurn", **plan)
            compact = client.call("presentTurn", **plan, compact=True)
            assert presented["status"] == compact["status"] == "ready"
            assert not compact["apps"][0]["viewIds"] and not compact["views"]
            py = {**plan, "apps": [{"snapshotId": sample["id"], "views": [{"viewInstanceId": "foreign", "kind": "body"}]}]}
            rejected(example, client, "INVALID_REQUEST", "presentTurn", **py)
            projection = json.loads(subprocess.check_output(["node", projector], input=json.dumps({
                "snapshots": [sample], "plan": plan, "directory": client.call("listApps"),
            }).encode(), timeout=10))
            assert projection == presented
            assert presented["apps"] == [selected(sample, views=["Index"], close=[a["id"], b["id"]])]
            a_presented = next(view["content"] for view in presented["views"] if view["viewId"] == a["id"])
            assert vectors["foldedNote"] in ElementTree.fromstring(a_presented).text and not "Available references" in a_presented
            assert all("toolId" not in tool for tool in presented["tools"])
            assert original[0] == client.current_turn
            adopted = client.call("adoptTurn", apps=presented["apps"])
            assert adopted["status"] == "adopted"
        folded_turn = adopted["turn"]
        assert client.call("releaseTurn", turn=turn) == {"cleanupIssues": []}
        assert client.current_turn == folded_turn
        assert client.call("inspectRef", turn=folded_turn, address=a_address, mode="value")["issue"]["code"] == "REF_NOT_VISIBLE"
        folded_snapshot = {**sample, "closeRoutes": presented["closeRoutes"]}
        prepared_folded = folded_turn, folded_snapshot, [], presented["tools"]
        example.apply_window_tool(client, app, prepared_folded, "system-expand_view", app_id=app["appId"], view_id=a["id"])
        assert client.call("inspectRef", turn=folded_turn, address=a_address, mode="value")["issue"]["code"] == "REF_NOT_VISIBLE"

        full = example.prepare_turn(client, app)
        closed = example.completed(example.apply_window_tool(client, app, full, "system-close_view", app_id=app["appId"],
                                                              view_id=a["id"], invocation_id="close-a"))
        assert closed["result"]["data"]["closed"] == "A.txt"
        assert example.apply_window_tool(client, app, full, "system-close_view", app_id=app["appId"], view_id=a["id"],
                                         invocation_id="close-a") == closed
        assert client.call("inspectRef", turn=full[0], address=a_address, mode="value")["value"] == vectors["literal"]
        revoked = example.invoke(client, full, tool_name, "stale", view_id=a["id"], text="forbidden")
        assert revoked["status"] == "rejected" and revoked["admitted"] and revoked["issue"]["code"] == "VIEW_INSTANCE_REVOKED"

        # A business write can finish while its next projection is explicitly unavailable.
        (folder / "projection-fault").touch()
        written = example.completed(example.invoke(client, full, tool_name, "projection-fails", view_id=b["id"], text="written once"))
        assert b_file.read_text() == "written once" and written["result"]["data"]["projectionIssue"]
        assert client.call("observe", app=app["app"])["status"] == "rejected"
        assert example.invoke(client, full, tool_name, "projection-fails", view_id=b["id"], text="written once") == written
        (folder / "projection-fault").unlink()
        example.completed(example.invoke(client, full, f"{app['appId']}-File-refresh", "refresh", view_id=b["id"]))
        repaired = example.prepare_turn(client, app)
        assert any("written once" in message["content"] for message in repaired[2])
        assert len((folder / "writes.jsonl").read_text().splitlines()) == 2
        (folder / "close-hold").touch()
        waiting = client.call("shutdown", timeoutMs=0)
        assert waiting["status"] == "deadline" and not waiting["report"]["resourcesReleased"]
        timed_value(lambda: (folder / "close-entered").exists())
        (folder / "close-release").touch()
        final = released(client.call("shutdown"))
        assert final["ok"] and (folder / "close-finished").exists()
        return {"alias": tool_name, "writes": 2, "closeReport": final, "frozenValue": vectors["literal"]}


def verify_numeric(example, executable, consumer, fixtures):
    installed, module = fixture_app(consumer, fixtures / "stdio-number-ref.mjs")
    outcomes = []
    with installed, example.RuntimeClient(executable) as client:
        for compatible in (True, False):
            key = "numeric" if compatible else "text"
            example.register_module(client, key, module, config={"compatible": compatible})
            app = client.call("openApp", installationId=key)
            prepared = example.prepare_turn(client, app)
            name = f"{app['appId']}-page-echo"
            schema, = [tool["schema"] for tool in prepared[3] if tool["name"] == name]
            param = schema["properties"]["value"]
            assert [choice["type"] for choice in param["anyOf"]] == ["integer", "string"]
            assert "$ref." in param["description"] and "pattern" not in param["anyOf"][1]
            addr = f"$ref.{app['appId']}.page.label"
            result = example.invoke(client, prepared, name, key, value=addr)
            if not compatible:
                assert result["status"] == "rejected" and not result["admitted"]
                result = example.invoke(client, prepared, name, "literal", value=7)
            data = example.completed(result)["result"]["data"]
            assert type(data["value"]) is int and data["value"] == 7 and data["frozen"] and data["threadId"] > 0
            outcomes.append(data)
            released(client.call("closeApp", appId=app["appId"], instanceId=app["instanceId"]))
        released(client.call("shutdown"))
    return outcomes


def verify_command(example, executable, examples):
    program = examples / "python-files.py"
    command = [sys.executable, "-B", "-u", str(program)]
    with example.RuntimeClient(executable) as client:
        rejected(example, client, "PROTOCOL_UNSUPPORTED", "registerApp", installationId="never", name="python_files", command=command)
        assert client.call("listApps") == []
    with TemporaryDirectory(prefix="aotui-stdio-command-") as scratch, \
            example.RuntimeClient(executable, required=["command-apps"]) as client:
        folder = Path(scratch)
        for name, text in (("A.txt", "Alpha"), ("B.txt", "Bravo")):
            (folder / name).write_text(text)
        for key, expression, code, path in (("major-1", "major=1", "PROTOCOL_UNSUPPORTED", "$.major"),
                                             ("major-2", "major=2", "PROTOCOL_UNSUPPORTED", "$.major"),
                                             ("major-3", "major=3", "PROTOCOL_UNSUPPORTED", "$.major"),
                                             ("missing-capability", "requires=('fixture-extra',)", "CAPABILITY_REQUIRED", "$.requires")):
            wrapper = folder / (key + ".py")
            wrapper.write_text('import runpy, sys\nrunpy.run_path(sys.argv[1])["run"](' + expression + ')\n')
            client.call("registerApp", installationId=key, name="python_files", config={"folder": scratch},
                        command=[sys.executable, "-B", str(wrapper), str(program)])
            assert rejected(example, client, code, "openApp", installationId=key)["path"] == path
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
        example.completed(example.invoke(client, base, open_name, "a", name="A.txt"))
        example.completed(example.invoke(client, base, open_name, "b", name="B.txt"))
        plan = example.prepare_turn(client, app)
        a, b = [next(view for view in plan[1]["views"] if view["name"] == name) for name in ("A.txt", "B.txt")]
        address = f"$ref.{app['appId']}.{a['id']}.content"
        example.completed(example.apply_window_tool(client, app, plan, "system-close_view", app_id=app["appId"],
                                                    view_id=a["id"], invocation_id="close-a"))
        assert client.call("inspectRef", turn=plan[0], address=address, mode="value")["value"] == "Alpha"
        receipt = example.completed(example.invoke(client, plan, f"{app['appId']}-file-edit", "copy", view_id=b["id"], text=address))
        assert (folder / "A.txt").read_text() == (folder / "B.txt").read_text() == "Alpha"
        assert client.call("readReceipt", appId=app["appId"], instanceId=app["instanceId"], invocationId="copy") == receipt
        close = released(client.call("closeApp", appId=app["appId"], instanceId=app["instanceId"]))
        assert client.call("inspectRef", turn=plan[0], address=address, mode="value")["value"] == "Alpha"
        return {"receipt": receipt, "closeReport": close, "shutdown": released(client.call("shutdown"))}


def compare(python, product):
    def views(messages):
        out = []
        for message in messages:
            content = message["content"]
            if message["role"] == "user" and isinstance(content, str) and content.startswith("<view "):
                view = ElementTree.fromstring(content)
                assert set(view.attrib) == {"view_id", "view_type", "app_id", "app_name"}
                out.append((view.attrib["view_id"], content))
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
    assert product["receipts"]["edit-b"]["result"] == python["receipt"]["result"]
    assert product["receipts"]["edit-b"]["status"] == python["receipt"]["status"] == "completed"
    assert product["receipts"]["edit-b"]["admitted"] is python["receipt"]["admitted"] is True
    assert product["shutdown"]["ok"] and product["shutdown"]["resourcesReleased"]
    assert python["closeReport"]["ok"] and python["closeReport"]["resourcesReleased"]
    return {"views": [id for id, _ in snapshot], "businessTools": [name for name, _, _ in business], "files": python["files"]}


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
    report = {"stream": verify_stream(example, executable), "files": verify_files(example, executable, consumer, fixtures),
              "numeric": verify_numeric(example, executable, consumer, fixtures), "command": verify_command(example, executable, examples)}
    if args.python_turn is not None:
        report["comparison"] = compare(json.loads(args.python_turn.read_text()), json.loads(args.product_turn.read_text()))
    print(json.dumps(report))


if __name__ == "__main__":
    main()
