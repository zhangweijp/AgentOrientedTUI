import type { ViewSnapshot, ViewToolReceiver } from '../snapshot/types.js';

export function viewToolReceiver(view: ViewSnapshot, toolId: string): ViewToolReceiver | undefined {
    return view.toolIds.includes(toolId) ? Object.freeze({ viewId: view.id, viewInstanceId: view.viewInstanceId }) : undefined;
}
