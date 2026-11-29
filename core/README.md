# @aotui/core

Core provides the shared App factory contract and the executable rules for complete View projections, Tool parameters, Ref values, observations and calls. Use `@aotui/sdk` to author an App and `@aotui/runtime` to host it in a managed Worker. Both consume this package.

The first accepted frame for each App instance supplies its complete `[{ name, multiplicity }]` table, including types with no open pages. Pass it as the third argument to `committer.accept(frame, mode, viewTypes)` or the second argument to `projection.publishTo(committer, viewTypes)`. Keep the table available until acceptance succeeds, then omit it for the rest of that instance. Use `[]` for an App with no declared types.

For a custom Host, `createSnapshotCore` owns an App instance's committed snapshots. Use `SemanticProjectionCoordinator` to prepare and publish complete frames, then use `createAppInteraction` with a policy and execution resolver. The resolver supplies each original callback synchronously and keeps a stable registration identity across ordinary content updates. To share a Producer binding table, implement `execution.retain`, verify the accepted epoch, and use the held table for callbacks and the live registry for qualification. [Complete Core example](examples/public-core.ts)

For a Desktop with multiple Apps, use one `createTurnCoordinator()`. Prepare each candidate with its interaction and live-instance check, adopt the complete selected list once, and dispatch through the returned turn. Each App's `activeViews` lists mounts shown in full, `toolIds` chooses ordinary tools reachable from them, and `closeViews` chooses close actions. Omission on a new candidate selects all granted ordinary tools reachable from the selected body mounts. An empty list selects none. Reusing an adopted candidate preserves its exact selection. `turn.readPublicRefs(addresses?)` checks each selected public path against current eligibility and returns values from the original observations. A rejected adoption preserves the previous live selection. Standalone `adoptObservation` applies the same rules.

Migrate the removed `excludeToolIds` observation option by preparing the original observation without options and supplying the allowed `toolIds` when you adopt it.

Treat generated `snapshotId` and `observationId` values as opaque. Compare, store and forward them as returned.

When assembling an App directly, bind `RuntimeContext.readViewId: owner => projection.readViewId(owner, registry)` to the same `SemanticProjectionCoordinator` and View-owned Tool registry as `publishFrame`. The SDK passes the actual View handle as the owner. The coordinator reads its ID from the healthy committed frame.

The low-level `AppLifecyclePort.register(callbacks)` returns `void`. Only the Runtime owner can initiate stop or close. A factory initializes with `void | Promise<void>` and registers resources before acquiring them. The SDK exposes the same contract as `registerLifecycle`.

Tool and Ref value declarations are bounded plain JSON Schema 2020-12 objects in the supported AOTUI profile. A Tool schema has an object root. `{}` accepts bounded JSON in business fields, including array items and nested properties. A declared Ref or `refParam` value schema requires a concrete root rule. Declare a fixed tuple with `prefixItems`, `items: false` and a matching `minItems`. An empty tuple omits `prefixItems`. Core compiles the exported Schema and reuses it for calls. Rules that an author library leaves out of its JSON Schema export belong in the App. Model addresses resolve against the original observation before the resolved JSON undergoes business validation. [Ref address specification and migration](REF-ADDRESS.md)

Core's public types work with the ES2022 standard library. The three entries are:

- `@aotui/core` supplies shared contracts, schema validators, Ref capture and projection-limit configuration.
- `@aotui/core/producer` provides frame coordination and View-owned tool registration through `SemanticProjectionCoordinator`, `commitAppFrame` and `createViewOwnedTools`.
- `@aotui/core/host` provides snapshot storage, observation, Ref resolution and invocation. Use its `hostedObservationCapacityIssue` to check the shared business observation before accepting a managed opening. Each Host adapter checks the size of its own Tool projection.

The managed Runtime owns Workers and transport; each App owns its own business state and persistence.

Core's npm artifact carries the pinned TypeBox 1.4.3 compiler with the two changes in [the length patch](patches/typebox-1.4.3.patch). Build from a frozen `pnpm install` and use `npm pack` for this package. The build checks both compiler paths, and the installed package resolves its own bundled compiler even when an App author installs TypeBox separately.
