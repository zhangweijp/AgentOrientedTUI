import Type from 'typebox';
import { createApp, createView, defineViewType, refParam } from '@aotui/sdk';

const File = Type.Object({ path: Type.String() });
const Task = Type.Object({ name: Type.String() });
const files = [{ path: 'dir/a.txt' }, { path: 'dir/b.txt' }];
const refOptions = { scope: 'protected' as const, refType: 'File', itemType: 'File', schema: Type.Array(File) };
const description = 'Choose the source.';
const target = <S extends Parameters<typeof refParam>[1]>(refType: string, schema: S) =>
  Object.assign(refParam(refType, schema), { description });

const List = defineViewType({ multiplicity: 'multiple', name: 'List' });
const defineEditor = (record: (value: string) => void, reverse: () => void) => defineViewType<{ enabled: boolean }>()({ multiplicity: 'multiple',
  name: 'Editor',
  tools: {
    select_file: {
      description, inputSchema: Type.Object({ target: target('File', File) }),
      enabled: context => context.enabled,
      execute({ input }) { record(input.target.path); return { success: true }; },
    },
    select_task: {
      description, inputSchema: Type.Object({ target: target('Task', Task) }),
      enabled: context => context.enabled,
      execute({ input }) { record(input.target.name); return { success: true }; },
    },
    select_all: {
      description, inputSchema: Type.Object({ target: target('File', Type.Array(File)) }),
      enabled: context => context.enabled,
      execute({ input }) { record(input.target.map(file => file.path).join(',')); return { success: true }; },
    },
    select_many: {
      description,
      inputSchema: Type.Object({
        target: Type.Optional(Type.Array(target('File', File), { description })),
        path: Type.String(),
        text: Type.String(),
      }),
      enabled: context => context.enabled,
      execute({ input }) {
        record(JSON.stringify([input.target?.map(file => file.path) ?? null, input.path, input.text]));
        return { success: true };
      },
    },
    reverse: {
      description: 'Reverse the file list.',
      enabled: context => context.enabled,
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
      defineViewTypes([List, Editor]);
      const list = (() => { const handle = createView(List, { idPrefix: 'files' }); return { handle, frame: () => handle.frame(({ ref }) => {
          const items = ref(refId, entries, refOptions);
          const first = items.link('label', 0), second = items.link('other file', 1);
          const rows = ['Open file', 'Open file', '**Status:** ready', 'password', 'Nested file', 'State *ready* now',
            '*password*', '[Open](#editor) editor', 'Move ``  say ` hi  `` to ' + items.link('inline ref', 0)];
          return { body: [
            '- test.txt — View editor', '- FileDetail: edit, close', '- **Status:** ready', '- password',
            '- Open ' + first + ' & ``  say ` hi  ``', '    1. password', '    2. *Choose* ' + second,
            '- ' + items.link('all files'), ...rows.map(row => '- ' + row),
            '- Inline boundaries', ...rows.map((row, i) => '    ' + (i + 1) + '. ' + row),
          ].join('\n') + '\n' };
        }) }; })();
      const tasks = (() => { const handle = createView(List, { idPrefix: 'tasks' }); return { handle, frame: () => handle.frame(({ ref }) => {
          const item = ref('items', { name: 'review task' }, { scope: 'protected', refType: 'Task', schema: Task });
          return { body: item.link('review task') };
        }) }; })();
      const editor = (() => { const handle = createView(Editor, { idPrefix: 'editor' }); return { handle, frame: () => handle.frame({ body: JSON.stringify(actions), context: { enabled: true } }) }; })();
      const readOnly = (() => { const handle = createView(Editor, { idPrefix: 'read_only' }); return { handle, frame: () => handle.frame({ body: 'Read only', context: { enabled: false } }) }; })();
      function publish() {
        const result = commit(() => ([list, tasks, editor, readOnly]).map(page => page.frame()));
        if (!result.ok) throw Object.assign(new Error(result.issue.message), result.issue);
      }
      publish();
    },
  });
}

export const broken = refPromptApp('items.0');
export default refPromptApp();
