import { describe, expect, it } from 'vitest';
import { EXECUTION_ALLOCATION_LIMITS } from '../snapshot/snapshot-support.js';
import { compileToolParameters } from './tool-parameters.js';

const field = (description = 'File') => ({ type: 'object', description });
const retired = { 'x-aotui-ref-kind': 'File', 'x-aotui-ref-value': { type: 'object' } };
const schema = (properties: Record<string, any> = { file: field() }, required = ['file'], additionalProperties = false) =>
    ({ type: 'object', properties, required, additionalProperties });
function compile(value = schema()) {
    const c = compileToolParameters(value);
    if (!c.ok) throw Error(JSON.stringify(c.issue)); return c.contract;
}
describe('Business parameters in the shared compiler', () => {
    it('captures one immutable contract for resolved payload validation', () => {
        const source = schema({ file: field(), choice: { type: 'string', enum: ['ok'] } });
        const c = compile(source); source.properties.file.type = 'string';
        expect(c.validateResolvedInput({ file: { path: 'a' }, choice: 'ok' }).ok).toBe(true);
        expect(c.validateResolvedInput({ file: '$ref.app.file.a', choice: 'ok' }).ok).toBe(false);
        expect(compileToolParameters(c.schema)).toMatchObject({ ok: true, contract: { schema: c.schema } });
        expect(Object.isFrozen(c.schema)).toBe(true);
    });
    it.each(['optional', 'multiple'])('admits the %s ordinary parameter shape', kind => {
        const s = schema();
        if (kind === 'optional') s.required = [];
        if (kind === 'multiple') { s.properties.other = field(); s.required.push('other'); }
        const c = compile(s);
        const resolved = kind === 'optional' ? {} : { file: { path: 'a' }, other: { path: 'b' } };
        expect(c.validateResolvedInput(resolved).ok).toBe(true);
        expect(compileToolParameters(c.schema)).toMatchObject({ ok: true, contract: { schema: c.schema } });
    });
    it('admits a bounded array of JSON values with a readonly object value per selection', () => {
        const c = compile(schema({ file: { type: 'array', items: field(), maxItems: 2 } }));
        expect(c.validateResolvedInput({ file: [{ path: 'a' }, { path: 'b' }] }).ok).toBe(true);
        expect(c.validateResolvedInput({ file: ['$ref.app.file.a'] }).ok).toBe(false);
        expect(compileToolParameters(c.schema)).toMatchObject({ ok: true, contract: { schema: c.schema } });
    });
    it.each(['nested', 'nested-names-array', 'union'])('rejects unsupported Ref shape %s', kind => {
        const s = schema();
        if (kind === 'nested') s.properties.file = { type: 'object', properties: { nested: retired } };
        if (kind === 'nested-names-array') s.properties.file = { type: 'array', items: { type: 'array', items: retired } };
        if (kind === 'union') s.properties.file = { anyOf: [retired, { type: 'null' }] };
        expect(compileToolParameters(s).ok).toBe(false);
    });
    it('keeps an object-list payload as one Ref and validates every business item', () => {
        const c = compile(schema({ file: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } }));
        expect(c.validateResolvedInput({ file: [{ path: 'a' }] }).ok).toBe(true);
        expect(c.validateResolvedInput({ file: [{ path: 7 }] }).ok).toBe(false);
    });
    it.each([null, [], 'id', 7, true])('rejects invalid resolved object %j', file => {
        expect(compile().validateResolvedInput({ file }).ok).toBe(false);
    });
    it('preserves extras and reserved-looking data without defaults or conversion', () => {
        const c = compile(schema({ file: field(), choice: { type: 'string', default: 'ok' } }, ['file'], true));
        const input = JSON.parse('{"file":{"x-aotui-ref":{"version":1}},"__proto__":{"safe":true}}');
        const r = c.validateResolvedInput(input); expect(r.ok).toBe(true);
        if (!r.ok) throw Error('fixture'); expect(r.value).not.toHaveProperty('choice');
        expect(Object.hasOwn(r.value, '__proto__')).toBe(true); expect(r.value).not.toBe(input);
        expect(Object.isFrozen(r.value.file)).toBe(true);
    });
    it('reads zero getters in Schema, raw and resolved parameters', () => {
        let reads = 0;
        const bad = Object.defineProperty({}, 'file', { enumerable: true, get() { reads++; return 'secret'; } });
        expect(compileToolParameters(schema(bad)).ok).toBe(false);
        expect(compile().validateResolvedInput(bad).ok).toBe(false); expect(reads).toBe(0);
    });
    it('includes complete input schema in canonical identity and byte limits', () => {
        expect(compile().schema).not.toEqual(compile(schema({ file: field('Todo') })).schema);
        expect(compileToolParameters(schema({ file: field('x'.repeat(70 * 1024)) })).ok).toBe(false);
        const a = compile(schema({ file: field(), z: { type: 'string' } }));
        const b = compile(schema({ z: { type: 'string' }, file: field() })); expect(a.schema).toEqual(b.schema);
    });
    it('accepts values above the retired resolved quotas and protects actual allocations', () => {
        const contract = compile({ type: 'object', properties: { file: {} } });
        expect(contract.validateResolvedInput({ file: Array(105_000).fill(null) })).toMatchObject({ ok: true });
        expect(contract.validateResolvedInput({ file: 'x'.repeat(5 * 1024 * 1024) })).toMatchObject({ ok: true });
        expect(contract.validateResolvedInput({ file: Array(EXECUTION_ALLOCATION_LIMITS.maxNodes + 1) }))
            .toMatchObject({ ok: false, code: 'PARAMETER_INPUT_CAPACITY' });
    });
});
