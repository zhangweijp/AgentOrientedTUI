import { createApp, defineViewType, refParam } from '@aotui/sdk';

const File = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } as const;
const Task = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } as const;
const files = [{ path: 'dir/a.txt' }, { path: 'dir/b.txt' }];
const refOptions = { scope: 'protected' as const, refType: 'File', itemType: 'File', schema: { type: 'array', items: File } as const };
const description = 'Choose the source.';
const target = <const S extends Parameters<typeof refParam>[1]>(refType: string, schema: S) =>
  ({ ...refParam(refType, schema), description });

const Files = defineViewType({ multiplicity: 'multiple', name: 'Files', idPrefix: 'files' });
const Tasks = defineViewType({ multiplicity: 'multiple', name: 'Tasks', idPrefix: 'tasks' });
const defineEditor = (record: (value: string) => void, reverse: () => void) => defineViewType<{ enabled: boolean }>()({ multiplicity: 'multiple',
  name: 'Editor', idPrefix: 'editor',
  tools: {
    select_file: {
      description, inputSchema: { type: 'object', properties: { target: target('File', File) }, required: ['target'] } as const,
      enabled: ({ context }) => context.enabled,
      execute({ input }) { record(input.target.path); return { success: true }; },
    },
    select_task: {
      description, inputSchema: { type: 'object', properties: { target: target('Task', Task) }, required: ['target'] } as const,
      enabled: ({ context }) => context.enabled,
      execute({ input }) { record(input.target.name); return { success: true }; },
    },
    select_all: {
      description, inputSchema: { type: 'object', properties: { target: target('File', { type: 'array', items: File }) }, required: ['target'] } as const,
      enabled: ({ context }) => context.enabled,
      execute({ input }) { record(input.target.map(file => file.path).join(',')); return { success: true }; },
    },
    select_many: {
      description,
      inputSchema: { type: 'object', properties: {
        target: { type: 'array', items: target('File', File), description },
        path: { type: 'string' },
        text: { type: 'string' },
      }, required: ['path', 'text'] } as const,
      enabled: ({ context }) => context.enabled,
      execute({ input }) {
        record(JSON.stringify([input.target?.map(file => file.path) ?? null, input.path, input.text]));
        return { success: true };
      },
    },
    reverse: {
      description: 'Reverse the file list.',
      enabled: ({ context }) => context.enabled,
      execute() { reverse(); return { success: true }; },
    },
  },
});

export function refPromptApp(refId = 'items') {
  return createApp({
    app_name: 'refs',
    initialize({ defineViewTypes, publish: commit }) {
      let entries = files;
      let actions: string[] = [];
      const Editor = defineEditor(value => { actions = [...actions, value]; publish(); },
        () => { entries = [...entries].reverse(); publish(); });
      defineViewTypes([Files, Tasks, Editor]);
      const list = () => Files.frame(({ ref }) => {
          const items = ref(refId, entries, refOptions);
          const first = items.link('label', 0), second = items.link('other file', 1);
          const rows = ['Open file', 'Open file', '**Status:** ready', 'password', 'Nested file', 'State *ready* now',
            '*password*', '[Open](#editor) editor', 'Move ``  say ` hi  `` to ' + items.link('inline ref', 0)];
          return { key: 'files', body: [
            '- test.txt — View editor', '- FileDetail: edit, close', '- **Status:** ready', '- password',
            '- Open ' + first + ' & ``  say ` hi  ``', '    1. password', '    2. *Choose* ' + second,
            '- ' + items.link('all files'), ...rows.map(row => '- ' + row),
            '- Inline boundaries', ...rows.map((row, i) => '    ' + (i + 1) + '. ' + row),
          ].join('\n') + '\n' };
        });
      const tasks = () => Tasks.frame(({ ref }) => {
          const item = ref('items', { name: 'review task' }, { scope: 'protected', refType: 'Task', schema: Task });
          return { key: 'tasks', body: item.link('review task') };
        });
      function publish() {
        const result = commit(() => [list(), tasks(),
          Editor.frame({ key: 'editor', body: JSON.stringify(actions), context: { enabled: true } }),
          Editor.frame({ key: 'read_only', body: 'Read only', context: { enabled: false } }),
        ]);
        if (!result.ok) throw Object.assign(new Error(result.issue.message), result.issue);
      }
      publish();
    },
  });
}

export const broken = refPromptApp('items.0');
export default refPromptApp();
