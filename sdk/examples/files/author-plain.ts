import { createApp, defineViewType, type ToolResult } from '@aotui/sdk';
import { fileIO, type FileText } from './file-io.mjs';
import { fileChanged, fileEncoding, fileReadOnly, fileShared, fileUnavailable, textInput, textSchema } from './files.js';

type FileContext = { name: string; version: string; writable: boolean };
const success = { success: true } as const;

function rejectedPageChange({ code, message, path }: { code: string; message: string; path?: string }): ToolResult {
    return { success: false, error: { code, message, ...(path === undefined ? {} : { context: { path } }) } };
}

export default createApp({
    app_name: 'delivered_files',
    initialize(app) {
        const { launchConfig, readViewId } = app;
        if (typeof launchConfig?.folder !== 'string' || !launchConfig.folder) throw new Error('Set config.folder to a directory.');
        const io = fileIO(launchConfig.folder);
        const Directory = defineViewType({
            name: 'directory', multiplicity: 'single',
            tools: {
                open_file: {
                    description: 'Open a file by its name in the directory.',
                    inputSchema: { type: 'object', properties: { name: textSchema }, required: ['name'] },
                    execute: ({ input }) => open(input.name),
                },
                reload_a: { description: 'Read A.txt again.', execute: () => reload() },
                disable_a: { description: 'Make A.txt read-only. Its current text remains available on its page.', execute: () => disable() },
            },
        });
        const File = defineViewType<FileContext>()({
            name: 'file', multiplicity: 'multiple', idPrefix: 'doc',
            onClose: { execute: ({ context }) => close(context.name) },
            tools: {
                edit: {
                    description: 'Write exact text to the selected file.', inputSchema: textInput,
                    // Projects whether edit is offered in this Frame's frozen Context.
                    // A later publish making A.txt read-only does not retract calls already issued from
                    // an earlier Turn to the same View opening; `write` still checks live `aWritable` and version.
                    enabled: ({ context }) => context.writable,
                    execute: ({ context, input }) => write(context, input.text),
                },
                inspect_text: {
                    description: 'Report the selected text value.', inputSchema: textInput,
                    execute: ({ input }) => ({ success: true, data: { text: input.text } }),
                },
            },
        });
        app.defineViewTypes([Directory, File]);
        type Workspace = { readonly files: ReadonlyMap<string, FileText>; readonly aWritable: boolean };
        let current: Workspace = { files: new Map(), aWritable: true };

        function frames(state: Workspace) {
            return [Directory.frame({
                body: 'Files: ' + (io.list().join(', ') || 'none') +
                    '\nOpen files: ' + ([...state.files.keys()].join(', ') || 'none'),
            }), ...Array.from(state.files, ([name, file]) => {
                const writable = name !== 'A.txt' || state.aWritable;
                return File.frame(({ ref }) => {
                    const content = ref('content', file.text, { schema: textSchema });
                    return {
                        key: name, name, body: name + '\n' + file.text + '\n' + content.link('Content'),
                        context: { name, version: file.version, writable },
                    };
                });
            })];
        }

        function open(name: string): ToolResult {
            const content = io.read(name);
            if (content === undefined) return fileUnavailable;
            const existing = current.files.get(name);
            if (existing) {
                const id = readViewId(File, name);
                return id === undefined ? success : { success: true, data: { view_id: id } };
            }
            const next = { ...current, files: new Map(current.files).set(name, content) };
            const result = app.publish(() => frames(next));
            if (!result.ok) return rejectedPageChange(result.issue);
            current = next;
            const id = result.viewId(File, name);
            return id === undefined ? success : { success: true, data: { view_id: id } };
        }
        function refresh(journalWritten = true): ToolResult {
            const result = app.publish(() => frames(current));
            if (result.ok && journalWritten) return success;
            return { success: true, data: {
                ...(!result.ok ? { projection: 'failed', issue: result.issue.code } : {}),
                ...(!journalWritten ? { journal: 'failed' } : {}),
            } };
        }
        function reload(): ToolResult {
            const file = current.files.get('A.txt');
            if (!file) return open('A.txt');
            const content = io.read('A.txt');
            if (content === undefined) return fileUnavailable;
            current = { ...current, files: new Map(current.files).set('A.txt', { ...file, ...content }) };
            return refresh();
        }
        function disable(): ToolResult {
            current = { ...current, aWritable: false };
            return refresh();
        }
        function write({ name, version }: FileContext, text: string): ToolResult {
            const file = current.files.get(name);
            if (!file) return fileUnavailable;
            // Re-check live permissions and version before writing; Core rejects calls only after this opening closes/reopens.
            if (name === 'A.txt' && !current.aWritable) return fileReadOnly;
            if (file.version !== version) return fileChanged;
            const written = io.write(name, version, text);
            if (written === undefined) return fileUnavailable;
            if (written === 'changed') return fileChanged;
            if (written === 'encoding') return fileEncoding;
            if (written === 'shared') return fileShared;
            current = { ...current, files: new Map(current.files).set(name, { ...file, ...written.file }) };
            return refresh(written.journalWritten);
        }
        function close(name: string): ToolResult {
            const files = new Map(current.files);
            files.delete(name);
            const next = { ...current, files };
            const result = app.publish(() => frames(next));
            if (!result.ok) return rejectedPageChange(result.issue);
            current = next;
            return success;
        }
        const first = app.publish(() => frames(current));
        if (!first.ok) throw first.cause ?? new Error(first.issue.message);
    },
});
