import { createHash } from 'node:crypto';
import { captureVersionedStatic, type AppObservation, type SampledPreview, type SnapshotEvidence, type VersionedStaticSnapshot } from '@aotui/core';
import type { MessageWithTimestamp } from '@aotui/agent-driver';
import type { AppDiscoveryInfo } from '@aotui/runtime';
import { escapeXmlAttribute, escapeXmlText } from '@aotui/runtime/adapters';

const LOG_LIMIT = 256 * 1024;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }); }

interface PresentationSource {
    app: AppDiscoveryInfo;
    sourceRef: string;
    authorizationProof: object;
    observation?: AppObservation | SampledPreview;
}

interface ActiveSource {
    scope: string;
    installationId: string;
    registrationId: string;
    sourceRef: string;
    authorizationProof: object;
    appId?: string;
    instanceId?: string;
    status: 'current' | 'last-known' | 'unavailable';
    healthy: boolean;
    sample?: SnapshotEvidence;
    verified?: VersionedStaticSnapshot;
    legacy: ReadonlyMap<string, { content: string; digest: string }>;
}

interface StaticBlock {
    readonly scope: string;
    readonly installationId: string;
    readonly sourceRef: string;
    readonly namespace: 'legacy' | 'vstatic';
    readonly key: string;
    readonly digest: string;
    readonly kind: 'legacy' | 'version' | 'invalidation';
    readonly version?: number;
    readonly observedRevision?: number;
    readonly origin: { readonly registrationId: string; readonly appId: string; readonly instanceId: string; readonly sample: SnapshotEvidence };
    readonly bytes: number;
    readonly message: MessageWithTimestamp & { content: string };
}

export interface DynamicViewBlock {
    readonly appId: string;
    readonly instanceId: string;
    readonly viewInstanceId: string;
    readonly mode: 'body' | 'hint' | 'collapsed';
    readonly content: string;
    readonly digest: string;
}

function staticBlock(source: ActiveSource, key: string, value: { content: string; digest: string; version?: number } | { observedRevision: number },
    timestamp: () => number): StaticBlock {
    if (!source.sample || !source.appId || !source.instanceId) fail('STATIC_SAMPLE_UNAVAILABLE', 'A Static entry needs its original observed opening.');
    const origin = Object.freeze({ registrationId: source.registrationId, appId: source.appId, instanceId: source.instanceId, sample: source.sample });
    const kind = 'observedRevision' in value ? 'invalidation' : value.version === undefined ? 'legacy' : 'version';
    const namespace = kind === 'legacy' ? 'legacy' : 'vstatic';
    const attributes = ' source="' + escapeXmlAttribute(source.sourceRef) + '" installation_id="' +
        escapeXmlAttribute(source.installationId) + '" namespace="' + namespace + '" key="' + escapeXmlAttribute(key) + '"';
    const content = 'observedRevision' in value
        ? '<aotui_static' + attributes + ' invalidatedAtObservedRevision="' + value.observedRevision + '"/>'
        : '<aotui_static' + attributes + (value.version === undefined ? '' : ' version="' + value.version + '"') +
            ' status="active">\n' + escapeXmlText(value.content) + '\n</aotui_static>';
    return Object.freeze({
        scope: source.scope, installationId: source.installationId, sourceRef: source.sourceRef, namespace, kind, key, origin,
        ...('observedRevision' in value ? { observedRevision: value.observedRevision, digest: digest(content) }
            : { digest: value.digest, version: value.version }),
        bytes: Buffer.byteLength(content), message: Object.freeze({ role: 'user', region: 'static', timestamp: timestamp(), content }),
    });
}

const entryKey = (block: Pick<StaticBlock, 'scope' | 'namespace' | 'key'>) => JSON.stringify([block.scope, block.namespace, block.key]);

/** Reconcile the complete healthy source collections against just the prefix the accepted request actually carried. */
function staticCandidate(sources: ReadonlyMap<string, ActiveSource>, confirmed: readonly StaticBlock[], timestamp: () => number) {
    const blocks = confirmed.filter(block => {
        const source = sources.get(block.scope);
        if (!source || source.status === 'unavailable') return false;
        return block.kind !== 'legacy' || source.legacy.get(block.key)?.digest === block.digest;
    });
    const last = new Map(blocks.map(block => [entryKey(block), block]));
    const latest = new Set<StaticBlock>();
    const append = (block: StaticBlock) => { blocks.push(block); last.set(entryKey(block), block); return block; };
    for (const source of sources.values()) {
        if (source.status !== 'current') continue;
        for (const [key, value] of source.legacy) {
            const id = entryKey({ scope: source.scope, namespace: 'legacy', key });
            latest.add(last.get(id) ?? append(staticBlock(source, key, value, timestamp)));
        }
        if (!source.verified) continue;
        const active = new Set<string>();
        for (const value of source.verified.entries) {
            active.add(value.key);
            const id = entryKey({ scope: source.scope, namespace: 'vstatic', key: value.key });
            const previous = last.get(id);
            latest.add(previous?.kind === 'version' && previous.version === value.version
                ? previous : append(staticBlock(source, value.key, { ...value, digest: digest(value.content) }, timestamp)));
        }
        for (const previous of last.values()) {
            if (previous.scope === source.scope && previous.kind === 'version' && !active.has(previous.key))
                append(staticBlock(source, previous.key, { observedRevision: source.verified.snapshotRevision }, timestamp));
        }
    }
    let bytes = 0, latestBytes = 0;
    for (const block of blocks) { bytes += block.bytes; if (latest.has(block)) latestBytes += block.bytes; }
    if (latestBytes > LOG_LIMIT) fail('STATIC_PRESENTATION_CAPACITY', 'Current authorized Static exceeds the rendered presentation limit.');
    return { blocks, reducibleBytes: bytes - latestBytes, requiresRebuild: bytes > LOG_LIMIT };
}

/** Source verification survives a prefix rebuild. Presentation state is local to this Driver session. */
export class VersionedPresentation {
    private readonly active = new Map<string, ActiveSource>();
    private blocks: readonly StaticBlock[] = [];
    private dynamic = new Map<string, { scope: string; digest: string }>();
    private generation = 0;
    private nextCapture = 0;
    private confirmedCapture = 0;

    reset(): void {
        this.generation++;
        this.blocks = [];
        this.dynamic.clear();
    }

    clear(): void { this.reset(); this.active.clear(); }

    purge(installationId: string): void {
        const removed = new Set<string>();
        for (const [scope, source] of this.active) if (source.installationId === installationId) {
            this.active.delete(scope);
            removed.add(scope);
        }
        this.blocks = this.blocks.filter(block => block.installationId !== installationId);
        this.dynamic = new Map([...this.dynamic].filter(([, entry]) => !removed.has(entry.scope)));
        this.generation++;
    }

    capture(desktopId: string, inputs: readonly PresentationSource[]) {
        const sources = new Map<string, ActiveSource>();
        const byOpening = new Map<string, ActiveSource>();
        const scopes = new Set(inputs.map(({ app, sourceRef }) => JSON.stringify([desktopId, app.installationId, app.registrationId, sourceRef])));
        for (const [scope, source] of this.active) if (!scopes.has(scope)) this.purge(source.installationId);
        for (const { app, sourceRef, authorizationProof, observation } of inputs) {
            const scope = JSON.stringify([desktopId, app.installationId, app.registrationId, sourceRef]);
            if (!sourceRef || !authorizationProof || sources.has(scope)) fail('STATIC_SOURCE_UNAVAILABLE', 'A unique authorized Static source is required.');
            if (this.active.get(scope)?.authorizationProof !== authorizationProof && this.active.has(scope)) this.purge(app.installationId);
            const prior = this.active.get(scope);
            let source: ActiveSource = { scope, sourceRef, authorizationProof, installationId: app.installationId, registrationId: app.registrationId,
                appId: app.appId, instanceId: app.instanceId,
                sample: app.status === 'running' && prior?.instanceId !== app.instanceId ? undefined : prior?.sample, verified: prior?.verified,
                legacy: prior?.legacy ?? new Map(), healthy: app.status !== 'running' && !app.issue && prior?.healthy === true,
                status: app.status === 'registered' && !app.issue && prior?.healthy ? 'last-known' : 'unavailable' };
            if (app.status === 'running') {
                const sample = observation?.sample;
                if (!sample || !observation || app.issue || observation.appId !== app.appId || observation.instanceId !== app.instanceId ||
                    !sample.snapshotId || !Number.isSafeInteger(sample.sourceEpoch) || sample.sourceEpoch < 1 ||
                    prior?.instanceId === app.instanceId && prior.sample && (prior.sample.sourceEpoch > sample.sourceEpoch ||
                        prior.sample.sourceEpoch === sample.sourceEpoch && prior.sample.snapshotId !== sample.snapshotId)) {
                    this.active.set(scope, source);
                    fail('STATIC_SAMPLE_UNAVAILABLE', 'A currently authorized running App did not provide a healthy correlated complete sample.');
                }
                if (prior?.verified && !observation.vstatic) {
                    this.active.set(scope, source);
                    fail('VSTATIC_VERSION_CONFLICT', 'The current complete sample omitted its previously verified Static collection.');
                }
                try {
                    const verified = observation.vstatic && captureVersionedStatic(observation.vstatic, prior?.verified);
                    const legacy = new Map(observation.views.filter(view => view.static === true).map(view =>
                        [view.id, { content: view.body, digest: digest(view.body) }]));
                    if (prior?.instanceId === app.instanceId && prior.sample?.sourceEpoch === sample.sourceEpoch &&
                        (prior.verified?.snapshotRevision !== verified?.snapshotRevision || prior.legacy.size !== legacy.size ||
                            [...legacy].some(([key, entry]) => prior.legacy.get(key)?.digest !== entry.digest)))
                        fail('STATIC_SAMPLE_CONFLICT', 'The same accepted source epoch supplied conflicting Static content.');
                    source = { ...source, status: 'current', healthy: true, sample, verified, legacy };
                } catch (error) { this.active.set(scope, source); throw error; }
                byOpening.set(JSON.stringify([app.appId, app.instanceId]), source);
            }
            this.active.set(scope, source);
            sources.set(scope, source);
        }
        const generation = this.generation;
        const capture = ++this.nextCapture;
        const previousCapture = this.confirmedCapture;
        const previousBlocks = this.blocks, previousDynamic = this.dynamic;
        const isCurrent = () => this.generation === generation && this.confirmedCapture === previousCapture &&
            [...sources].every(([scope, original]) => {
                const current = this.active.get(scope);
                return current?.status === original.status && current.instanceId === original.instanceId &&
                    current.sample?.snapshotId === original.sample?.snapshotId && current.sample?.sourceEpoch === original.sample?.sourceEpoch;
            });
        return (views: readonly DynamicViewBlock[], timestamp: () => number, managementOnly = false) => {
            const { blocks, reducibleBytes, requiresRebuild } = staticCandidate(sources, previousBlocks, timestamp);
            const delivered = new Map<string, { scope: string; digest: string }>(), unchanged: string[] = [], updated: string[] = [];
            if (!managementOnly) for (const view of views) {
                const source = byOpening.get(JSON.stringify([view.appId, view.instanceId]));
                if (!source) fail('DYNAMIC_SOURCE_UNAVAILABLE', 'The rendered View has no matching authorized sample.');
                const key = JSON.stringify([source.scope, view.appId, view.instanceId, view.viewInstanceId, view.mode]);
                if (delivered.has(key)) fail('DYNAMIC_SOURCE_UNAVAILABLE', 'The rendered View has an ambiguous opening.');
                delivered.set(key, { scope: source.scope, digest: view.digest });
                (previousDynamic.get(key)?.digest === view.digest ? unchanged : updated).push(view.content);
            }
            const group = (name: string, text: readonly string[]) => '<' + name + '>' + (text.length ? '\n' + text.join('\n\n') + '\n' : '') + '</' + name + '>';
            return {
                staticBlocks: managementOnly ? [] : blocks,
                staticHighWaterBytes: reducibleBytes, requiresRebuild,
                dynamic: delivered.size ? [group('unchanged_views', unchanged), group('updated_views', updated)] : [],
                isCurrent, canSend: () => isCurrent() && !requiresRebuild,
                confirm: () => {
                    if (managementOnly || requiresRebuild || generation !== this.generation || previousCapture !== this.confirmedCapture ||
                        capture <= this.confirmedCapture) return false;
                    this.blocks = blocks;
                    this.dynamic = delivered;
                    this.confirmedCapture = capture;
                    return true;
                },
            };
        };
    }
}
