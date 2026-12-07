# @aotui/core

Core defines how an App commits complete pages and how a Host samples, adopts and invokes them. Its three ES2022 entries serve separate consumers.

- `@aotui/core` provides shared App protocol and factory contracts, JSON validation and business Schema compilation.
- `@aotui/core/producer` provides `AppProducer` for ViewType registration, synchronous Frame capture and atomic commits.
- `@aotui/core/host` validates received ViewType declarations and provides trusted snapshot storage, execution assembly and `createTurnCoordinator`.

Create one `new AppProducer(appId, instanceId)` per App execution and register its ViewTypes once. Each receiving `createSnapshotCore` needs the complete declarations on its first accepted frame. Call `producer.publishTo(committer, { includeViewTypes: true })` for that first frame, then `producer.publishTo(committer)` for later frames. A failed first frame can be corrected and resubmitted with the declarations. A Producer can send its first frame to each independent receiver.

The Producer captures View data, Ref values and private Context during the same synchronous Commit. It keeps the current Frame, opening identities and fixed ViewType handlers. Host-side Snapshot holds own historical observations and original Context. The local JSON walker, snapshot storage, invocation admission and transport each protect the resources they use. A healthy local Commit can still encounter receiver capacity pressure when sampled.

Use one `createTurnCoordinator()` per Desktop. `beginTurn()` creates a Preparing Turn. Release that Turn before beginning another. Call `turn.observe(interactions)` once, and use each App's settled result. The read-only `AppObservation` contains the original pages, their available Tools and close actions, and public Ref descriptors. A Host selects the permitted operations and Refs when adopting the Turn. An optional synchronous `canExposeTools()` callback can return `false` for a read-only sample. Local execution uses the original Context with the fixed ViewType handlers after checking the receiving opening. A hosted adapter can attach a hold on a real execution resource to the same correlated sample.

Pass the actual model selection together with its originating `turn` to `turn.adopt({ turn, apps })` (including empty selections `{ turn, apps: [] }`). Each entry supplies `appId`, `instanceId`, `views` as `[{ viewId, toolIds }]`, `refs` and `closeViewIds`. Adopted Refs belong to adopted pages. Close actions can be selected independently from the observed pages that support them. Successful adoption activates the same Turn. A rejected selection preserves that preparation for correction. Call `turn.release()` in `finally`. Release frees the preparation slot synchronously while Core handles late results and physical resources. [Complete Core example](examples/public-core.ts)

When updating a Host, remove `policy` from Core interaction options. Trusted Hosts receive healthy observation metadata directly, choose what to deliver at adoption, and retain only the direct results they actually receive. App handlers still enforce business rules.

An adopted Turn synchronously inspects original granted Ref schemas and reads granted frozen values by bare address, including after the source App stops. `inspectRef(address, 'schema')` validates the address and root visibility, then returns `{ status: 'ready', schema, path }` with the original root `valueSchema` and segmented `path` (`[]` at the root) without probing whether a sub-value exists. A Core Tool invocation always supplies `appId`, `toolId`, `viewId`, `invocationId` and `args` (for both `single` and `multiple` ViewTypes) and can pass `refSlots: readonly string[]` to expand explicit addresses at paths relative to `args`. New tool and close requests use the original receiving opening selected at adoption. Each instance admits one operation at a time. A different new request can receive Busy. Pre-admission checks enforce platform `performance.now()` monotonic deadlines and cancellation strictly. Once admitted, the first call settles to whichever occurs first between wait termination (`pending`) and a bounded terminal Receipt (`completed`, `rejected` or `unknown`), including when synchronous execution completes before the timeout timer fires. A live waiter can instead receive admitted unavailable if its terminal cannot be delivered. The interaction stores no historical result body.

Each Turn exposes a readonly id. The first admitted operation for an App instance and invocation ID runs once for that Turn. Further submissions of that ID return INVOCATION_ALREADY_ADMITTED while the Turn remains active. Rejections before admission leave the ID available. The Turn releases its admission markers when it retires. Retain any direct result in the caller if needed; Core provides no historical result lookup. If the result is uncertain, inspect current App state or business records and do not blindly retry side effects.

For a hosted execution adapter, a transport loss can leave the real handler running. Report the unknown outcome through its control handle. Settle the execution promise only when its owner confirms completion or physical exit. The in-flight call retains its own execution and data until then.

With `producer.commit(build)`, identify each page by its `type` and, for multiple instances, its `key`. A successful result provides `viewId(type, key?)`. Use `producer.readViewId(type, key?)` for the current healthy commit. Route execution through the same Producer and call `producer.close()` to release its frame and openings.

## Schema Profile

Tool and Ref value declarations share one language-independent JSON Schema 2020-12 profile, anchored by [schema-contract-vectors.json](src/tool/schema-contract-vectors.json), [ref-conformance-vectors.json](src/tool/ref-conformance-vectors.json), and [REF-ADDRESS.md](REF-ADDRESS.md).

### Positions

- **Tool schema root** (`inputSchema`): must declare `type: "object"` and an object `properties`. Only `type`, `properties`, `required`, `additionalProperties`, `description`, and `default` are allowed at the root (`enum`, `const`, `anyOf`, and `x-aotui-ref-*` are rejected). On the App wire, Tool roots must explicitly declare boolean `additionalProperties`; `compileToolParameters` and the SDK default omitted root `additionalProperties` to `false`. Business property names such as `view_id`, `args`, and `refSlots` are ordinary fields — routing stays outside `args`.
- **Ref value schema root** (`Ref.valueSchema` and direct branches of a Ref-root `anyOf` without root `type`/`enum`/`const`): independent of Tool roots; requires a concrete root constraint (`type`, `enum`, `const`, or `anyOf` whose branches are themselves constrained — `{}` or metadata-only schemas fail with `PARAMETER_DECLARATION_INVALID`). Object Ref roots do not default `additionalProperties` to `false`; omitted `additionalProperties` stays open.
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

The Core compiler reports `PARAMETER_DECLARATION_UNSUPPORTED` for unsupported keywords such as `title`, `examples`, or `$schema`. The same allowed vocabulary applies to declarations on the App wire. The SDK accepts the draft 2020-12 dialect URI in a schema root’s `$schema` and removes that annotation before export.

### Missing Properties, `null`, and `default`

- **Missing (omitted) properties**: allowed unless listed in `required`. Core passes validated inputs through verbatim without inserting omitted keys.
- A present **`null`** is a JSON value. An optional string may be omitted and rejects an explicit `null`. An unconstrained field, `{ const: null }`, and `{ enum: ["draft", null] }` each accept `null`. For a field that accepts any string or `null`, use `{ anyOf: [{ type: "string" }, { type: "null" }] }`. The vectors `nullable-anyof-and-optional-absence` and `invalid-type-array-nullable` show both forms.
- **`default`**: validated against the declaring schema at compile time; an incompatible `default` fails declaration with `PARAMETER_DECLARATION_INVALID` (see `invalid-default-value`). At runtime `default` is metadata only and is never backfilled for omitted properties (see `default-without-backfill`).

### Numeric Domain, Unicode, Bounds & Execution Boundary

- **Numeric domain & Unicode**: numbers are finite IEEE 754 values within `[-MAX_SAFE_JSON_NUMBER, MAX_SAFE_JSON_NUMBER]` (`±(2^53 - 1)`), and strings/keys must be well-formed Unicode (no lone UTF-16 surrogates; valid surrogate pairs and noncharacters are preserved). Declarations are bounded to max depth 24, max 5,000 nodes, and max 64 KiB canonical JSON.
- **Execution boundary**: Core compiles exported schemas once and validates resolved business input after expanding authorized `refSlots` against the adopted snapshot. Each marked value is a bare address in the original JSON. Invocation diagnostics locate malformed slot entries under `$.refSlots` and business value errors under `$.args`. Rules omitted by an author schema library belong in the App. TypeBox is Core's private validation engine and is never part of the public Schema contract or type exports.

The managed Runtime owns Workers and transport; each App owns its own business state and persistence.

Core's npm artifact carries the pinned TypeBox 1.4.3 compiler with the two changes in [the length patch](patches/typebox-1.4.3.patch). Build from a frozen `pnpm install` and use `npm pack` for this package. The build checks both compiler paths, and the installed package resolves its own bundled compiler even when an App author installs TypeBox separately.
