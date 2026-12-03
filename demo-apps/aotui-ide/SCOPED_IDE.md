# AOTUI IDE package integration

The package exports a default managed `TUIAppFactory`, created with `createApp` and backed by `ScopedIDEApp`. It has one business owner per App and uses instance-bound Runtime interaction, committed snapshots and App-owned state. Normal Host startup registers the local package on a Desktop and uses the Semantic Source. See the README shipped with `@aotui/runtime`.

During initialization, the IDE creates one session and registers its ViewTypes with `app.defineViewTypes`. It declares each Tool input with plain JSON Schema. Each page uses its ViewType’s `frame` method and supplies JSON context. File details use the session’s stable file key to preserve the opening across rename. Handlers access the session through their closures. The README shipped with `@aotui/sdk` includes a runnable author example.

## Standard installation and explicit custom hosts

Install Runtime, SDK and IDE packages from a compatible delivery. Published packages with identical version numbers do not prove support for the current contracts.

```ts
import { createDesktopId, createRuntime } from '@aotui/runtime';

const runtime = createRuntime();
const desktop = await runtime.createDesktop({ id: createDesktopId('dt_my-ide') });
const appModulePath = import.meta.resolve('@agentina/aotui-ide');
desktop.registerApp({
    installationId: 'my-ide',
    name: 'system_ide',
    modulePath: appModulePath,
    config: {
        projectPath: '/absolute/project',
        ideSessionKey: 'my-project',
        ideHistoryPath: '/absolute/app-data/ide-history.json',
        AOTUI_DATA_DIR: '/absolute/app-data',
        enableDiagnosticsRead: true,
        enableWorkspaceCreate: true,
    },
});
const app = await desktop.openApp('my-ide');
```

Replace the absolute paths with an existing project directory and a writable data location. Tool execution is enabled by default. Set `toolsEnabled: false` on the installation options to keep View observation and preview read-only. Runtime validates ordinary and Ref parameters under the same ViewType contract. When the Host finishes, await `runtime.beginClose().completion` and inspect its report.

The normal Host supplies App identity, Desktop identity and project path through the SDK author context. By default, the IDE derives its session key from the Desktop ID and the assigned App ID, and stores session state and history under `AOTUI_DATA_DIR/ide-sessions/<sessionKey>/session.json` and `history.json`. A different App installation order can change the assigned ID and the default path. Explicit `ideSessionKey` values use 1–128 ASCII letters, digits, underscores, dots or hyphens. Explicit `ideSessionPath` and `ideHistoryPath` values must be absolute. Give concurrent independent Apps distinct session keys or paths. Session state and recent history use atomic file replacement with cooperative locks and report conflicts and warnings. The session directory retains a SQLite coordination file. A SQLite write reservation is owned by the active connection and ends when its Worker exits.

## All tools and business targets

FileDetail and WorkspaceCreate Tool calls require the receiving page's XML `view_id`. Workspace is single-instance and takes only business arguments. FileDetail operations use the file and version from the observed page. Workspace operations use explicit paths when the path is part of the operation, such as opening or creating a file. `multi_close_file` closes the current opening at each matching absolute path, including files that have been reopened. The Host's page close action targets a specific FileDetail or SearchResult opening. `?` denotes optional arguments.

| Tool | Parameters | View / business target |
| --- | --- | --- |
| search_files_by_pattern | pattern, cwd? | Workspace |
| search_files_by_content | pattern, include?, cwd? | Workspace |
| multi_open_file | filePaths, offset?, limit? | Workspace |
| multi_close_file | filePaths | Workspace |
| multi_open_dirs | dirPaths | Workspace |
| multi_close_dirs | dirPaths | Workspace |
| add_folder_to_workspace | folderPath | Workspace |
| remove_folder_from_workspace | folderPath | Workspace |
| refresh_workspace | none | Workspace |
| write_file | content | FileDetail / its observed file version |
| edit_file | oldString, newString, replaceAll? | FileDetail / its observed file version |
| create_file | filePath, content | Workspace |
| delete_file | none | FileDetail / its observed file version |
| rename_file | newPath | FileDetail / its observed source file version and current destination root |
| batch_edit | edits: array of {filePath,oldString,newString} | Workspace / loaded file versions from its observation |
| lsp_hover | line, character | FileDetail / its currently loaded file |
| lsp_goto_definition | line, character | FileDetail / its currently loaded file |
| lsp_find_references | line, character | FileDetail / its currently loaded file |
| lsp_get_diagnostics | none | FileDetail / its currently loaded file |
| lsp_document_symbol | none | FileDetail / its currently loaded file |
| lsp_incoming_calls | line, character | FileDetail / its currently loaded file |
| lsp_outgoing_calls | line, character | FileDetail / its currently loaded file |
| read_loaded_diagnostics | none | Optional read-only diagnostics slice; status and View hint only |
| create_file_if_absent | relativePath, content | Optional WorkspaceCreate slice, existing parent only; app-owned exclusive create |

Search matches, LSP values and batch details appear in Views. Tool receipts can point to the actual FileDetail, Workspace after delete or close, and Workspace with a warning after a projection failure. `batch_edit` is enabled when files are loaded. Each successful search opens a new SearchResult with the same public ID. Renaming an open file preserves its View ID and opening. The IDE checks the selected file version, current workspace authorization and late language responses before applying changes.

Opening a FileDetail or replacing SearchResult publishes the complete local frame. If publication fails, the existing pages retain their openings and a new observation reports the publication error until a successful publish. `SNAPSHOT_CAPACITY` indicates that the complete snapshot exceeded its limits. The IDE saves active files and records recent access after local preparation. Session restoration admits saved files in order when their complete projection exceeds capacity and reports `RESTORED_FILE_CAPACITY`.

`create_file` reports the completed disk write and whether its FileDetail opened through `diskCommitted` and `viewOpened`. When a write completes and the View update fails, the receipt carries both the disk outcome and a projection warning.

## Behavior corrections

- Missing/unreadable/unsupported/incomplete directories or searches are failures, not successful empty results. Failed search preserves the previous panel and returns a bounded sample with `complete:false`.
- Ranges work: offset is zero-based, default 0; limit is 1–2000, default 2000. Display/LSP result coordinates are one-based. LSP receives the complete observed text rather than the displayed page. Oversized lines/pages are rejected whole.
- Counts distinguish opened/reloaded/duplicate/unchanged. Directory-boundary membership prevents `project` removal from affecting `project-sibling`.
- Multi-open prepares all requested records before one commit. A missing/unreadable file rejects the preparation and preserves the previous loaded records; it does not publish a successful subset. Batch disk edits retain their separate per-item partial/unknown semantics.
- The IDE file adapter records file/root/parent identity and content version. Same-content inode replacement, symlinks, hardlinks and external changes invalidate writes. Cooperating IDE writers reserve paths through SQLite in a private per-user temporary directory. The IDE leaves existing sibling `.aotui-lock` markers untouched and refuses to write when it sees one. External programs that ignore the reservation can still modify files between the final check and replacement.
- Existing-file writes require a currently loaded file record. Use `create_file` for exclusive creation; the public FileDetail `write_file` cannot create an absent target. Full create/rename may create up to 32 parent levels and reports subsequent failure as partial; the optional slice never creates parents. Rename neither overwrites a target nor silently crosses devices.
- Batch validates all shapes first, executes sequentially, chains duplicate paths through its own new versions, and stops on failure/unknown. Per-item outcomes are succeeded/failed/unknown/not-run. It cannot absorb an unrelated workspace commit as its own.
- A disk commit followed by display/history failure retains known disk success with warning. Unknown writes are never automatically replayed.
- LSP uses didOpen/didChange/didClose and monotonically increasing document versions. Retired roots/files/Views reject late responses. Unversioned pushes are not relabelled current. TypeScript diagnostics use standard native LSP pull requests. Other valid diagnostics without severity preserve the legacy default 1. Validation precedes panel updates.

## Runtime and application responsibilities

The Runtime routes an authorized call to the selected live App, View and Tool binding, then awaits the handler. It does not validate the meaning of an IDE path, file version, language result or completed write. The IDE owns those checks and awaits its disk calls before reporting success.

A handler returns `{ success: true, data }` for a known success. A handler that returns `{ success: false, error, data? }` produces a failed receipt with the IDE's recovery message and any available data. The IDE keeps its internal resource outcomes and per-item batch results for recovery. Inspect the current Views and the reported disk facts before attempting another write.

The IDE uses the App's standard `AbortSignal` to stop accepting new IDE work. Its `registerLifecycle({ close })` callback awaits in-flight work, language servers, search and persistence, and reports cleanup failures. Runtime confirms the release of the resources it owns.

## Capacity and process support

| Resource | Engineering limit |
| --- | --- |
| App state | 16 saved roots total, including unavailable restored roots; 64 loaded files, 512 expanded directories; input arrays 64; paths 4096 UTF8 bytes |
| Files/display | Single-link regular UTF8 file ≤4 MiB; page ≤256 KiB; tree ≤10000 entries/200 KiB; complete FileDetail ≤512 KiB |
| LSP | 8 starting/live clients; 64 documents/client; 4 actual pending queries/App; query 30s, initialize 45s |
| DTO | 256 KiB, depth24, nodes5000; no successful truncation |
| Search | One dedicated Worker/App; pattern/include ≤4096 bytes; 10000 entries/candidates; 64 MiB files; 500 results; actual Worker deadline 5s |
| Persistence | 256 KiB history/session JSON; 10 recent entries/root; existing managed session limits unchanged |

Input limits intersect the Runtime invocation limits (128 KiB captured input, 512 KiB wire and structural limits). A 4 MiB readable file does not imply a 4 MiB accepted tool write. Timed-out actual requests retain their ownership and concurrency slots until settlement.

The Host selects pages and Tools for each model request and checks its context budget. The IDE's local display ranges and limits apply to the complete published frame.

Verified healthy LSP cleanup is scoped to the qualified darwin-arm64 TypeScript 7.0.2 native profile, built from the pinned same-version source plus the temporary upstream PR #64894 backport. The executable and provenance are packaged with this App; no PATH fallback selects an unrelated tsserver. Shutdown requires code 0, no signal, child close and an empty owned group. Custom servers, other platforms and unqualified profiles cannot certify healthy cleanup. An empty original group is not proof that arbitrary daemonized descendants exited.

The client negotiates UTF-16. TypeScript diagnostics use standard `textDocument/diagnostic` full reports, without previousResultId; missing capability or invalid/oversized reports fail explicitly. Other languages retain versioned push diagnostics. Native file watching depends on the OS allowing FSEvents; the integration qualification uses synthetic directories with normal local permissions. Restricted sandbox execution is recorded separately, not called a successful watcher test.

A group probe denied with `EPERM` retains ownership and continues the existing bounded wait; only `ESRCH` proves absence. Persistent denial and failed signals remain cleanup failures. Failure logs contain only bounded phase/resource codes (`LSP_CLOSE_FAILURE` / `IDE_CLOSE_FAILURE`), without document contents or arbitrary server messages. Queued history work cancelled before I/O is a normal stop; uncertain handle/lock cleanup remains sticky and blocks healthy release.

## Restoration

The IDE stores `workspaceFolders`, `activeFiles` and `expandedDirs` under the session key. Recent history is a separate shared file with version 1 and `workspaces`. Reading validates the current fields, ignores other top-level metadata, and preserves the original file. An ordinary history write saves the current fields.

The explicitly configured `projectPath` must be a usable directory. A separately restored root that now fails with `ENOENT` or `ENOTDIR` is listed under **Unavailable folders** while other valid roots remain usable. Its normalized absolute path stays in the existing `workspaceFolders` value across restarts and still counts toward the 16-root limit. Unavailable roots are excluded from LSP, search and file access. Permission errors, invalid saved data, identity changes and uncertain cleanup remain initialization failures; this recovery rule does not hide failures while reading the workspace tree.

The IDE does not recreate missing directories. Restore a folder at its listed path and call `add_folder_to_workspace` to reconnect it, or call `remove_folder_from_workspace` to delete that saved entry. Both actions remain available when every saved root is unavailable. Reconnecting a saved path, or an alias of an already connected canonical root, does not consume another slot. Existing active-file and expanded-directory recovery is unchanged: only files that can be loaded under valid roots reopen; inaccessible files produce the existing warning, and expanded paths outside valid roots are omitted. Reconnecting a root does not automatically reopen its former files.

Corrupt history is left on disk and the operation reports the error. Partial initialization releases its owned resources before close.

## Replace an installed IDE

1. Stop issuing calls to the current App instance. Close the App and await its actual resource report. Record failed/unknown disk outcomes for inspection.
2. Install the package version you want through its default entry, then sample and adopt a fresh Turn.
3. Inspect the files you edited, renamed or deleted before deciding whether to retry any write with an unknown outcome.

The package's default factory is the only current app entry. Updating installed packages does not publish a release; older installed artifacts do not gain new behavior automatically.

## Reproduce

Build Core, then Runtime and SDK, then IDE in an isolated checkout; run the existing package suites and `tests/scoped-ide.e2e.mjs`, `scoped-ide-edges.mjs`, `scoped-ide-capacity.mjs`, `scoped-lsp.e2e.mjs`, `scoped-lsp-capacity.mjs`, `scoped-ide-performance.mjs`, each with a new JSON output path. Full workflow/performance accept `AOTUI_IDE_CONSUMER` for a clean installed consumer. Capacity tests distinguish direct business-owner checks, controlled protocol faults and actual processes; the custom LSP capacity server deliberately remains unverified for healthy cleanup. Run performance separately from other heavy tests/installations. Use explicit temporary data; tests never redirect HOME. Performance numbers and exact artifact support are recorded in the delivery's verification evidence, not inferred from version ranges.

## Local terminal from exact installed packages

Use the delivery's package manifests and lockfile to install a matching Runtime, SDK and IDE into an independent consumer. See the README shipped with `@aotui/runtime`.

Run the example shipped with the installed IDE from that consumer directory:

```sh
node node_modules/@agentina/aotui-ide/examples/local-scoped-ide.mjs \
  --project /absolute/project --data /absolute/app-data --session my-project
```

Both project and data paths are explicit. The session defaults to a stable digest of the real project directory. The example runs with the local operator's permissions and never rebuilds the repository's shared dist. It prints the actual Runtime and IDE module URLs at startup, including normal package-manager resolution.

Send JSON lines with an `op` field. `views` lists pages through the read-only preview. `observe` starts a Preparing Turn and returns its `turn` handle with an `observation` containing Views, Tool schemas and Ref declarations. The initial `ready` event also includes a Preparing Turn and its observation. Send `adopt` with `turn`, `views` as an array of `{ viewId, toolIds }`, `refs` and `closeViewIds` to select the actual input. Successful adoption returns the same `turn` handle and any cleanup issues.

For a Tool, send `invoke` with `kind: "tool"`, `turn`, `toolId`, business `args`, and the receiving `viewId` for a multiple ViewType. To close a selected page, use `kind: "closeView"` with its `viewId`. Supply an `invocationId` if you plan to repeat the same request while the Turn is active. When omitted, the example generates one. Core checks the original request and receipt permission before returning the same result. Read the Tool result's `success` field when the invocation has `status: "completed"`.

Use `releaseTurn` with the `turn` handle to discard a Preparing Turn or release the current Active Turn. Release or adopt the Preparing Turn before requesting another observation. Observe and adopt a new Turn after the receiving page is replaced. The data directory holds IDE-owned state and history. Different session keys isolate IDE state, while recent history uses the selected cooperative shared history resource.

EOF, `exit`, SIGINT and SIGTERM stop admission and await the actual Runtime close report. Accepted startup work is joined so its lifecycle callbacks can be installed and released. The example never starts another initialization attempt after stop. Input errors do not discard subsequent commands. Initialization failure is recognized only from the IDE Root, retains its existing error, and is followed by real cleanup; arbitrary Workspace text cannot impersonate startup failure. App cleanup failure and actual Runtime resource release remain distinct, and either unsuccessful close or unreleased resources produces a nonzero exit status.

Run `tests/local-scoped-ide.e2e.mjs <facts.json>` with `AOTUI_IDE_CONSUMER` pointing at the normal installed consumer. The existing test launches this exact packaged entry, observes/adopts, performs real file writes and receipt replay, verifies current Views, exercises startup/stop/restoration and awaits cleanup. Use only temporary project/data fixtures; this test does not qualify unrelated platforms or language servers.
