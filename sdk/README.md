# @aotui/sdk

## 声明页面与工具

```ts
import { createApp, defineViewType, type ToolResult } from '@aotui/sdk';

export default createApp({
  app_name: 'notes',
  initialize(app) {
    let text = 'Draft';
    const Note = defineViewType({
      name: 'Note', id: 'note', multiplicity: 'single',
      tools: {
        edit: {
          description: 'Replace the note, then read the current page.',
          inputSchema: {
            type: 'object', properties: { text: { type: 'string' } }, required: ['text'],
          },
          execute({ input }): ToolResult {
            text = input.text;
            const result = publish();
            return result.ok ? { success: true }
              : { success: true, data: { projection: 'failed', issue: result.issue.code } };
          },
        },
      },
    });
    app.defineViewTypes([Note]);
    function publish() {
      return app.publish(() => [Note.frame({ body: text })]);
    }
    const first = publish();
    if (!first.ok) throw first.cause ?? new Error(first.issue.message);
  },
});
```

```ts
import { defineViewType } from '@aotui/sdk';

// 无 Context：直接传配置，Frame 不提供 context。
const Panel = defineViewType({
    name: 'Panel', multiplicity: 'single',
    tools: { refresh: {
        description: 'Refresh the panel.',
        execute: () => ({ success: true }),
    } },
});
Panel.frame({ body: 'Panel' });

// 有 Context：先指定类型，再传配置，每个 Frame 提供实际 context。
type FileContext = { path: string; version: string };
const File = defineViewType<FileContext>()({
    name: 'File', multiplicity: 'multiple', idPrefix: 'file',
    tools: { inspect: {
        description: 'Inspect the selected file version.',
        execute: ({ context }) => ({ success: true, data: { version: context.version } }),
    } },
});
File.frame({ key: 'slot-1', body: 'File', context: { path: 'test.txt', version: 'v1' } });
```

## 声明业务参数和 Ref 值

```ts
import { defineViewType } from '@aotui/sdk';

const PersonSchema = {
  title: 'Person',
  type: 'object', properties: { email: { type: 'string' } }, required: ['email'],
} as const;
const PeopleSchema = { type: 'array', items: PersonSchema } as const;
const Contacts = defineViewType({ name: 'Contacts', id: 'list', multiplicity: 'single' });
Contacts.frame(({ ref }) => {
  const selected = ref('selected', { email: 'reader@example.test' }, { schema: PersonSchema });
  const people = ref('people', [{ email: 'reader@example.test' }], { schema: PeopleSchema });
  return {
    body: `${selected.link('当前联系人')}\n${people.link('全部联系人')}\n${people.link('第一项', 0)}`,
  };
  // => [当前联系人](selected:Person)
  // => [全部联系人](people:Person[])
  // => [第一项](people[0]:Person)
});
```
