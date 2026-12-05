#!/usr/bin/env python3
"""Run B8's original five cases, ten supplemental cases and heap controls.

Use already packed Core/SDK/Runtime directories for the two revisions.
The original probe is the unmodified docs/ssot/baseline-03/probe.mjs.
All installations and mutations of diagnostic variants are outside the worktree.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile

HERE = Path(__file__).resolve().parent
PACKAGES = ("core", "sdk", "runtime")
CASES = ("hosted-live", "hosted-aborted", "hosted-unknown", "hosted-close",
         "same-turn", "peer-turn", "resolve-reentry", "signal-reentry", "ref-budget", "local-lease")


def packages(directory):
    result = {}
    for name in PACKAGES:
        archive, = directory.glob(f"aotui-{name}-*.tgz")
        result[name] = archive.resolve()
    return result


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline_packs", type=Path)
    parser.add_argument("fixed_packs", type=Path)
    parser.add_argument("original_probe", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--store-dir", type=Path, required=True)
    args = parser.parse_args()
    assert subprocess.check_output(["node", "-v"], text=True).strip() == "v24.15.0"
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    archives = {"baseline": packages(args.baseline_packs), "fixed": packages(args.fixed_packs)}
    source = {mode: {name: {"file": str(file), "sha256": digest(file)} for name, file in files.items()}
              for mode, files in archives.items()}
    (out / "inputs.json").write_text(json.dumps(source, indent=2) + "\n")

    def run(folder, label, argv, env=None, expect_failure=False):
        log = folder.parent / (label + ".log")
        with log.open("w") as file:
            result = subprocess.run(argv, cwd=folder, env={**os.environ, **(env or {})},
                                    stdout=file, stderr=subprocess.STDOUT)
        print(label, "exit", result.returncode, flush=True)
        assert (result.returncode != 0) == expect_failure, log
        return log

    def setup(mode, revision, install):
        folder = out / mode / "consumer"
        folder.mkdir(parents=True)
        if install:
            dependencies = {f"@aotui/{name}": "file:" + str(file) for name, file in archives[revision].items()}
            (folder / "package.json").write_text(json.dumps({"private": True, "type": "module",
                "packageManager": "pnpm@10.15.1", "dependencies": dependencies,
                "pnpm": {"overrides": dependencies}}, indent=2))
            run(folder, "install", ["pnpm", "install", "--offline", "--no-frozen-lockfile",
                "--strict-peer-dependencies", "--config.node-linker=isolated",
                "--config.enable-global-virtual-store=false", "--store-dir", str(args.store_dir.resolve())])
        else:
            # Diagnostic variants are extracted copies, not mutations of pnpm's
            # content-addressed store or of the accepted candidate's installed files.
            for name, archive in archives[revision].items():
                target = folder / "node_modules" / "@aotui" / name
                target.mkdir(parents=True)
                with tarfile.open(archive) as tar:
                    for item in tar.getmembers():
                        assert item.name.startswith("package/")
                        item.name = item.name.removeprefix("package/")
                        if item.name:
                            tar.extract(item, target, filter="data")
        shutil.copyfile(args.original_probe, folder / "original-probe.mjs")
        shutil.copyfile(HERE / "verify-inflight-retention.mjs", folder / "verify-inflight-retention.mjs")
        (folder.parent / "heaps").mkdir()
        return folder

    def supplemental(folder, mode, case, heap=True, expect_failure=False):
        command = ["node", "--expose-gc", "verify-inflight-retention.mjs", mode, case]
        if heap:
            directory = folder.parent / "heaps" / case
            directory.mkdir()
            command.append(str(directory))
        return run(folder, case, command, {"AOTUI_DATA_DIR": str(folder.parent / "state")}, expect_failure)

    for mode in ("baseline", "fixed"):
        folder = setup(mode, mode, True)
        log = run(folder, "original-five", ["node", "--expose-gc", "original-probe.mjs",
            *(["--expect-fixed"] if mode == "fixed" else [])], {"AOTUI_DATA_DIR": str(folder.parent / "state"),
            "AOTUI_BASELINE_HEAP_DIR": str(folder.parent / "heaps")})
        assert '"event":"PASS","cases":5' in log.read_text(), log
        for case in CASES:
            log = supplemental(folder, mode, case)
            assert '"event":"PASS"' in log.read_text(), log

    # Two controlled counterexamples: fix only Hosted logical holds; or wrongly
    # remove Local's Store hold while retaining its actual custom lease.
    folder = setup("hold-only", "baseline", False)
    file = folder / "node_modules/@aotui/core/dist/invocation/snapshot-sampling.js"
    fixed_file = out / "fixed/consumer/node_modules/@aotui/core/dist/invocation/snapshot-sampling.js"
    shutil.copyfile(fixed_file, file)
    for case in ("hosted-live", "hosted-aborted"):
        supplemental(folder, "hold-only", case)

    folder = setup("drop-all-store-hold", "fixed", False)
    file = folder / "node_modules/@aotui/core/dist/invocation/snapshot-sampling.js"
    text = file.read_text()
    start = text.index("                    const acquired = store.acquire(original.snapshot.id);")
    end = text.index("                    if (original.retention)", start)
    file.write_text(text[:start] + "                    if (available() !== original)\n"
        "                        snapshotFailure(unavailable.code, unavailable.message);\n" + text[end:])
    log = supplemental(folder, "fixed", "local-lease", heap=False, expect_failure=True)
    assert "custom Local execution must keep its real Store charge" in log.read_text()
    records = [json.loads(line) for line in log.read_text().splitlines() if line.startswith("{")]
    record, = [r for r in records if r["event"] == "local-capacity"]
    assert record["leases"] == 1 and record["activeHolds"] == 0 and record["commit"] == "published"

    snapshots = [out / mode / "heaps" / case / "during.heapsnapshot"
                 for mode in ("baseline", "hold-only", "fixed")
                 for case in ("hosted-live", "hosted-aborted")]
    snapshots += [out / mode / "heaps/local-lease/during.heapsnapshot" for mode in ("baseline", "fixed")]
    paths = subprocess.check_output([sys.executable, str(HERE / "inspect-inflight-heap.py"),
                                    *map(str, snapshots)], text=True)
    (out / "retaining-paths.jsonl").write_text(paths)
    for index, line in enumerate(paths.splitlines()):
        d = json.loads(line)
        fixed_hosted = index in (4, 5)
        assert d["archiveObjects"] == (0 if fixed_hosted else 1), d
        assert d["selectedOldPartObjects"] == 1, d
        if index in (2, 3):
            task_paths = d["archivePaths"]["taskPaths"]
            assert any("--context:app-->" in p.get("release", []) and "--property:snapshot-->" in p.get("release", [])
                       for p in task_paths), d
            if index == 2:
                assert any("--context:detach-->" in p.get("deliver", []) and "--context:app-->" in p.get("deliver", [])
                           for p in task_paths), d
    print("PASS: 15 baseline + 15 fixed cases; both counterexamples and eight heap paths verified", flush=True)


if __name__ == "__main__":
    main()
