# Ref addresses and argument slots

A Ref selects a read-only JSON value from the source adopted for a turn. Native tools, the Host Console, `system-inspect_ref` and `readPublicRefs` share this address format. The [conformance vectors](src/tool/ref-conformance-vectors.json) are also available as `@aotui/core/ref-conformance-vectors.json`.

## Address syntax

The complete address must fit in **4096 UTF-8 bytes** and contain at most **44 path segments**. Measure the outer JSON string after decoding it, before decoding any quoted bracket keys. The address and each decoded bracket key must contain well-formed Unicode scalar values. Unicode noncharacters such as U+FDD0 are valid, and escaped controls are valid inside quoted keys. Comparison is case-sensitive and preserves the exact Unicode sequence.

Every published Ref must have an addressable root. The producer and receiver reject the complete frame when `$ref.<app-id>.<view-id>.<ref-id>` exceeds 4096 bytes, identifying the affected Ref. A longer optional path is checked when used. A page that publishes no Refs has no root address to check.

```abnf
ref-address   = %s"$ref." app-id "." view-id "." ref-id *segment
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

`formatRefPath` formats integer segments as `[n]` in decimal and matching ASCII property names as `.name`. It formats every other string as a bracket containing a JSON string. The JSON representation escapes quotes, backslashes and U+0000 through U+001F, using the five standard short control escapes when applicable and lowercase hexadecimal for the remaining controls. Other characters are emitted verbatim. A formatted valid path round-trips when the resulting complete address fits the byte limit.

### Migration

Address non-ASCII keys with brackets, for example `$ref.notes.detail.selected["姓名"]`. The entire address and decoded bracket strings reject isolated UTF-16 surrogates. An adopted Turn can inspect the original Schema for each selected Ref and read the values of selected public Refs after their source page or App closes. Passing a Ref to a handler also checks its declared scope, the original consumer grant and the target opening.

## Literal strings

Encode a string beginning with one or more `$` immediately followed by `ref.` by adding one leading `$`. The runtime removes exactly one `$` from a literal beginning with at least two `$` immediately followed by `ref.`. For example, send `$$ref.x` for literal `$ref.x`, and `$$$ref.x` for literal `$$ref.x`. Other strings, including `$HOME` and `before $ref.x`, pass through verbatim.

## Argument slots

Resolution and literal unescaping apply to direct values in the business parameter object. They also apply to each direct element of an array parameter, except when the whole parameter itself is a nominal `refParam`. Element rules come from the corresponding `prefixItems` entry or `items`. Nested object properties, nested array elements, and JSON returned by a Ref pass through this step verbatim.

- An ordinary slot accepts a literal value or a complete `$ref.` address. A malformed address in this slot fails with `TOOL_INVALID_ARGS`.
- A nominal `refParam` requires an address for a declared Ref with the matching name. A whole Ref preserves its declared name. A single integer segment on an array uses its explicitly declared `itemType`. The optional whole-value `refType` and element `itemType` are independent. Other subpaths carry no nominal type.
- An array whose `items` are nominal `refParam` slots requires an array of addresses. A single address supplied for the entire array fails with `TOOL_INVALID_ARGS`.

For each selected address, Core checks syntax, the original grant for the receiving page, the source scope and any required nominal type before traversing the target path. It then validates the resolved input against the Tool's business Schema and capacity. A missing path on a Ref of the wrong nominal type therefore reports `REF_TYPE_MISMATCH` first. The vector cases illustrate per-slot behavior.

Core Ref inspection and batch reads use `REF_INSPECTION_INVALID` for malformed addresses. Runtime's system input converter can reject an invalid inspect address earlier as `INVALID_SYSTEM_INPUT` at `$.address`. Scope, consumer grants and capacity have their own diagnostics.
