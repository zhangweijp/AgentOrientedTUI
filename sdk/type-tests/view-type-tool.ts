import { createApp, defineViewType, refParam, type ArgsOf, type JsonValue,
    type StandardJSONSchemaV1, type ViewType } from '@aotui/sdk';
// @ts-expect-error Per-page author bindings have left the root entry.
import type { ViewBindings } from '@aotui/sdk';
// @ts-expect-error Per-page author bindings have left the SDK.
import type { ToolBinding } from '@aotui/sdk';

type DetailContext = { record: { id: string } };
const Detail = defineViewType<DetailContext>()({ multiplicity: 'multiple', name:'Detail', idPrefix: 'one', tools:{
    use: { description:'Use a ref',
        inputSchema:{ type: 'object', properties: { selected:refParam('Item',{ type: 'object', properties: { id:{ type: 'string' } }, required: ['id'] }),
            many:{ type: 'array', items: refParam('Item',{ type: 'object', properties: { name:{ type: 'string' } }, required: ['name'] }) } }, required: ['selected'] } as const,
        execute({ input: { selected, many }, context }) {
            const id: string = selected.id;
            const name: string | undefined = many?.[0]?.name;
            // @ts-expect-error Observed values are deeply readonly
            selected.id = 'new';
            // @ts-expect-error Resolved optional Ref arrays are readonly
            many?.push({name:'another'});
            return {success:true,data:{id,name:name ?? '', record: context.record.id}};
        },
    },
} });
const Empty = defineViewType({ multiplicity: 'multiple', name:'Empty' });
const detailContext: DetailContext = { record: { id: 'current' } };
const detail = Detail;
const empty = Empty;
const views: readonly ViewType[] = [detail,empty];
export const plain = createApp({app_name:'plain', initialize(context) {
    context.defineViewTypes([Detail, Empty]);
    const ready = context.publish(() => [detail.frame({key:'detail',body:'Rows',context:detailContext}), empty.frame({key:'empty',body:'Hello'})]);
    void ready;
    // @ts-expect-error The old author entry was removed.
    context.publish({views});
    // @ts-expect-error The same commit operation is used for openings.
    context.publish(() => [], {opening:true});
    // @ts-expect-error No App-wide binding map
    context.publish(() => ({views,bindings:{}}));
}});
const oldDeclaration = { name: 'Invalid', multiplicity: 'single' as const, tools: { change: { description: 'Modify state' } } };
// @ts-expect-error A direct Tool must have its executable declaration.
defineViewType(oldDeclaration);

type EditorContext = { readonly writable: boolean; file: string };
const Editor = defineViewType<EditorContext>()({ multiplicity: 'multiple', name: 'Editor', idPrefix: 'editor',
    tools: {
        replace: {
            description: 'Replace selected text',
            inputSchema: { type: 'object', properties: {
                target: refParam('Item', { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }),
                text: { type: 'string' },
                mode: { type: 'string', const: 'safe' },
                segments: { type: 'array', items: { type: 'string' } },
                tags: { type: 'array', items: refParam('Tag', { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }) },
            }, required: ['target', 'text', 'segments'] } as const,
            enabled: ({ context }) => context.writable,
            execute({ input, context }) {
                const tag: string | undefined = input.tags?.[0]?.name;
                const mode: 'safe' | undefined = input.mode;
                const segment: string = input.segments[0]!;
                // @ts-expect-error Business arrays are deeply readonly
                input.segments.push('extra');
                // @ts-expect-error Ref payloads stay deeply readonly
                input.target.id = 'other';
                // @ts-expect-error Receiver selection stays outside the business input
                input.view_id;
                void [tag, mode, segment];
                return { success: true, data: { file: context.file, id: input.target.id, text: input.text.toUpperCase() } };
            },
        },
        clear: {
            description: 'Clear selected text',
            inputSchema: { type: 'object', properties: { since: { type: 'number' } }, required: ['since'] } as const,
            execute({ input: { since }, context }) {
                since.toFixed();
                // @ts-expect-error Each tool infers its own business schema
                since.toUpperCase();
                // @ts-expect-error The page context is not widened
                context.workspace;
                return { success: true };
            },
        },
        reset: {
            description: 'Reset the editor',
            execute({ input, context }) {
                // @ts-expect-error Omitted Schema means zero business properties
                input.since;
                // @ts-expect-error A receiver field is never an author input
                input.view_id;
                void context.writable;
                return { success: true };
            },
        },
    },
});
const editorContext: EditorContext = { writable: true, file: 'notes.txt' };

const heterogeneousViews: readonly ViewType[] = [Editor, detail, empty];
const editorTool: keyof typeof Editor.tools = 'replace';
const args: ArgsOf<typeof Editor.tools.replace> = { target: { id: 'a' }, text: 'next', segments: [] };
const resetArgs: ArgsOf<typeof Editor.tools.reset> = {};
// @ts-expect-error The descriptor also retains the empty input contract
resetArgs.extra;
void [heterogeneousViews, editorTool, args, resetArgs];
// @ts-expect-error This Tool-owning View requires its typed context.
Editor.frame({ key: 'editor', body: 'Content' });
type EditorRender = Parameters<typeof Editor.frame>[0];
const invalidRender: EditorRender = {
    key: 'editor',
    body: 'Content',
    context: editorContext,
    // @ts-expect-error The public render result has no per-page author bindings property
    bindings: {},
};
void invalidRender;
// @ts-expect-error Contextual declarations require each execute implementation
defineViewType<EditorContext>()({ multiplicity: 'multiple', name: 'Invalid', tools: { clear: { description: 'Clear', inputSchema: { type: 'object', properties: {} } as const } } });
const actualExecute = Editor.tools.replace.execute;
void actualExecute;

// @ts-expect-error Context handlers take one named invocation object
defineViewType<EditorContext>()({ multiplicity: 'multiple', name: 'OldPrototype', tools: { clear: { description: 'Clear', execute(_input: object, _context: EditorContext) { return { success: true }; } } } });
// Business fields may be named view_id, args, or refSlots because routing stays outside args.
const BusinessNames = defineViewType<EditorContext>()({
    multiplicity: 'multiple', name: 'BusinessNames', tools: {
        send: {
            description: 'Send',
            inputSchema: {
                type: 'object',
                properties: { view_id: { type: 'string' }, args: { type: 'array', items: { type: 'string' } } },
                required: ['view_id', 'args'],
            } as const,
            execute({ input }) {
                const remoteId: string = input.view_id;
                const first: string | undefined = input.args[0];
                void [remoteId, first];
                return { success: true };
            },
        },
    },
});
void BusinessNames;

declare const standardObject: StandardJSONSchemaV1<{
    must: string;
    optional?: string;
    pair: [string, number];
}, { must: number; optional: string; pair: [number, number] }>;
declare const standardValue: StandardJSONSchemaV1<{ path: string }, { path: number }>;
const standardUntyped = { '~standard': { version: 1, vendor: 'tests', jsonSchema: {
    input: () => ({ type: 'object', properties: {} }), output: () => ({ type: 'object', properties: {} }),
} } } as const;

const Inputs = defineViewType({
    name: 'Inputs', multiplicity: 'single', tools: {
        standard: {
            description: 'Use a Standard JSON Schema', inputSchema: standardObject,
            execute({ input }) {
                const must: string = input.must;
                const optional: string | undefined = input.optional;
                const pair: readonly [string, number] = input.pair;
                // @ts-expect-error The handler sees the schema input, not the converted output.
                const converted: number = input.must;
                // @ts-expect-error Tuple elements are read-only.
                input.pair[0] = 'new';
                void [must, optional, pair, converted];
                return { success: true };
            },
        },
        json: {
            description: 'Compose business JSON and a nominal Ref',
            inputSchema: {
                type: 'object', properties: {
                    pattern: { type: 'string' }, $schema: { type: 'boolean' },
                    optional: { default: 'initial', type: 'string' }, item: refParam('File', standardValue),
                    tuple: { type: 'array', prefixItems: [{ type: 'number' }, { const: 'fixed' }], items: false, minItems: 2 },
                },
                required: ['pattern', '$schema', 'item', 'tuple'],
            },
            execute({ input }) {
                const actual: string = input.item.path;
                const available: string | undefined = input.optional;
                const tuple: readonly [number, 'fixed'] = input.tuple;
                // @ts-expect-error Ref values are read-only.
                input.item.path = 'new';
                // @ts-expect-error Undeclared business parameters are not in the input type.
                input.unlisted;
                void [actual, available, tuple];
                return { success: true };
            },
        },
        untyped: {
            description: 'Use a Standard exporter with no type witness', inputSchema: standardUntyped,
            execute({ input }) {
                const business: JsonValue = input;
                // @ts-expect-error Missing public Standard types do not invent a handler property.
                input.unknownField;
                return { success: true, data: { business } };
            },
        },
        open: {
            description: 'Keep additional JSON values',
            inputSchema: {
                type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: true,
            },
            execute({ input }) {
                const key: string = input.key;
                const captured: JsonValue = input;
                return { success: true, data: { key, captured } };
            },
        },
    },
});

const business: ArgsOf<typeof Inputs.tools.json> = { pattern: '.*', $schema: true, item: { path: 'notes.txt' }, tuple: [2, 'fixed'] };
// @ts-expect-error The prefixed tuple positions and required keys are inferred from the declaration.
const wrongBusiness: ArgsOf<typeof Inputs.tools.json> = { pattern: '.*', item: { path: 'notes.txt' }, tuple: ['2', 'fixed'] };
// @ts-expect-error The Standard input preserves a required key.
const missingRequired: ArgsOf<typeof Inputs.tools.standard> = { pair: ['a', 1] };
const openBusiness: ArgsOf<typeof Inputs.tools.open> = { key: 'open', other: [1, false] };
void [business, wrongBusiness, missingRequired, openBusiness];

const Unions = defineViewType({
    name: 'Unions', multiplicity: 'single', tools: {
        literal: {
            description: 'Read a literal union',
            inputSchema: { type: 'object', properties: { name: { anyOf: [{ type: 'string', const: 'A.txt' }, { type: 'string', const: 'B.txt' }] } }, required: ['name'] } as const,
            execute({ input }) {
                const name: 'A.txt' | 'B.txt' = input.name;
                return { success: true, data: { name } };
            },
        },
        json: {
            description: 'Intersect alternatives with declared rules',
            inputSchema: {
                type: 'object', properties: {
                    typed: { type: 'string', anyOf: [{ const: 'label' }, { type: 'number' }] },
                    fixed: { const: 'same', anyOf: [{ enum: ['same', 'different'] }, { type: 'null' }] },
                    listed: { enum: ['open', 'closed'], anyOf: [{ const: 'open' }, { type: 'boolean' }] },
                },
                required: ['typed', 'fixed', 'listed'],
            },
            execute({ input }) {
                const typed: 'label' = input.typed;
                const fixed: 'same' = input.fixed;
                const listed: 'open' = input.listed;
                return { success: true, data: { typed, fixed, listed } };
            },
        },
    },
});
void Unions;

const choice = { anyOf: [{ const: 'fast' }, { const: 'accurate' }] } as const;
Unions.frame(({ ref }) => {
    const current = ref('current_choice', 'fast', { scope: 'public', schema: choice });
    // @ts-expect-error A pure anyOf publication must match a declared branch.
    ref('current_choice', 'turbo', { scope: 'public', schema: choice });
    return { body: current.link('Current') };
});
