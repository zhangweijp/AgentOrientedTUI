import { createApp, defineViewType, refParam } from '@aotui/sdk';

const string = { type: 'string' };
const FileSchema = { type: 'object', properties: { filePath: string, text: string },
  required: ['filePath', 'text'], additionalProperties: false };
const Guide = defineViewType({ name: 'Root', staticText:
  '# File Application Instruction\n\nSelect the receiving View by view_id. Use the published File Ref address.' });
const fileDetail = edit => defineViewType()({ multiplicity: 'multiple', name: 'Detail', idPrefix: 'detail', tools: {
  ordinary: {
    description: 'Apply text to the selected file. Read the updated Detail.',
    inputSchema: { type: 'object', properties: { text: string }, required: ['text'] },
    async execute({ input }) {
      edit(input.text);
      return { success: true, data: { message: 'Change completed.' } };
    },
  },
  ref: {
    description: 'Inspect the displayed File Ref.',
    inputSchema: { type: 'object', properties: { file: refParam('File', FileSchema) }, required: ['file'] },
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
    function publish() {
      const result = commit(() => [Guide.frame(), FileDetail.frame(({ ref }) => {
        const file = ref('file', { filePath, text }, { scope: 'protected', refType: 'File', schema: FileSchema });
        return {
          key: filePath, body: ['Open file: ' + filePath, file.link('Current file value'), text, 'Completed actions: ' + count].join('\n\n'),
          context: { filePath },
        };
      })]);
      if (!result.ok) throw Object.assign(new Error(result.issue.message), result.issue);
    }
    publish();
  },
});
