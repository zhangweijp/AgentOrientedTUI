"""Build an Agent turn from the public AOTUI stdio protocol using only Python's standard library."""

import argparse
import base64
import hashlib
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
    def __init__(self, executable, *, protocol="aotui-stdio", major_version=12, required=(), optional=(), default_timeout=None):
        required = tuple(required)
        self.process = subprocess.Popen([executable], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        text=True, encoding="utf-8")
        self.request_id = 0
        self.current_turn = None
        self.window_notes = {}
        self.layout_revision = 0
        self.layout_lock = Lock()
        self._default_timeout = default_timeout
        self._lock = Lock()
        self._pending = {}
        self._events = Queue()
        self._uncorrelated = Queue()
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
            self.desktop_id = self.call("desktop")["id"]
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

    def call(self, method, *, timeout=None, **params):
        wait_limit = self._default_timeout if timeout is None else timeout
        future = self.send(method, **params)
        try:
            return future.result(timeout=wait_limit)
        except TimeoutError as error:
            with self._lock:
                removed = self._pending.pop(future.request_id, None)
            if removed is None:
                return future.result()
            error.request_id = future.request_id
            raise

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
            future.request_id = request_id
            line = json.dumps({"id": request_id, "method": method, "params": params}, allow_nan=False) + "\n"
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

    def next_uncorrelated(self, timeout=None):
        reply = self._uncorrelated.get(timeout=timeout)
        if isinstance(reply, Exception):
            self._uncorrelated.put(reply)
            raise reply
        return reply

    def _read(self):
        failure = RuntimeError("Runtime connection closed")
        try:
            for line in self.process.stdout:
                reply = json.loads(line)
                if "event" in reply and "id" not in reply:
                    self._events.put(reply)
                    continue
                request_id = reply.get("id")
                if request_id is None:
                    # Uncorrelated protocol diagnostics never cancel unrelated in-flight waits.
                    self._uncorrelated.put(reply)
                    continue
                with self._lock:
                    if type(request_id) not in (int, str) or request_id not in self._pending:
                        # Late replies for timed-out calls and unknown IDs are delivered on next_uncorrelated()
                        # with their original id, without retaining abandoned request IDs.
                        self._uncorrelated.put(reply)
                        continue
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
            self._uncorrelated.put(failure)


def register_module(client, installation_id, folder, **options):
    folder = Path(folder).resolve()
    manifest = json.loads((folder / "aoapp.json").read_text(encoding="utf-8"))
    entry = (folder / manifest["entry"]["main"]).resolve()
    return client.call("registerApp", installationId=installation_id, name=manifest["app_name"],
                       modulePath=str(entry), **options)


def view_key(view):
    return view["viewInstanceId"]


def prune_window_notes(client, *, active_instances=None, observed_snapshot=None):
    """Drop gone App instances and openings absent from a complete successful raw observation."""
    with client.layout_lock:
        if active_instances is not None:
            for instance_id in list(client.window_notes):
                if instance_id not in active_instances:
                    del client.window_notes[instance_id]
        if observed_snapshot is not None:
            instance_id = observed_snapshot["instanceId"]
            notes = client.window_notes.get(instance_id)
            if notes is not None:
                openings = {view["viewInstanceId"] for view in observed_snapshot["views"]}
                for key in list(notes):
                    if key is not None and key not in openings:
                        del notes[key]
                if not notes:
                    del client.window_notes[instance_id]


def invocation_id(desktop_id, turn, call_id, console_slot=None):
    # The canonical encoding of this four-element JSON array uses compact separators.
    encoded = json.dumps([desktop_id, turn, call_id, console_slot], ensure_ascii=False, separators=(",", ":"))
    utf8 = encoded.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass").encode("utf-8", "backslashreplace")
    return base64.urlsafe_b64encode(hashlib.sha256(utf8).digest()).rstrip(b"=").decode("ascii")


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


CAPABILITIES = ["open", "close", "collapse", "expand", "collapseView", "expandView", "closeView", "inspectRef"]


def present_app(client, turn, snapshot, folded, budget_hints=(), *, include_app=True, installed=None,
                include_instruction=None, compact=None):
    views = []
    if include_app:
        for view in snapshot["views"]:
            key = view_key(view)
            if key in folded:
                views.append({"viewInstanceId": key, "kind": "collapsed", "note": folded[key]})
            elif not view.get("static") and view["id"] in budget_hints:
                views.append({"viewInstanceId": key, "kind": "hint"})
    entries = client.call("listApps") if installed is None else installed
    app = next(entry for entry in entries if entry.get("instanceId") == snapshot["instanceId"])
    catalog = {key: app[key] for key in ("installationId", "registrationId")}
    if None in folded:
        catalog.update(collapsed=True, note=folded[None])
    params = {
        "turnId": turn,
        "capabilities": CAPABILITIES,
        "catalog": [catalog],
        "apps": [{
            "appId": snapshot["appId"], "instanceId": snapshot["instanceId"], "views": views,
        }] if include_app else [],
    }
    if include_instruction is not None:
        params["includeInstruction"] = include_instruction
    if compact is not None:
        params["compact"] = compact
    return client.call("presentTurn", **params)


def model_messages(presented):
    contents = [presented.get("instruction"),
                *[view["content"] for view in presented["views"] if view.get("static")],
                presented["desktop"],
                *[view["content"] for view in presented["views"] if not view.get("static")]]
    return [{"role": "user", "content": text} for text in contents if text is not None]


def fits_example_request(presented):
    # A byte budget for this example's complete request. Model Hosts supply their own actual request meter.
    tools = [{key: tool[key] for key in ("name", "description", "schema")} for tool in presented["tools"]]
    return len(json.dumps({"messages": model_messages(presented), "tools": tools}).encode("utf-8")) <= 512 * 1024


def prepare_turn(client, app, *, budget_hints=(), fits=fits_example_request, include_instruction=None, compact=None):
    with turn_scope(client, keep_active=True) as turn:
        installed = client.call("listApps")
        prune_window_notes(client, active_instances={entry["instanceId"] for entry in installed if entry.get("instanceId")})
        with client.layout_lock:
            revision = client.layout_revision
            folded = dict(client.window_notes.get(app["instanceId"], {}))
        if None in folded:
            obtained = client.call("observe", turnId=turn, apps=[])
            if obtained["status"] != "observed":
                raise RuntimeError(obtained)
            snapshot = {"appId": app["appId"], "instanceId": app["instanceId"], "views": [], "tools": [], "refs": []}
            presented = present_app(client, turn, snapshot, folded, budget_hints, include_app=False,
                                    installed=installed, include_instruction=include_instruction, compact=compact)
        else:
            snapshot = observe_app(client, turn, app)
            prune_window_notes(client, observed_snapshot=snapshot)
            with client.layout_lock:
                if revision != client.layout_revision:
                    raise RuntimeError("The Host layout changed while preparing the request.")
                folded = dict(client.window_notes.get(app["instanceId"], {}))
            presented = present_app(client, turn, snapshot, folded, budget_hints, include_app=True,
                                    installed=installed, include_instruction=include_instruction, compact=compact)
        if presented.get("status") != "ready":
            raise RuntimeError(presented)
        if not fits(presented):
            raise RuntimeError("The chosen model request exceeds the Host budget.")
        with client.layout_lock:
            if revision != client.layout_revision:
                raise RuntimeError("The Host layout changed while preparing the request.")
            adopted = client.call("adoptTurn", turnId=turn, presentation=presented["adoption"])
        if adopted["status"] != "adopted" or adopted["turnId"] != turn:
            raise RuntimeError(adopted)
        if adopted["cleanupIssues"]:
            warnings.warn(f"Previous turn cleanup reported: {adopted['cleanupIssues']}", stacklevel=2)
        return turn, {**snapshot, "adoption": presented["adoption"]}, model_messages(presented), presented["tools"]


def close_only(client, app, target, invocation_id):
    """Close one opening after the caller has finished and released its model Turn."""
    if client.current_turn is not None:
        raise RuntimeError("Finish and release the current model turn before close-only preparation.")
    with turn_scope(client) as turn:
        snapshot = observe_app(client, turn, app)
        if not any((view["id"], view["viewInstanceId"]) == (target["viewId"], target["viewInstanceId"]) and view["canClose"]
                   for view in snapshot["views"]):
            raise RuntimeError("The original opening is no longer closable.")
        adopted = client.call("adoptTurn", turnId=turn, selection={"turnId": turn, "apps": [{
            "appId": snapshot["appId"], "instanceId": snapshot["instanceId"],
            "views": [], "refs": [], "closeViewIds": [target["viewId"]],
        }]})
        if adopted["status"] != "adopted" or adopted["turnId"] != turn:
            raise RuntimeError(adopted)
        return client.call("invoke", turnId=turn, kind="closeView", appId=app["appId"],
                           viewId=target["viewId"], invocationId=invocation_id)


def native_result(response):
    if response["kind"] == "rejected":
        return {"status": "rejected", "admitted": False, "issue": response["issue"]}
    if "removal" in response:
        return {**response["result"], "removal": response["removal"]}
    return response["result"] if "result" in response else response


def apply_window_tool(client, prepared, tool_name, *, app_id, invocation_id, view_id=None, note="", retained_note=None):
    turn, snapshot, _, _ = prepared
    args = {"app_id": app_id, **({"view_id": view_id} if view_id is not None else {})}
    if tool_name == "system-close_view":
        args["retained_note"] = "Closed view; no further details needed." if retained_note is None else retained_note
        return invoke(client, prepared, tool_name, invocation_id, **args)
    if tool_name.startswith("system-collapse_"):
        args["note"] = note
    route = next((route for route in snapshot["adoption"]["systemRoutes"] if route["name"] == tool_name), {})
    target = next((target for target in route.get("targets", [])
                   if target.get("appId") == app_id and target.get("viewId") == view_id), None)
    if target is None:
        return invoke(client, prepared, tool_name, invocation_id, **args)

    instance = target["instanceId"]
    key = target["viewInstanceId"] if "viewInstanceId" in target else None

    def propose(folded):
        state = {"appCollapsed": None in folded}
        if key is not None:
            state["viewCollapsed"] = key in folded
        return client.call("invokeNative", turnId=turn, name=tool_name, args=args, callId=invocation_id, windowState=state)

    with client.layout_lock:
        revision = client.layout_revision
        folded = dict(client.window_notes.get(instance, {}))
    proposed = propose(folded)
    if proposed["kind"] != "windowTransition":
        return native_result(proposed)
    expand = proposed["action"].startswith("expand")
    with client.layout_lock:
        if revision != client.layout_revision or client.current_turn != turn:
            return {"status": "rejected", "issue": {"code": "VIEW_STATE_CHANGED"}}
        if expand:
            installed = client.window_notes.get(instance)
            if installed is not None:
                installed.pop(key, None)
                if not installed:
                    del client.window_notes[instance]
        else:
            installed = client.window_notes.setdefault(instance, {})
            installed[key] = proposed["note"]
        client.layout_revision += 1
    return {"status": "succeeded"}


def invoke(client, prepared, tool_name, call_id, **args):
    return native_result(client.call("invokeNative", turnId=prepared[0], name=tool_name, args=args, callId=call_id))


def completed(receipt):
    if receipt["status"] != "completed" or not receipt["result"]["success"]:
        raise RuntimeError(receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bridge", default="./node_modules/.bin/aotui-stdio")
    parser.add_argument("--app", type=Path, default=Path(__file__).resolve().parent / "files")
    args = parser.parse_args()
    with TemporaryDirectory(prefix="aotui-python-") as temp, RuntimeClient(args.bridge, required=["standard-presentation"]) as client:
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
            completed(invoke(client, first, open_file, "open-a", args={"name": "a.txt"}))
            completed(invoke(client, first, open_file, "open-b", args={"name": "b.txt"}))
            assert client.call("releaseTurn", turnId=first[0]) == {"cleanupIssues": []}
            prepared = prepare_turn(client, app)
            assert sum(tool["name"] == edit for tool in prepared[3]) == 1
            target = next(view for view in prepared[1]["views"] if view["name"] == "b.txt")
            address = f"{app['appId']}.{target['id']}.text"
            assert invoke(client, prepared, "system-inspect_ref", "inspect-b", address=address, mode="value") == {
                "status": "ready", "value": "Bravo",
            }
            batch = client.call("readRefs", turnId=prepared[0], addresses=[address])
            assert batch["status"] == "ready" and [item["value"] for item in batch["refs"]] == ["Bravo"]
            receipt_id = invocation_id(client.desktop_id, prepared[0], "edit-b")
            receipt = completed(invoke(client, prepared, edit, "edit-b", view_id=target["id"], args={"expected": address, "text": "Bravo updated"}, refSlots=["expected"]))
            assert client.call("releaseTurn", turnId=prepared[0]) == {"cleanupIssues": []}
            shown = prepare_turn(client, app)
            assert receipt["turnId"] == prepared[0]
            assert receipt["invocationId"] == receipt_id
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
