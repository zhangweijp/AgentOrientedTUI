# @agentina/aotui-ide

AOTUI IDE is an Agent-Oriented TUI application for browsing repositories, searching files, editing code, and using LSP-assisted code intelligence from inside Agentina.

## Install

```bash
agentina install @agentina/aotui-ide
```

## Features

- Browse and inspect workspace files
- Search by filename or content
- Read and edit files
- Persist open files by workspace
- Use LSP for hover, definitions, references, diagnostics, and symbols

## Package default

The package exports its managed scoped IDE factory as the default entry. The Host installs it by registering the package on a Desktop and using the Semantic Source. The standard launch configuration accepts `projectPath`, `ideSessionKey`, `AOTUI_DATA_DIR` and `ideHistoryPath`.

Opening files publishes FileDetail Views and makes the IDE's FileDetail Tool set available. The IDE registers one App-level set for the `FileDetail` ViewType. Ten open files share one declaration each for `edit_file`, `write_file`, `rename_file`, and `delete_file`. A FileDetail Tool chooses the receiving file by the page's XML `view_id`. Workspace commands take their declared business parameters, including file paths when they identify files. FileDetail calls and batch edits use the file identity and version from the observed View. The IDE checks current workspace authorization and the file on disk before writing.

File contents, search matches and LSP results appear in their current Views. Successful search, LSP and batch Tool results carry receipts rather than duplicate result collections. Receipts point to the actual FileDetail ID while that View remains current; delete/close receipts point to Workspace, and a failed View refresh preserves its warning and points to Workspace for recovery.

See [SCOPED_IDE.md](./SCOPED_IDE.md) for tool contracts, limits and cleanup. See the README shipped with `@aotui/runtime` for Host usage and outcomes.

## Runtime Requirements

- Node.js 22.13 or newer for the built-in SQLite write reservations.
- Matching SDK and Runtime artifacts from the same delivery. The IDE registers its ViewTypes during `createApp` initialization, uses JSON page context, and registers asynchronous cleanup.
- Optional local language servers for advanced code intelligence

The default JavaScript/TypeScript backend is the pinned native 7.0.2 candidate with a same-version shutdown backport, currently qualified on darwin-arm64. Installed App artifacts include the executable; source builds require Go 1.26.2.

See [LSP_SETUP.md](./LSP_SETUP.md) for language server configuration details.

## Verification

Run `npm test` for the IDE's unit tests. Run `npm run test:run` to rebuild the App and also exercise its View Tools, workspace creation lifecycle and Runtime integration.
