# Ref addresses and argument slots

A Ref selects a read-only JSON value from the source adopted for a Turn. Explicit address inputs such as `turn.inspectRef`, `turn.readPublicRefs`, `system-inspect_ref.address`, Console `imports` and Console `ref(address)` use the bare address. The [Core conformance vectors](src/tool/ref-conformance-vectors.json) are also available as `@aotui/core/ref-conformance-vectors.json`.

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

Use brackets for non-ASCII keys, for example `notes.detail.selected["姓名"]`. An adopted Turn can inspect the original Schema for each selected Ref and read the values of selected public Refs after their source page or App closes. Passing a Ref to a handler also checks its declared scope, the original consumer grant and the target opening.

## Argument slots

Core tool invocations provide business JSON in `args` and may provide `refSlots` to designate which values are bare addresses. For example, `args: { body: "notes.detail.content" }, refSlots: [{ param: "body" }]` replaces `body` with the selected Ref value. A slot's `param` is one complete own property name of `args`. Its optional `index` is a non-negative safe integer and selects a direct element of that parameter's array. Each slot must exist, carry a bare address, and be unique. A whole parameter slot and its element slots cannot coexist.

- Unmarked arguments and expanded Ref values pass through verbatim, including strings that begin with `$ref.`.
- A supplied nominal `refParam` requires a whole parameter slot with the matching nominal type. A whole source Ref carries its `refType` and a source path of one integer segment uses its explicitly declared `itemType`. Other paths carry no nominal type.
- An array whose `items` are nominal `refParam` slots requires a separate Ref slot for each supplied element. Marking the entire array fails with `TOOL_INVALID_ARGS`.

For each selected address, Core checks syntax, the original grant for the receiving page, the source scope and any required nominal type before traversing the path. It validates the expanded values against the Tool's business Schema and charges the expansion budget for each use. Authorization sees `rawArgs`, `effectiveArgs` and sources in slot order. Slots are sorted by parameter in UTF-16 code unit order and then by numeric index. An omitted or empty slot list gives the same request fingerprint. Changing the slot list can conflict with an admitted request even when the effective values match.

Core Ref inspection and batch reads use `REF_INSPECTION_INVALID` for malformed addresses. Runtime's system input converter can reject an invalid inspect address earlier as `INVALID_SYSTEM_INPUT` at `$.address`. Scope, consumer grants and capacity have their own diagnostics.

## Native Tool encoding

A Native Tool encodes a Ref as `$ref.<bare-address>` in a top-level parameter or direct array element. The five-byte `$ref.` prefix is outside the bare address limit. A Native caller escapes a literal that begins with one or more `$` immediately followed by `ref.` by adding one leading `$`. Send `$$ref.x` for literal `$ref.x` and `$$$ref.x` for literal `$$ref.x`. The Native adapter decodes those positions before passing `args` and `refSlots` to Core. All explicit address inputs require the bare spelling.
