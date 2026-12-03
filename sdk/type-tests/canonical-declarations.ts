import { createApp, defineViewType, type ViewFrame, type ViewType } from '@aotui/sdk';
export const Guide = defineViewType({ name: 'Guide', staticText: 'Guide' });
export const Panel = defineViewType({ name: 'Panel', multiplicity: 'single', tools: {
    refresh: { description: 'Refresh', execute({ input }) {
        // @ts-expect-error Omitted schema has no business input fields.
        input.other;
        return { success: true };
    } },
} });
// @ts-expect-error A static ViewType differs from an ordinary single page.
const ordinaryPanel: typeof Panel = Guide;
void ordinaryPanel;

interface PageContext {
    id: string;
    options?: { labels: readonly string[] };
}
const ContextPage = defineViewType<PageContext>()({
    name: 'ContextPage', multiplicity: 'single', tools: { read: {
        description: 'Read an original Context value',
        execute: ({ context }) => ({ success: true, data: { selected: context.options?.labels[0] ?? context.id } }),
    } },
});
ContextPage.frame({ body: 'Text', context: { id: 'a' } });
ContextPage.frame({ body: 'Text', context: { id: 'a', options: { labels: ['x'] } } });
// @ts-expect-error Date must be expressed as a JSON value.
defineViewType<{ created: Date }>();
// @ts-expect-error Functions belong in the App closure.
defineViewType<{ nested: { run: () => void } }>();
// @ts-expect-error JSON has no bigint value.
defineViewType<{ id: bigint }>();
// @ts-expect-error Convert Maps to JSON fields.
defineViewType<{ entries: Map<string, string> }>();
// @ts-expect-error Convert Sets to JSON items.
defineViewType<{ items?: Set<string> }>();
// @ts-expect-error Context has a JSON object root.
defineViewType<readonly string[]>();

export const app = createApp({ app_name: 'instance_declarations', async initialize(app) {
    const directory = typeof app.launchConfig?.folder === 'string' ? app.launchConfig.folder : '/';
    const Detail = defineDetail(directory);
    const declarations = [Guide, Panel, Detail] as const satisfies readonly ViewType[];
    const chosen = app.launchConfig?.details === true ? declarations : [Guide, Panel] as const;
    const registered: void = app.defineViewTypes(chosen);
    void registered;
    const [guideType, panelType, detailType] = chosen;
    const result = app.publish(() => {
        const frames: ViewFrame[] = [guideType.frame(), panelType.frame({ body: 'Panel' })];
        // @ts-expect-error Optional tuple item must be narrowed.
        detailType.frame({ key: 'open', body: 'File', context: { file: { path: 'notes.txt' } } });
        if (detailType) {
            frames.push(detailType.frame({ key: 'open', body: 'File', context: { file: { path: 'notes.txt' } } }));
            // @ts-expect-error The descriptor retains its precise context after registration.
            detailType.frame({ key: 'open', body: 'File', context: { file: { path: 123 } } });
        }
        return frames;
    });
    if (!result.ok) throw Error(result.issue.message);
    // @ts-expect-error An arbitrary union entry cannot be called with a guessed context.
    (declarations[2] as typeof Guide | typeof Detail).frame({ body: 'File' });
    // @ts-expect-error Captured launch configuration is readonly.
    if (app.launchConfig) app.launchConfig.folder = 'changed';
    const options = app.launchConfig?.options;
    if (options && typeof options === 'object' && !Array.isArray(options)) {
        // @ts-expect-error The shared JSON AppLaunchConfig is also deeply readonly.
        options.folder = 'changed';
    }
} });
export function defineDetail(directory: string) {
    return defineViewType<{ file: { path: string } }>()({
        name: 'Detail', multiplicity: 'multiple',
        tools: { read: { description: 'Read', execute: ({ context }) => ({ success: true, data: { path: directory + context.file.path } }) } },
    });
}

const Versioned = defineViewType<{ file: { path: string; version: number } }>()({
    name: 'Versioned', multiplicity: 'multiple',
    tools: { read: { description: 'Read the frozen version', execute: ({ context }) => ({
        success: true, data: { version: context.file.version },
    }) } },
});
// @ts-expect-error A declaration preserves the Context fields its actual handler requires.
const unversioned: ReturnType<typeof defineDetail> = Versioned;
void unversioned;
// @ts-expect-error Registration belongs to the author initializer.
createApp({ app_name: 'outside_registration', viewTypes: [Guide], initialize() {} });
// @ts-expect-error The factory supplies one author context.
createApp({ app_name: 'tuple_argument', initialize(_app, _types: readonly [typeof Guide]) {} });
