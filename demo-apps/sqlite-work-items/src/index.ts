import pkg from '../package.json' with { type: 'json' };
import { arrayRef, createApp, createView, defineViewType, formatRef, ref, refParam,
    type PublishedRef, type ToolResult, type ViewHandle } from '@aotui/sdk';
import Type from 'typebox';
import { Check } from 'typebox/value';
import { openSqlite, type SqliteIssue } from './sqlite.js';

const maxRevision = Number.MAX_SAFE_INTEGER;
const maxItems = 100;
const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const revision = Type.Integer({ minimum: 0, maximum: maxRevision });
const status = Type.Enum(['open', 'done']);
const selector = Type.Object({ id, revision }, { additionalProperties: false });
const row = Type.Object({ id, revision, status, title: Type.String(), body: Type.Union([Type.String(), Type.Null()]) },
    { additionalProperties: false });
const rowsSchema = Type.Array(row);
const selectors = Type.Array(selector, { maxItems });
const writeCounts = Type.Array(Type.Object({
    direct: Type.Integer({ minimum: 0, maximum: 1 }),
    total: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
}, { additionalProperties: false }), { minItems: 1, maxItems: 1 });
type Item = Type.Static<typeof row>;
type ItemSelector = Readonly<Type.Static<typeof selector>>;
type ItemStatus = Type.Static<typeof status>;

const instructions = [
    'Each page type has one instance. Supply the business parameters shown in the native tool.',
    'Choose an item by its title. Use the actual app_id and view_id from the XML in $ref.app_id.view_id.items[0] to select a list item. For an update select $ref.app_id.detail.current.',
    'After an operation, observe the current Views for work item data. Use refresh after a conflict, a partial or unknown write, or an unavailable View.',
].join('\n');

function failure(error: SqliteIssue): ToolResult { return { success: false, error }; }

function itemLine(item: Item, marker: string): string {
    return `${marker} · ${item.status} · revision ${item.revision}`;
}

function literalBlock(text: string): string {
    let fenceLength = 3;
    for (const match of text.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
    const fence = '`'.repeat(fenceLength);
    return `${fence}\n${text}\n${fence}`;
}

export default createApp({
    app_name: pkg.aotui.app_name,
    async initialize(app) {
        const { launchConfig, publish: commit, registerLifecycle, signal } = app;
        const sqlite = openSqlite(launchConfig?.databasePath, launchConfig?.sqliteExecutable, signal);
        registerLifecycle({ close: sqlite.close });
        const WorkInstructionsType = defineViewType({ name: 'WorkInstructions', id: 'root', staticText: instructions });
        const WorkListType = defineViewType({ name: 'WorkList', multiplicity: 'single', id: 'items', tools: {
            open_item: { description: 'Open a work item from the current list.',
                inputSchema: Type.Object({ item: refParam('WorkItem', selector) }, { additionalProperties: false }),
                enabled: () => state.available,
                execute: ({ input }) => openItem(input.item.id),
            },
            refresh: { description: 'Read the latest list and selected item from SQLite.',
                execute: refreshReceipt,
            },
        } });
        const WorkDetailType = defineViewType<{ id: number }>()({ name: 'WorkDetail', multiplicity: 'single', id: 'detail', tools: {
            set_status: { description: 'Set the status of the currently selected work item.',
                inputSchema: Type.Object({ item: refParam('WorkItem', selector), status }, { additionalProperties: false }),
                enabled: () => state.available,
                execute: ({ input, context }) => setStatus(context.id, input.item, input.status),
            },
        }, onClose: {
            execute: ({ context }) => closeItem(context.id),
        } });
        app.defineViewTypes([WorkInstructionsType, WorkListType, WorkDetailType]);
        type Content = { readonly body: string; readonly refs?: readonly PublishedRef[] };
        type Detail = { id: number; content: Content; view: ViewHandle<typeof WorkDetailType> };
        type WorkState = { available: boolean; list: Content; detail?: Detail | undefined };
        let state: WorkState = { available: false, list: { body: 'Loading work items.' } };
        const root = createView(WorkInstructionsType);
        const list = createView(WorkListType);
        const frames = (next: WorkState) => [
            root.frame(),
            list.frame({ name: 'Work items', ...next.list }),
            ...(next.detail ? [next.detail.view.frame({ name: 'Work item detail', ...next.detail.content,
                context: { id: next.detail.id } })] : []),
        ];

        async function openItem(id: number): Promise<ToolResult> {
            if (!state.available) return unavailableItem();
            const issue = await refresh(id, true);
            return issue ? failure(issue) : { success: true };
        }

        async function closeItem(id: number): Promise<ToolResult> {
            if (state.detail?.id !== id) return failure({
                code: 'WORK_ITEM_NOT_SELECTED', message: 'The selected work item is already closed.',
            });
            const issue = show({ ...state, detail: undefined });
            if (issue) return failure(issue);
            const refreshIssue = await refresh();
            return refreshIssue
                ? { success: true, data: { closed: true, refreshed: false, refreshIssue } }
                : { success: true };
        }

        function unavailableItem(): ToolResult {
            return failure({ code: 'WORK_ITEMS_UNAVAILABLE', message: 'Use refresh to read the current work items from SQLite.' });
        }

        async function setStatus(id: number, item: ItemSelector, nextStatus: ItemStatus): Promise<ToolResult> {
            if (!state.available) return unavailableItem();
            if (item.id !== id || id !== state.detail?.id) return failure({
                code: 'WORK_ITEM_NOT_SELECTED', message: 'Use the item Ref from the current detail View.',
            });
            if (item.revision === maxRevision) return failure({
                code: 'REVISION_EXHAUSTED', message: 'This work item has reached its revision limit.',
            });
            // The Tool contract checks the selected safe integers and the fixed status enum.
            const result = await sqlite.query('rw', `UPDATE work_items SET status = '${nextStatus}', revision = revision + 1
WHERE id = ${item.id} AND revision = ${item.revision};
SELECT changes() AS direct, total_changes() AS total;`);
            if ('issue' in result) return result.started ? unknownWrite(result.issue) : failure(result.issue);
            if (!Check(writeCounts, result.rows) || result.rows[0].total < result.rows[0].direct) {
                return unknownWrite({ code: 'SQLITE_INVALID_OUTPUT', message: 'SQLite did not confirm the selected write.' });
            }
            const [{ direct, total }] = result.rows;
            if (direct === 0) {
                if (total === 0) return failure({
                    code: 'VERSION_CONFLICT', message: 'The conditional update did not apply. Refresh and select the latest Ref.',
                });
                const issue = { code: 'SQLITE_WRITE_PARTIAL', message: 'SQLite recorded row changes while skipping the direct status update.' };
                unavailable(issue);
                return failure({ ...issue, message: `${issue.message} Use refresh to check SQLite.` });
            }
            const refreshIssue = await refresh();
            return { success: true, data: refreshIssue
                ? { written: true, refreshed: false, refreshIssue }
                : { written: true, refreshed: true } };
        }

        function show(next: WorkState): SqliteIssue | undefined {
            const result = commit(() => frames(next));
            if (!result.ok) return { code: result.issue.code, message: result.issue.message };
            state = next;
        }

        function unavailable(issue: SqliteIssue): SqliteIssue {
            if (signal.aborted) return issue;
            const body = `Work item data is unavailable (${issue.code}). ${issue.message} Use refresh to read SQLite.`;
            const detail = state.detail && { ...state.detail, content: { body: 'Detail unavailable. Use refresh to read it again.' } };
            state = { available: false, list: { body }, detail };
            const projection = show(state);
            return projection
                ? { ...issue, message: issue.message + ' The diagnostic Views could not be displayed. ' + projection.message }
                : issue;
        }

        function unknownWrite(issue: SqliteIssue): ToolResult {
            unavailable({ code: 'SQLITE_WRITE_UNCONFIRMED', message: 'The last write may have changed the database.' });
            return { success: false, error: { code: issue.code,
                message: `${issue.message} The write effect is unknown. Use refresh to check SQLite.` } };
        }

        async function refresh(selectedId = state.detail?.id, opening = false): Promise<SqliteIssue | undefined> {
            // A single SELECT supplies both Views. Unselected bodies do not enter the output.
            const result = await sqlite.query('ro', `SELECT id, title, status, revision,
CASE WHEN id = ${selectedId ?? 'NULL'} THEN body ELSE NULL END AS body FROM work_items ORDER BY id LIMIT ${maxItems + 1};`);
            if ('issue' in result) return unavailable(result.issue);
            if (signal.aborted) return { code: 'SQLITE_CANCELLED', message: 'The App is closing.' };
            if (!Check(rowsSchema, result.rows)) return unavailable({
                code: 'SQLITE_INVALID_OUTPUT', message: 'SQLite returned an invalid work item.' });
            const items = result.rows;
            if (items.length > maxItems) return unavailable({
                code: 'WORK_ITEM_LIMIT', message: `The demo supports at most ${maxItems} work items.` });
            const selected = items.find(item => item.id === selectedId);
            const missing = selectedId !== undefined && !selected;
            const missingIssue = { code: 'WORK_ITEM_MISSING', message: 'The selected item no longer exists. Choose from the refreshed list.' };
            if (opening && missing) return missingIssue;
            const listRef = arrayRef('items', items.map(({ id, revision }) => ({ id, revision })),
                { scope: 'protected', itemType: 'WorkItem', schema: selectors });
            const listContent = {
                body: items.map((item, index) => '- ' + itemLine(item, formatRef(item.title, listRef, index))).join('\n') || 'No work items.',
                refs: [listRef],
            };
            let detail: Detail | undefined;
            if (selected) {
                if (selected.body === null) return unavailable({ code: 'SQLITE_INVALID_OUTPUT', message: 'SQLite omitted the selected body.' });
                const current = ref('current', { id: selected.id, revision: selected.revision }, { scope: 'private', refType: 'WorkItem', schema: selector });
                detail = {
                    id: selected.id,
                    view: state.detail?.id === selected.id ? state.detail.view : createView(WorkDetailType),
                    content: {
                        body: `${itemLine(selected, formatRef(selected.title, current))}\n\n${literalBlock(selected.body)}`,
                        refs: [current],
                    },
                };
            }
            try {
                const next = { available: true, list: listContent, detail };
                if (!opening) state = next;
                const issue = show(next);
                return issue ?? (missing ? missingIssue : undefined);
            } catch {
                return unavailable({ code: 'WORK_ITEMS_PROJECTION_FAILED', message: 'Could not publish work item data.' });
            }
        }

        async function refreshReceipt(): Promise<ToolResult> {
            const issue = await refresh();
            return issue ? failure(issue) : { success: true };
        }

        const first = show(state);
        if (first) throw Object.assign(new Error(first.message), { code: first.code });
        await refresh();
    },
});
