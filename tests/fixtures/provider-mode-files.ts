import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp, defineViewType, type ToolResult } from '@aotui/sdk';
import { fileIO, type FileText } from './file-io.mjs';
import { fileChanged, fileEncoding, fileReadOnly, fileShared, fileUnavailable, textInput, textSchema } from './files.js';

type FileContext = { name: string; writable: boolean; version: string };

export default createApp({
    app_name: 'delivered_files',
    initialize(app) {
        const { launchConfig, signal } = app;
        if (typeof launchConfig?.folder !== 'string') throw new Error('A fixture folder is required');
        const io = fileIO(launchConfig.folder);
        const signalPath = join(launchConfig.folder, 'background-b');
        const success = { success: true } as const;

        const Directory = defineViewType({
            name: 'directory', multiplicity: 'single', tools: {
                open_file: {
                    description: 'Open a file by its name in the directory.',
                    inputSchema: { type: 'object', properties: { name: textSchema }, required: ['name'] },
                    execute: ({ input }) => open(input.name),
                },
                reload_a: { description: 'Read A.txt again.', execute: () => open('A.txt', true) },
                disable_a: { description: 'Make A.txt read-only.', execute: () => {
                    aWritable = false;
                    return publishChange();
                } },
            },
        });
        const File = defineViewType<FileContext>()({
            name: 'file', multiplicity: 'multiple', idPrefix: 'doc',
            onClose: { execute: ({ context }) => close(context.name) },
            tools: {
                edit: { description: 'Write exact text to the selected file.', inputSchema: textInput,
                    enabled: ({ context }) => context.writable, execute: ({ context, input }) => write(context, input.text) },
                inspect_text: { description: 'Report the selected text value.', inputSchema: textInput,
                    execute: ({ input }) => ({ success: true, data: { text: input.text } }) },
            },
        });
        app.defineViewTypes([Directory, File]);
        type OpenFile = FileText & { opening: string };
        let nextOpening = 1;
        let files = new Map<string, OpenFile>();
        let aWritable = true;

        function publish(pages = files) {
            return app.publish(() => [
                Directory.frame({ body: 'Files A.txt and B.txt.' }),
                ...Array.from(pages, ([name, { text, version, opening }]) => File.frame(({ ref }) => {
                    const writable = name !== 'A.txt' || aWritable;
                    const content = ref('content', text, { scope: writable ? 'public' : 'private', schema: textSchema });
                    return { key: opening, name, body: name + '\n' + text + '\n' + content.link('Content'),
                        context: { name, version, writable } };
                })),
            ]);
        }
        function publishChange(journalWritten = true): ToolResult {
            const result = publish();
            return result.ok && journalWritten ? success : { success: true, data: {
                ...(!result.ok ? { projection: result.issue.code } : {}),
                ...(!journalWritten ? { journal: 'failed' } : {}),
            } };
        }
        function updatePages(pages: Map<string, OpenFile>): ToolResult {
            const result = publish(pages);
            if (!result.ok) return { success: false, error: { code: result.issue.code, message: result.issue.message } };
            files = pages;
            return success;
        }
        function open(name: string, replace = false): ToolResult {
            const content = io.read(name);
            if (!content) return fileUnavailable;
            if (!replace && files.has(name)) return success;
            const result = updatePages(new Map(files).set(name, { ...content, opening: String(nextOpening) }));
            if (result.success) nextOpening++;
            return result;
        }
        function close(name: string): ToolResult {
            const pages = new Map(files);
            pages.delete(name);
            return updatePages(pages);
        }
        function write({ name, version }: FileContext, text: string): ToolResult {
            const live = files.get(name);
            if (!live) return fileUnavailable;
            if (name === 'A.txt' && !aWritable) return fileReadOnly;
            if (live.version !== version) return fileChanged;
            const saved = io.write(name, version, text);
            if (saved === undefined) return fileUnavailable;
            if (saved === 'changed') return fileChanged;
            if (saved === 'encoding') return fileEncoding;
            if (saved === 'shared') return fileShared;
            files.set(name, { ...live, ...saved.file });
            return publishChange(saved.journalWritten);
        }

        const first = publish();
        if (!first.ok) throw first.cause ?? new Error(first.issue.message);
        let lastSignal: string | undefined;
        let poll: ReturnType<typeof setInterval> | undefined;
        app.registerLifecycle({ close: () => clearInterval(poll) });
        poll = setInterval(() => {
            if (signal.aborted || !existsSync(signalPath)) return;
            const token = readFileSync(signalPath, 'utf8');
            if (token === lastSignal) return;
            lastSignal = token;
            open('B.txt', true);
        }, 15);
    },
});
