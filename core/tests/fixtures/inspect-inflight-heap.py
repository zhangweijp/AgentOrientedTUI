#!/usr/bin/env python3
"""Read V8 snapshots made by verify-inflight-retention.mjs.

The old archive has a deliberately unique own property, not merely a string
in V8's string table. Search non-weak edges only; report actual paths and node
IDs rather than estimating physical memory. This is a test diagnostic, not an
application resource owner.
"""
import argparse
from collections import deque
import json
from pathlib import Path


def inspect(path):
    heap = json.loads(path.read_text())
    meta = heap["snapshot"]["meta"]
    nodes, edges, strings = heap["nodes"], heap["edges"], heap["strings"]
    nf, ef = meta["node_fields"], meta["edge_fields"]
    ns, es = len(nf), len(ef)
    ntypes, etypes = meta["node_types"][nf.index("type")], meta["edge_types"][ef.index("type")]
    count = len(nodes) // ns
    incoming = [[] for _ in range(count)]
    properties = {}
    markers, selected = [], []
    cursor = 0

    def label(i):
        offset = i * ns
        return f"{ntypes[nodes[offset]]}:{strings[nodes[offset + nf.index('name')]]}@{nodes[offset + nf.index('id')]}"

    def node_name(i):
        return strings[nodes[i * ns + nf.index("name")]]

    for i in range(count):
        offset = i * ns
        end = cursor + nodes[offset + nf.index("edge_count")] * es
        props = {}
        for j in range(cursor, end, es):
            kind = etypes[edges[j]]
            if kind == "weak":
                continue
            edge_name = str(edges[j + 1]) if kind in ("hidden", "element") else strings[edges[j + 1]]
            dest = edges[j + 2] // ns
            incoming[dest].append((i, kind, edge_name))
            if kind == "property":
                props[edge_name] = dest
        cursor = end
        if "wave2UnrelatedArchive" in props:
            markers.append(i)
        if "label" in props and node_name(props["label"]) == "selected-A":
            selected.append(i)
        if {"entry", "controller", "release"} <= props.keys():
            properties[i] = props

    def paths_to(targets):
        # Reverse multi-source breadth-first search. A path is evidence of
        # reachability through this graph, not a proof of GC timing or RSS.
        successors = {i: None for i in targets}
        queue = deque(targets)
        while queue:
            dest = queue.popleft()
            for src, kind, edge_name in incoming[dest]:
                if src not in successors:
                    successors[src] = (dest, kind, edge_name)
                    queue.append(src)

        def chain(src):
            if src not in successors:
                return None
            result = [label(src)]
            while successors[src] is not None:
                dest, kind, edge_name = successors[src]
                result.extend([f"--{kind}:{edge_name}-->", label(dest)])
                src = dest
            return result

        tasks = []
        for i, props in properties.items():
            record = {"task": label(i)}
            for key in ("release", "deliver"):
                if key in props:
                    target_path = chain(props[key])
                    if target_path is not None:
                        record[key] = [label(i), f"--property:{key}-->", *target_path]
            if len(record) > 1:
                tasks.append(record)
        return {"root": chain(0), "taskPaths": tasks}

    return {"file": str(path), "archiveObjects": len(markers), "selectedOldPartObjects": len(selected),
            "archivePaths": paths_to(markers), "selectedPartPaths": paths_to(selected)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshots", nargs="+", type=Path)
    args = parser.parse_args()
    for path in args.snapshots:
        print(json.dumps(inspect(path), ensure_ascii=False))


if __name__ == "__main__":
    main()
