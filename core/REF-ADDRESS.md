# Ref addresses and argument slots

A Ref selects a read-only JSON value from the source adopted for a Turn. Explicit address inputs such as `turn.inspectRef`, `turn.readRefs`, `system-inspect_ref.address`, and Console `imports` use the bare address. The [Core conformance vectors](src/tool/ref-conformance-vectors.json) are also available as `@aotui/core/ref-conformance-vectors.json`.

## Address syntax

The complete address must fit in **4096 UTF-8 bytes** and contain at most **44 path segments**. Measure the outer JSON string after decoding it, before decoding any quoted bracket keys. The address and each decoded bracket key must contain well-formed Unicode scalar values. Unicode noncharacters such as U+FDD0 are valid, and escaped controls are valid inside quoted keys. Comparison is case-sensitive and preserves the exact Unicode sequence.

Every published Ref must have an addressable root. The producer and receiver reject the complete Frame when `<app-id>.<view-id>.<ref-id>` exceeds 4096 bytes, identifying the affected Ref. Optional paths are checked when used.

```abnf
ref-address   = app-id "." view-id "." ref-id *segment
instance-name = *DIGIT (ALPHA / "_") *(ALPHA / DIGIT / "_")
app-id        = instance-name
view-id       = instance-name
ref-id        = (ALPHA / "_") *(ALPHA / DIGIT / "_")
segment       = dot-prop / bracket-index / bracket-key
dot-prop      = "." (ALPHA / "_" / "$") *(ALPHA / DIGIT / "_" / "$")
bracket-index = "[" ("0" / (%x31-39 *DIGIT)) "]"
bracket-key   = "[" json-string "]"
```

`ALPHA` and `DIGIT` are ASCII. `json-string` is a double-quoted JSON string as defined by RFC 8259 §7. The address grammar consumes the entire address and allows whitespace only within quoted keys. Indexes range from `0` to `9007199254740991` inclusive. An integer segment indexes a JSON array, and a string segment selects a JSON object's own key. For example, `[0]` selects an array element and `["0"]` selects an object key.

The canonical path format uses `[n]` in decimal for integer segments and `.name` for matching ASCII property names. It writes every other string as a bracket containing a JSON string. The JSON representation escapes quotes, backslashes and U+0000 through U+001F, using the five standard short control escapes when applicable and lowercase hexadecimal for the remaining controls. Other characters are emitted verbatim. A formatted valid path round-trips when the resulting complete address fits the byte limit.

Use brackets for non-ASCII keys, for example `notes.detail.selected["姓名"]`. An adopted Turn can inspect the original Schema for each selected Ref and read the frozen values of selected Refs after their source page or App closes. Passing a Ref to a handler also checks the original consumer grant and receiving page opening.

## Argument slots

Core receives the business JSON in `args`. Each string in `refSlots` marks the location of a bare Ref address. For example, `args: { invitation: { person: "contacts.list.people[0]" } }, refSlots: ["invitation.person"]` passes the selected contact. The first segment is a property name, written as an ASCII identifier or a JSON bracket key such as `[""]`. The remaining segments use the same dot and bracket grammar as source paths. A numeric segment selects an array index and a quoted segment selects an object key. Target length is bounded by the invocation budget. The source address has its own limits.

Paths must resolve to existing own elements in the original arguments. Identical paths and overlapping ancestor and descendant paths are rejected. Core sorts by typed segments, with indices in numeric order before strings in UTF-16 order. Omitted and empty slot lists are equivalent, as are reordered paths and equivalent target spellings. The unmodified addresses and other arguments remain part of the request fingerprint.

Core resolves against the frozen original Turn, checks the receiving mount's grant, and validates the final arguments against the Tool’s declared business Schema. The execution binding receives the resolved `effectiveArgs` and original receiving identity; Ref resolution metadata is not retained in its context. Every occurrence counts toward the expansion budget. The receiver still has to be in the same opening when execution begins.

## Native and Console

Native tools require `refSlots` in their generated schemas. Use `[]` for ordinary arguments. Console reads selected frozen JSON through `imports`, for example `contacts.list.people`, and passes ordinary values such as `refs.contacts.list.people[0]` directly in business arguments. Saved imported values may be reused across runs; only Tool bindings expire at the end of the run. Native unmarked values and expanded data pass through verbatim.
