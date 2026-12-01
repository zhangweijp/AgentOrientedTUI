import { readFileSync } from 'node:fs';
import { afterAll, expect, it } from 'vitest';
import { compileToolParameters, type JsonObject, type JsonValue } from '../index.js';
import { refKey } from '../snapshot/snapshot-support.js';
import { SNAPSHOT_SCHEMA_VERSION, type StoredRef } from '../snapshot/types.js';
import { createSnapshotCore, encodeRefLiteral, formatRefPath, parseRefAddress, prepareViewTypeParameters } from '../host.js';
import { decodeRefLiteral } from './ref-path.js';
import { refSelectionKey } from './snapshot-value-arguments.js';

interface ParseVector {
    name: string;
    input: string;
    expected: { appId: string; viewId: string; refId: string; path: (string | number)[] } | null;
}

interface FormatVector {
    name: string;
    path: (string | number)[];
    expected: string;
    roundTripRoot?: { appId: string; viewId: string; refId: string };
}

interface LiteralVector {
    name: string;
    rawLiteral: string;
    encoded: string;
    decodeInput: string;
    decoded: string;
}

interface SlotVector {
    name: string;
    schema: Record<string, JsonValue>;
    receiverViewId: string;
    receiverViewInstanceId: string;
    input: Record<string, JsonValue>;
    expected:
        | { status: 'prepared'; effectiveArgs: Record<string, JsonValue> }
        | { status: 'rejected'; code: string; path?: string };
}

interface VectorSuite {
    parseRefAddress: ParseVector[];
    formatRefPath: FormatVector[];
    literalEscaping: LiteralVector[];
    slotResolution: {
        fixture: {
            appId: string;
            instanceId: string;
            views: Array<{ id: string; viewInstanceId: string; type: string }>;
            refs: Array<{
                viewId: string;
                viewInstanceId: string;
                id: string;
                scope: 'private' | 'protected' | 'public';
                refType?: string;
                itemType?: string;
                valueSchema: JsonObject;
                value: JsonValue;
            }>;
            visibleRefs: Array<{ viewId: string; viewInstanceId: string; refId: string }>;
        };
        cases: SlotVector[];
    };
}

const suite = JSON.parse(readFileSync(new URL('./ref-conformance-vectors.json', import.meta.url), 'utf8')) as VectorSuite;

it.each(suite.parseRefAddress)('parses Ref address $name', ({ input, expected }) => {
    expect(parseRefAddress(input) ?? null).toEqual(expected);
});

it.each([[4095, true], [4096, true], [4097, false]] as const)('checks a %i-byte ASCII root address', (size, accepted) => {
    const prefix = '$ref.files.File.';
    const refId = 'r'.repeat(size - prefix.length);
    const address = prefix + refId;
    expect(Buffer.byteLength(address, 'utf8')).toBe(size);
    expect(parseRefAddress(address)).toEqual(accepted ? { appId: 'files', viewId: 'File', refId, path: [] } : undefined);
});

it.each(suite.formatRefPath)('formats Ref path $name', ({ path, expected, roundTripRoot }) => {
    const formatted = formatRefPath(path);
    expect(formatted).toBe(expected);
    if (roundTripRoot) {
        const { appId, viewId, refId } = roundTripRoot;
        const address = parseRefAddress(['$ref', appId, viewId, refId].join('.') + formatted);
        expect(address).toEqual({ ...roundTripRoot, path });
        expect(formatRefPath(address!.path)).toBe(formatted);
    }
});

it.each(suite.literalEscaping)('applies Ref literal escaping $name', ({ rawLiteral, encoded, decodeInput, decoded }) => {
    expect(encodeRefLiteral(rawLiteral)).toBe(encoded);
    expect(decodeRefLiteral(encoded)).toBe(rawLiteral);
    expect(decodeRefLiteral(decodeInput)).toBe(decoded);
});

const fx = suite.slotResolution.fixture;
const core = createSnapshotCore({ appId: fx.appId, instanceId: fx.instanceId });
const refsRecord: Record<string, StoredRef> = Object.create(null);
for (const r of fx.refs) {
    refsRecord[refKey(r.viewId, r.viewInstanceId, r.id)] = {
        id: r.id,
        ownerViewId: r.viewId,
        ownerViewInstanceId: r.viewInstanceId,
        scope: r.scope,
        ...(r.refType === undefined ? {} : { refType: r.refType }),
        ...(r.itemType === undefined ? {} : { itemType: r.itemType }),
        valueSchema: r.valueSchema,
        target: { kind: 'snapshot-value', payload: r.value },
    };
}
const committed = core.committer.accept({
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    appId: fx.appId,
    instanceId: fx.instanceId,
    sourceEpoch: 1,
    capturedAt: 0,
    views: fx.views.map(v => ({
        id: v.id,
        viewInstanceId: v.viewInstanceId,
        type: v.type,
        name: v.id,
        body: v.id,
        canClose: false,
        toolIds: [],
    })),
    refs: refsRecord,
    tools: {},
}, fx.views.map(v => ({ name: v.type, id: v.id, multiplicity: 'single', contextual: false, hasClose: false, tools: [] })));
if (committed.status !== 'published') throw new Error('Snapshot fixture failed: ' + JSON.stringify(committed));
const sources = new Map([[fx.appId, { snapshot: committed.snapshot, snapshotId: 'ref-vector-sample',
    refs: new Map(fx.visibleRefs.map(ref => [refSelectionKey(ref.viewId, ref.refId), ref])),
}]]);

afterAll(() => core.lifecycle.dispose());

it.each(suite.slotResolution.cases)('resolves Ref argument slot $name', test => {
    const compiled = compileToolParameters(test.schema);
    if (!compiled.ok) throw new Error(compiled.issue.message);
    const result = prepareViewTypeParameters(sources, {
        appId: committed.snapshot.appId,
        instanceId: fx.instanceId,
        viewId: test.receiverViewId,
        viewInstanceId: test.receiverViewInstanceId,
    }, compiled.contract, test.input);
    const expected = test.expected;
    expect(result.status).toBe(expected.status);
    if (result.status === 'prepared' && expected.status === 'prepared') {
        expect(result.effectiveArgs).toEqual(expected.effectiveArgs);
    } else if (result.status === 'rejected' && expected.status === 'rejected') {
        expect(result.issue.code).toBe(expected.code);
        if (expected.path !== undefined) expect(result.issue.path).toBe(expected.path);
    }
});
