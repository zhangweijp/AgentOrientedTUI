# @aotui/core

Core defines how an App commits complete pages and how a Host samples, adopts and invokes them. Its three ES2022 entries serve separate consumers.

- `@aotui/core` provides shared App protocol and factory contracts, JSON validation and business Schema compilation.
- `@aotui/core/producer` provides ViewType registration, synchronous Frame capture and atomic `commitAppFrame`.
- `@aotui/core/host` validates received ViewType declarations and provides trusted snapshot storage, execution assembly and `createTurnCoordinator`.

Use one `createSnapshotCore` per App instance. The first accepted frame supplies its complete ViewType declarations, including types with no open pages. Pass them to `committer.accept(frame, viewTypes)` or `projection.publishTo(committer, viewTypes)`. A failed first frame can be corrected and resubmitted with the declarations. After acceptance the table is sealed.

The Producer captures View data, Ref values and private Context during the same synchronous Commit. It keeps the current Frame, opening identities and fixed ViewType handlers. Host-side Snapshot holds own historical observations and original Context. The local JSON walker, snapshot storage, invocation admission and transport each protect the resources they use. A healthy local Commit can still encounter receiver capacity pressure when sampled.

Use one `createTurnCoordinator()` per Desktop. `beginTurn()` creates the sole Preparing Turn. Call `turn.observe(interactions)` once, and use each App's settled result. A trusted `policy.project` reads each stored Ref’s original JSON from `source.refs[key].value` and grants pages with per-page Tools, Refs and close actions. The public `AppObservation` exposes the corresponding read-only metadata. Local execution uses the original Context with the fixed ViewType handlers after checking the receiving opening. A hosted adapter can attach a hold on a real execution resource to the same correlated sample.

Pass the actual model selection to `turn.adopt({ apps })`. Each entry supplies `appId`, `instanceId`, `views` as `[{ viewId, toolIds }]`, `refs` and `closeViewIds`. Adopted Refs belong to adopted pages. Close actions can still be selected independently from pages granted by `project`. A successful adoption activates the same Turn and retires the previous one. A rejected selection preserves the preparation and the previous Active Turn. Call `turn.release()` in `finally`. Release frees the preparation slot synchronously while Core handles late results and physical resources. [Complete Core example](examples/public-core.ts)

An adopted Turn synchronously inspects original granted Ref schemas and reads public values by bare address, including after the source App stops. `inspectRef(address, 'schema')` validates the address and root visibility, then returns `{ status: 'ready', schema, path }` with the original root `valueSchema` and segmented `path` (`[]` at the root) without probing whether a sub-value exists. A Core Tool invocation always supplies `appId`, `toolId`, `viewId`, `invocationId` and `args` (for both `single` and `multiple` ViewTypes) and optionally marks `refSlots` for addresses to expand. New tool and close requests require the adopted receiver, execution authorization and original receiving opening. Each instance admits one operation at a time. A different new request can receive Busy. Waiting uses platform `performance.now()` monotonic deadlines and may return `pending`. An admitted terminal Receipt reports `completed`, `rejected` or `unknown`, and registered authorized waiters receive the captured bounded live receipt independently of historical receipt retention.

Repeating the same admitted request in its current Turn uses the existing record. When read permission cannot be established, the repeat returns `{ status: 'unavailable', issue }`. With read permission and a missing receipt body, it returns `unavailable` with `admitted: true` and the original locator. An explicit `admitted: false` identifies a pre-admission rejection. Direct reads use `interaction.readReceipt(invocationId)`.

For a hosted execution adapter, a transport loss can leave the real handler running. Report the unknown outcome through its control handle. Settle the execution promise only when its owner confirms completion or physical exit. The in-flight call retains its own execution and data until then.

When assembling an App directly with `commitAppFrame`, identify each page by its `type` and, for multiple instances, its `key`. A successful result provides `viewId(type, key?)`. Use `projection.readViewId(registry, type, key?)` with the same registry to read the current healthy commit.

## Schema Profile

Tool and Ref value declarations share one language-independent JSON Schema 2020-12 profile, anchored by [schema-contract-vectors.json](src/tool/schema-contract-vectors.json), [ref-conformance-vectors.json](src/tool/ref-conformance-vectors.json), and [REF-ADDRESS.md](REF-ADDRESS.md).

### Positions

- **Tool schema root** (`inputSchema`): must declare `type: "object"` and an object `properties`. Only `type`, `properties`, `required`, `additionalProperties`, `description`, and `default` are allowed at the root (`enum`, `const`, `anyOf`, and `x-aotui-ref-*` are rejected). On the App wire, Tool roots must explicitly declare boolean `additionalProperties`; `compileToolParameters` and the SDK default omitted root `additionalProperties` to `false`. Business property names such as `view_id`, `args`, and `refSlots` are ordinary fields — routing stays outside `args`.
- **Ref value schema root** (`Ref.valueSchema`, `x-aotui-ref-value`, and direct branches of a Ref-root `anyOf` without root `type`/`enum`/`const`): independent of Tool roots; requires a concrete root constraint (`type`, `enum`, `const`, or `anyOf` whose branches are themselves constrained — `{}` or metadata-only schemas fail with `PARAMETER_DECLARATION_INVALID`). Object Ref roots do not default `additionalProperties` to `false`; omitted `additionalProperties` stays open.
- **Nominal Ref parameter** (`x-aotui-ref-kind`, `x-aotui-ref-value`, optional `description`): allowed only at a direct Tool root property (`properties.<name>`) or its direct homogeneous array `items` (`properties.<name>.items`); rejected elsewhere with `PARAMETER_DECLARATION_UNSUPPORTED`. `x-aotui-ref-kind` must be a non-empty, non-whitespace string, and `x-aotui-ref-value` follows the Ref value schema root rules.
- **Ordinary parameters and nested schemas** accept `{}` for any bounded JSON value. Use the keywords for the declared type and position in the table below.

### Supported Keywords

| Scope / `type` | Accepted keywords | Rules & exclusions |
| --- | --- | --- |
| Ordinary schema nodes, including Tool and Ref value roots | `type`, `description`, `default` | A supplied `description` must be a string. A supplied `type` must be a single string (`"string"`, `"number"`, `"integer"`, `"object"`, `"array"`, `"boolean"`, `"null"`). Type arrays such as `type: ["string", "null"]` are rejected (`PARAMETER_DECLARATION_INVALID`); express nullable values with `anyOf: [{ type: "string" }, { type: "null" }]`. |
| Ordinary value schemas, including Ref value roots | `enum`, `const`, `anyOf` | `enum` must be a non-empty array of canonically distinct JSON values (matching `type` if also present). `anyOf` must be a non-empty array of schemas. `oneOf`, `allOf`, `not`, `if`/`then`/`else`, `$ref`, `$defs`, and `nullable` are unsupported (`PARAMETER_DECLARATION_UNSUPPORTED`). |
| `string` | `minLength`, `maxLength` | Non-negative safe integers (`minLength <= maxLength`), counted in Unicode code points. `pattern` and `format` are unsupported (`PARAMETER_DECLARATION_UNSUPPORTED`). |
| `number`, `integer` | `minimum`, `maximum` | Inclusive finite numbers within `±(2^53 - 1)` (`minimum <= maximum`). `exclusiveMinimum`, `exclusiveMaximum`, and `multipleOf` are unsupported (`PARAMETER_DECLARATION_UNSUPPORTED`; for integers, express `> 0` as `minimum: 1`). |
| `object` | `properties`, `required`, `additionalProperties` | `properties` is required on Tool roots and optional on nested/Ref objects. `required` must list unique strings that exist in `properties`. `additionalProperties` must be a boolean (`true` or `false`; schema objects are unsupported). Omitted `additionalProperties` defaults to `false` only on Tool roots (nested objects and Ref roots stay open). `patternProperties`, `propertyNames`, `minProperties`, and `maxProperties` are unsupported. |
| `array` | `items`, `prefixItems`, `minItems`, `maxItems` | `minItems`/`maxItems` are non-negative safe integers (`minItems <= maxItems`). Homogeneous lists require an object `items` schema and forbid `prefixItems`. Fixed tuples require `items: false`, `minItems` equal to tuple length (`prefixItems.length`, or `0` with omitted `prefixItems` for empty tuples), and matching `maxItems` if present. `uniqueItems` and `contains` are unsupported. |
| `boolean`, `null` | *(none)* | The common and value composition keywords apply. |
| Nominal Ref slot | `x-aotui-ref-kind`, `x-aotui-ref-value`, `description` | Only at a direct Tool root property or its direct array `items`. |

The Core compiler reports `PARAMETER_DECLARATION_UNSUPPORTED` for unsupported keywords such as `title`, `examples`, or `$schema`. The same allowed vocabulary applies to declarations on the App wire. The SDK accepts the draft 2020-12 dialect URI in a schema root’s `$schema` and removes that annotation before export.

### Missing Properties, `null`, and `default`

- **Missing (omitted) properties**: allowed unless listed in `required`. Core passes validated inputs through verbatim without inserting omitted keys.
- A present **`null`** is a JSON value. An optional string may be omitted and rejects an explicit `null`. An unconstrained field, `{ const: null }`, and `{ enum: ["draft", null] }` each accept `null`. For a field that accepts any string or `null`, use `{ anyOf: [{ type: "string" }, { type: "null" }] }`. The vectors `nullable-anyof-and-optional-absence` and `invalid-type-array-nullable` show both forms.
- **`default`**: validated against the declaring schema at compile time (after unwrapping `x-aotui-ref-value` when applicable); an incompatible `default` fails declaration with `PARAMETER_DECLARATION_INVALID` (see `invalid-default-value`). At runtime `default` is metadata only and is never backfilled for omitted properties (see `default-without-backfill`).

### Numeric Domain, Unicode, Bounds & Execution Boundary

- **Numeric domain & Unicode**: numbers are finite IEEE 754 values within `[-MAX_SAFE_JSON_NUMBER, MAX_SAFE_JSON_NUMBER]` (`±(2^53 - 1)`), and strings/keys must be well-formed Unicode (no lone UTF-16 surrogates; valid surrogate pairs and noncharacters are preserved). Declarations are bounded to max depth 24, max 5,000 nodes, and max 64 KiB canonical JSON.
- **Execution boundary**: Core compiles exported schemas once and validates resolved business input after expanding authorized `refSlots` against the adopted snapshot. A supplied nominal Ref parameter (or nominal array element) without a corresponding Ref slot is a `TOOL_INVALID_ARGS` error; `REF_TYPE_MISMATCH` means an explicitly selected Ref does not have the required nominal type. Invocation argument diagnostics locate the field under `$.args`. Rules omitted by an author schema library belong in the App. TypeBox is Core's private validation engine and is never part of the public Schema contract or type exports.

The managed Runtime owns Workers and transport; each App owns its own business state and persistence.

Core's npm artifact carries the pinned TypeBox 1.4.3 compiler with the two changes in [the length patch](patches/typebox-1.4.3.patch). Build from a frozen `pnpm install` and use `npm pack` for this package. The build checks both compiler paths, and the installed package resolves its own bundled compiler even when an App author installs TypeBox separately.
