import { arrayRef, createApp, createView, formatRef, ref, type ToolResult } from '@aotui/sdk';
import { defineWorkViewTypes, initialState, itemRefOptions, label, listRefOptions, otherViewPrefix, selectedViewPrefix,
    workspaceText, type State, type WorkItemOptions } from './work-items.js';

export function workItemsApp(app_name: string, options: WorkItemOptions = {}) {
    return createApp({
        app_name,
        initialize({ defineViewTypes, publish: commit, signal, registerLifecycle }) {
            let state = initialState();
            if (options.onStop) signal.addEventListener('abort', options.onStop, { once: true });
            if (options.onClose) registerLifecycle({ close: options.onClose });
            const change = (update: (value: State) => State): ToolResult | void => {
                if (signal.aborted) return;
                state = update(state);
                const published = prepareCurrentProjection();
                if (!published.ok) {
                    options.onPublicationError?.(published.issue);
                    return { success: true, data: { message: 'Change applied. View refresh failed.' } };
                }
            };
            const { WorkspaceType, ItemType } = defineWorkViewTypes(change, options);
            defineViewTypes([WorkspaceType, ItemType]);
            const workspace = createView(WorkspaceType);
            const other = createView(ItemType, { idPrefix: otherViewPrefix });
            let selected = createView(ItemType, { idPrefix: selectedViewPrefix });
            function prepareCurrentProjection() {
                const otherRef = ref('selected', false, itemRefOptions);
                const published = commit(() => {
                    const next = [workspace.frame({ body: workspaceText(state) }),
                        other.frame({ body: formatRef('Other item', otherRef), refs: [otherRef] })];
                    if (state.open) {
                        const selectedRef = ref('selected', state.value, itemRefOptions);
                        const items = arrayRef('items', state.items, listRefOptions);
                        next.push(selected.frame({ body: [formatRef(label, selectedRef), formatRef('All items', items),
                            ...state.items.map((_, index) => formatRef(`Item ${index + 1}`, items, index))].join('\n'), refs: [selectedRef, items] }));
                    }
                    return next;
                });
                if (published.ok && !state.open) selected = createView(ItemType, { idPrefix: selectedViewPrefix });
                return published;
            }
            const first = prepareCurrentProjection();
            if (!first.ok) throw Object.assign(new Error(first.issue.message), first.issue);
        },
    });
}

export default workItemsApp('work_items');
