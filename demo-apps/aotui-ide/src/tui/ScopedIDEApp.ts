import path from 'node:path';
import { createView, type AppAuthorContext, type ViewHandle } from '@aotui/sdk';
import { fileViewName, IDESession, loadedFileTarget, type IDEFile, type IDEProjectionState } from '../core/ide-session.js';
import { IDEError } from '../core/ide-errors.js';
import { RootType, defineIDEToolViews } from './ide-tool-contracts.js';
import { resolveIDEOptions } from '../core/app-options.js';

function literalBlock(text: string): string {
    let width = 3;
    for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
    const fence = '`'.repeat(width);
    return `${fence}\n${text}\n${fence}`;
}

function workspaceBody({ roots, trees, unavailableRoots, files }: IDEProjectionState, lastBatch: unknown): string {
    return [
        '## Workspace',
        'Load existing files before editing, deleting or renaming them. Each file action checks that the observed file is still loaded and authorized.',
        ...(roots.length ? roots.map((root, index) => [
            '### 📁 [' + index + '] ' + path.basename(root.path),
            'Path: ' + root.path,
            literalBlock(trees.get(root.path) ?? 'Loading…'),
        ].join('\n\n')) : ['No folders. Add an authorized folder to begin.']),
        ...(unavailableRoots.length ? [
            '### Unavailable folders',
            'These saved folders are missing or no longer reachable as directories. Their paths remain in this session.',
            'Restore a folder at its listed path and use add_folder_to_workspace to reconnect it, or use remove_folder_from_workspace to remove its saved entry.',
            unavailableRoots.map(folder => '- ' + folder).join('\n'),
        ] : []),
        '### 📂 Opened Files',
        files.size ? [...files.keys()].map(file => '- ' + file).join('\n') : 'No files open.',
        ...(lastBatch ? ['### Last batch result', literalBlock(JSON.stringify(lastBatch, null, 2))] : []),
    ].join('\n\n');
}

function fileBody(file: IDEFile): string {
    return [
        '## ' + file.observed.path,
        'LSP positions use one-based lines and characters in the complete loaded document.',
        '### Content',
        literalBlock(file.page),
        ...Object.entries(file.panels).flatMap(([name, panel]) => [
            '### ' + name,
            ...(name === 'hover' && panel && typeof panel === 'object' && 'value' in panel && panel.value === null
                ? ['No hover information at the queried position.'] : []),
            literalBlock(JSON.stringify(panel, null, 2)),
        ]),
    ].join('\n\n');
}

const rootBody = `# AOTUI IDE - Application Instruction

## What it is

A text-based Integrated Development Environment for LLM Agents. Work across multiple authorized folders, search source, read and edit loaded files, and inspect language information through LSP.

## How to use

1. Start in Workspace. Add authorized folders and inspect each directory tree.
2. Locate files with search_files_by_pattern or search_files_by_content. Review matches in SearchResult.
3. Use multi_open_file with absolute paths to load files and open their FileDetail Views.
4. Read the current FileDetail, then call its editing or language tools with the page’s XML view_id. Workspace tools take business parameters, including paths for files or folders.
5. Read tool receipts and the updated Views. If a write outcome is unknown, inspect the actual file before another write. Reopen a file to refresh its loaded content after an external change.

## Views

### Workspace

Workspace folders, expanded directory trees and open files. Folder, search, open, close and create actions belong here.

- add_folder_to_workspace requires an authorized absolute folder path. remove_folder_from_workspace requires a listed folder.
- search_files_by_pattern and search_files_by_content require a workspace folder. Optional cwd must remain inside it.
- multi_open_file requires absolute file paths inside the workspace. multi_close_file closes the current opening at each matching absolute path.
- create_file creates a new file without overwriting an existing one. batch_edit operates on loaded files.
- multi_open_dirs, multi_close_dirs and refresh_workspace require workspace folders.

### FileDetail

One loaded file with line numbers, its visible range and language panels.

- write_file, edit_file and delete_file operate on the receiving file. rename_file takes its new absolute path.
- LSP tools use one-based lines and characters in the complete loaded document.
- Use the host's page close action to close one FileDetail. Use multi_close_file in Workspace to close several.

### SearchResult

Shows matches for the latest successful search. Use Workspace's multi_open_file to inspect matching paths. Use the host's page close action to dismiss SearchResult.`;

export function initializeIDE(app: AppAuthorContext): void {
    app.signal.throwIfAborted();
    const config = app.launchConfig ?? {};
    const owner = new IDESession(resolveIDEOptions(app), render, key => {
        const view = fileViews.get(key);
        return view && app.readViewId(view);
    });
    const stop = () => owner.stop();
    app.registerLifecycle({ close() {
        app.signal.removeEventListener('abort', stop);
        return owner.close();
    } });
    app.signal.addEventListener('abort', stop, { once: true });
    if (app.signal.aborted) {
        stop();
        app.signal.throwIfAborted();
    }

    const { WorkspaceType, FileDetailType, SearchResultType, WorkspaceCreateType } =
        defineIDEToolViews(owner, config.enableDiagnosticsRead !== false);
    app.defineViewTypes([RootType, WorkspaceType, FileDetailType, SearchResultType, WorkspaceCreateType]);
    const root = createView(RootType);
    const workspace = createView(WorkspaceType);
    let fileViews = new Map<string, ViewHandle<typeof FileDetailType>>();
    let rootViews = new Map<string, ViewHandle<typeof WorkspaceCreateType>>();
    let search: { incarnation: number; view: ViewHandle<typeof SearchResultType> } | undefined;

    function render(next?: Partial<IDEProjectionState>): void {
        const state: IDEProjectionState = {
            files: owner.files, roots: owner.roots, search: owner.search, trees: owner.trees,
            unavailableRoots: owner.unavailableRoots, warnings: owner.warnings, ...next,
        };
        const ready = owner.live && owner.ready;
        const byKey = new Map([...state.files.values()].map(file => [file.key, file]));
        const nextFiles = new Map([...byKey.keys()].map(key => [key, fileViews.get(key) ?? createView(FileDetailType, { idPrefix: 'fd' })]));
        const nextRoots = new Map<string, ViewHandle<typeof WorkspaceCreateType>>();
        if (config.enableWorkspaceCreate === true && ready) {
            for (const { path: folder, identity } of state.roots) {
                const key = folder + ':' + identity;
                nextRoots.set(key, rootViews.get(key) ?? createView(WorkspaceCreateType, { idPrefix: 'create' }));
            }
        }
        const nextSearch = state.search && (search?.incarnation === state.search.incarnation ? search : {
            incarnation: state.search.incarnation, view: createView(SearchResultType),
        });
        const result = app.publish(() => [
            root.frame({ name: 'IDE', body: [
                rootBody,
                ...(config.enableWorkspaceCreate === true ? [
                    '### WorkspaceCreate',
                    'Creates a new file relative to the workspace root shown in the receiving View. Requires an existing parent directory and never overwrites a file.',
                ] : []),
                'Callable tools apply to the observed View. Use its XML view_id for single-file actions and explicit paths for Workspace actions.',
                ...(!owner.ready ? [owner.error ? 'Initialization failed: ' + owner.error : 'Restoring the IDE session…'] : []),
                ...state.warnings.map(warning => '- ' + warning),
            ].join('\n\n') }),
            workspace.frame({
                name: 'Workspace', body: workspaceBody(state, owner.lastBatch),
                context: {
                    ready, hasRoots: state.roots.length > 0,
                    hasFolders: state.roots.length > 0 || state.unavailableRoots.length > 0,
                    files: [...state.files.values()].map(loadedFileTarget),
                },
            }),
            ...Array.from(nextFiles, ([key, view]) => {
                const file = byKey.get(key)!;
                return view.frame({ body: fileBody(file), name: fileViewName(file.observed.path),
                    context: { ready, file: loadedFileTarget(file) } });
            }),
            ...(nextSearch && state.search ? [nextSearch.view.frame({ name: 'Search Results',
                body: ['## Search: ' + state.search.query, state.search.paths.length + ' matching files. This result is complete for its accepted search profile.',
                    state.search.paths.map(file => '- ' + file).join('\n')].join('\n\n'),
                context: { incarnation: state.search.incarnation },
            })] : []),
            ...state.roots.flatMap(({path: folder, identity}) => {
                const view = nextRoots.get(folder + ':' + identity);
                return view ? [view.frame({ name: 'Workspace: ' + folder,
                    body: '## Workspace: ' + folder + '\n\nUse this page’s XML view_id with create_file_if_absent. The application checks that it is still open and authorized.',
                    context: { path: folder, identity },
                })] : [];
            }),
        ]);
        if (!result.ok) {
            const { code, message, path } = result.issue;
            throw new IDEError(code, 'none', { projectionIssue: { code, message, ...(path === undefined ? {} : { path }) } });
        }
        fileViews = nextFiles;
        rootViews = nextRoots;
        search = nextSearch ?? undefined;
    }

    render();
    void owner.start().catch(() => {});
}
