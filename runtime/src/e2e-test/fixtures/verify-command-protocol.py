"""Run the installed-style reference App as a real v3 JSONL peer."""

from dataclasses import asdict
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


def request(kind, id_, **detail):
    return {"type": kind, "id": id_, **detail}


def invoke(id_, sample, view, tool_name, **arguments):
    operation = "closeView" if tool_name is None else "tool"
    detail = {} if tool_name is None else {
        "tool": {"viewType": "directory" if view == "directory" else "file", "name": tool_name},
        "input": arguments,
    }
    return request("invoke", id_, **IDENTITY, sampleId=sample, viewId=view, operation=operation, **detail)


def observe(id_, retain=True):
    return request("observe", id_, retain=retain)


class CommandProtocol(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory(prefix="aotui-command-v3-"))
        self.folder = Path(directory)
        (self.folder / "A.txt").write_text("Alpha", encoding="utf-8")
        (self.folder / "B.txt").write_text("Beta", encoding="utf-8")

    def talk(self, *requests, tools_enabled=True, major=3):
        hello = {"type": "hello", "protocol": "aotui-app", "major": major, "capabilities": ["attention"], "requires": []}
        start = request("initialize", "init", **IDENTITY, desktopId="desktop", name="Files",
                        config={"folder": str(self.folder)}, toolsEnabled=tools_enabled, capabilities=["attention"])
        complete = [hello, start, request("open", "open"), *requests, request("stop", "stop"), request("close", "close")]
        sent = "".join(json.dumps(message) + "\n" for message in complete)
        returned = subprocess.run([sys.executable, "-u", PROGRAM], input=sent, text=True, encoding="utf-8",
                                  capture_output=True, check=True, timeout=10)
        packets = [json.loads(line) for line in returned.stdout.splitlines()]
        self.assertEqual(packets[0], {**hello, "major": 3})
        self.assertTrue(all(packet["type"] in ("hello", "reply", "update", "attention") for packet in packets))
        for packet in packets:
            if packet["type"] != "hello":
                self.assertTrue(all(packet.get(key) == value for key, value in IDENTITY.items()))
        replies = {packet["id"]: packet for packet in packets if packet["type"] == "reply"}
        if major == 3:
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

    def test_major_three_only_and_single_declaration(self):
        rejected, _ = self.talk(major=2)
        self.assertEqual(rejected, {})
        replies, packets = self.talk(observe("preview", False), observe("sample"),
                                     request("releaseSample", "sample"), request("releaseSample", "sample"))
        self.assertEqual(replies["open"]["frame"], replies["preview"]["frame"])
        self.assertEqual(replies["open"]["frame"], replies["sample"]["frame"])
        self.assertEqual(replies["open"]["viewTypes"][0]["id"], "directory")
        self.assertEqual(replies["open"]["viewTypes"][1]["multiplicity"], "multiple")
        self.assertNotIn("viewTypes", replies["sample"])
        self.assertNotIn("viewTypes", replies["preview"])
        self.assertEqual(sum(packet.get("id") == "sample" for packet in packets), 1)

    def test_open_preview_release_and_owner_are_never_executable(self):
        wrong = {**invoke("foreign", "sample", "directory", "open_file", name="A.txt"), "instanceId": "other"}
        replies, _ = self.talk(observe("preview", False), observe("sample"),
                               invoke("first-frame", "open", "directory", "open_file", name="A.txt"),
                               invoke("preview-call", "preview", "directory", "open_file", name="A.txt"),
                               wrong, request("releaseSample", "sample"), request("releaseSample", "sample"),
                               invoke("released", "sample", "directory", "open_file", name="A.txt"), observe("latest"))
        self.assert_terminal(replies, "first-frame", "rejected", "SNAPSHOT_UNAVAILABLE")
        self.assert_terminal(replies, "preview-call", "rejected", "SNAPSHOT_UNAVAILABLE")
        self.assert_terminal(replies, "foreign", "rejected", "APP_INSTANCE_MISMATCH")
        self.assert_terminal(replies, "released", "rejected", "SNAPSHOT_UNAVAILABLE")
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
        self.assertEqual(replies["both"]["frame"]["refs"][0]["scope"], "public")
        self.assertEqual(replies["reopened"]["frame"]["refs"][0]["scope"], "private")

    def test_failed_commit_keeps_old_opening_and_does_not_consume_identity(self):
        (self.folder / "large.txt").write_text("x" * (4 * 1024 * 1024 + 1), encoding="utf-8")
        replies, packets = self.talk(
            observe("directory"),
            invoke("open-a", "directory", "directory", "open_file", name="A.txt"),
            observe("initial"),
            invoke("open-too-large", "initial", "directory", "open_file", name="large.txt"),
            observe("failed"),
            invoke("original-target", "initial", "doc_2", "inspect_text", text="before"),
            invoke("repair", "initial", "directory", "reload_a"),
            invoke("open-b", "initial", "directory", "open_file", name="B.txt"),
            observe("recovered"),
        )
        self.assert_terminal(replies, "open-too-large", "completed", "SNAPSHOT_CAPACITY")
        self.assertEqual(replies["failed"]["issue"]["code"], "SNAPSHOT_CAPACITY")
        self.assertEqual(self.assert_terminal(replies, "original-target", "completed")["result"]["data"]["text"], "before")
        self.assertEqual(self.assert_terminal(replies, "open-b", "completed")["result"]["data"]["view_id"], "doc_3")
        self.assertEqual(replies["recovered"]["frame"]["sourceEpoch"], replies["initial"]["frame"]["sourceEpoch"] + 2)
        self.assertTrue(any(packet.get("reason") == "projection_recovered" for packet in packets))

    def test_retained_python_bindings_keep_original_targets_without_file_text(self):
        reference = run_path(str(PROGRAM))
        connection = reference["Connection"](stdout=BytesIO())
        app = reference["FilesApp"](connection, {**IDENTITY, "config": {"folder": str(self.folder)},
                                                "toolsEnabled": True, "capabilities": []})
        original = "Only the original Snapshot carries this file text."
        file = self.folder / "A.txt"
        file.write_text(original, encoding="utf-8")
        self.assertIsNone(app.publish({}))
        self.assertEqual(app.open_file("A.txt"), {"success": True, "data": {"view_id": "doc_2"}})
        self.assertEqual(app.sample(observe("original"))["status"], "done")
        file.write_text("New version", encoding="utf-8")
        self.assertEqual(app.invoke(invoke("reload", "original", "directory", "reload_a")),
                         {"status": "completed", "result": {"success": True}})
        stale_write = app.invoke(invoke("stale-edit", "original", "doc_2", "edit", text="Invalid edit"))
        self.assertEqual(stale_write["result"]["error"]["code"], "FILE_CHANGED")
        self.assertNotIn(original, str(asdict(app.samples["original"]["doc_2"])))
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
