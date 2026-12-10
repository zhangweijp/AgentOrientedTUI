# AOTUI Memory App

Persistent memory, progressive recall, and resident memory for AOTUI Agents.
The App uses local SQLite (better-sqlite3 + FTS5) and Intl.Segmenter. It does not
invoke external models or embeddings automatically. It is an ordinary SDK App:
no Memory-specific Host, Runtime, Core, SDK or Driver code is required.

## Development and installation

From the repository root:

```sh
pnpm -C demo-apps/memory-app install --frozen-lockfile
pnpm -C demo-apps/memory-app build
pnpm -C demo-apps/memory-app test:run
pnpm exec vitest run tests/agent-driver-adapter/memory-install.integration.test.ts tests/agent-driver-adapter/memory-app.integration.test.ts
```

Requires Node >=22.13, matching built AOTUI packages and a compatible native SQLite
binary in the actual execution environment. Repository development uses linked
internal packages; distribution requires corresponding published or locally packed
dependencies.

Install with the ordinary Agentina CLI:

```sh
agentina install local:./demo-apps/memory-app
```

Use the existing App enablement and auto-start settings; use
`--no-autostart` at installation if manual opening is desired. No Host source
change or Memory-specific Host rebuild is needed. The ordinary Host controls
which App views/tools are adopted. An installed or running App is not by itself
proof that its content is visible to a model.

## Storage scope and authorization

### Default: Desktop scope

The App obtains `app.desktopId` and the existing generic
`app.launchConfig.AOTUI_DATA_DIR`. With no explicit memory scope it derives
its own database path:

```text
<AOTUI_DATA_DIR>/memory/desktops/<sha256(desktopId)>/memory.sqlite
```

The default data root is `AOTUI_DATA_DIR` from the environment if the launch
configuration omits it, otherwise `~/.aotui/data` when neither is provided.
Provided paths must be absolute. The Desktop ID is hashed, never used as a path
fragment. The database records and validates its scope identity.

Same Desktop reopened with the same data root: records and resident membership
are restored. Distinct Desktops have distinct stores and can run concurrently.
The default Agentina Desktop identity corresponds to the Topic, not the stable
Agent identity. **A new Topic does not automatically share the preceding
Topic's memory**, even for the same Agent. This is a conservative isolation
default, not fulfillment of the PRD's cross-Topic Agent scope target.

### Explicit: trusted durable scope

A trusted Runtime consumer can already supply an App-specific launch configuration
using the public registration interface (no new framework API):

```ts
const { metadata, modulePath } = await readAppManifest(memoryAppDirectory);
desktop.registerApp({
  installationId: 'memory',
  name: metadata.app_name,
  modulePath,
  config: { memory: { spaceId: trustedScope, dbPath: absoluteDatabasePath } },
});
await desktop.openApp('memory');
```

Reuse the same authorized scope and database path across sequential Desktops to
restore shared resident knowledge. An explicitly supplied malformed configuration
fails, never silently falling back to the default scope. Scope and path are not
model tool arguments. The trusted caller owns identity mapping and authorization;
the local Worker is not an OS-level sandbox. One live owner per database is
supported. Close the previous App before reopening the same database; do not
bypass the lock.

The current stock Agentina catalog does not expose a generic stable Agent
identity/per-App launch-configuration mapping for ordinary installation. This is
a platform capability gap for automatic cross-Topic Personal Agent memory,
not a reason to add a Memory-specific Host branch. No automatic cross-Topic,
IM-specific, or multi-Agent sharing is claimed. No previous explicit database
is renamed, copied, deleted or auto-migrated into the default Desktop store.

## Agent interaction (interaction design v0.5)

| View | Operations | Collection Ref |
| --- | --- | --- |
| MemoryHome | search, write | — |
| SearchResults | read, load_more, clear | results |
| RecalledMemories | read, update, forget, pin (close via `system-close_view`) | recalledMemo |
| ResidentMemories | read, update, forget, unpin | residentMemo |

- MemoryHome explains when, why, and what to remember; Tool descriptions
  describe only the business operation. Data Views use Markdown headings,
  collection/element links, quoted prose, and metadata lists.
- Each data View publishes one ordered collection of visible Memory objects.
  Search contains only the ID, candidate preview and any displayed time;
  content disclosure contains ID, full content and known event time;
  full adds the displayed metadata. Hidden fields and private evidence are
  never included in the public object. Ordinary SDK links display types
  from the named Memory schema on a matching current SDK.
- Select objects with the ordinary AOTUI interaction contract; consult the
  `sdk/README.md` and `runtime/README.md` package guides.
  The App does not reimplement or repeat generic Ref instructions.
- **Public Tool contract changed:** read/pin/unpin accept
  `memories: Memory[]`; update/forget accept `memory: Memory`.
  RecalledMemories releases recalled entries on View close (`onClose` / `system-close_view`) instead of a `remove` tool.
  Handlers use only selected object IDs; storage is not overwritten by
  fields on a selection. `patch`, `detail`, and `keepRecalled` retain
  their semantics. Old `memo` Ref and Home-read routes are not compatible.
- Write persists a record and returns its ID; search discovers candidates.
  Search supports optional `ids` for exact discovery, combined with other
  filters. Only currently loaded SearchResults candidates can be recalled.
  An empty result has no read Tool.
- Read on an existing Recall/Resident collection changes only that collection's
  disclosure depth, even after SearchResults closes. New recalls default to
  content; omitting detail preserves existing disclosure. Search changes and
  clear do not remove recalls. Full metadata is temporary.
- Closing `RecalledMemories` via `system-close_view` releases recall without deleting durable storage. Pin moves a recall to
  resident memory; unpin moves it back to recall by default (`keepRecalled=true`), or drops it from active context immediately with
  `keepRecalled=false`. Reopening the same space restores resident content, not
  temporary search, recall, or full metadata.
- Forget deletes the record and its logical indexes. It cannot remove information
  independently present in conversation history, another view or backups.
- View collapse, budget omission and app close remove that source from the
  model's current context. Do not treat omitted content as still visible.
- All actions require current business membership/observation and applicable
  revision. Batch mutations are atomic. Publication failures after a durable
  mutation retain truthful receipts.

See `docs/memory-interaction-design.md` and the repository
Memory PRD and implementation/test/acceptance plans under `docs/` for product
requirements and limits. The v0.5 engineering regression uses macOS Node 24 for
the real PTC Console and the current matching built framework. External model
strategy quality, full PRD acceptance, and cross-platform delivery remain
separate validation tasks.

## AMB-Small benchmark

The first independent autonomous-memory assessment is in [benchmark/README.md](benchmark/README.md). It contains 10 synthetic journeys / 40 tasks, four isolated comparison groups, a real Runtime/Driver runner, evidence-based scoring, and a separate retrieval diagnostic. Running without explicit `--live` never calls an external model. Scripted smoke is not a real model score.

## Forgetting records and knowledge

The existing forget operation deletes one selected persistent record and its
memberships. It does not cascade to other records, redact copies of the same
fact, or erase independent conversations. This is logical App-store deletion,
not a promise of forensic erasure from SQLite pages, backups or external systems.

A record-only request authorizes that record, not unrelated edits. An explicitly
authorized knowledge-forgetting request may require the Agent to find related
records, use update to redact only the target content/keywords/sources in mixed
records, and forget authorized target records. Preserve surviving record
identities and unrelated facts. Search is bounded and does not index sources;
verify known affected records and report incomplete coverage rather than
guaranteeing global absence. No additional Tool, View, background scan or
automatic cascade is required.
