import type { StoredSnapshot } from '../../src/snapshot/types.js';

export function allSnapshotGrants({ source }: { source: Pick<StoredSnapshot, 'views' | 'refs' | 'tools'> }) {
    return {
        refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
        toolIds: Object.keys(source.tools),
        closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
    };
}
