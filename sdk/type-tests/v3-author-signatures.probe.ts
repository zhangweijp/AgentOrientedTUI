// Strict compile-only probes against the built SDK root.
import { createApp, createView, defineViewType, refParam, type ViewFrame, type ViewHandle, type StandardJSONSchemaV1 } from '@aotui/sdk';
import Type from 'typebox';
const Guide = defineViewType({ name: 'Guide', staticText: '# Guide' });
declare const standard: StandardJSONSchemaV1<{ suffix: string }>;

type Context = { file: { text: string }; tags: string[] };
const Detail = defineViewType<Context>()({
    name: 'Detail', multiplicity: 'multiple',
    tools: {
        read: {
            description: 'Read the item',
            inputSchema: Type.Object({ suffix: Type.String(), selection: refParam('Item', Type.Object({ id: Type.String() })) }),
            enabled(context) {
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
        enabled(context) {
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
const guide = createView(Guide);
const detail = createView(Detail, { idPrefix: 'fd' });
const close = createView(CloseOnly);
const panel = createView(Panel);
const empty = createView(EmptyContext);
const original = { file: { text: 'A' }, tags: ['first'] } as const;
const frames: ViewFrame[] = [
    guide.frame(),
    detail.frame({ body: 'File', context: original }),
    close.frame({ body: 'Close', context: { target: 'notes.txt' } }),
    panel.frame({ body: 'Panel' }),
    detail.frame(({ ref }) => ({
        body: ref('file', original.file.text, { scope: 'public', schema: { type: 'string' } }).link('File'),
        name: 'File detail',
        context: original,
    })),
    panel.frame(() => ({ body: 'Panel' })),
    empty.frame({ body: 'Empty', context: {} }),
    empty.frame(() => ({ body: 'Empty', context: {} })),
];
const identity: ViewHandle = detail;
void identity;

// @ts-expect-error Handle options cannot store a render closure.
createView(Panel, { render: () => ({ body: 'wrong' }) });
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
detail.frame({ body: 'File' });
// @ts-expect-error Typed frame callbacks require context.
detail.frame(() => ({ body: 'File' }));
// @ts-expect-error An empty typed Context is still required.
empty.frame(() => ({ body: 'Empty' }));
// @ts-expect-error Typed contexts have their declared shape.
detail.frame({ body: 'File', context: { file: { text: 2 }, tags: [] } });
// @ts-expect-error Callback Context has the same declared shape.
detail.frame(() => ({ body: 'File', context: { file: { text: 2 }, tags: [] } }));
// @ts-expect-error Close-only declarations also require typed Context.
close.frame({ body: 'Close' });
// @ts-expect-error Routing ID belongs to the declaration.
panel.frame({ body: 'Panel', id: 'other' });
// @ts-expect-error A frame cannot define its own close callback.
panel.frame({ body: 'Panel', onClose: () => ({ success: true }) });
// @ts-expect-error Binding keys were retired.
detail.frame({ body: 'File', context: original, bindingKey: 'wrong' });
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
            const id: string | undefined = result.viewId(detail);
            // @ts-expect-error Epochs belong to Core.
            result.epoch;
            // @ts-expect-error Only a handle can identify a published View.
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
