import { createApp, defineViewType, refParam, type ToolResult } from '@aotui/sdk';
type Note = Readonly<{ id: string; title: string; text: string }>;

const NoteSchema = { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'title', 'text'], additionalProperties: false } as const;
const noteRefOptions = { scope: 'private', refType: 'Note', schema: NoteSchema } as const;
const notesRefOptions = { scope: 'private', refType: 'NoteList', itemType: 'Note', schema: { type: 'array', items: NoteSchema } as const } as const;
const RootType = defineViewType({ name: 'Root', staticText:
    '# Notes Example Application Instruction\n\nOpen Notes from Workspace and select Refs from the Detail page.' });

function defineNotesViewTypes(setOpened: (open: boolean) => ToolResult,
    inspect: (notes: readonly Note[]) => ToolResult) {
    const WorkspaceType = defineViewType<{ opened: boolean }>()({ multiplicity: 'multiple', name: 'Workspace', idPrefix: 'workspace', tools: {
            open_notes: { description: 'Open the Notes page.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false } as const,
                execute() {
                    return setOpened(true);
                },
            },
            close_notes: { description: 'Close the Notes page.',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false } as const,
                enabled: ({ context }) => context.opened,
                execute() {
                    return setOpened(false);
                },
            },
    } });

    const NoteDetailType = defineViewType({ multiplicity: 'multiple', name: 'NoteDetail', idPrefix: 'detail', tools: {
            inspect_note: { description: 'Inspect a Note Ref; read the result in Note Detail.',
                inputSchema: { type: 'object', properties: { note: refParam('Note', NoteSchema) }, required: ['note'], additionalProperties: false } as const,
                execute: ({ input }) => inspect([input.note]),
            },
            inspect_notes: { description: 'Inspect one complete Note list Ref; read Note Detail.',
                inputSchema: { type: 'object', properties: { notes: refParam('NoteList', { type: 'array', items: NoteSchema, maxItems: 50 }) }, required: ['notes'], additionalProperties: false } as const,
                execute: ({ input }) => inspect(input.notes),
            },
            inspect_selection: { description: 'Inspect ordered Note Refs, optionally with a primary Note and whole list; read Note Detail.',
                inputSchema: { type: 'object', properties: {
          selected: { type: 'array', items: refParam('Note', NoteSchema), maxItems: 50 },
          primary: refParam('Note', NoteSchema),
          whole: refParam('NoteList', { type: 'array', items: NoteSchema, maxItems: 50 }),
        }, required: ['selected'], additionalProperties: false } as const,
                execute: ({ input: { selected, primary, whole } }) =>
                    inspect([...selected, ...(primary ? [primary] : []), ...(whole ?? [])]),
            },
    } });

    return { WorkspaceType, NoteDetailType };
}
const notes = [
  { id: 'internal_a', title: 'First note', text: 'First line\nSecond line' },
  { id: 'internal_b', title: 'Second note', text: 'Another note' },
];
export default createApp({
  app_name: 'notes_example',
  initialize({ defineViewTypes, publish: commit }) {
    let opened = false;
    let inspection = 'No inspection requested.';
    const { WorkspaceType, NoteDetailType } = defineNotesViewTypes(setOpened, inspect);
    defineViewTypes([RootType, WorkspaceType, NoteDetailType]);
    function frames(open: boolean) {
      return [RootType.frame(), WorkspaceType.frame({ key: 'workspace', name: 'Notes workspace',
        body: 'Notes are an in-memory example. Open the page to inspect them.', context: { opened: open },
      }), ...(open ? [NoteDetailType.frame(({ ref }) => {
        const current = ref('current', notes[0]!, noteRefOptions);
        const list = ref('notes', notes, notesRefOptions);
        return { key: 'notes', name: 'Notes', body: [
          current.link('Current note: First note'), list.link('All notes'),
          ...notes.flatMap((note, index) => [list.link(note.title, index), note.text]),
          '## Inspection', inspection,
        ].join('\n\n') };
      })] : [])];
    }
    function inspect(selected: readonly Note[]): ToolResult {
      if (!opened || selected.some(note => !notes.some(current => current.id === note.id))) return {
        success: false, error: { code: 'NOTE_NOT_AVAILABLE', message: 'Open Notes, refresh, and choose its current Ref.' },
      };
      inspection = selected.length ? selected.map(note => `${note.title}: ${note.text}`).join('\n') : 'No notes selected.';
      const result = commit(() => frames(opened));
      return { success: true, data: result.ok ? { view_id: result.viewId(NoteDetailType, 'notes')!, inspected: true }
          : { message: 'Inspection recorded. View refresh failed.' } };
    }
    function setOpened(want: boolean): ToolResult {
      if (want !== opened) {
        const result = commit(() => frames(want));
        if (want) {
          if (!result.ok) return { success: false, error: { code: result.issue.code, message: result.issue.message } };
        }
        opened = want;
        if (!result.ok) return { success: true, data: { message: 'Notes closed. View refresh failed.' } };
      }
      return { success: true, data: { message: want ? 'Read Notes.' : 'Notes closed.' } };
    }
    const first = commit(() => frames(opened));
    if (!first.ok) throw Object.assign(new Error(first.issue.message), first.issue);
  },
});
