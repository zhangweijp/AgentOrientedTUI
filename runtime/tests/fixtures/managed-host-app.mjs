import Type from 'typebox';
import { createApp, createView, defineViewType, refParam } from '@aotui/sdk';

const FileSchema = Type.Object({ filePath: Type.String(), text: Type.String() }, { additionalProperties: false });
const Guide = defineViewType({ name: 'Root', staticText:
  '# File Application Instruction\n\nSelect the receiving View by view_id. Use the published File Ref address.' });
const fileDetail = edit => defineViewType()({ multiplicity: 'multiple', name: 'Detail', tools: {
  ordinary: {
    description: 'Apply text to the selected file. Read the updated Detail.',
    inputSchema: Type.Object({ text: Type.String() }, { additionalProperties: false }),
    async execute({ input }) {
      edit(input.text);
      return { success: true, data: { message: 'Change completed.' } };
    },
  },
  ref: {
    description: 'Inspect the displayed File Ref.',
    inputSchema: Type.Object({ file: refParam('File', FileSchema) }, { additionalProperties: false }),
    async execute({ input, context }) {
      if (input.file.filePath !== context.filePath) return { success: false,
        error: { code: 'REF_WRONG_FILE', message: 'Select the displayed file.' } };
      return { success: true, data: { currentValueAvailable: true } };
    },
  },
} });
export default createApp({ app_name: 'interaction_example',
  initialize({ defineViewTypes, publish: commit }) {
    let count = 0, text = 'original';
    const filePath = '/open/note.txt';
    const FileDetail = fileDetail(value => { text = value; count++; publish(); });
    defineViewTypes([Guide, FileDetail]);
    const root = createView(Guide);
    const detail = createView(FileDetail, { idPrefix: 'detail' });
    function publish() {
      const result = commit(() => [root.frame(), detail.frame(({ ref }) => {
        const file = ref('file', { filePath, text }, { scope: 'protected', refType: 'File', schema: FileSchema });
        return {
          body: ['Open file: ' + filePath, file.link('Current file value'), text, 'Completed actions: ' + count].join('\n\n'),
          context: { filePath },
        };
      })]);
      if (!result.ok) throw Object.assign(new Error(result.issue.message), result.issue);
    }
    publish();
  },
});
