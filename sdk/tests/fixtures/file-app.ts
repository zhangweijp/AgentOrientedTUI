import { createApp, createView, type ToolResult, type ViewFrame } from '@aotui/sdk';
import { defineFileViewTypes, RootType } from './file-tools.js';

const initial = new Map([
    ['a.txt', { prefix: 'file_a', text: 'Initial A' }],
    ['b.txt', { prefix: 'file_b', text: 'Initial B' }],
]);

export default createApp({
    app_name: 'file_demo',
    initialize(app) {
        type File = { text: string; frame(): ViewFrame };
        let files = new Map<string, File>();
        const { WorkspaceType, FileDetailType } = defineFileViewTypes({ openFile, closeFile, editFile });
        app.defineViewTypes([RootType, WorkspaceType, FileDetailType]);
        const root = createView(RootType);
        const workspace = createView(WorkspaceType, { idPrefix: 'workspace' });
        const commit = (opened: ReadonlyMap<string, File>) => app.publish(() => [
            root.frame(),
            workspace.frame({ name: 'Workspace', body: 'Available demo paths: a.txt, b.txt. FileDetail Views show opened files.\n\nOpen: ' +
                ([...opened.keys()].join(', ') || 'none'), context: { hasOpenFiles: opened.size > 0 } }),
            ...[...opened.values()].map(file => file.frame()),
        ]);
        async function openFile(path: string): Promise<ToolResult> {
            const seed = initial.get(path);
            if (!seed) return { success: false, error: { code: 'FILE_NOT_FOUND', message: 'Choose a.txt or b.txt.' } };
            if (files.has(path)) return { success: true, data: { message: 'Read the open FileDetail View.' } };
            const handle = createView(FileDetailType, { idPrefix: seed.prefix });
            const next = new Map(files).set(path, { text: seed.text, frame() {
                return handle.frame({ name: path, body: 'filePath: ' + path + '\n\n' + this.text, context: { filePath: path } });
            } });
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
            const file = files.get(path);
            if (!file) return { success: false, error: { code: 'FILE_NOT_OPEN', message: 'This file is not open.' } };
            file.text = next;
            const result = commit(files);
            return { success: true, data: { message: result.ok ? 'Read the updated FileDetail View.' : 'Edit applied. View refresh failed.' } };
        }
        const first = commit(files);
        if (!first.ok) throw Object.assign(new Error(first.issue.message), first.issue);
    },
});
