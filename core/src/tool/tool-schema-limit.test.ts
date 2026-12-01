import { describe, expect, it, vi } from 'vitest';
import { canonicalJson, utf8Size } from '../snapshot/json.js';
import { TOOL_SCHEMA_COMPILATION_BYTES } from '../snapshot/snapshot-support.js';
import { createSnapshotCore } from '../snapshot/store.js';
import { SNAPSHOT_SCHEMA_VERSION, type JsonValue } from '../snapshot/types.js';
import { compileToolParameters, getCapturedToolParameters } from './tool-parameters.js';
import { createViewOwnedTools } from './view-owned-tools.js';

const limit = TOOL_SCHEMA_COMPILATION_BYTES;
function boundarySchema(bytes: number) {
  const base = { type: 'object', properties: {}, required: [], additionalProperties: true, description: '' };
  const unit = '界😀\n"\\';
  const unitBytes = utf8Size(JSON.stringify(unit)) - 2;
  const fill = bytes - utf8Size(canonicalJson(base));
  return { ...base, description: unit.repeat(Math.floor(fill / unitBytes)) + 'x'.repeat(fill % unitBytes) };
}
const declarations = (inputSchema: JsonValue) => [{ name: 'Note', multiplicity: 'multiple', contextual: false, hasClose: true, tools: [{ name: 'read', description: 'Read', inputSchema }] }] as const;
const identity = { appId: 'app', instanceId: 'run' };
const toolId = JSON.stringify(['app', 'Note', 'read']);
const draft = (inputSchema: JsonValue, seq: number) => ({
  schemaVersion: SNAPSHOT_SCHEMA_VERSION, ...identity, sourceEpoch: seq, capturedAt: seq,
  views: [{ toolIds: [toolId], canClose: false, id: 'note_1', viewInstanceId: 'm:1', type: 'Note', name: 'Note', body: String(seq) }], refs: {},
  tools: { [toolId]: { multiplicity: 'multiple', id: toolId, name: 'read', viewType: 'Note',  description: 'Read', inputSchema } },
});

function compile(schema: unknown) {
  const result = compileToolParameters(schema);
  if (!result.ok) throw new Error(result.issue.message);
  return result.contract;
}

describe('Tool parameter Schema', () => {
  it('captures canonical Schema directly and accepts equivalent key insertion order', () => {
    const schema = compile({ type: 'object', properties: { z: { type: 'string' }, a: { type: 'number', default: 1 } }, required: ['z', 'a'] }).schema;
    const core = createSnapshotCore(identity);
    const reordered = Object.fromEntries(Object.entries(schema).reverse());
    const committed = core.committer.accept(draft(reordered, 1), declarations(schema));
    expect(committed).toMatchObject({ status: 'published', snapshot: { tools: { [toolId]: { inputSchema: schema } } } });
    if (committed.status !== 'published') throw new Error('Expected a healthy first Frame');
    const original = committed.snapshot.tools[toolId]!.inputSchema;
    expect(Object.isFrozen(original)).toBe(true);
    const next = core.committer.accept(draft(structuredClone(reordered), 2));
    if (next.status !== 'published') throw new Error('Expected the next Frame');
    expect(getCapturedToolParameters(original)).toBeDefined();
    expect(getCapturedToolParameters(next.snapshot.tools[toolId]!.inputSchema)).toBe(getCapturedToolParameters(original));
    core.lifecycle.dispose();
  });

  it.each(['extra', 'required-order', 'omitted-required', 'omitted-extra', 'tuple', 'format', 'pattern', 'obsolete-marker', 'getter'])(
      'rejects transported Schema with %s without normalizing input', kind => {
    const schema = JSON.parse(JSON.stringify(compile({
      type: 'object', properties: { z: { type: 'string' }, a: { type: 'number', default: 1 } }, required: ['z', 'a'],
    }).schema));
    const seal = declarations(structuredClone(schema));
    let reads = 0;
    if (kind === 'extra') schema['x-aotui-other'] = true;
    if (kind === 'required-order') schema.required.reverse();
    if (kind === 'omitted-required') delete schema.required;
    if (kind === 'omitted-extra') delete schema.additionalProperties;
    if (kind === 'tuple') schema.properties.a = { type: 'array', items: [{ type: 'string' }] };
    if (kind === 'format') schema.properties.a = { type: 'string', format: 'date-time' };
    if (kind === 'pattern') schema.properties.z.pattern = '^file$';
    if (kind === 'obsolete-marker') schema['x-aotui-parameter-contract'] = 'view-type-parameters-v1';
    if (kind === 'getter') Object.defineProperty(schema, 'description', { enumerable: true, get() { reads++; return 'secret'; } });
    const core = createSnapshotCore(identity);
    expect(core.committer.accept(draft(schema, 1), seal).status).toBe('rejected');
    expect(reads).toBe(0);
    core.lifecycle.dispose();
  });

  it('enforces canonical UTF-8 bytes at the inclusive declaration and Snapshot boundary', () => {
    const atLimit = compile(boundarySchema(limit)).schema;
    const oversized = boundarySchema(limit + 1);
    expect(utf8Size(canonicalJson(atLimit))).toBe(limit);
    expect(canonicalJson(atLimit).length).toBeLessThan(limit);
    expect(utf8Size(canonicalJson(oversized))).toBe(limit + 1);
    expect(compileToolParameters(oversized)).toMatchObject({ ok: false, issue: { code: 'PARAMETER_DECLARATION_CAPACITY' } });

    const core = createSnapshotCore(identity);
    const probe = createSnapshotCore(identity);
    expect(probe.committer.accept(draft(atLimit, 1), declarations(atLimit)).status).toBe('published');
    const bytes = probe.store.inspect().currentBytes;
    probe.lifecycle.dispose();
    const restricted = createSnapshotCore({ ...identity, maxCurrentBytes: bytes - 1 });
    const exact = createSnapshotCore({ ...identity, maxCurrentBytes: bytes });
    try {
      const first = core.committer.accept(draft(atLimit, 1), declarations(atLimit));
      if (first.status !== 'published') throw new Error('Expected publication');
      const rejection = { status: 'rejected', issue: { code: 'SNAPSHOT_INVALID',
        path: expect.stringContaining('$.tools'), message: 'Tool differs from sealed business declaration' } };
      expect(core.committer.accept(draft(oversized, 2))).toMatchObject(rejection);
      expect(core.store.readLatest('app')).toMatchObject({ status: 'degraded', issue: { code: expect.any(String) } });
      expect(core.committer.accept(draft(atLimit, 3))).toMatchObject({ status: 'published', snapshot: { revision: 2 } });
      expect(exact.committer.accept(draft(atLimit, 1), declarations(atLimit))).toMatchObject({ status: 'published' });
      expect(restricted.committer.accept(draft(atLimit, 1), declarations(atLimit))).toMatchObject({ status: 'rejected' });
      const smaller = compile(boundarySchema(limit - 1)).schema;
      expect(restricted.committer.accept(draft(smaller, 2), declarations(smaller))).toMatchObject({ status: 'published' });
    } finally {
      core.lifecycle.dispose();
      restricted.lifecycle.dispose();
      exact.lifecycle.dispose();
    }
  });
});
