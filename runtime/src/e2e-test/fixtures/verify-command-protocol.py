"""Run the installed-style reference App as a real v9 JSONL peer."""

from io import BytesIO
import json
import os
from pathlib import Path
from runpy import run_path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


PROGRAM = Path(__file__).resolve().parents[3] / "examples" / "python-files.py"
IDENTITY = {"appId": "files", "instanceId": "run-1"}
APP_MAJOR = 9


def request(kind, id_, **detail):
    return {"type": kind, "id": id_, **detail}


def invoke(id_, observation, view, tool_name, **arguments):
    def from_reply(replies):
        opening = next(page for page in replies[observation]["frame"]["views"] if page["id"] == view)
        return invoke_opening(id_, opening, tool_name, **arguments)
    return from_reply


def invoke_opening(id_, opening, tool_name, **arguments):
    operation = "closeView" if tool_name is None else "tool"
    detail = {} if tool_name is None else {"tool": tool_name, "input": arguments}
    if "context" in opening:
        detail["context"] = opening["context"]
    return request("invoke", id_, **IDENTITY, viewId=opening["id"], viewInstanceId=opening["viewInstanceId"],
                   viewType=opening["type"], operation=operation, **detail)


def observe(id_):
    return request("observe", id_)


class CommandProtocol(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory(prefix="aotui-command-v9-"))
        self.folder = Path(directory)
        (self.folder / "A.txt").write_text("Alpha", encoding="utf-8")
        (self.folder / "B.txt").write_text("Beta", encoding="utf-8")

    def talk(self, *requests, tools_enabled=True, major=APP_MAJOR):
        hello = {"type": "hello", "protocol": "aotui-app", "major": major, "capabilities": ["attention"], "requires": []}
        start = request("initialize", "init", **IDENTITY, desktopId="desktop", name="Files",
                        config={"folder": str(self.folder)}, toolsEnabled=tools_enabled, capabilities=["attention"])
        replies, packets = {}, []
        with subprocess.Popen([sys.executable, "-u", PROGRAM], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True, encoding="utf-8") as process:
            def send(value):
                process.stdin.write(json.dumps(value) + "\n")
                process.stdin.flush()
            send(hello)
            self.assertEqual(json.loads(process.stdout.readline()), {**hello, "major": APP_MAJOR})
            if major == APP_MAJOR:
                for item in (start, request("open", "open"), *requests, request("stop", "stop"), request("close", "close")):
                    call = item(replies) if callable(item) else item
                    send(call)
                    while True:
                        line = process.stdout.readline()
                        self.assertTrue(line, f"Missing reply for {call['id']}")
                        packet = json.loads(line)
                        packets.append(packet)
                        self.assertIn(packet["type"], ("reply", "update", "attention"))
                        self.assertTrue(all(packet.get(key) == value for key, value in IDENTITY.items()))
                        if packet["type"] == "reply":
                            self.assertEqual(packet["id"], call["id"])
                            replies[packet["id"]] = packet
                            break
            process.stdin.close()
            self.assertEqual(process.wait(timeout=10), 0)
        if major == APP_MAJOR:
            self.assertEqual(replies["init"]["status"], "ready")
            self.assertEqual(replies["stop"]["status"], "done")
            self.assertEqual(replies["close"]["cleanup"]["status"], "not-required")
        return replies, packets

    def assert_terminal(self, replies, id_, status, code=None):
        reply = replies[id_]
        self.assertEqual(reply["status"], "tool")
        terminal = reply["terminal"]
        self.assertEqual(terminal["status"], status)
        if code is not None:
            error = terminal["result"]["error"] if status == "completed" else terminal["issue"]
            self.assertEqual(error["code"], code)
        return terminal

    def test_requires_matching_major_and_declares_view_types_once(self):
        rejected, _ = self.talk(major=APP_MAJOR + 1)
        self.assertEqual(rejected, {})
        replies, _ = self.talk(observe("preview"), observe("sample"),
                               request("observe", "unknown-field", unexpected=True),
                               request("example.unknownRequest", "unknown-request"))
        self.assertEqual(replies["open"]["frame"], replies["preview"]["frame"])
        self.assertEqual(replies["open"]["frame"], replies["sample"]["frame"])
        self.assertEqual(replies["open"]["viewTypes"][0]["id"], "directory")
        self.assertEqual(replies["open"]["viewTypes"][1]["multiplicity"], "multiple")
        self.assertNotIn("viewTypes", replies["sample"])
        self.assertNotIn("viewTypes", replies["preview"])
        self.assertEqual(replies["unknown-field"]["issue"]["code"], "APP_PROTOCOL_INVALID")
        self.assertEqual(replies["unknown-request"]["issue"]["code"], "APP_PROTOCOL_INVALID")

    def test_conditional_observe_known_source_epoch_and_validation(self):
        replies, _ = self.talk(
            request("observe", "hit-unchanged", knownSourceEpoch=1),
            request("observe", "miss-other-epoch", knownSourceEpoch=99),
            request("observe", "bad-zero", knownSourceEpoch=0),
            request("observe", "bad-bool", knownSourceEpoch=True),
            request("observe", "bad-str", knownSourceEpoch="1"),
            invoke("open-a", "open", "directory", "open_file", name="A.txt"),
            request("observe", "changed-after-open", knownSourceEpoch=1),
            request("observe", "hit-epoch-2", knownSourceEpoch=2),
        )
        self.assertEqual(replies["hit-unchanged"], {
            "type": "reply", "id": "hit-unchanged", **IDENTITY, "status": "unchanged", "sourceEpoch": 1,
        })
        self.assertEqual(replies["miss-other-epoch"]["status"], "done")
        self.assertEqual(replies["miss-other-epoch"]["frame"]["sourceEpoch"], 1)
        for bad in ("bad-zero", "bad-bool", "bad-str"):
            self.assertEqual(replies[bad]["status"], "failed")
            self.assertEqual(replies[bad]["issue"]["code"], "APP_PROTOCOL_INVALID")
        self.assertEqual(replies["changed-after-open"]["status"], "done")
        self.assertEqual(replies["changed-after-open"]["frame"]["sourceEpoch"], 2)
        self.assertEqual(replies["hit-epoch-2"], {
            "type": "reply", "id": "hit-epoch-2", **IDENTITY, "status": "unchanged", "sourceEpoch": 2,
        })

    def test_rejects_unknown_invocation_fields_and_wrong_receiver_identity(self):
        valid = invoke("unused", "open", "directory", "open_file", name="A.txt")
        replies, _ = self.talk(
            lambda replies: {**valid(replies), "id": "foreign", "instanceId": "other"},
            lambda replies: {**valid(replies), "id": "unknown-field", "unexpected": True},
            lambda replies: {**valid(replies), "id": "context", "context": {}},
            lambda replies: {**valid(replies), "id": "closed", "viewInstanceId": "m:999"},
            observe("latest"))
        self.assert_terminal(replies, "foreign", "rejected", "APP_INSTANCE_MISMATCH")
        self.assert_terminal(replies, "unknown-field", "rejected", "E_INVALID_ARGS")
        self.assert_terminal(replies, "context", "rejected", "E_INVALID_ARGS")
        self.assert_terminal(replies, "closed", "rejected", "VIEW_INSTANCE_REVOKED")
        self.assertEqual(replies["latest"]["frame"], replies["open"]["frame"])

    def test_disabled_tools_and_close_are_refused_at_producer(self):
        replies, _ = self.talk(observe("sample"), invoke("open-a", "sample", "directory", "open_file", name="A.txt"),
                               invoke("close-directory", "sample", "directory", None), tools_enabled=False)
        self.assert_terminal(replies, "open-a", "rejected", "TOOL_EXECUTION_UNAVAILABLE")
        self.assert_terminal(replies, "close-directory", "rejected", "TOOL_EXECUTION_UNAVAILABLE")

    def test_ref_freezing_permission_and_opening_identity(self):
        replies, _ = self.talk(
            observe("directory"),
            invoke("open-a", "directory", "directory", "open_file", name="A.txt"),
            invoke("open-b", "directory", "directory", "open_file", name="B.txt"),
            observe("both"),
            invoke("disable-a", "both", "directory", "disable_a"),
            invoke("denied-write", "both", "doc_2", "edit", text="No"),
            invoke("frozen-ref", "both", "doc_3", "edit", text="Alpha"),
            invoke("stale-version", "both", "doc_3", "edit", text="No"),
            invoke("close-b", "both", "doc_3", None),
            invoke("reopen-b", "both", "directory", "open_file", name="B.txt"),
            invoke("old-b", "both", "doc_3", "edit", text="No"),
            observe("reopened"),
        )
        self.assert_terminal(replies, "denied-write", "completed", "FILE_READ_ONLY")
        self.assertTrue(self.assert_terminal(replies, "frozen-ref", "completed")["result"]["success"])
        self.assert_terminal(replies, "stale-version", "completed", "FILE_CHANGED")
        self.assertTrue(self.assert_terminal(replies, "close-b", "completed")["result"]["success"])
        self.assert_terminal(replies, "old-b", "rejected", "VIEW_INSTANCE_REVOKED")
        self.assertEqual((self.folder / "A.txt").read_text(encoding="utf-8"), "Alpha")
        self.assertEqual((self.folder / "B.txt").read_text(encoding="utf-8"), "Alpha")
        pages = replies["reopened"]["frame"]["views"]
        self.assertEqual([page["id"] for page in pages], ["directory", "doc_2", "doc_4"])
        for sample in ("both", "reopened"):
            selected = replies[sample]["frame"]["refs"][0]
            self.assertEqual(set(selected), {"viewId", "id", "valueSchema", "value"})
            self.assertEqual(selected["value"], "Alpha")

    def test_wire_rejection_preserves_commit_and_original_opening(self):
        replies, _ = self.talk(
            invoke("open-a", "open", "directory", "open_file", name="A.txt"),
            observe("initial"),
            lambda replies: self.reload_after_write(replies, "large-reload", "x" * (9 * 1024 * 1024)),
            observe("oversized"),
            invoke("original-target", "initial", "doc_2", "inspect_text", text="before"),
            lambda replies: self.reload_after_write(replies, "repair", "Recovered"),
            invoke("open-b", "initial", "directory", "open_file", name="B.txt"),
            observe("recovered"),
        )
        self.assertTrue(self.assert_terminal(replies, "large-reload", "completed")["result"]["success"])
        self.assertEqual(replies["oversized"]["status"], "projection_failed")
        self.assertEqual(replies["oversized"]["issue"]["code"], "SNAPSHOT_CAPACITY")
        self.assertIn("limit 10485760 UTF-8 bytes", replies["oversized"]["issue"]["message"])
        self.assertEqual(replies["oversized"]["sourceEpoch"], replies["initial"]["frame"]["sourceEpoch"] + 1)
        self.assertEqual(self.assert_terminal(replies, "original-target", "completed")["result"]["data"]["text"], "before")
        self.assertEqual(self.assert_terminal(replies, "open-b", "completed")["result"]["data"]["view_id"], "doc_3")
        self.assertEqual(replies["recovered"]["frame"]["sourceEpoch"], replies["initial"]["frame"]["sourceEpoch"] + 3)
        self.assertEqual(replies["recovered"]["frame"]["views"][1]["viewInstanceId"], "m:2")

    def test_monotonic_source_epoch_across_fault_repeat_and_same_body_recovery(self):
        replies, _ = self.talk(
            invoke("open-a", "open", "directory", "open_file", name="A.txt"),
            observe("healthy-1"),
            lambda replies: self.reload_after_write(replies, "fail-reload", "x" * (9 * 1024 * 1024), observation="healthy-1"),
            observe("failed-1"),
            observe("failed-repeat"),
            lambda replies: self.reload_after_write(replies, "recover-same", "Alpha", observation="healthy-1"),
            observe("recovered-same"),
        )
        base_epoch = replies["healthy-1"]["frame"]["sourceEpoch"]
        self.assertEqual(replies["failed-1"]["status"], "projection_failed")
        self.assertEqual(replies["failed-1"]["sourceEpoch"], base_epoch + 1)
        self.assertEqual(replies["failed-repeat"]["status"], "projection_failed")
        self.assertEqual(replies["failed-repeat"]["sourceEpoch"], base_epoch + 1)
        self.assertEqual(replies["failed-repeat"]["issue"], replies["failed-1"]["issue"])
        self.assertEqual(replies["recovered-same"]["status"], "done")
        self.assertEqual(replies["recovered-same"]["frame"]["sourceEpoch"], base_epoch + 2)
        self.assertEqual([v["body"] for v in replies["recovered-same"]["frame"]["views"]],
                         [v["body"] for v in replies["healthy-1"]["frame"]["views"]])
        self.assertEqual([v["viewInstanceId"] for v in replies["recovered-same"]["frame"]["views"]],
                         [v["viewInstanceId"] for v in replies["healthy-1"]["frame"]["views"]])
        self.assertEqual(replies["recovered-same"]["frame"]["refs"], replies["healthy-1"]["frame"]["refs"])

        # Direct MAX_SAFE_INTEGER exhaustion check on the reference Python App instance.
        reference = run_path(str(PROGRAM))
        connection = reference["Connection"](stdout=BytesIO())
        app = reference["FilesApp"](connection, {**IDENTITY, "config": {"folder": str(self.folder)},
                                                "toolsEnabled": True, "capabilities": []})
        self.assertIsNone(app.publish({}))
        app.epoch = reference["MAX_SEQUENCE"]
        issue = app.publish({})
        self.assertIsNotNone(issue)
        self.assertEqual(issue["code"], "SNAPSHOT_CAPACITY")
        self.assertEqual(app.epoch, reference["MAX_SEQUENCE"])
        self.assertTrue(app.exhausted)

    def reload_after_write(self, replies, id_, text, observation="initial"):
        (self.folder / "A.txt").write_text(text, encoding="utf-8")
        return invoke(id_, observation, "directory", "reload_a")(replies)

    def test_only_current_projection_kept_and_original_small_context_executes(self):
        reference = run_path(str(PROGRAM))
        connection = reference["Connection"](stdout=BytesIO())
        app = reference["FilesApp"](connection, {**IDENTITY, "config": {"folder": str(self.folder)},
                                                "toolsEnabled": True, "capabilities": []})
        original = "Only the original Snapshot carries this file text."
        file = self.folder / "A.txt"
        file.write_text(original, encoding="utf-8")
        self.assertIsNone(app.publish({}))
        self.assertEqual(app.open_file("A.txt"), {"success": True, "data": {"view_id": "doc_2"}})
        frame = app.sample(observe("original"))["frame"]
        directory, opening = frame["views"]
        self.assertEqual(set(opening["context"]), {"name", "version"})
        self.assertNotIn(original, str(opening["context"]))
        self.assertNotIn("context", directory)
        file.write_text("New version", encoding="utf-8")
        self.assertEqual(app.invoke(invoke_opening("reload", directory, "reload_a")),
                         {"status": "completed", "result": {"success": True}})
        stale_write = app.invoke(invoke_opening("stale-edit", opening, "edit", text="Invalid edit"))
        self.assertEqual(stale_write["result"]["error"]["code"], "FILE_CHANGED")
        self.assertNotIn(original, str(app.__dict__))
        self.assertEqual(file.read_text(encoding="utf-8"), "New version")

    def test_bad_final_input_encoding_and_shared_inode_preserve_disk(self):
        os.link(self.folder / "A.txt", self.folder / "alias.txt")
        replies, _ = self.talk(
            observe("directory"),
            invoke("open-b", "directory", "directory", "open_file", name="B.txt"),
            invoke("open-alias", "directory", "directory", "open_file", name="alias.txt"),
            observe("both"),
            invoke("bad-input", "both", "doc_2", "edit", text=82),
            invoke("bad-encoding", "both", "doc_2", "edit", text="\ud800"),
            invoke("shared-inode", "both", "doc_3", "edit", text="No"),
        )
        self.assert_terminal(replies, "bad-input", "rejected", "E_INVALID_ARGS")
        self.assert_terminal(replies, "bad-encoding", "completed", "FILE_TEXT_ENCODING")
        self.assert_terminal(replies, "shared-inode", "completed", "FILE_SHARED")
        self.assertEqual((self.folder / "A.txt").read_text(encoding="utf-8"), "Alpha")
        self.assertEqual((self.folder / "B.txt").read_text(encoding="utf-8"), "Beta")


if __name__ == "__main__":
    unittest.main()
