import { createApp, defineViewType, refParam, type ViewFrame, type ViewType, type StandardJSONSchemaV1 } from '@aotui/sdk';
const Guide = defineViewType({ name: 'Guide', staticText: '# Guide' });
declare const standard: StandardJSONSchemaV1<{ suffix: string }>;

type Context = { file: { text: string }; tags: string[] };
const Detail = defineViewType<Context>()({
    name: 'Detail', multiplicity: 'multiple', idPrefix: 'fd',
    tools: {
        read: {
            description: 'Read the item',
            inputSchema: { type: 'object', properties: { suffix: { type: 'string' }, selection: refParam('Item', { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }) }, required: ['suffix', 'selection'] } as const,
            enabled({ context }) {
                // @ts-expect-error Enabled only receives frozen Context.
                context.tags.push('changed');
                // @ts-expect-error Nested Context is readonly.
                context.file.text = 'changed';
                return context.file.text.length > 0;
            },
            execute({ input, context }) {
                const id: string = input.selection.id;
                const suffix: string = input.suffix;
                // @ts-expect-error Resolved input is readonly.
                input.selection.id = 'changed';
                // @ts-expect-error Nested Context is readonly.
                context.file.text = 'changed';
                // @ts-expect-error Context arrays are readonly.
                context.tags.push('changed');
                return { success: true, data: { value: context.file.text + suffix + id } };
            },
        },
        standard: {
            description: 'Read through Standard Schema',
            inputSchema: standard,
            execute({ input, context }) {
                const suffix: string = input.suffix;
                // @ts-expect-error No arbitrary field on typed input.
                input.other;
                return { success: true, data: { value: context.file.text + suffix } };
            },
        },
    },
    onClose: {
        enabled({ context }) {
            // @ts-expect-error Close predicate sees the same readonly Context.
            context.file.text = 'changed';
            return context.file.text.length > 0;
        },
        execute({ context }) {
            // @ts-expect-error Close receives the same readonly Context.
            context.tags.push('changed');
            // @ts-expect-error Close receives the same readonly Context.
            context.file.text = 'changed';
            return { success: true, data: { text: context.file.text } };
        },
    },
});
const CloseOnly = defineViewType<{ target: string }>()({
    name: 'CloseOnly', multiplicity: 'single',
    onClose: { execute({ context }) { return { success: true, data: { target: context.target } }; } },
});
const EmptyContext = defineViewType<Record<string, never>>()({
    name: 'EmptyContext', multiplicity: 'single',
    onClose: { execute() { return { success: true }; } },
});
const Panel = defineViewType({
    name: 'Panel', multiplicity: 'single',
    tools: {
        read: { description: 'Read panel', execute(call) {
            // @ts-expect-error A direct tool's call only has input.
            call.context;
            return { success: true };
        } },
    },
    onClose: { enabled: () => true, execute: () => ({ success: true }) },
});
const guide = Guide;
const detail = Detail;
const close = CloseOnly;
const panel = Panel;
const empty = EmptyContext;
const original = { file: { text: 'A' }, tags: ['first'] } as const;
const frames: ViewFrame[] = [
    guide.frame(),
    detail.frame({ key: 'slot', body: 'File', context: original }),
    close.frame({ body: 'Close', context: { target: 'notes.txt' } }),
    panel.frame({ body: 'Panel' }),
    detail.frame(({ ref }) => ({
        key: 'slot',
        body: ref('file', original.file.text, { scope: 'public', schema: { type: 'string' } }).link('File'),
        name: 'File detail',
        context: original,
    })),
    panel.frame(() => ({ body: 'Panel' })),
    empty.frame({ body: 'Empty', context: {} }),
    empty.frame(() => ({ body: 'Empty', context: {} })),
];
const definition: ViewType = detail;
void definition;

// @ts-expect-error Frame options cannot include a render closure.
Panel.frame({ body: 'Panel', render: () => ({ body: 'wrong' }) });
// @ts-expect-error A static frame only indicates opening.
guide.frame({ body: 'wrong' });
// @ts-expect-error Static pages have no frame callback.
guide.frame(() => ({ body: 'wrong' }));
// @ts-expect-error Direct frames do not carry a context.
panel.frame({ body: 'Panel', context: {} });
// @ts-expect-error Direct frame callbacks also omit context.
panel.frame(() => ({ body: 'Panel', context: {} }));
// @ts-expect-error A context field with undefined is still a field.
panel.frame(() => ({ body: 'Panel', context: undefined }));
// @ts-expect-error Typed frames require context.
detail.frame({ key: 'slot', body: 'File' });
// @ts-expect-error Typed frame callbacks require context.
detail.frame(() => ({ key: 'slot', body: 'File' }));
// @ts-expect-error An empty typed Context is still required.
empty.frame(() => ({ body: 'Empty' }));
// @ts-expect-error Typed contexts have their declared shape.
detail.frame({ key: 'slot', body: 'File', context: { file: { text: 2 }, tags: [] } });
// @ts-expect-error Callback Context has the same declared shape.
detail.frame(() => ({ key: 'slot', body: 'File', context: { file: { text: 2 }, tags: [] } }));
// @ts-expect-error A multiple frame requires an exact key.
detail.frame({ body: 'File', context: original });
// @ts-expect-error A multiple callback result requires an exact key.
detail.frame(() => ({ body: 'File', context: original }));
// @ts-expect-error Close-only declarations also require typed Context.
close.frame({ body: 'Close' });
// @ts-expect-error Routing ID belongs to the declaration.
panel.frame({ body: 'Panel', id: 'other' });
// @ts-expect-error A frame cannot define its own close callback.
panel.frame({ body: 'Panel', onClose: () => ({ success: true }) });
// @ts-expect-error Binding keys were retired.
detail.frame({ key: 'slot', body: 'File', context: original, bindingKey: 'wrong' });
// @ts-expect-error The frame must register refs using its callback function.
panel.frame({ body: 'Panel', refs: [] });
// @ts-expect-error Frame callbacks cannot return a manual publication array.
panel.frame(() => ({ body: 'Panel', refs: [] }));
// @ts-expect-error Frame callbacks return the same frame data fields as the object form.
panel.frame(() => ({ body: 'Panel', extra: true }));
// @ts-expect-error Frame callbacks run synchronously.
panel.frame(async () => ({ body: 'Panel' }));
// @ts-expect-error Typed Context is used by at least one tool or close operation.
defineViewType<Context>()({ name: 'Invalid', multiplicity: 'single' });
// @ts-expect-error Empty tools establish no use for typed Context.
defineViewType<Context>()({ name: 'Invalid', multiplicity: 'single', tools: {} });
// @ts-expect-error A direct tool predicate takes zero arguments.
defineViewType({ name: 'Invalid', multiplicity: 'single', tools: {
    enabled: { description: 'Invalid', enabled: (value: object) => Boolean(value), execute: () => ({ success: true }) },
} });
// @ts-expect-error A direct close action takes zero arguments.
defineViewType({ name: 'Invalid', multiplicity: 'single', onClose: { execute: (_value: object) => ({ success: true }) } });

createApp({
    app_name: 'author_contract',
    initialize(app) {
        app.defineViewTypes([Guide, Panel, Detail, CloseOnly]);
        const result = app.publish(() => frames);
        if (result.ok) {
            const id: string | undefined = result.viewId(detail, 'slot');
            // @ts-expect-error A multiple page requires an exact key.
            result.viewId(detail);
            // @ts-expect-error Static page queries do not take a key.
            result.viewId(guide, 'slot');
            // @ts-expect-error Epochs belong to Core.
            result.epoch;
            // @ts-expect-error Only a ViewType can identify a published View.
            result.viewId({});
            void id;
        } else {
            // @ts-expect-error There are no publication modes.
            result.state;
        }
        // @ts-expect-error No imperative createView method.
        app.createView(Panel);
        // @ts-expect-error Builder is synchronous.
        app.publish(async () => frames);
        // @ts-expect-error Return frames.
        app.publish(() => [guide]);
        // @ts-expect-error Publish is a single operation.
        app.publish(() => frames, { mode: 'candidate' });
    },
});
