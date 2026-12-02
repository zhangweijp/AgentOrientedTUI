import { createApp, defineViewType, refParam } from '@aotui/sdk';

const File = { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'], additionalProperties: false };

export const initialText = '    first line  \r\n```\r\n<view id="literal">&lt;original&gt;</view>\r\n</application>\r\nlast line  \r\n';
export const displayName = 'A > B & "C"\nnext';

export default createApp({
    app_name: 'pipeline',
    initialize(app) {
        let text = initialText, sequence = 1, file = '1';
        const Guide = defineViewType({ name: 'Guide', id: 'guide', staticText: '\nRead the current file.\n' });
        const Note = defineViewType({ name: 'Note', id: 'note', staticText: 'Other static guidance.' });
        const Status = defineViewType({ name: 'Status', id: 'status', multiplicity: 'single', tools: {
            open: { description: 'Open the file.', execute() { file ??= String(++sequence); return publish(); } },
            replace: { description: 'Replace the current file opening.', execute() {
                file = String(++sequence);
                return publish();
            } },
        } });
        const FileDetail = defineViewType()({ multiplicity: 'multiple', name: 'FileDetail', idPrefix: 'file_a', tools: {
            update: {
                description: 'Update the displayed text.',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
                execute({ input }) { text = input.text; return publish(); },
            },
            inspect: {
                description: 'Inspect a displayed File Ref.',
                inputSchema: { type: 'object', properties: { file: refParam('File', File) }, required: ['file'], additionalProperties: false },
                execute: ({ input, context }) => ({ success: true, data: { matches: input.file.text === context.text } }),
            },
        }, onClose: { execute() { file = undefined; return publish(); } } });
        app.defineViewTypes([Guide, Note, Status, FileDetail]);

        function publish() {
            const result = app.publish(() => {
                const guides = [Guide.frame(), Note.frame(), Status.frame({ body: file ? 'Open' : 'Closed' })];
                if (!file) return guides;
                return [...guides, FileDetail.frame(({ ref }) => {
                    ref('current', { id: 'internal-file', text }, { schema: File, scope: 'protected', refType: 'File' });
                    let length = 3;
                    for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
                    const fence = '`'.repeat(length);
                    const body = '\n' + fence + 'text\n' + text + (text.endsWith('\n') ? '' : '\n') + fence + '\n';
                    return { key: file, name: displayName, body, context: { text } };
                })];
            });
            if (!result.ok) throw new Error(result.issue.message);
            return { success: true };
        }
        publish();
    },
});
