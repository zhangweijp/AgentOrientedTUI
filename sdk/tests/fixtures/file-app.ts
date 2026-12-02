import { createApp, type ToolResult } from '@aotui/sdk';
import { defineFileViewTypes, RootType } from './file-tools.js';

const initial = new Map([
    ['a.txt', 'Initial A'],
    ['b.txt', 'Initial B'],
]);

export default createApp({
    app_name: 'file_demo',
    initialize(app) {
        let files = new Map<string, string>();
        const { WorkspaceType, FileDetailType } = defineFileViewTypes({ openFile, closeFile, editFile });
        app.defineViewTypes([RootType, WorkspaceType, FileDetailType]);
        const commit = (opened: ReadonlyMap<string, string>) => app.publish(() => [
            RootType.frame(),
            WorkspaceType.frame({ key: 'workspace', name: 'Workspace', body: 'Available demo paths: a.txt, b.txt. FileDetail Views show opened files.\n\nOpen: ' +
                ([...opened.keys()].join(', ') || 'none'), context: { hasOpenFiles: opened.size > 0 } }),
            ...Array.from(opened, ([path, text]) => FileDetailType.frame({ key: path, name: path,
                body: 'filePath: ' + path + '\n\n' + text, context: { filePath: path } })),
        ]);
        async function openFile(path: string): Promise<ToolResult> {
            const seed = initial.get(path);
            if (seed === undefined) return { success: false, error: { code: 'FILE_NOT_FOUND', message: 'Choose a.txt or b.txt.' } };
            if (files.has(path)) return { success: true, data: { message: 'Read the open FileDetail View.' } };
            const next = new Map(files).set(path, seed);
            const result = commit(next);
            if (!result.ok) return { success: false, error: { code: result.issue.code, message: result.issue.message } };
            files = next;
            return { success: true, data: { message: 'Read the opened FileDetail View.' } };
        }
        function closeFile(path: string): ToolResult {
            if (!files.delete(path)) return { success: false, error: { code: 'FILE_NOT_OPEN', message: 'This file is not open.' } };
            const result = commit(files);
            return { success: true, data: { message: result.ok ? 'File closed.' : 'File closed. View refresh failed.' } };
        }
        function editFile(path: string, next: string): ToolResult {
            if (!files.has(path)) return { success: false, error: { code: 'FILE_NOT_OPEN', message: 'This file is not open.' } };
            files.set(path, next);
            const result = commit(files);
            return { success: true, data: { message: result.ok ? 'Read the updated FileDetail View.' : 'Edit applied. View refresh failed.' } };
        }
        const first = commit(files);
        if (!first.ok) throw Object.assign(new Error(first.issue.message), first.issue);
    },
});
