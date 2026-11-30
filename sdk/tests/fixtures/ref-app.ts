import Type from 'typebox';
import { arrayRef, createApp, createView, defineViewType, formatRef, ref, refParam, type ToolResult, type ViewHandle, type ViewFrame } from '@aotui/sdk';
type FixturePage = { handle: ViewHandle; frame(): ViewFrame };

const NoteSchema = Type.Object({ id: Type.String(), title: Type.String(), text: Type.String() },
  { additionalProperties: false });
const noteRefOptions = { scope: 'private', refType: 'Note', schema: NoteSchema } as const;
const notesRefOptions = { scope: 'private', refType: 'NoteList', itemType: 'Note', schema: Type.Array(NoteSchema) } as const;
const RootType = defineViewType({ name: 'Root', staticText:
    '# Notes Example Application Instruction\n\nOpen Notes from Workspace and select Refs from the Detail page.' });

function defineNotesViewTypes(setOpened: (open: boolean) => ToolResult,
    inspect: (notes: readonly Readonly<Type.Static<typeof NoteSchema>>[]) => ToolResult) {
    const WorkspaceType = defineViewType<{ opened: boolean }>()({ multiplicity: 'multiple', name: 'Workspace', tools: {
            open_notes: { description: 'Open the Notes page.',
                inputSchema: Type.Object({}, { additionalProperties: false }),
                execute() {
                    return setOpened(true);
                },
            },
            close_notes: { description: 'Close the Notes page.',
                inputSchema: Type.Object({}, { additionalProperties: false }),
                enabled: ({ opened }) => opened,
                execute() {
                    return setOpened(false);
                },
            },
    } });

    const NoteDetailType = defineViewType({ multiplicity: 'multiple', name: 'NoteDetail', tools: {
            inspect_note: { description: 'Inspect a Note Ref; read the result in Note Detail.',
                inputSchema: Type.Object({ note: refParam('Note', NoteSchema) }, { additionalProperties: false }),
                execute: ({ input }) => inspect([input.note]),
            },
            inspect_notes: { description: 'Inspect one complete Note list Ref; read Note Detail.',
                inputSchema: Type.Object({ notes: refParam('NoteList', Type.Array(NoteSchema, { maxItems: 50 })) },
          { additionalProperties: false }),
                execute: ({ input }) => inspect(input.notes),
            },
            inspect_selection: { description: 'Inspect ordered Note Refs, optionally with a primary Note and whole list; read Note Detail.',
                inputSchema: Type.Object({
          selected: Type.Array(refParam('Note', NoteSchema), { maxItems: 50 }),
          primary: Type.Optional(refParam('Note', NoteSchema)),
          whole: Type.Optional(refParam('NoteList', Type.Array(NoteSchema, { maxItems: 50 }))),
        }, { additionalProperties: false }),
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
  initialize({ defineViewTypes, publish: commit, readViewId }) {
    let detail: FixturePage | undefined;
    let inspection = 'No inspection requested.';
    let opening = false;
    const { WorkspaceType, NoteDetailType } = defineNotesViewTypes(setOpened, inspect);
    defineViewTypes([RootType, WorkspaceType, NoteDetailType]);
    const root = createView(RootType);
    const workspace = (() => { const handle = createView(WorkspaceType, { idPrefix: 'workspace' }); const displayName = 'Notes workspace'; return { handle, frame: () => handle.frame({ name: displayName, body: 'Notes are an in-memory example. Open the page to inspect them.', context: { opened: opening || !!detail } }) }; })();
    function inspect(selected: readonly Readonly<Type.Static<typeof NoteSchema>>[]): ToolResult {
      const receiving = detail;
      if (!receiving || selected.some(note => !notes.some(current => current.id === note.id))) return {
        success: false, error: { code: 'NOTE_NOT_AVAILABLE', message: 'Open Notes, refresh, and choose its current Ref.' },
      };
      inspection = selected.length ? selected.map(note => `${note.title}: ${note.text}`).join('\n') : 'No notes selected.';
      const result = commit(() => [root.frame(), workspace.frame(), receiving.frame()]);
      return { success: true, data: result.ok ? { view_id: readViewId(receiving.handle)!, inspected: true }
          : { message: 'Inspection recorded. View refresh failed.' } };
    }
    function setOpened(want: boolean): ToolResult {
      if (want && !detail) {
        const proposed = (() => { const handle = createView(NoteDetailType, { idPrefix: 'detail' }); const displayName = 'Notes'; return { handle, frame: () => {
            const current = ref('current', notes[0]!, noteRefOptions);
            const list = arrayRef('notes', notes, notesRefOptions);
            return handle.frame({ name: displayName, refs: [current, list], body: [
                formatRef('Current note: First note', current), formatRef('All notes', list),
                ...notes.flatMap((note, index) => [formatRef(note.title, list, index), note.text]),
                '## Inspection', inspection,
              ].join('\n\n') });
          } }; })();
        opening = true;
        try {
          const result = commit(() => [root.frame(), workspace.frame(), proposed.frame()]);
          if (!result.ok) return { success: false, error: { code: result.issue.code, message: result.issue.message } };
          detail = proposed;
        } finally { opening = false; }
      } else if (!want && detail) {
        detail = undefined;
        const result = commit(() => [root.frame(), workspace.frame()]);
        if (!result.ok) return { success: true, data: { message: 'Notes closed. View refresh failed.' } };
      }
      return { success: true, data: { message: want ? 'Read Notes.' : 'Notes closed.' } };
    }
    const first = commit(() => [root.frame(), workspace.frame()]);
    if (!first.ok) throw Object.assign(new Error(first.issue.message), first.issue);
  },
});
