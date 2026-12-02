import type { StoredSnapshot } from '../../src/snapshot/types.js';

export function allSnapshotGrants({ source }: { source: Pick<StoredSnapshot, 'views' | 'refs'> }) {
    return {
        views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
        refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
        closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
    };
}
