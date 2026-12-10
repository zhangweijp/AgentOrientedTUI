import { copyWireJson, JsonCopyLimitError, SnapshotDataError } from './json.js';
import type { JsonObject, JsonValue } from './types.js';

export type AppCapability = 'attention' | 'versioned-static-view';
export type VersionedStaticEntry = Readonly<{ key: string; version: number; content: string }>;
export type VersionedStaticSnapshot = Readonly<{ snapshotRevision: number; entries: readonly VersionedStaticEntry[] }>;
export type SnapshotEvidence = Readonly<{ snapshotId: string; sourceEpoch: number }>;

const trusted = new WeakSet<object>();
const limits = Object.freeze({ maxCanonicalBytes: 32 * 1024, maxNodes: 520, maxDepth: 4, capacityLabel: 'Versioned Static snapshot' });
const invalid = (message: string, path = '$.vstatic'): never => { throw new SnapshotDataError('SNAPSHOT_INVALID', path, message); };

function record(value: JsonValue, fields: readonly string[]): value is JsonObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function checkStaticTransition(previous: VersionedStaticSnapshot | undefined, next: VersionedStaticSnapshot | undefined): void {
    if (!previous || previous === next) return;
    const conflict = (): never => { throw new SnapshotDataError('VSTATIC_VERSION_CONFLICT', '$.vstatic',
        'The complete Static collection conflicts with the last accepted revision or entry version.'); };
    if (!next) return conflict();
    const prior = previous.snapshotRevision;
    if (next.snapshotRevision < prior || next.snapshotRevision === prior && next.entries.length !== previous.entries.length) conflict();
    const originals = new Map(previous.entries.map(entry => [entry.key, entry]));
    for (const entry of next.entries) {
        const old = originals.get(entry.key);
        if (old?.version === entry.version) {
            if (old.content !== entry.content) conflict();
        } else if (entry.version <= prior) conflict();
    }
}

/** Capture a complete bounded set in deterministic key order. A previous set must be from the same trusted source. */
export function captureVersionedStatic(input: unknown, previous?: VersionedStaticSnapshot): VersionedStaticSnapshot {
    if (input && typeof input === 'object' && trusted.has(input)) {
        const next = input as VersionedStaticSnapshot;
        checkStaticTransition(previous, next);
        return next;
    }
    let value: JsonValue;
    try { value = copyWireJson(input, limits); }
    catch (error) {
        throw new SnapshotDataError(error instanceof JsonCopyLimitError ? 'SNAPSHOT_CAPACITY' : 'SNAPSHOT_INVALID', '$.vstatic',
            'Expected a complete Static collection within 32 KiB UTF-8 JSON and 128 entries.');
    }
    if (!record(value, ['snapshotRevision', 'entries']) || !positive(value.snapshotRevision) || !Array.isArray(value.entries))
        return invalid('Expected a positive safe snapshotRevision and an array of entries.');
    const snapshotRevision = value.snapshotRevision;
    if (value.entries.length > 128) throw new SnapshotDataError('SNAPSHOT_CAPACITY', '$.vstatic.entries', 'At most 128 active Static keys are supported.');
    const keys = new Set<string>();
    const entries = value.entries.map((entry, index) => {
        if (!record(entry, ['key', 'version', 'content']) || typeof entry.key !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(entry.key) ||
            keys.has(entry.key) || !positive(entry.version) || entry.version > snapshotRevision || typeof entry.content !== 'string' || /[\uD800-\uDFFF]/u.test(entry.content))
            return invalid('Expected a unique ASCII key, a positive version no greater than snapshotRevision, and UTF-8 text.', '$.vstatic.entries[' + index + ']');
        keys.add(entry.key);
        return Object.freeze({ key: entry.key, version: entry.version, content: entry.content });
    }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const next = Object.freeze({ snapshotRevision, entries: Object.freeze(entries) });
    checkStaticTransition(previous, next);
    trusted.add(next);
    return next;
}

export function captureAppCapabilities(input: unknown): readonly AppCapability[] {
    const values = copyWireJson(input, { maxDepth: 1, maxNodes: 3, maxCanonicalBytes: 64 });
    if (!Array.isArray(values) || values.some(value => value !== 'attention' && value !== 'versioned-static-view') || new Set(values).size !== values.length)
        return invalid('Choose distinct supported App capabilities.', '$.capabilities');
    return values as readonly AppCapability[];
}
