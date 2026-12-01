import Type from 'typebox';
import { createApp, createView, defineViewType, refParam } from '@aotui/sdk';

const File = Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: false });

export const initialText = '    first line  \r\n```\r\n<view id="literal">&lt;original&gt;</view>\r\n</application>\r\nlast line  \r\n';
export const displayName = 'A > B & "C"\nnext';

export default createApp({
    app_name: 'pipeline',
    initialize(app) {
        let text = initialText;
        const Guide = defineViewType({ name: 'Guide', id: 'guide', staticText: '\nRead the current file.\n' });
        const Note = defineViewType({ name: 'Note', id: 'note', staticText: 'Other static guidance.' });
        const Status = defineViewType({ name: 'Status', id: 'status', multiplicity: 'single', tools: {
            open: { description: 'Open the file.', execute() { file ??= createView(FileDetail, { idPrefix: 'file_a' }); return publish(); } },
            replace: { description: 'Replace the current file opening.', execute() {
                file = createView(FileDetail, { idPrefix: 'file_a' });
                return publish();
            } },
        } });
        const FileDetail = defineViewType()({ multiplicity: 'multiple', name: 'FileDetail', tools: {
            update: {
                description: 'Update the displayed text.',
                inputSchema: Type.Object({ text: Type.String() }, { additionalProperties: false }),
                execute({ input }) { text = input.text; return publish(); },
            },
            inspect: {
                description: 'Inspect a displayed File Ref.',
                inputSchema: Type.Object({ file: refParam('File', File) }, { additionalProperties: false }),
                execute: ({ input, context }) => ({ success: true, data: { matches: input.file.text === context.text } }),
            },
        }, onClose: { execute() { file = undefined; return publish(); } } });
        app.defineViewTypes([Guide, Note, Status, FileDetail]);
        const guide = createView(Guide), note = createView(Note), status = createView(Status);
        let file = createView(FileDetail, { idPrefix: 'file_a' });

        function publish() {
            const result = app.publish(() => {
                const guides = [guide.frame(), note.frame(), status.frame({ body: file ? 'Open' : 'Closed' })];
                if (!file) return guides;
                return [...guides, file.frame(({ ref }) => {
                    ref('current', { id: 'internal-file', text }, { schema: File, scope: 'protected', refType: 'File' });
                    let length = 3;
                    for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
                    const fence = '`'.repeat(length);
                    const body = '\n' + fence + 'text\n' + text + (text.endsWith('\n') ? '' : '\n') + fence + '\n';
                    return { name: displayName, body, context: { text } };
                })];
            });
            if (!result.ok) throw new Error(result.issue.message);
            return { success: true };
        }
        publish();
    },
});
