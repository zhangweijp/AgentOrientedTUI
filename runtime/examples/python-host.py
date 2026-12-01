"""Build an Agent turn from the public AOTUI stdio protocol using only Python's standard library."""

import argparse
import json
import subprocess
import warnings
from concurrent.futures import Future
from contextlib import contextmanager
from pathlib import Path
from queue import Queue
from tempfile import TemporaryDirectory
from threading import Lock, Thread


class ProtocolError(RuntimeError):
    def __init__(self, reply):
        super().__init__(reply)
        self.reply = reply
        self.code = reply["error"]["code"]


class RuntimeClient:
    def __init__(self, executable, *, protocol="aotui-stdio", major_version=5, required=(), optional=()):
        required = tuple(required)
        self.process = subprocess.Popen([executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        text=True, encoding="utf-8")
        self.request_id = 0
        self.current_turn = None
        self._lock = Lock()
        self._pending = {}
        self._events = Queue()
        self._failure = None
        self._closing = False
        self._reader = Thread(target=self._read, daemon=True)
        self._reader.start()
        try:
            hello = self.call("initialize", protocol=protocol, majorVersion=major_version,
                              capabilities={"required": list(required), "optional": list(optional)})
            if hello["protocol"] != protocol or hello["majorVersion"] != major_version:
                raise RuntimeError(f"Unexpected Runtime handshake {hello!r}")
            self.capabilities = frozenset(hello["capabilities"])
            if not self.capabilities.issuperset(required):
                raise RuntimeError(f"Runtime omitted required capabilities {set(required) - self.capabilities!r}")
        except BaseException as error:
            self.__exit__(type(error), error, error.__traceback__)
            raise

    def __enter__(self):
        return self

    def __exit__(self, _exception_type, error, _traceback):
        try:
            with self._lock:
                self._closing = True
                self.process.stdin.close()
            try:
                status = self.process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait()
                raise
            if status:
                raise RuntimeError(f"Runtime exited with status {status}")
        except Exception as cleanup_error:
            if error is None:
                raise
            error.add_note(f"Runtime cleanup also failed: {cleanup_error}")
        finally:
            self._reader.join()
            self.process.stdout.close()

    def call(self, method, **params):
        return self.send(method, **params).result()

    def send(self, method, **params):
        future = Future()
        future.set_running_or_notify_cancel()
        with self._lock:
            if self._failure is not None:
                raise self._failure
            if self._closing:
                raise RuntimeError("Runtime connection is closing")
            self.request_id += 1
            request_id = self.request_id
            line = json.dumps({"id": request_id, "method": method, "params": params}) + "\n"
            self._pending[request_id] = method, params.get("turnId"), future
            try:
                self.process.stdin.write(line)
                self.process.stdin.flush()
            except Exception:
                self._pending.pop(request_id, None)
                raise
        return future

    def next_event(self, timeout=None):
        event = self._events.get(timeout=timeout)
        if isinstance(event, Exception):
            self._events.put(event)
            raise event
        return event

    def _read(self):
        failure = RuntimeError("Runtime connection closed")
        try:
            for line in self.process.stdout:
                reply = json.loads(line)
                if "event" in reply and "id" not in reply:
                    self._events.put(reply)
                    continue
                request_id = reply["id"]
                with self._lock:
                    if type(request_id) is not int or request_id not in self._pending:
                        raise RuntimeError(f"Unexpected Runtime reply {reply!r}")
                    method, requested_turn, future = self._pending[request_id]
                    if "error" not in reply:
                        result = reply["result"]
                        if method == "adoptTurn" and result["status"] == "adopted":
                            self.current_turn = result["turnId"]
                        elif method == "shutdown" or method == "releaseTurn" and requested_turn == self.current_turn:
                            self.current_turn = None
                    del self._pending[request_id]
                if "error" in reply:
                    future.set_exception(ProtocolError(reply))
                else:
                    future.set_result(result)
        except Exception as error:
            failure = error
        finally:
            with self._lock:
                self._failure = failure
                self.current_turn = None
                pending, self._pending = self._pending, {}
            for _, _, future in pending.values():
                future.set_exception(failure)
            self._events.put(failure)


def register_module(client, installation_id, folder, **options):
    folder = Path(folder).resolve()
    manifest = json.loads((folder / "aoapp.json").read_text(encoding="utf-8"))
    entry = (folder / manifest["entry"]["main"]).resolve()
    return client.call("registerApp", installationId=installation_id, name=manifest["app_name"],
                       modulePath=str(entry), **options)


def view_key(view):
    return view["id"], view["viewInstanceId"]


@contextmanager
def turn_scope(client, *, keep_active=False):
    turn = client.call("beginTurn")["turnId"]

    def release():
        return client.call("releaseTurn", turnId=turn)["cleanupIssues"]

    try:
        yield turn
    except BaseException as error:
        try:
            issues = release()
            if issues:
                error.add_note(f"Turn cleanup also failed: {issues}")
        except Exception as cleanup_error:
            error.add_note(f"Turn cleanup also failed: {cleanup_error}")
        raise
    else:
        if not keep_active or client.current_turn != turn:
            issues = release()
            if issues:
                warnings.warn(f"Turn cleanup reported: {issues}", stacklevel=2)


def observe_app(client, turn, app):
    obtained = client.call("observe", turnId=turn, apps=[app["app"]])
    if obtained["status"] != "observed":
        raise RuntimeError(obtained)
    outcome, = obtained["apps"]
    if outcome["status"] != "observed":
        raise RuntimeError(outcome)
    return outcome["observation"]


def route_native_tool(tools, tool_name, raw_input, invocation_id):
    def refused(code, message, path=None):
        issue = {"code": code, "message": message}
        if path is not None:
            issue["path"] = path
        return {"status": "rejected", "admitted": False, "issue": issue}

    tool = next((item for item in tools if item["name"] == tool_name and "toolId" in item), None)
    if tool is None:
        return refused("TOOL_UNAVAILABLE", "This Tool was not published in the original request.")
    if not isinstance(raw_input, dict):
        return refused("INVOCATION_INVALID", "Tool input must be an object.")
    has_view_id = "view_id" in raw_input
    view_id = raw_input.get("view_id")
    multiple = tool["multiplicity"] == "multiple"
    if (multiple and (not isinstance(view_id, str) or not view_id)) or (not multiple and has_view_id):
        message = ("Choose the receiving page with its string view_id ($.view_id)." if multiple
                   else "This single-instance tool takes no view_id ($.view_id).")
        return refused("TOOL_INVALID_ARGS", message, "$.view_id")
    business_input = {key: value for key, value in raw_input.items() if key != "view_id"}
    invocation = {"kind": "tool", "appId": tool["appId"], "toolId": tool["toolId"],
                  "invocationId": invocation_id, "input": business_input}
    if multiple:
        invocation["viewId"] = view_id
    return {"status": "ready", "invocation": invocation}


def prepare_turn(client, app, *, budget_hints=()):
    with turn_scope(client, keep_active=True) as turn:
        snapshot = observe_app(client, turn, app)
        folded = app.setdefault("folded", {})
        mounts = {view_key(view) for view in snapshot["views"] if not view.get("static")}
        for key in list(folded):
            if key is not None and key not in mounts:
                del folded[key]
        views = []
        for view in snapshot["views"]:
            if view.get("static"):
                continue
            key = view_key(view)
            if key in folded:
                views.append({"viewInstanceId": key[1], "kind": "collapsed", "note": folded[key]})
            elif view["id"] in budget_hints:
                views.append({"viewInstanceId": key[1], "kind": "hint"})
        item = {"appId": snapshot["appId"], "instanceId": snapshot["instanceId"], "views": views, "collapsed": None in folded}
        if None in folded:
            item["note"] = folded[None]
        catalog = [entry["installationId"] for entry in client.call("listApps")
                   if entry.get("instanceId") == app["instanceId"]]
        app["installationId"] = catalog[0] if catalog else None
        plan = {"turnId": turn, "apps": [item], "catalog": catalog,
                "capabilities": ["open", "close", "collapse", "expand", "collapseView", "expandView", "closeView", "inspectRef"]}
        presented = client.call("presentTurn", **plan)
        if presented.get("status") != "ready":
            raise RuntimeError(presented)

        def message(content):
            return {"role": "user", "content": content}

        messages = [message(presented["instruction"]),
                    *[message(view["content"]) for view in presented["views"] if view.get("static")],
                    message(presented["desktop"]),
                    *[message(view["content"]) for view in presented["views"] if not view.get("static")]]
        adopted = client.call("adoptTurn", turnId=turn, selection=presented["selection"])
        if adopted["status"] != "adopted" or adopted["turnId"] != turn:
            raise RuntimeError(adopted)
        if adopted["cleanupIssues"]:
            warnings.warn(f"Previous turn cleanup reported: {adopted['cleanupIssues']}", stacklevel=2)
        return turn, {**snapshot, "closeRoutes": presented["closeRoutes"]}, messages, presented["tools"]


def close_only(client, app, target, invocation_id):
    """Close one opening after the caller has finished and released its model Turn."""
    if client.current_turn is not None:
        raise RuntimeError("Finish and release the current model turn before close-only preparation.")
    with turn_scope(client) as turn:
        snapshot = observe_app(client, turn, app)
        if not any(view_key(view) == (target["viewId"], target["viewInstanceId"]) and view["canClose"]
                   for view in snapshot["views"]):
            raise RuntimeError("The original opening is no longer closable.")
        adopted = client.call("adoptTurn", turnId=turn, selection={"apps": [{
            "appId": snapshot["appId"], "instanceId": snapshot["instanceId"],
            "viewIds": [], "toolIds": [], "refs": [], "closeViewIds": [target["viewId"]],
        }]})
        if adopted["status"] != "adopted" or adopted["turnId"] != turn:
            raise RuntimeError(adopted)
        return client.call("invoke", turnId=turn, kind="closeView", appId=app["appId"],
                           viewId=target["viewId"], invocationId=invocation_id)


def apply_window_tool(client, app, prepared, tool_name, *, app_id=None, installation_id=None, view_id=None, note="", invocation_id=None):
    turn, snapshot, _, tools = prepared
    if turn != client.current_turn:
        raise RuntimeError({"status": "rejected", "issue": {"code": "TURN_NOT_ACTIVE"}})
    if not any(tool["name"] == tool_name and "toolId" not in tool for tool in tools):
        raise ValueError("Choose a window action from this request.")
    if tool_name == "system-open_app":
        if not installation_id or installation_id != app.get("installationId"):
            raise ValueError("Choose an installation from this request's desktop directory.")
        return client.call("openApp", installationId=installation_id)
    if app_id != app["appId"]:
        raise ValueError("Choose a window action and App from this request.")
    if tool_name == "system-close_app":
        return client.call("closeApp", appId=app["appId"], instanceId=app["instanceId"])
    if tool_name == "system-close_view":
        route = next((item for item in snapshot["closeRoutes"] if item["viewId"] == view_id and item["appId"] == app["appId"]), None)
        if route is None or not invocation_id:
            raise ValueError("Choose an original close target and pass the model call ID.")
        return client.call("invoke", turnId=turn, kind="closeView", invocationId=invocation_id, **route)

    key = None
    if tool_name.endswith("_view"):
        view = next((item for item in snapshot["views"] if item["id"] == view_id and not item.get("static")), None)
        if view is None:
            raise ValueError("Choose an ordinary View ID from this request.")
        key = view_key(view)
    folded = app["folded"]
    if key is not None and None in folded:
        raise ValueError("Expand this App before managing its Views.")
    if tool_name.startswith("system-collapse_"):
        if key in folded or not isinstance(note, str):
            raise ValueError("Collapse an open window and supply a string note if needed.")
        folded[key] = note
    else:
        if key not in folded:
            raise ValueError("Choose a folded window to expand.")
        del folded[key]
    return {"status": "succeeded"}


def invoke(client, prepared, tool_name, invocation_id, **args):
    turn, _, _, tools = prepared
    if tool_name == "system-inspect_ref":
        if not any(tool["name"] == tool_name for tool in tools):
            raise ValueError("Choose a Tool from this request.")
        return client.call("inspectRef", turnId=turn, **args)
    routed = route_native_tool(tools, tool_name, args, invocation_id)
    if routed["status"] == "rejected":
        return routed
    return client.call("invoke", turnId=turn, **routed["invocation"])


def completed(receipt):
    if receipt["status"] != "completed" or not receipt["result"]["success"]:
        raise RuntimeError(receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge", default="./node_modules/.bin/aotui-stdio")
    parser.add_argument("--app", type=Path, default=Path(__file__).resolve().parent / "files")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="aotui-python-") as temp, RuntimeClient(args.bridge) as client:
        folder = Path(temp)
        for name, value in (("a.txt", "Alpha"), ("b.txt", "Bravo")):
            (folder / name).write_text(value, encoding="utf-8")
        register_module(client, "files", args.app, config={"folder": temp})
        app = client.call("openApp", installationId="files")
        open_file = f"{app['appId']}-Directory-open_file"
        edit = f"{app['appId']}-File-edit"
        try:
            first = prepare_turn(client, app)
            assert all(tool["name"] != edit for tool in first[3])
            completed(invoke(client, first, open_file, "open-a", name="a.txt"))
            completed(invoke(client, first, open_file, "open-b", name="b.txt"))
            prepared = prepare_turn(client, app)
            assert sum(tool["name"] == edit for tool in prepared[3]) == 1
            target = next(view for view in prepared[1]["views"] if view["name"] == "b.txt")
            address = f"$ref.{app['appId']}.{target['id']}.text"
            assert invoke(client, prepared, "system-inspect_ref", "inspect-b", address=address, mode="value") == {
                "status": "ready", "value": "Bravo",
            }
            batch = client.call("readPublicRefs", turnId=prepared[0], addresses=[address])
            assert batch["status"] == "ready" and [item["value"] for item in batch["refs"]] == ["Bravo"]
            receipt = completed(invoke(client, prepared, edit, "edit-b", view_id=target["id"], expected=address, text="Bravo updated"))
            shown = prepare_turn(client, app)
            assert client.call("readReceipt", app=app["app"], invocationId="edit-b") == receipt
            disk = {name: (folder / name).read_text(encoding="utf-8") for name in ("a.txt", "b.txt")}
            assert disk == {"a.txt": "Alpha", "b.txt": "Bravo updated"}
            assert sum("Bravo updated" in message["content"] for message in shown[2]) == 1
        finally:
            if client.current_turn is not None:
                issues = client.call("releaseTurn", turnId=client.current_turn)["cleanupIssues"]
                if issues:
                    warnings.warn(f"Turn cleanup reported: {issues}", stacklevel=2)
        closed = completed(close_only(client, app, {"viewId": target["id"], "viewInstanceId": target["viewInstanceId"]}, "close-b"))
        assert client.current_turn is None
        report = client.call("closeApp", appId=app["appId"], instanceId=app["instanceId"])
        assert report["status"] == "settled" and report["report"]["resourcesReleased"]
        print(json.dumps({"messages": prepared[2], "tools": prepared[3], "receipt": receipt,
                          "files": disk, "closeReceipt": closed, "closeReport": report["report"]}))


if __name__ == "__main__":
    main()
