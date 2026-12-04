import { canonicalJson, compileToolParameters, type JsonObject, type JsonValue } from '@aotui/core';
import { expect, it } from 'vitest';
import { Check } from 'typebox/value';
import type { XSchema } from 'typebox/schema';
import { projectNativeToolSchema } from './tool-projection.js';

function project(properties: JsonObject, required: string[] = [], multiplicity: 'multiple' | 'single' = 'multiple') {
    const result = compileToolParameters({ type: 'object', additionalProperties: false, properties, required });
    if (!result.ok) throw Error(JSON.stringify(result.issue));
    const input = result.contract.schema;
    const projected = projectNativeToolSchema({ inputSchema: input, viewType: 'Editor', multiplicity });
    const args = (projected.properties as JsonObject).args as JsonObject;
    return { projected, wire: args.properties as JsonObject, business: input.properties as JsonObject };
}
const accepts = (schema: JsonValue, value: unknown) => Check(schema as XSchema, value);

it('requires slots on the Native envelope and preserves literal business fields', () => {
    const { projected, wire } = project({
        view_id: { type: 'string' }, text: { type: 'string', description: 'Body text.' },
        raw: {}, priority: { type: 'integer' },
    }, ['view_id', 'text', 'priority']);
    expect(projected).toMatchObject({
        type: 'object', additionalProperties: false, required: ['view_id', 'args', 'refSlots'],
        properties: { view_id: { type: 'string' }, refSlots: { type: 'array', items: { type: 'string' } },
            args: { required: ['priority', 'text', 'view_id'] } },
    });
    expect(wire).toEqual({
        view_id: { type: 'string' }, text: { type: 'string', description: 'Body text.' },
        raw: {}, priority: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
    });
    const single = project({}, [], 'single').projected;
    expect(single.required).toEqual(['args', 'refSlots']);
    expect(single.properties).not.toHaveProperty('view_id');
    expect(Object.isFrozen(wire.priority)).toBe(true);
});

it('generates nested slots, preserves literals and leaves the business schema intact', () => {
    const fields = {
        exact: { type: 'string', const: '$ref.x', default: '$ref.x' },
        choice: { type: 'string', enum: ['open', '$$ref.x', '$HOME'] },
        bounded: { type: 'string', maxLength: 6 },
        tuple: { type: 'array', items: false, minItems: 2, prefixItems: [
            { type: 'integer' }, { type: 'object', properties: { text: { const: '$ref.x' } }, required: ['text'] },
        ] },
        matrix: { type: 'array', items: { type: 'array', items: { type: 'integer' } } },
        list: { type: 'array', items: { type: 'string' }, default: ['$ref.x', '$$ref.x', '$$$ref.x'] },
    };
    const before = canonicalJson(fields);
    const { wire, business } = project(fields);
    const address = 'app.page.value';
    expect(wire.exact).toMatchObject({ default: '$ref.x', anyOf: [{ enum: ['$ref.x'] }, { type: 'string' }] });
    expect(wire.choice).toMatchObject({ anyOf: [{ enum: ['open', '$$ref.x', '$HOME'] }, { type: 'string' }] });
    expect(wire.bounded).toMatchObject({ anyOf: [{ maxLength: 6 }, { type: 'string' }] });
    expect(wire.list).toMatchObject({ default: ['$ref.x', '$$ref.x', '$$$ref.x'] });
    expect(accepts(wire.tuple!, [address, { text: address }])).toBe(true);
    expect(accepts(wire.tuple!, [address, { text: address }, 3])).toBe(false);
    expect(accepts(wire.matrix!, [[1, address], [address, 3]])).toBe(true);
    expect(accepts(wire.matrix!, [[1, false]])).toBe(false);
    expect(accepts(business.matrix!, [[1, address]])).toBe(false);
    expect(canonicalJson(fields)).toBe(before);
});

it('derives finite container shapes and leaves outer equality to final validation', () => {
    const { wire, business } = project({
        choices: { type: 'array', items: { type: 'string' }, enum: [['fast']], maxItems: 1 },
        typed: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false, const: { n: 2 } },
        inferred: { const: { n: 2 } },
        mixed: { enum: [{ a: '$ref.x' }, [7, { n: 2 }], 'fast', true] },
    });
    const address = 'app.page.value';
    expect(accepts(wire.choices!, [address])).toBe(true);
    expect(accepts(wire.choices!, ['fast', address])).toBe(false);
    for (const name of ['typed', 'inferred', 'mixed'] as const) {
        const resolved = name === 'mixed' ? [7, { n: 2 }] : { n: 2 };
        const raw = name === 'mixed' ? [7, { n: address }] : { n: address };
        expect(accepts(wire[name]!, raw)).toBe(true);
        expect(accepts(business[name]!, resolved)).toBe(true);
        expect(accepts(business[name]!, raw)).toBe(false);
    }
    expect(accepts(wire.inferred!, { n: address, extra: 1 })).toBe(false);
    expect(accepts(wire.mixed!, 'fast')).toBe(true);
    expect(accepts(wire.mixed!, { a: address })).toBe(true);
    expect(JSON.stringify(wire)).not.toContain('"const"');
});

it('retains portable literal suggestions and intersects constant and enum constraints', () => {
    const { wire, business } = project({
        value: { anyOf: [{ type: 'string' }, { type: 'string', const: 'draft' }, { type: 'string' }] },
        only: { type: 'string', enum: ['published', 'draft'], const: 'draft' },
        optional: { anyOf: [{ const: null }, { type: 'integer' }] },
    });
    expect(wire.value).toEqual({ anyOf: [{ type: 'string' }, { type: 'string', enum: ['draft'] }] });
    expect(wire.only).toEqual({ anyOf: [{ type: 'string', enum: ['draft'] }, { type: 'string' }] });
    expect(wire.optional).toMatchObject({ anyOf: [{ type: 'null' }, { type: 'integer' }, { type: 'string' }] });
    expect(accepts(business.only!, 'published')).toBe(false);
});

it('reports an exact schema path and protects the final encoded size and depth', () => {
    const base = { type: 'object', properties: {}, required: [], additionalProperties: false };
    const compile = (inputSchema: JsonObject) => projectNativeToolSchema({ inputSchema, viewType: 'Editor', multiplicity: 'multiple' });
    expect(() => compile({ ...base, properties: { broken: null } })).toThrow(expect.objectContaining({
        code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.args.properties.broken',
    }));
    const exact = 64 * 1024 - Buffer.byteLength(JSON.stringify(compile({ ...base, description: '' })));
    expect(Buffer.byteLength(JSON.stringify(compile({ ...base, description: 'x'.repeat(exact) })))).toBe(64 * 1024);
    expect(() => compile({ ...base, description: 'x'.repeat(exact + 1) })).toThrow(expect.objectContaining({
        code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED', message: 'Encoded JSON exceeds the byte limit',
    }));
    let nested: JsonValue = null;
    for (let index = 0; index < 60; index++) nested = [nested];
    expect(() => compile({ ...base, properties: { deep: { const: nested } } })).toThrow(expect.objectContaining({
        code: 'MODEL_TOOL_SCHEMA_UNSUPPORTED', message: 'Depth budget exceeded',
    }));
});
