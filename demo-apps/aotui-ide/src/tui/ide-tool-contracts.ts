import { defineViewType, type ToolResult } from '@aotui/sdk';
import { diskProjectionWarning, type IDESession, type LoadedFileTarget } from '../core/ide-session.js';

const closed = { additionalProperties: false } as const;
const positionSchema = { type: 'object', properties: { line: { type: 'number' }, character: { type: 'number' } }, required: ['line', 'character'], ...closed } as const;
const stringArray = () => ({ type: 'array', items: { type: 'string' } } as const);
const opaqueJsonObject = () => ({ type: 'object', properties: {}, additionalProperties: true } as const);

function receipt(name: string, viewId: string, result: ToolResult, omitData = false): ToolResult {
    if (!result.success) return result;
    const warnings = result.data?.warnings;
    const previous = omitData ? (warnings === undefined ? {} : { warnings }) : result.data ?? {};
    return {
        ...result,
        data: {
            ...previous,
            message: `${name} completed. Read the current IDE Views for the updated state.`,
            view_id: viewId,
        },
    };
}

function fileReceipt(owner: IDESession, name: string, filePath: string, key: string, result: ToolResult, omitData = false): ToolResult {
    if (!result.success) return result;
    const warnings = result.data?.warnings;
    const projectionFailed = Array.isArray(warnings) && warnings.includes(diskProjectionWarning);
    const viewId = projectionFailed ? undefined : owner.getLoadedFileViewId(filePath, key);
    return receipt(name, viewId ?? 'workspace', result, omitData);
}

async function hoverReceipt(owner: IDESession, file: LoadedFileTarget, args: { readonly line: number; readonly character: number }): Promise<ToolResult> {
    const result = await owner.invokeFile('lsp_hover', args, file);
    if (!result.success) return result;
    const viewId = owner.getLoadedFileViewId(file.path, file.key);
    if (!viewId) return receipt('lsp_hover', 'workspace', result, true);
    const position = `${args.line}:${args.character}`;
    const status = result.data?.value == null
        ? `No hover information at ${position}.`
        : `Hover information available at ${position}.`;
    return { success: true, data: { message: `${status} See FileDetail ${viewId}, hover section.`, view_id: viewId } };
}

type FileDetailContext = { ready: boolean; file: LoadedFileTarget };
type WorkspaceContext = { ready: boolean; hasRoots: boolean; hasFolders: boolean; files: readonly LoadedFileTarget[] };
const fileReady = ({ context }: { context: FileDetailContext }) => context.ready;
const workspaceReady = ({ context }: { context: WorkspaceContext }) => context.ready && context.hasRoots;

export const RootType = defineViewType({ name: 'Root', multiplicity: 'single', id: 'root' });

export function defineIDEToolViews(owner: IDESession, enableDiagnosticsRead: boolean) {
    function workspaceOperation(name: string, viewId = 'workspace', omitData = false) {
        return async ({ input }: { input: Readonly<Record<string, unknown>> }) =>
            receipt(name, viewId, await owner.invoke(name, input), omitData);
    }
    async function changeFile(file: LoadedFileTarget, operation: string,
        input: Readonly<Record<string, unknown>>, destination = file.path): Promise<ToolResult> {
        return fileReceipt(owner, operation, destination, file.key, await owner.invokeFile(operation, input, file));
    }
    async function queryFile(file: LoadedFileTarget, operation: string, input: Readonly<Record<string, unknown>>): Promise<ToolResult> {
        return fileReceipt(owner, operation, file.path, file.key, await owner.invokeFile(operation, input, file), true);
    }

    const WorkspaceType = defineViewType<WorkspaceContext>()({ name: 'Workspace', multiplicity: 'single', id: 'workspace', tools: {
        search_files_by_pattern: { description: 'Search authorized workspaces by glob pattern and show the current results in SearchResult.',
            inputSchema: { type: 'object', properties: { pattern: { type: 'string', description: 'Glob pattern to search.' }, cwd: { type: 'string', description: 'Optional directory inside a workspace root.' } }, required: ['pattern'], ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('search_files_by_pattern', 'search', true),
        },
        search_files_by_content: { description: 'Search authorized workspaces by regular expression and show the current results in SearchResult.',
            inputSchema: { type: 'object', properties: { pattern: { type: 'string', description: 'Regular expression to search.' }, include: { type: 'string', description: 'Optional file glob.' }, cwd: { type: 'string', description: 'Optional directory inside a workspace root.' } }, required: ['pattern'], ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('search_files_by_content', 'search', true),
        },
        multi_open_file: { description: 'Load files inside a workspace and open one FileDetail View per selected file.',
            inputSchema: { type: 'object', properties: { filePaths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths inside a workspace root.' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['filePaths'], ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('multi_open_file'),
        },
        multi_close_file: { description: 'Close files currently open at the specified absolute paths, including files reopened at those paths.',
            inputSchema: { type: 'object', properties: { filePaths: stringArray() }, required: ['filePaths'], ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('multi_close_file'),
        },
        create_file: { description: 'Create a new absolute workspace file with exact text. Existing files are never overwritten.',
            inputSchema: { type: 'object', properties: { filePath: { type: 'string', description: 'Absolute path inside a workspace root.' }, content: { type: 'string', description: 'Exact UTF-8 file text.' } }, required: ['filePath', 'content'], ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('create_file'),
        },
        batch_edit: { description: 'Apply a bounded ordered list of edits to currently loaded files. Every edit needs filePath, oldString and newString.',
            inputSchema: { type: 'object', properties: { edits: { type: 'array', items: opaqueJsonObject() } }, required: ['edits'], ...closed } as const,
            enabled: ({ context }) => workspaceReady({ context }) && context.files.length > 0,
            async execute({ input, context }) {
                return receipt('batch_edit', 'workspace', await owner.invoke('batch_edit', input, context.files), true);
            },
        },
        multi_open_dirs: { description: 'Expand the named authorized workspace directories.',
            inputSchema: { type: 'object', properties: { dirPaths: stringArray() }, required: ['dirPaths'], ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('multi_open_dirs'),
        },
        multi_close_dirs: { description: 'Collapse the named workspace directories.',
            inputSchema: { type: 'object', properties: { dirPaths: stringArray() }, required: ['dirPaths'], ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('multi_close_dirs'),
        },
        add_folder_to_workspace: { description: 'Add an authorized absolute directory as a workspace root.',
            inputSchema: { type: 'object', properties: { folderPath: { type: 'string', description: 'Absolute directory path to authorize.' } }, required: ['folderPath'], ...closed } as const,
            enabled: ({ context }) => context.ready,
            execute: workspaceOperation('add_folder_to_workspace'),
        },
        remove_folder_from_workspace: { description: 'Remove an exact workspace root and close files no longer covered by another root.',
            inputSchema: { type: 'object', properties: { folderPath: { type: 'string', description: 'Exact listed workspace root.' } }, required: ['folderPath'], ...closed } as const,
            enabled: ({ context }) => context.ready && context.hasFolders,
            execute: workspaceOperation('remove_folder_from_workspace'),
        },
        refresh_workspace: { description: 'Reload current workspace trees and expand only their root directories.',
            inputSchema: { type: 'object', properties: {}, ...closed } as const,
            enabled: workspaceReady,
            execute: workspaceOperation('refresh_workspace'),
        },
    } });

    const FileDetailType = defineViewType<FileDetailContext>()({
        name: 'FileDetail', multiplicity: 'multiple', idPrefix: 'fd',
        onClose: {
            async execute({ context }) {
                return receipt('Close FileDetail', 'workspace', await owner.closeFile(context.file.key));
            },
        },
        tools: {
            write_file: {
                description: 'Replace the contents of a currently loaded file after checking its disk identity and content.',
                inputSchema: { type: 'object', properties: { content: { type: 'string', description: 'Replacement file text.' } }, required: ['content'], ...closed } as const,
                enabled: fileReady,
                execute: ({ input, context }) => changeFile(context.file, 'write_file', input),
            },
            edit_file: {
                description: 'Replace matching text in a currently loaded file. replaceAll defaults to false.',
                inputSchema: { type: 'object', properties: { oldString: { type: 'string' }, newString: { type: 'string' }, replaceAll: { type: 'boolean' } }, required: ['oldString', 'newString'], ...closed } as const,
                enabled: fileReady,
                execute: ({ input, context }) => changeFile(context.file, 'edit_file', input),
            },
            delete_file: {
                description: 'Delete a currently loaded file after checking that its disk identity and content are unchanged.',
                enabled: fileReady,
                execute: ({ context }) => changeFile(context.file, 'delete_file', {}),
            },
            rename_file: {
                description: 'Move a currently loaded file without overwriting the destination, preserving its FileDetail View ID.',
                inputSchema: { type: 'object', properties: { newPath: { type: 'string', description: 'Absolute destination path inside a workspace root.' } }, required: ['newPath'], ...closed } as const,
                enabled: fileReady,
                execute: ({ input, context }) => changeFile(context.file, 'rename_file', input, input.newPath),
            },
            lsp_hover: {
                description: 'Query language-server hover at a one-based position in an opened document. Read the hover section of its FileDetail View.',
                inputSchema: positionSchema,
                enabled: fileReady,
                execute: ({ input, context }) => hoverReceipt(owner, context.file, input),
            },
            lsp_goto_definition: {
                description: 'Load definition locations at a one-based position in an opened document.',
                inputSchema: positionSchema,
                enabled: fileReady,
                execute: ({ input, context }) => queryFile(context.file, 'lsp_goto_definition', input),
            },
            lsp_find_references: {
                description: 'Load reference locations at a one-based position in an opened document.',
                inputSchema: positionSchema,
                enabled: fileReady,
                execute: ({ input, context }) => queryFile(context.file, 'lsp_find_references', input),
            },
            lsp_get_diagnostics: {
                description: 'Refresh diagnostics for a currently opened document and publish them in its FileDetail View.',
                enabled: fileReady,
                execute: ({ input, context }) => queryFile(context.file, 'lsp_get_diagnostics', input),
            },
            lsp_document_symbol: {
                description: 'Load document symbols for a currently opened document.',
                enabled: fileReady,
                execute: ({ input, context }) => queryFile(context.file, 'lsp_document_symbol', input),
            },
            lsp_incoming_calls: {
                description: 'Load incoming calls at a one-based position in an opened document.',
                inputSchema: positionSchema,
                enabled: fileReady,
                execute: ({ input, context }) => queryFile(context.file, 'lsp_incoming_calls', input),
            },
            lsp_outgoing_calls: {
                description: 'Load outgoing calls at a one-based position in an opened document.',
                inputSchema: positionSchema,
                enabled: fileReady,
                execute: ({ input, context }) => queryFile(context.file, 'lsp_outgoing_calls', input),
            },
            read_loaded_diagnostics: {
                description: 'Read already loaded diagnostics for the selected opened file. This does not run or refresh the language server.',
                enabled: call => enableDiagnosticsRead && fileReady(call),
                execute: ({ context }) => owner.readLoadedDiagnostics(context.file),
            },
        },
    });

    const SearchResultType = defineViewType<{ incarnation: number }>()({
        name: 'SearchResult', multiplicity: 'single', id: 'search',
        onClose: {
            async execute({ context }) {
                return receipt('Close SearchResult', 'workspace', await owner.closeSearch(context.incarnation));
            },
        },
    });

    const WorkspaceCreateType = defineViewType<{ path: string; identity: string }>()({
        name: 'WorkspaceCreate', multiplicity: 'multiple', idPrefix: 'create',
        tools: {
            create_file_if_absent: {
                description: 'Create a file under the selected open workspace root. The relative path must stay inside it, its parent must exist, and existing files are never overwritten.',
                inputSchema: { type: 'object', properties: {
                    relativePath: { type: 'string', description: 'New file path relative to that workspace root.' },
                    content: { type: 'string', description: 'Exact UTF-8 text to create.' },
                }, required: ['relativePath', 'content'], ...closed } as const,
                async execute({ input: { relativePath, content }, context }) {
                    return receipt('create_file_if_absent', 'workspace', await owner.createWorkspaceFile(context, relativePath, content));
                },
            },
        },
    });
    return { WorkspaceType, FileDetailType, SearchResultType, WorkspaceCreateType };
}
