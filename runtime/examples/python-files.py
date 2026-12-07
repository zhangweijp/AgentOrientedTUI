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
MAJOR = 9
MAX_LINE_BYTES = 16 * 1024 * 1024
FRAME_BYTES = 10 * 1024 * 1024
FRAME_NODES = 200_000
FRAME_DEPTH = 128
VIEW_TYPES_BYTES = 2 * 1024 * 1024
VIEW_TYPES_NODES = 20_000
VIEW_TYPES_DEPTH = 32
MAX_FILE_READ_BYTES = 16 * 1024 * 1024
MAX_TERMINAL_BYTES = 520 * 1024
MAX_SEQUENCE = 2**53 - 1
TEXT = {"type": "string"}
DIRECTORY = "directory"


def tool(name, description, properties):
    return {"name": name, "description": description,
            "inputSchema": {"type": "object", "properties": properties, "required": sorted(properties),
                            "additionalProperties": False}}


VIEW_TYPES = [
    {"name": DIRECTORY, "id": DIRECTORY, "multiplicity": "single", "contextual": False, "hasClose": False, "tools": [
        tool("open_file", "Open a file by its name in the directory.", {"name": TEXT}),
        tool("reload_a", "Read A.txt again.", {}),
        tool("disable_a", "Make A.txt read-only. Its current text remains available on its page.", {}),
    ]},
    {"name": "file", "multiplicity": "multiple", "contextual": True, "hasClose": True, "tools": [
        tool("edit", "Write exact text to the selected file.", {"text": TEXT}),
        tool("inspect_text", "Report the selected text value.", {"text": TEXT}),
    ]},
]
TOOLS = {view["name"]: {item["name"]: item for item in view["tools"]} for view in VIEW_TYPES}


def encode(message):
    return json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8", "backslashreplace")


class LineTooLarge(ValueError):
    pass


def check_encoded_size(value, remaining, *, max_nodes=None, max_depth=None, label="App JSONL packet"):
    """Charge the actual compact UTF-8 encoding, stopping at the first exceeded bound."""
    limit, nodes = remaining, 0

    def charge(size):
        nonlocal remaining
        remaining -= size
        if remaining < 0:
            raise LineTooLarge(f"{label}: limit {limit} UTF-8 bytes; required >= {limit - remaining}; reduce data and retry.")

    def walk(item, depth):
        nonlocal nodes
        nodes += 1
        if max_nodes is not None and nodes > max_nodes:
            raise LineTooLarge(f"{label}: limit {max_nodes} nodes; required >= {nodes}; reduce data and retry.")
        if max_depth is not None and depth > max_depth:
            raise LineTooLarge(f"{label}: limit {max_depth} levels; required >= {depth}; flatten data and retry.")
        if isinstance(item, str):
            charge(2)
            # Each code point needs at least one UTF-8 byte. Do not scan a
            # string which is already known not to fit.
            if len(item) > remaining:
                charge(len(item))
            for offset in range(0, len(item), 4096):
                charge(len(encode(item[offset:offset + 4096])) - 2)
        elif isinstance(item, dict):
            charge(2 + max(0, len(item) - 1) + len(item))
            if max_nodes is not None and nodes + len(item) > max_nodes:
                raise LineTooLarge(f"{label}: limit {max_nodes} nodes; required >= {nodes + len(item)}; reduce data and retry.")
            for key, child in item.items():
                # Object keys contribute encoded bytes, not value nodes.
                charge(2)
                if len(key) > remaining:
                    charge(len(key))
                for offset in range(0, len(key), 4096):
                    charge(len(encode(key[offset:offset + 4096])) - 2)
                walk(child, depth + 1)
        elif isinstance(item, (list, tuple)):
            charge(2 + max(0, len(item) - 1))
            if max_nodes is not None and nodes + len(item) > max_nodes:
                raise LineTooLarge(f"{label}: limit {max_nodes} nodes; required >= {nodes + len(item)}; reduce data and retry.")
            for child in item:
                walk(child, depth + 1)
        else:
            charge(len(encode(item)))

    walk(value, 0)
    return remaining


def check_frame_profile(frame, view_types, app_id, instance_id):
    """v9 default profile. This independent producer has already normalized its
    fixed schema declarations. Charge the actual raw and expanded data shapes,
    including each enabled route occurrence, before accepting an opening/epoch.
    """
    check_encoded_size(view_types, VIEW_TYPES_BYTES, max_nodes=VIEW_TYPES_NODES,
                       max_depth=VIEW_TYPES_DEPTH, label="App wire viewTypes")
    check_encoded_size(frame, FRAME_BYTES, max_nodes=FRAME_NODES, max_depth=FRAME_DEPTH, label="App wire frame")
    types = {item["name"]: item for item in view_types}
    tools, contexts, views, refs, openings = {}, {}, [], {}, {}
    for view in frame["views"]:
        view_id, mount = view["id"], view["viewInstanceId"]
        openings[view_id] = mount
        declaration = types[view["type"]]
        if "staticText" in declaration:
            views.append({**view, "name": view_id, "body": declaration["staticText"], "static": True,
                          "toolIds": [], "canClose": False})
            continue
        enabled = []
        by_name = {tool["name"]: tool for tool in declaration["tools"]}
        for name in view["tools"]:
            route = encode([app_id, view["type"], name]).decode("utf-8")
            tools.setdefault(route, {"id": route, "viewType": view["type"], "multiplicity": declaration["multiplicity"],
                                     **by_name[name]})
            enabled.append(route)
        if "context" in view:
            contexts[view_id] = view["context"]
        views.append({**{k: v for k, v in view.items() if k not in ("context", "tools")}, "toolIds": enabled})
    for ref in frame["refs"]:
        owner = ref["viewId"]
        mount = openings[owner]
        key = encode([owner, mount, ref["id"]]).decode("utf-8")
        refs[key] = {**{k: v for k, v in ref.items() if k != "viewId"},
                     "ownerViewId": owner, "ownerViewInstanceId": mount}
    draft = {"appId": app_id, "instanceId": instance_id, "sourceEpoch": frame["sourceEpoch"],
             "views": views, "refs": refs, "tools": tools, **({"viewContexts": contexts} if contexts else {})}
    check_encoded_size(draft, FRAME_BYTES, max_nodes=FRAME_NODES, max_depth=FRAME_DEPTH, label="App wire draft")


class Connection:
    def __init__(self, stdin=None, stdout=None):
        self.stdin = sys.stdin.buffer if stdin is None else stdin
        self.stdout = sys.stdout.buffer if stdout is None else stdout

    def send(self, message):
        check_encoded_size(message, MAX_LINE_BYTES)
        self.stdout.write(encode(message) + b"\n")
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
        self.epoch = 0
        self.exhausted = False
        self.frame = None
        self.fault = None
        self.a_writable = True
        self.stopping = False

    def edit_enabled(self, name):
        return name != "A.txt" or self.a_writable

    def update(self, reason, issue=None):
        self.connection.send({"type": "update", "appId": self.app_id, "instanceId": self.instance_id,
                              "reason": reason,
                              **({"sourceEpoch": self.epoch, "issue": issue} if issue is not None else {})})

    def request_attention(self):
        if "attention" in self.capabilities:
            self.connection.send({"type": "attention", "appId": self.app_id, "instanceId": self.instance_id})

    def publish(self, files, *, mount=None):
        if self.stopping:
            return problem("APP_STOPPED", "The App has stopped publishing.")
        if self.exhausted or self.epoch >= MAX_SEQUENCE:
            self.exhausted = True
            return problem("SNAPSHOT_CAPACITY", "The App exhausted its Commit sequence.")
        next_epoch = self.epoch + 1
        try:
            with os.scandir(self.folder) as entries:
                names = sorted(entry.name for entry in entries if is_file_name(entry.name) and entry.is_file(follow_symlinks=False))
            directory = f"Files: {', '.join(names) or 'none'}\nOpen files: {', '.join(files) or 'none'}"
            views = [{"id": DIRECTORY, "type": DIRECTORY, "name": DIRECTORY, "body": directory,
                      "viewInstanceId": "m:1", "tools": list(TOOLS[DIRECTORY]), "canClose": False}]
            refs = []
            for page in files.values():
                body = f"{page.name}\n{page.text}\n[Content](content)"
                tools = ["edit", "inspect_text"] if self.edit_enabled(page.name) else ["inspect_text"]
                views.append({"id": page.view_id, "type": "file", "name": page.name, "body": body,
                              "viewInstanceId": page.mount, "tools": tools, "canClose": True,
                              "context": {"name": page.name, "version": page.version}})
                refs.append({"viewId": page.view_id, "id": "content",
                             "valueSchema": TEXT, "value": page.text})
            frame = {"sourceEpoch": next_epoch, "views": views, "refs": refs}
            check_frame_profile(frame, VIEW_TYPES, self.app_id, self.instance_id)
            issue = None
        except LineTooLarge as failure:
            issue = problem("SNAPSHOT_CAPACITY", str(failure), "$.frame")
        except OSError:
            issue = problem("SNAPSHOT_INVALID", "Could not list the configured directory.")
        if issue is not None:
            self.epoch = next_epoch
            self.fault = issue
            if self.frame is not None:
                self.update("projection_failed", issue)
            return issue

        previous, recovered = self.frame, self.fault is not None
        self.epoch = next_epoch
        self.files, self.frame, self.fault = files, frame, None
        self.mounts = max(self.mounts, 1 if mount is None else mount)
        if previous is not None:
            self.update("projection_recovered" if recovered else "view_updated")
        return None

    def sample(self, request):
        if not set(request).issubset({"type", "id", "knownSourceEpoch"}) or not {"type", "id"}.issubset(request):
            return {"status": "failed", "issue": problem("APP_PROTOCOL_INVALID", "Expected an observe request.")}
        known = request.get("knownSourceEpoch")
        if "knownSourceEpoch" in request and (type(known) is not int or known < 1 or known > MAX_SEQUENCE):
            return {"status": "failed", "issue": problem("APP_PROTOCOL_INVALID", "Expected a positive knownSourceEpoch.")}
        if self.stopping or self.frame is None:
            return {"status": "failed", "issue": self.fault or problem("SNAPSHOT_UNAVAILABLE", "No healthy Frame.")}
        if self.fault is not None:
            return {"status": "projection_failed", "sourceEpoch": self.epoch, "issue": self.fault}
        if known is not None and self.frame["sourceEpoch"] == known:
            return {"status": "unchanged", "sourceEpoch": known}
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
                data = handle.read(MAX_FILE_READ_BYTES + 1)
                if len(data) > MAX_FILE_READ_BYTES:
                    raise FileError("SNAPSHOT_CAPACITY", "The file exceeds this App’s bounded file read.")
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
            previous = handle.read(MAX_FILE_READ_BYTES + 1)
            stat = os.fstat(handle.fileno())
            if stat.st_nlink != 1:
                raise FileError("FILE_SHARED", "This file has multiple hard links and is available for reading only.")
            if len(previous) > MAX_FILE_READ_BYTES or file_version(stat, previous) != expected_version:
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
        operation, view_id, mount, view_type = (
            request.get(key) for key in ("operation", "viewId", "viewInstanceId", "viewType")
        )
        required = {"type", "id", "appId", "instanceId", "viewId", "viewInstanceId", "viewType", "operation"}
        if operation == "tool":
            required |= {"tool", "input"}
        if view_type == "file":
            required.add("context")
        if (operation not in ("tool", "closeView") or set(request) != required
                or not all(isinstance(value, str) and value for value in (view_id, mount, view_type))):
            return refuse("E_INVALID_ARGS", "Expected an original opening and one operation.")

        context = request.get("context")
        if view_type == "file" and (not isinstance(context, dict) or set(context) != {"name", "version"}
                or not all(isinstance(value, str) and value for value in context.values())):
            return refuse("E_INVALID_ARGS", "Invalid original file Context.")
        if operation == "tool":
            name, inputs = request["tool"], request["input"]
            tools = TOOLS.get(view_type, {})
            if not isinstance(name, str) or name not in tools:
                return refuse("TOOL_SOURCE_CONFLICT", "Unknown ViewType operation.")
            declared = tools[name]["inputSchema"]
            if (not isinstance(inputs, dict) or set(inputs) != set(declared["required"])
                    or any(not isinstance(item, str) for item in inputs.values())):
                return refuse("E_INVALID_ARGS", "The final business parameters do not match the Tool Schema.")
        elif view_type != "file":
            return refuse("VIEW_CLOSE_NOT_GRANTED", "Unknown ViewType close operation.")

        if view_type == "file":
            page = self.files.get(context["name"])
            if page is None or page.view_id != view_id or page.mount != mount:
                return refuse("VIEW_INSTANCE_REVOKED", "The receiving file page closed or was replaced.")
        elif (view_type, view_id, mount) != (DIRECTORY, DIRECTORY, "m:1") or self.frame is None:
            return refuse("VIEW_INSTANCE_REVOKED", "The receiving directory page is unavailable.")
        if operation == "closeView":
            files = self.files.copy()
            del files[context["name"]]
            issue = self.publish(files)
            return completed(error(issue) if issue is not None else {"success": True})
        try:
            return completed(self.perform(name, context, inputs))
        except FileError as failure:
            return completed(error(failure.issue))
        except (OSError, EOFError):
            return {"status": "unknown", "issue": problem("ACTION_OUTCOME_UNKNOWN", "The file operation outcome could not be confirmed.")}

    def perform(self, name, context, inputs):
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
            version = self.write_file(context["name"], context["version"], text)
            page = self.files[context["name"]]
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
    def valid_names(values):
        return (isinstance(values, list) and all(isinstance(name, str) and name for name in values)
                and len(set(values)) == len(values))

    offered, required = hello.get("capabilities", []), hello.get("requires", [])
    if (set(hello) - {"type", "protocol", "major", "capabilities", "requires"}
            or not valid_names(offered) or not valid_names(required)):
        return
    negotiated = set(offered).intersection(capabilities)
    if not set(required).union(requires).issubset(negotiated):
        return
    request = peer.read()
    if (not isinstance(request, dict) or request.get("type") != "initialize" or
            any(not isinstance(request.get(key), str) or not request[key] for key in ("id", "appId", "instanceId", "desktopId", "name"))):
        return
    identity = {key: request[key] for key in ("appId", "instanceId")}

    def reply(id_, status, **data):
        try:
            peer.send({"type": "reply", "id": id_, **identity, "status": status, **data})
        except LineTooLarge:
            if status != "done" or "frame" not in data:
                raise
            peer.send({"type": "reply", "id": id_, **identity, "status": "failed", "issue": problem(
                "TRANSPORT_MESSAGE_TOO_LARGE", "The current Frame exceeds the App JSONL send limit.")})

    app = None
    opened = False
    if (set(request) - {"config"} != {"type", "id", *identity, "desktopId", "name", "toolsEnabled", "capabilities"}
            or type(request["toolsEnabled"]) is not bool or not valid_names(request["capabilities"])
            or set(request["capabilities"]) != negotiated):
        reply(request["id"], "failed", issue=problem("APP_PROTOCOL_INVALID", "Invalid App initialization packet."))
    else:
        try:
            app = app_type(peer, request)
        except (ValueError, OSError) as failure:
            reply(request["id"], "failed", issue=problem("APP_CONFIG_INVALID", str(failure), "$.config.folder"))
        else:
            reply(request["id"], "ready")

    while (request := peer.read()) is not None:
        if not isinstance(request, dict) or not isinstance(request.get("id"), str) or not request["id"]:
            continue
        kind, id_ = request.get("type"), request["id"]
        if kind in ("open", "stop", "close") and set(request) != {"type", "id"}:
            reply(id_, "failed", issue=problem("APP_PROTOCOL_INVALID", "Unexpected request fields."))
        elif kind == "stop":
            if app:
                app.stopping = True
            reply(id_, "done")
        elif kind == "close":
            if app:
                app.stopping = True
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
                     if opened else app.publish(app.files))
            opened = True
            if issue is None:
                reply(id_, "done", frame=app.frame, viewTypes=VIEW_TYPES)
            else:
                reply(id_, "failed", issue=issue)
        elif kind == "observe":
            reply(id_, **app.sample(request))
        elif kind == "invoke":
            terminal = app.invoke(request)
            if terminal["status"] == "completed":
                try:
                    check_encoded_size(terminal, MAX_TERMINAL_BYTES)
                except LineTooLarge:
                    terminal = {"status": "unknown", "issue": problem(
                        "ACTION_OUTCOME_UNKNOWN", "The operation result exceeds the terminal data boundary.")}
            reply(id_, "tool", terminal=terminal)
        else:
            reply(id_, "failed", issue=problem("APP_PROTOCOL_INVALID", "Unknown App request."))



if __name__ == "__main__":
    run()
