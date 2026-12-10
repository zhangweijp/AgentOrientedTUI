import { checkWireJson, isSnapshotDataError, JsonCopyLimitError, SnapshotDataError } from './json.js';
import { publicFrameIssue } from './snapshot-support.js';
import type { JsonObject, PreparedAppSnapshotDraft } from './types.js';

/** Default App v9 wire data domains. These are not local allocation or Store quotas. */
export const APP_WIRE_FRAME_LIMITS = Object.freeze({ maxDepth: 128, maxNodes: 200_000, maxCanonicalBytes: 10 * 1024 * 1024 });
// The already existing Runtime reply-envelope bound, excluding frame/viewTypes.
export const APP_WIRE_REPLY_ENVELOPE_LIMITS = Object.freeze({ maxDepth: 53, maxNodes: 32_048, maxCanonicalBytes: 544 * 1024 });
export const APP_WIRE_VIEW_TYPES_LIMITS = Object.freeze({ maxDepth: 32, maxNodes: 20_000, maxCanonicalBytes: 2 * 1024 * 1024 });

/** The exact same projection used at the Producer's commit and SDK's send boundary. */
export function appWireFrame(draft: Pick<PreparedAppSnapshotDraft, 'sourceEpoch' | 'views' | 'refs' | 'tools' | 'viewContexts' | 'vstatic'>): JsonObject {
    return {
        sourceEpoch: draft.sourceEpoch,
        ...(draft.vstatic ? { vstatic: draft.vstatic } : {}),
        views: draft.views.map(view => {
            const { id, type, viewInstanceId, name, body, toolIds, canClose } = view;
            const opening = { id, type, viewInstanceId };
            if (view.static) return opening;
            const context = draft.viewContexts?.[id];
            return { ...opening, name, body, tools: toolIds.map(key => draft.tools[key]!.name), canClose,
                ...(context === undefined ? {} : { context }) };
        }),
        refs: Object.values(draft.refs).map(({ ownerViewId, id, valueSchema, value }) => ({
            viewId: ownerViewId, id, valueSchema, value,
        })),
    };
}

/** Check each actual wire data role, not an estimate derived from a public observation.
 * The caller owns capture and the transaction. Failure installs nothing.
 */
export function checkAppWireProfile(input: unknown, role: 'frame' | 'draft' | 'viewTypes'): void {
    try {
        checkWireJson(input, { ...(role === 'viewTypes' ? APP_WIRE_VIEW_TYPES_LIMITS : APP_WIRE_FRAME_LIMITS), capacityLabel: 'App wire ' + role });
    } catch (error) {
        if (!isSnapshotDataError(error)) throw error;
        const path = (role === 'draft' ? '$' : '$.' + role) + error.path.slice(1);
        const issue = publicFrameIssue({
            code: error instanceof JsonCopyLimitError ? 'SNAPSHOT_CAPACITY' : error.code,
            path, message: error.message,
        });
        throw new SnapshotDataError(issue.code, issue.path ?? '$', issue.message);
    }
}
