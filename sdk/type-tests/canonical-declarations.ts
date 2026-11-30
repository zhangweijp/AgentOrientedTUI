import { createApp, createView, defineViewType, type ViewFrame, type ViewHandle, type ViewType } from '@aotui/sdk';
export const Guide = defineViewType({ name: 'Guide', staticText: 'Guide' });
export const guideHandle = createView(Guide);
export const Panel = defineViewType({ name: 'Panel', multiplicity: 'single', tools: {
    refresh: { description: 'Refresh', execute({ input }) {
        // @ts-expect-error Omitted schema has no business input fields.
        input.other;
        return { success: true };
    } },
} });
// @ts-expect-error A static Handle must be opened without ordinary frame fields.
const ordinaryPanel: ViewHandle<typeof Panel> = guideHandle;
void ordinaryPanel;

export const app = createApp({ app_name: 'instance_declarations', async initialize(app) {
    const directory = typeof app.launchConfig?.folder === 'string' ? app.launchConfig.folder : '/';
    const Detail = defineDetail(directory);
    const declarations = [Guide, Panel, Detail] as const satisfies readonly ViewType[];
    const chosen = app.launchConfig?.details === true ? declarations : [Guide, Panel] as const;
    const registered: void = app.defineViewTypes(chosen);
    void registered;
    const [guideType, panelType, detailType] = chosen;
    const guide = createView(guideType);
    const panel = createView(panelType);
    const result = app.publish(() => {
        const frames: ViewFrame[] = [guide.frame(), panel.frame({ body: 'Panel' })];
        // @ts-expect-error Optional tuple item must be narrowed.
        createView(detailType);
        if (detailType) {
            const detail = createView(detailType);
            frames.push(detail.frame({ body: 'File', context: { file: { path: 'notes.txt' } } }));
            // @ts-expect-error The descriptor retains its precise context after registration.
            detail.frame({ body: 'File', context: { file: { path: 123 } } });
        }
        return frames;
    });
    if (!result.ok) throw Error(result.issue.message);
    // @ts-expect-error An arbitrary union entry cannot be called with a guessed context.
    createView(declarations[2] as typeof Guide | typeof Detail).frame({ body: 'File' });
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
const versioned = createView(Versioned);
// @ts-expect-error A handle cannot forget the Context fields its actual handler requires.
const unversioned: ViewHandle<ReturnType<typeof defineDetail>> = versioned;
void unversioned;
// @ts-expect-error Registration belongs to the author initializer.
createApp({ app_name: 'outside_registration', viewTypes: [Guide], initialize() {} });
// @ts-expect-error The factory supplies one author context.
createApp({ app_name: 'tuple_argument', initialize(_app, _types: readonly [typeof Guide]) {} });
