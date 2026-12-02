# @aotui/core

Core defines how an App commits complete pages and how a Host samples, adopts and invokes them. Its three ES2022 entries serve separate consumers.

- `@aotui/core` provides shared App protocol and factory contracts, JSON validation and business Schema compilation.
- `@aotui/core/producer` provides ViewType registration, synchronous Frame capture and atomic `commitAppFrame`.
- `@aotui/core/host` validates received ViewType declarations and provides trusted snapshot storage, execution assembly and `createTurnCoordinator`.

Use one `createSnapshotCore` per App instance. The first accepted frame supplies its complete ViewType declarations, including types with no open pages. Pass them to `committer.accept(frame, viewTypes)` or `projection.publishTo(committer, viewTypes)`. A failed first frame can be corrected and resubmitted with the declarations. After acceptance the table is sealed.

The Producer captures View data, Ref values and private Context during the same synchronous Commit. It keeps the current Frame, opening identities and fixed ViewType handlers. Host-side Snapshot holds own historical observations and original Context. The local JSON walker, snapshot storage, invocation admission and transport each protect the resources they use. A healthy local Commit can still encounter receiver capacity pressure when sampled.

Use one `createTurnCoordinator()` per Desktop. `beginTurn()` creates the sole Preparing Turn. Call `turn.observe(interactions)` once, and use each App's settled result. A trusted `policy.project` reads each stored Ref’s original JSON from `source.refs[key].value` and grants pages with per-page Tools, Refs and close actions. The public `AppObservation` exposes the corresponding read-only metadata. Local execution uses the original Context with the fixed ViewType handlers after checking the receiving opening. A hosted adapter can attach a hold on a real execution resource to the same correlated sample.

Pass the actual model selection to `turn.adopt({ apps })`. Each entry supplies `appId`, `instanceId`, `views` as `[{ viewId, toolIds }]`, `refs` and `closeViewIds`. Adopted Refs belong to adopted pages. Close actions can still be selected independently from pages granted by `project`. A successful adoption activates the same Turn and retires the previous one. A rejected selection preserves the preparation and the previous Active Turn. Call `turn.release()` in `finally`. Release frees the preparation slot synchronously while Core handles late results and physical resources. [Complete Core example](examples/public-core.ts)

An adopted Turn synchronously inspects original granted Ref schemas and reads public values by bare address, including after the source App stops. A Core Tool invocation provides `args` and optionally marks `refSlots` for addresses to expand. New tool and close requests require the adopted receiver, execution authorization and original receiving opening. Each instance admits one operation at a time. A different new request can receive Busy. Waiting may return `pending`. An admitted terminal Receipt reports `completed`, `rejected` or `unknown`.

Repeating the same admitted request in its current Turn uses the existing record. When read permission cannot be established, the repeat returns `{ status: 'unavailable', issue }`. With read permission and a missing receipt body, it returns `unavailable` with `admitted: true` and the original locator. An explicit `admitted: false` identifies a pre-admission rejection. Direct reads use `interaction.readReceipt(invocationId)`.

For a hosted execution adapter, a transport loss can leave the real handler running. Report the unknown outcome through its control handle. Settle the execution promise only when its owner confirms completion or physical exit. The in-flight call retains its own execution and data until then.

When assembling an App directly with `commitAppFrame`, identify each page by its `type` and, for multiple instances, its `key`. A successful result provides `viewId(type, key?)`. Use `projection.readViewId(registry, type, key?)` with the same registry to read the current healthy commit.

Tool and Ref value declarations are bounded plain JSON Schema 2020-12 objects in the supported AOTUI profile. A Tool schema has an object root. `{}` accepts bounded JSON in business fields, including array items and nested properties. A declared Ref or `refParam` value schema requires a concrete root rule. Declare a fixed tuple with `prefixItems`, `items: false` and a matching `minItems`. An empty tuple omits `prefixItems`. Core compiles the exported Schema and reuses it for calls. Rules that an author library leaves out of its JSON Schema export belong in the App. Model addresses resolve against the original adopted snapshot before the resolved JSON undergoes business validation. [Ref address specification and migration](REF-ADDRESS.md)

The managed Runtime owns Workers and transport; each App owns its own business state and persistence.

Core's npm artifact carries the pinned TypeBox 1.4.3 compiler with the two changes in [the length patch](patches/typebox-1.4.3.patch). Build from a frozen `pnpm install` and use `npm pack` for this package. The build checks both compiler paths, and the installed package resolves its own bundled compiler even when an App author installs TypeBox separately.
