#!/usr/bin/env python3
"""A standard-library AOTUI App that opens and edits files in a Host-selected directory."""

import json
import os
from dataclasses import dataclass, replace
from hashlib import sha256
from pathlib import Path
from stat import S_ISREG
import sys


PROTOCOL = "aotui-app"
MAJOR = 3
MAX_LINE_BYTES = 16 * 1024 * 1024
MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
MAX_SNAPSHOT_NODES = 100_000
MAX_TERMINAL_BYTES = 520 * 1024
MAX_SEQUENCE = 2**53 - 1
TEXT = {"type": "string"}
DIRECTORY = "directory"


def tool(name, description, properties):
    return {"name": name, "description": description,
            "inputSchema": {"type": "object", "properties": properties, "required": sorted(properties),
                            "additionalProperties": False}}


VIEW_TYPES = [
    {"name": DIRECTORY, "id": DIRECTORY, "multiplicity": "single", "tools": [
        tool("open_file", "Open a file by its name in the directory.", {"name": TEXT}),
        tool("reload_a", "Read A.txt again.", {}),
        tool("disable_a", "Make A.txt read-only and restrict its Ref to its own page.", {}),
    ]},
    {"name": "file", "multiplicity": "multiple", "tools": [
        tool("edit", "Write exact text to the selected file.", {"text": TEXT}),
        tool("inspect_text", "Report the selected text value.", {"text": TEXT}),
    ]},
]
VIEW_TYPES_BY_NAME = {view["name"]: view for view in VIEW_TYPES}
TOOLS = {view["name"]: {item["name"]: item for item in view["tools"]} for view in VIEW_TYPES}


def encode(message):
    return json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8", "backslashreplace")


def json_nodes(value):
    if isinstance(value, dict):
        return 1 + sum(json_nodes(item) for item in value.values())
    if isinstance(value, list):
        return 1 + sum(json_nodes(item) for item in value)
    return 1


def logical_frame_issue(app_id, instance_id, views, refs, first):
    # This example has only ordinary views and string Refs. Measure their
    # full logical form, including the shared tools and each Ref owner.
    logical_views, logical_refs, logical_tools, openings = [], {}, {}, {}
    for view in views:
        view_type = view["type"]
        openings[view["id"]] = view["viewInstanceId"]
        tool_ids = []
        for name in view["tools"]:
            tool_id = encode([app_id, view_type, name]).decode("utf-8")
            tool_ids.append(tool_id)
            if tool_id not in logical_tools:
                logical_tools[tool_id] = {**TOOLS[view_type][name], "id": tool_id, "viewType": view_type,
                                          "multiplicity": VIEW_TYPES_BY_NAME[view_type]["multiplicity"]}
        logical_view = {key: value for key, value in view.items() if key != "tools"}
        logical_views.append({**logical_view, "toolIds": tool_ids})
    for ref in refs:
        view_id, ref_id = ref["viewId"], ref["id"]
        mount = openings[view_id]
        key = encode([view_id, mount, ref_id]).decode("utf-8")
        logical_refs[key] = {"id": ref_id, "ownerViewId": view_id, "ownerViewInstanceId": mount,
                             "scope": ref["scope"], "valueSchema": ref["valueSchema"],
                             "target": {"kind": "snapshot-value", "payload": ref["value"]}}
    logical = {"schemaVersion": 10, "appId": app_id, "instanceId": instance_id,
               "views": logical_views, "refs": logical_refs, "tools": logical_tools}
    if first:
        logical["viewTypes"] = VIEW_TYPES
    # Epoch and capture time count as two JSON nodes. Delivery metadata does
    # not contribute to the logical byte boundary.
    if json_nodes(logical) + 2 > MAX_SNAPSHOT_NODES:
        return problem("SNAPSHOT_SERIALIZATION_ERROR", "The complete file projection exceeds the JSON node boundary.")
    if len(encode(logical)) > MAX_SNAPSHOT_BYTES:
        return problem("SNAPSHOT_CAPACITY", "The complete file projection exceeds the data boundary.")
    return None


class Connection:
    def __init__(self, stdin=None, stdout=None):
        self.stdin = sys.stdin.buffer if stdin is None else stdin
        self.stdout = sys.stdout.buffer if stdout is None else stdout

    def send(self, message):
        wire = encode(message)
        if len(wire) > MAX_LINE_BYTES:
            raise ValueError("App packet exceeded the JSONL transport limit.")
        self.stdout.write(wire + b"\n")
        self.stdout.flush()

    def read(self):
        line = self.stdin.readline(MAX_LINE_BYTES + 2)
        if len(line.removesuffix(b"\n")) > MAX_LINE_BYTES:
            raise ValueError("Runtime packet exceeded the JSONL transport limit.")
        return json.loads(line.decode("utf-8")) if line else None


@dataclass(frozen=True)
class FilePage:
    name: str
    view_id: str
    mount: str
    text: str
    version: str


@dataclass(frozen=True)
class Binding:
    view_type: str
    mount: str
    tools: frozenset
    file_name: str | None = None
    file_version: str | None = None


def problem(code, message, path=None):
    return {"code": code, "message": message, **({"path": path} if path is not None else {})}


def error(issue):
    return {"success": False, "error": {
        "code": issue["code"], "message": issue["message"],
        **({"context": {"path": issue["path"]}} if "path" in issue else {}),
    }}


def refuse(code, message, path=None):
    return {"status": "rejected", "issue": problem(code, message, path)}


def completed(result):
    return {"status": "completed", "result": result}


class FileError(Exception):
    def __init__(self, code, message, path=None):
        super().__init__(message)
        self.issue = problem(code, message, path)


def is_file_name(name):
    if name in ("", ".", "..") or name.lower() == "writes.jsonl" or any(c in name for c in ("/", "\\", "\x00")):
        return False
    try:
        name.encode("utf-8")
    except UnicodeError:
        return False
    return True


def file_version(stat, payload):
    return ":".join(str(value) for value in (
        stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, sha256(payload).hexdigest(),
    ))


class FilesApp:
    def __init__(self, connection, request):
        self.connection = connection
        self.app_id = request["appId"]
        self.instance_id = request["instanceId"]
        self.tools_enabled = request["toolsEnabled"]
        self.capabilities = request["capabilities"]
        config = request.get("config", {})
        folder = config.get("folder") if isinstance(config, dict) else None
        if not isinstance(folder, str) or not folder:
            raise ValueError("Set config.folder to the directory to open.")
        self.folder = Path(folder).resolve()
        self.files = {}
        self.mounts = 0
        self.frame = None
        self.bindings = {}
        self.samples = {}
        self.fault = None
        self.a_writable = True
        self.stopping = False

    def edit_enabled(self, name):
        return name != "A.txt" or self.a_writable

    def scope(self, name):
        return "public" if self.edit_enabled(name) else "private"

    def update(self, reason, issue=None):
        self.connection.send({"type": "update", "appId": self.app_id, "instanceId": self.instance_id,
                              "reason": reason, **({"issue": issue} if issue is not None else {})})

    def request_attention(self):
        if "attention" in self.capabilities:
            self.connection.send({"type": "attention", "appId": self.app_id, "instanceId": self.instance_id})

    def publish(self, files, *, mount=None):
        if self.stopping:
            return problem("APP_STOPPED", "The App has stopped publishing.")
        try:
            with os.scandir(self.folder) as entries:
                names = sorted(entry.name for entry in entries if is_file_name(entry.name) and entry.is_file(follow_symlinks=False))
            directory = f"Files: {', '.join(names) or 'none'}\nOpen files: {', '.join(files) or 'none'}"
            views = [{"id": DIRECTORY, "type": DIRECTORY, "name": DIRECTORY, "body": directory,
                      "viewInstanceId": "m:1", "tools": list(TOOLS[DIRECTORY]), "canClose": False}]
            refs = []
            bindings = {DIRECTORY: Binding(DIRECTORY, "m:1", frozenset(TOOLS[DIRECTORY]))}
            for page in files.values():
                scope = self.scope(page.name)
                body = f"{page.name}\n{page.text}\n[Content]({scope} content: string)"
                tools = ["edit", "inspect_text"] if self.edit_enabled(page.name) else ["inspect_text"]
                views.append({"id": page.view_id, "type": "file", "name": page.name, "body": body,
                              "viewInstanceId": page.mount, "tools": tools, "canClose": True})
                refs.append({"viewId": page.view_id, "id": "content", "scope": scope,
                             "valueSchema": TEXT, "value": page.text})
                bindings[page.view_id] = Binding("file", page.mount, frozenset(tools), page.name, page.version)
            epoch = 1 if self.frame is None else self.frame["sourceEpoch"] + 1
            frame = {"sourceEpoch": epoch, "views": views, "refs": refs}
            issue = (problem("SNAPSHOT_CAPACITY", "The App exhausted its Commit sequence.") if epoch > MAX_SEQUENCE
                     else logical_frame_issue(self.app_id, self.instance_id, views, refs, self.frame is None))
        except OSError:
            issue = problem("SNAPSHOT_INVALID", "Could not list the configured directory.")
        if issue is not None:
            self.fault = issue
            if self.frame is not None:
                self.update("projection_failed", issue)
            return issue

        previous, recovered = self.frame, self.fault is not None
        self.files, self.frame, self.bindings, self.fault = files, frame, bindings, None
        self.mounts = max(self.mounts, 1 if mount is None else mount)
        if previous is not None:
            self.update("projection_recovered" if recovered else "view_updated")
        return None

    def sample(self, request):
        retain, id_ = request.get("retain"), request["id"]
        if type(retain) is not bool or set(request) != {"type", "id", "retain"} or id_ in self.samples:
            return {"status": "failed", "issue": problem("APP_PROTOCOL_INVALID", "Expected a fresh sample request.")}
        if self.stopping or self.fault is not None or self.frame is None:
            return {"status": "failed", "issue": self.fault or problem("SNAPSHOT_UNAVAILABLE", "No healthy Frame.")}
        if retain:
            # The current execution bindings were installed together with frame.
            # Every later Commit builds a fresh dictionary and immutable bindings.
            self.samples[id_] = self.bindings
        return {"status": "done", "frame": self.frame}

    def open_regular_file(self, name, mode):
        unavailable = f"{name!r} is not an available regular file in this directory."
        if not is_file_name(name):
            raise FileError("FILE_UNAVAILABLE", "Select a regular file by its exact name in the directory.")

        def opener(path, flags):
            with os.scandir(self.folder) as entries:
                entry = next((entry for entry in entries if entry.name == name), None)
                if entry is None or not entry.is_file(follow_symlinks=False):
                    raise FileError("FILE_UNAVAILABLE", unavailable)
                listed = entry.stat(follow_symlinks=False)
            fd = os.open(path, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
            try:
                opened = os.fstat(fd)
                if not S_ISREG(opened.st_mode) or not os.path.samestat(listed, opened):
                    raise FileError("FILE_UNAVAILABLE", unavailable)
            except BaseException:
                os.close(fd)
                raise
            return fd

        try:
            return open(self.folder / name, mode, opener=opener)
        except OSError as failure:
            raise FileError("FILE_UNAVAILABLE", unavailable) from failure

    def read_file(self, name):
        try:
            with self.open_regular_file(name, "rb") as handle:
                data = handle.read(MAX_SNAPSHOT_BYTES + 1)
                if len(data) > MAX_SNAPSHOT_BYTES:
                    raise FileError("SNAPSHOT_CAPACITY", "The file is larger than a complete projection can hold.")
                return data.decode("utf-8"), file_version(os.fstat(handle.fileno()), data)
        except (OSError, UnicodeError) as failure:
            raise FileError("FILE_UNAVAILABLE", f"Could not read {name!r} as UTF-8.") from failure

    def write_file(self, name, expected_version, text):
        if not self.edit_enabled(name):
            raise FileError("FILE_READ_ONLY", "The selected file is currently read-only.")
        if self.files[name].version != expected_version:
            raise FileError("FILE_CHANGED", "The selected file changed. Refresh the page before editing.")
        try:
            data = text.encode("utf-8")
        except UnicodeEncodeError as failure:
            raise FileError("FILE_TEXT_ENCODING", "The replacement text must be valid Unicode.", '$["text"]') from failure
        with self.open_regular_file(name, "r+b") as handle:
            previous = handle.read(MAX_SNAPSHOT_BYTES + 1)
            stat = os.fstat(handle.fileno())
            if stat.st_nlink != 1:
                raise FileError("FILE_SHARED", "This file has multiple hard links and is available for reading only.")
            if len(previous) > MAX_SNAPSHOT_BYTES or file_version(stat, previous) != expected_version:
                raise FileError("FILE_CHANGED", "The selected file changed. Refresh the page before editing.")
            handle.seek(0)
            if handle.write(data) != len(data):
                raise OSError("The file write did not finish.")
            handle.truncate()
            handle.flush()
            return file_version(os.fstat(handle.fileno()), data)

    def open_file(self, name):
        if name in self.files:
            with self.open_regular_file(name, "rb"):
                return {"success": True, "data": {"view_id": self.files[name].view_id}}
        sequence = self.mounts + 1
        if sequence > MAX_SEQUENCE:
            return error(problem("SNAPSHOT_CAPACITY", "The App exhausted its opening identity sequence."))
        text, version = self.read_file(name)
        page = FilePage(name, f"doc_{sequence}", f"m:{sequence}", text, version)
        issue = self.publish({**self.files, name: page}, mount=sequence)
        return error(issue) if issue is not None else {"success": True, "data": {"view_id": page.view_id}}

    def invoke(self, request):
        if request.get("appId") != self.app_id or request.get("instanceId") != self.instance_id:
            return refuse("APP_INSTANCE_MISMATCH", "The request belongs to another App instance.")
        if self.stopping or not self.tools_enabled:
            return refuse("TOOL_EXECUTION_UNAVAILABLE", "This App is not accepting operations.")
        operation, sample_id, view_id = (request.get(key) for key in ("operation", "sampleId", "viewId"))
        required = {"type", "id", "appId", "instanceId", "sampleId", "viewId", "operation"}
        if operation == "tool":
            required |= {"tool", "input"}
        if (operation not in ("tool", "closeView") or set(request) != required
                or not isinstance(sample_id, str) or not sample_id or not isinstance(view_id, str) or not view_id):
            return refuse("E_INVALID_ARGS", "Expected an original sample, a receiving View and one operation.")
        sample = self.samples.get(sample_id)
        if sample is None:
            return refuse("SNAPSHOT_UNAVAILABLE", "The operation has no retained sample.")
        original, live = sample.get(view_id), self.bindings.get(view_id)
        if original is None:
            return refuse("TOOL_SOURCE_CONFLICT", "The receiving View was absent from the original sample.")
        if live is None or live.mount != original.mount:
            return refuse("VIEW_INSTANCE_REVOKED", "The receiving file page closed or was replaced.")
        if operation == "closeView":
            if original.file_name is None:
                return refuse("VIEW_CLOSE_NOT_GRANTED", "The sampled View has no close action.")
            files = self.files.copy()
            del files[original.file_name]
            issue = self.publish(files)
            return completed(error(issue) if issue is not None else {"success": True})

        route, inputs = request["tool"], request["input"]
        if (not isinstance(route, dict) or set(route) != {"viewType", "name"} or
                route["viewType"] != original.view_type or not isinstance(route["name"], str) or
                route["name"] not in TOOLS[original.view_type]):
            return refuse("TOOL_SOURCE_CONFLICT", "Unknown ViewType operation.")
        name = route["name"]
        if name not in original.tools:
            return refuse("TOOL_UNAVAILABLE", "The sampled View did not enable this operation.")
        declared = TOOLS[original.view_type][name]["inputSchema"]
        if (not isinstance(inputs, dict) or set(inputs) != set(declared["required"])
                or any(not isinstance(item, str) for item in inputs.values())):
            return refuse("E_INVALID_ARGS", "The final business parameters do not match the Tool Schema.")
        try:
            return completed(self.perform(name, original, inputs))
        except FileError as failure:
            return completed(error(failure.issue))
        except (OSError, EOFError):
            return {"status": "unknown", "issue": problem("ACTION_OUTCOME_UNKNOWN", "The file operation outcome could not be confirmed.")}

    def perform(self, name, original, inputs):
        if name == "open_file":
            return self.open_file(inputs["name"])
        if name == "inspect_text":
            return {"success": True, "data": {"text": inputs["text"]}}
        if name == "reload_a":
            if "A.txt" not in self.files:
                return self.open_file("A.txt")
            current = self.files["A.txt"]
            text, version = self.read_file(current.name)
            self.files = {**self.files, current.name: replace(current, text=text, version=version)}
        elif name == "disable_a":
            self.a_writable = False
        else:
            text = inputs["text"]
            version = self.write_file(original.file_name, original.file_version, text)
            page = self.files[original.file_name]
            self.files = {**self.files, page.name: replace(page, text=text, version=version)}
        issue = self.publish(self.files)
        if issue is not None:
            return {"success": True, "data": {**({"saved": True} if name == "edit" else {}), "projection": issue["code"]}}
        return {"success": True}


def run(app_type=FilesApp, connection=None, protocol=PROTOCOL, major=MAJOR,
        capabilities=("attention",), requires=()):
    peer = connection or Connection()
    hello = peer.read()
    if hello is None:
        return
    peer.send({"type": "hello", "protocol": protocol, "major": major, "capabilities": capabilities, "requires": requires})
    if not isinstance(hello, dict) or hello.get("type") != "hello" or hello.get("protocol") != protocol or hello.get("major") != major:
        return
    if any(name not in capabilities for name in hello.get("requires", ())) or any(name not in hello.get("capabilities", ()) for name in requires):
        return
    request = peer.read()
    if (not isinstance(request, dict) or request.get("type") != "initialize" or
            any(not isinstance(request.get(key), str) or not request[key] for key in ("id", "appId", "instanceId", "desktopId", "name"))):
        return
    identity = {key: request[key] for key in ("appId", "instanceId")}

    def reply(id_, status, **data):
        peer.send({"type": "reply", "id": id_, **identity, "status": status, **data})

    app = None
    try:
        if (set(request) - {"config"} != {"type", "id", *identity, "desktopId", "name", "toolsEnabled", "capabilities"}
                or type(request["toolsEnabled"]) is not bool or not isinstance(request["capabilities"], list)
                or any(name not in capabilities for name in request["capabilities"])):
            raise ValueError("Invalid App initialization packet.")
        app = app_type(peer, request)
    except (ValueError, OSError) as failure:
        reply(request["id"], "failed", issue=problem("APP_CONFIG_INVALID", str(failure), "$.config.folder"))
    else:
        reply(request["id"], "ready")

    while (request := peer.read()) is not None:
        if not isinstance(request, dict) or not isinstance(request.get("id"), str) or not request["id"]:
            continue
        kind, id_ = request.get("type"), request["id"]
        if kind == "releaseSample":
            if app and set(request) == {"type", "id"}:
                app.samples.pop(id_, None)
        elif kind == "stop":
            if app:
                app.stopping = True
            reply(id_, "done")
        elif kind == "close":
            if app:
                app.stopping = True
                app.samples.clear()
            reply(id_, "done", cleanup={"status": "not-required"})
            return
        elif app is None:
            issue = problem("APP_STOPPED", "The App did not initialize.")
            if kind == "invoke":
                reply(id_, "tool", terminal={"status": "rejected", "issue": issue})
            else:
                reply(id_, "failed", issue=issue)
        elif kind == "open":
            issue = (problem("APP_ALREADY_OPEN", "The App already opened.")
                     if app.frame is not None else app.publish(app.files))
            if issue is None:
                reply(id_, "done", frame=app.frame, viewTypes=VIEW_TYPES)
            else:
                reply(id_, "failed", issue=issue)
        elif kind == "observe":
            reply(id_, **app.sample(request))
        elif kind == "invoke":
            terminal = app.invoke(request)
            if terminal["status"] == "completed" and len(encode(terminal)) > MAX_TERMINAL_BYTES:
                terminal = {"status": "unknown", "issue": problem(
                    "ACTION_OUTCOME_UNKNOWN", "The operation result exceeds the terminal data boundary.")}
            reply(id_, "tool", terminal=terminal)


if __name__ == "__main__":
    run()
