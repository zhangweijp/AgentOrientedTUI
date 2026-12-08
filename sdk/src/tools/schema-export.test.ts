import { compileToolParameters, compileValueSchema } from '@aotui/core';
import { createFrameCopier } from '@aotui/core/producer';
import { describe, expect, it } from 'vitest';
import schemaContractVectors from '../../../core/src/tool/schema-contract-vectors.json' with { type: 'json' };
import { exportSchema } from './schema-export.js';
import { defineViewType } from './view-type-tool.js';
import { collectFrameRefs } from '../app-factory/refs.js';
import type { JsonSchemaObject, StandardJSONSchemaV1 } from './schema-types.js';

function standard(declaration: JsonSchemaObject, targets: string[] = []): StandardJSONSchemaV1 {
  const metadata = {
    version: 1,
    vendor: 'schema-test',
    jsonSchema: {
      input({ target }: { target: 'draft-2020-12' }) {
        targets.push(target);
        return Object.defineProperty({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...declaration },
          '~standard', { value: metadata });
      },
      output(): never { throw new Error('Do not call output() for input declarations'); },
    },
  } as const;
  return { get '~standard'() { return metadata; } };
}

describe('exportSchema', () => {
  it('uses only the Standard JSON input exporter and removes only its boundary metadata', () => {
    const targets: string[] = [];
    const schema = standard({ type: 'object', properties: {
      pattern: { type: 'string' }, $schema: { type: 'boolean' }, '~standard': { type: 'integer' },
      fallback: { type: 'string', default: 'missing' },
      nested: { type: 'object', additionalProperties: true, properties: { value: { type: 'string' } } },
    }, required: ['pattern', '$schema'] }, targets);
    const view = defineViewType<object>()({ name: 'Export', multiplicity: 'single',
      tools: { submit: { description: 'test', inputSchema: schema, execute: () => ({ success: true }) } } });
    const { inputSchema } = view.tools.submit;
    expect(targets).toEqual(['draft-2020-12']);
    expect(inputSchema).not.toHaveProperty('$schema');
    expect(Object.hasOwn(inputSchema, '~standard')).toBe(false);
    expect(inputSchema).toMatchObject({ additionalProperties: false, properties: {
      $schema: { type: 'boolean' }, pattern: { type: 'string' }, '~standard': { type: 'integer' },
      nested: { additionalProperties: true },
    } });
    const checked = compileToolParameters(inputSchema);
    if (!checked.ok) throw new Error(checked.issue.message);
    const business = { pattern: '*', $schema: true, nested: { extra: 'retained' } };
    expect(checked.contract.validateResolvedInput(business)).toEqual({ ok: true, value: business });
    expect(checked.contract.validateResolvedInput({ ...business, extra: 1 })).toMatchObject({ ok: false });
    const openRoot = compileToolParameters(exportSchema(standard({ ...inputSchema, additionalProperties: true })));
    if (!openRoot.ok) throw new Error(openRoot.issue.message);
    expect(openRoot.contract.validateResolvedInput({ ...business, extra: 1 })).toMatchObject({ ok: true });
  });

  it('locates an incompatible dialect and unsupported keywords', () => {
    expect(() => exportSchema(standard({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'integer' })))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.$schema' }));
    const view = defineViewType<object>();
    const declaration = (inputSchema: any) => view({ name: 'Export', multiplicity: 'single',
      tools: { submit: { description: 'test', inputSchema, execute: () => ({ success: true }) } } });
    expect(() => declaration(standard({ type: 'object', properties: { value: { type: 'string', pattern: '^abc' } } })))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.value.pattern' }));
    expect(() => declaration({ type: 'object', oneOf: [{ type: 'object' }] }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.oneOf' }));
    let getterCalls = 0;
    const nested = { get '~standard'() { getterCalls++; return standard({ type: 'object' })['~standard']; } };
    expect(() => declaration({ type: 'object', oneOf: [nested] }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.oneOf[0].~standard' }));
    expect(getterCalls).toBe(0);
  });

  it('accepts an arbitrary JSON field and requires a declared shape for a published Ref', () => {
    const ordinary = compileToolParameters(exportSchema({ type: 'object', properties: { body: {} } }));
    expect(ordinary).toMatchObject({ ok: true, contract: { schema: { properties: { body: {} } } } });
    expect(compileValueSchema({})).toMatchObject({ ok: false, issue: { code: 'PARAMETER_DECLARATION_INVALID', path: '$' } });
  });

  it('preserves property and default data with tilde-prefixed names', () => {
    const input = {
      type: 'object', properties: { '~kind': { type: 'string', default: { '~kind': 'user value' } } },
      required: ['~kind'], additionalProperties: false,
    };
    expect(exportSchema(input)).toEqual(input);
  });

  it('rejects hidden author-library fields as non-JSON and accepts a portable business structure', () => {
    const raw = { type: 'object', properties: { path: { type: 'string' } } };
    for (const key of ['~kind', '~refine', '~metadata']) {
      const rule = Object.defineProperty({ ...raw.properties.path }, key, { value: 'not part of JSON' });
      expect(() => exportSchema({ ...raw, properties: { path: rule } })).toThrow(expect.objectContaining({
        code: 'TOOL_SCHEMA_INVALID', path: '$.properties.path.' + key,
      }));
    }
    const defaultValue = Object.defineProperty({}, '~kind', { value: 'String' });
    expect(() => exportSchema({ type: 'object', properties: { item: { default: defaultValue } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.item.default.~kind' }));
    const field = { type: 'object' };
    const input = { type: 'object', properties: { item: field } };
    expect(compileToolParameters(exportSchema(input))).toMatchObject({ ok: true });
    const altered = Object.defineProperty({ ...field }, '~unsafe', { value: true });
    expect(() => exportSchema({ ...input, properties: { item: altered } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.item.~unsafe' }));
  });

  it('preserves 2020-12 tuple positions and array data', () => {
    const seat = {
      type: 'array', description: 'Seat', default: ['A', 12, []], enum: [['A', 12, []], ['B', 3, []]],
      prefixItems: [{ type: 'string', description: 'Row' }, { type: 'integer', minimum: 1 }, { type: 'array', items: false, minItems: 0 }],
      items: false, minItems: 3,
    };
    expect(exportSchema(seat)).toEqual(seat);
    const result = compileValueSchema(exportSchema(seat));
    if (!result.ok) throw new Error(result.issue.message);
    expect(result.validate(['A', 12, []])).toBeUndefined();
    expect(result.validate(['A', 12, [], 1])).toBeDefined();
  });

  it('charges structural commas only for validated exported keys at the byte boundary', () => {
    const input = { type: 'object', properties: { entry: { type: 'string', description: '' } }, additionalProperties: true };
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    input.properties.entry.description = 'x'.repeat(64 * 1024 - bytes(input));
    const exported = exportSchema(input);
    expect(bytes(exported)).toBe(64 * 1024);
    expect(exported.properties).toEqual({ entry: { type: 'string', description: input.properties.entry.description } });

    input.properties.entry.description += 'x';
    expect(() => exportSchema(input)).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));
    let reads = 0;
    Object.defineProperty(input.properties.entry, '~unknown', { get() { reads++; return true; } });
    expect(() => exportSchema(input)).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.entry.~unknown' }));
    expect(reads).toBe(0);
  });

  it('counts a synthesized string type as one value at the exact node boundary', () => {
    const values = Array.from({ length: 4_994 }, (_, index) => index.toString(36));
    const input = { type: 'object', properties: { choice: { enum: values } } };
    expect(exportSchema(input).properties).toEqual({ choice: { enum: values, type: 'string' } });
    values.push('extra');
    expect(() => exportSchema(input)).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));
  });

  it('charges the draft marker against the exporter budget before removing it', () => {
    const input = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'string', description: '' };
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const exportedBytes = bytes(exportSchema(input));
    input.description = 'x'.repeat(64 * 1024 - exportedBytes);
    expect(bytes(input)).toBeGreaterThan(64 * 1024);
    expect(() => exportSchema(input)).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));
  });

  it('does not invoke getters and rejects symbols, malformed descriptors, and cycles', () => {
    let reads = 0;
    const getterSchema = { type: 'object', get description() { reads++; return 'unsafe'; }, properties: {} };
    expect(() => exportSchema(getterSchema)).toThrowError(expect.objectContaining({
      code: 'TOOL_SCHEMA_INVALID', path: '$.description',
    }));
    expect(reads).toBe(0);

    const symbolSchema = { type: 'object', properties: {} };
    Object.defineProperty(symbolSchema, Symbol('hidden'), { value: true });
    expect(() => exportSchema(symbolSchema)).toThrowError(expect.objectContaining({
      code: 'TOOL_SCHEMA_INVALID', path: '$',
    }));

    const cycle: { type: string; properties: Record<string, unknown> } = { type: 'object', properties: {} };
    cycle.properties.self = cycle;
    expect(() => exportSchema(cycle)).toThrowError(expect.objectContaining({
      code: 'TOOL_SCHEMA_INVALID', path: '$.properties.self',
    }));

    const customArray = Object.setPrototypeOf(['x'], {});
    const customArraySchema = { type: 'object', properties: { mode: { type: 'string', enum: customArray } } };
    expect(() => exportSchema(customArraySchema)).toThrowError(expect.objectContaining({
      code: 'TOOL_SCHEMA_INVALID', path: '$.properties.mode.enum',
    }));

    const sparseArray = new Array(2);
    const sparseSchema = { type: 'object', properties: { value: { type: 'array', items: { type: 'string' }, default: sparseArray } } };
    expect(() => exportSchema(sparseSchema)).toThrowError(expect.objectContaining({
      code: 'TOOL_SCHEMA_INVALID', path: '$.properties.value.default',
    }));

    const longKey = 'path'.repeat(100);
    const longPathSchema = { type: 'object', properties: {} as Record<string, unknown> };
    Object.defineProperty(longPathSchema.properties, longKey, { get: () => 'must not run', enumerable: true });
    try {
      exportSchema(longPathSchema);
      throw new Error('expected invalid descriptor');
    } catch (error) {
      expect(error).toMatchObject({ code: 'TOOL_SCHEMA_INVALID' });
      expect((error as Error & { path: string }).path.length).toBeLessThanOrEqual(240);
      expect(reads).toBe(0);
    }
  });

  it('bounds Schema depth, node count, and UTF-8 bytes', () => {
    let nested: unknown = { type: 'string' };
    for (let i = 0; i < 30; i++) nested = { type: 'object', properties: { child: nested } };
    expect(() => exportSchema(nested)).toThrowError(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));

    const properties = Object.fromEntries(Array.from({ length: 2600 }, (_, i) => [`p${i}`, { type: 'string' }]));
    expect(() => exportSchema({ type: 'object', properties })).toThrowError(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));

    const large = { type: 'object', properties: { value: { type: 'string', description: 'x'.repeat(70_000) } } };
    expect(() => exportSchema(large)).toThrowError(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));
  });

  it('returns a fresh immutable JSON copy without freezing the author library object', () => {
    const input = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
    const first = exportSchema(input);
    const second = exportSchema(input);
    expect(first).not.toBe(input);
    expect(first).not.toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);
    expect(Object.isFrozen(input.properties.path)).toBe(false);
  });

  const vectors = schemaContractVectors as {
    toolSchemas: Array<Record<string, any>>;
    valueSchemas: Array<Record<string, any>>;
  };

  it.each(vectors.toolSchemas.map(vector => [vector.name, vector]))(
    'matches shared tool schema vector %s',
    (_name, vector) => {
      if (vector.name === 'invalid-type-array-nullable') {
        expect(compileToolParameters(vector.schema)).toMatchObject({
          ok: false,
          issue: { code: 'PARAMETER_DECLARATION_INVALID', path: '$.properties.label.type' },
        });
        const exported = exportSchema(vector.schema);
        expect(exported).toEqual({
          type: 'object',
          properties: { label: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
        });
        const compiled = compileToolParameters(exported);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error('Expected normalized nullable tool schema');
        expect(compiled.contract.validateResolvedInput({ label: 'ok' }).ok).toBe(true);
        expect(compiled.contract.validateResolvedInput({ label: null }).ok).toBe(true);
        expect(compiled.contract.validateResolvedInput({ label: 1 }).ok).toBe(false);
        return;
      }
      if (vector.expect !== 'valid') {
        const exported = exportSchema(vector.schema);
        const compiled = compileToolParameters(exported);
        expect(compiled).toMatchObject({
          ok: false,
          issue: { code: vector.expect === 'unsupported' ? 'PARAMETER_DECLARATION_UNSUPPORTED' : 'PARAMETER_DECLARATION_INVALID' },
        });
        return;
      }
      const exported = exportSchema(vector.schema);
      const compiled = compileToolParameters(exported);
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) throw new Error('Expected valid tool schema vector');
      for (const input of vector.validInputs) expect(compiled.contract.validateResolvedInput(input).ok).toBe(true);
      for (const input of vector.invalidInputs) expect(compiled.contract.validateResolvedInput(input).ok).toBe(false);
      if (vector.preserveExact !== undefined) {
        expect(compiled.contract.validateResolvedInput(vector.preserveExact)).toEqual({ ok: true, value: vector.preserveExact });
      }
      if (vector.sdkExtraOk !== undefined) {
        expect(exported.additionalProperties).toBe(vector.schema.additionalProperties);
        expect(compiled.contract.schema.additionalProperties).toBe(vector.sdkExtraOk);
        expect(compiled.contract.validateResolvedInput({ a: 'ok', extra: 1 }).ok).toBe(vector.sdkExtraOk);
      }
    },
  );

  it.each(vectors.valueSchemas.map(vector => [vector.name, vector]))(
    'matches shared value schema vector %s',
    (_name, vector) => {
      if (vector.name === 'invalid-type-array-value') {
        expect(compileValueSchema(vector.schema)).toMatchObject({
          ok: false,
          issue: { code: 'PARAMETER_DECLARATION_INVALID', path: '$.type' },
        });
        const exported = exportSchema(vector.schema);
        expect(exported).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
        const compiled = compileValueSchema(exported);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) throw new Error('Expected normalized nullable value schema');
        expect(compiled.validate('ok')).toBeUndefined();
        expect(compiled.validate(null)).toBeUndefined();
        expect(compiled.validate(1)).toBeDefined();
        return;
      }
      const exported = exportSchema(vector.schema);
      const compiled = compileValueSchema(exported);
      if (vector.expect !== 'valid') {
        const code = vector.expect === 'unsupported' ? 'PARAMETER_DECLARATION_UNSUPPORTED' : 'PARAMETER_DECLARATION_INVALID';
        expect(compiled).toMatchObject({ ok: false, issue: { code } });
        if (vector.issuePath) {
          expect(compiled).toMatchObject({ issue: { path: vector.issuePath } });
        }
        return;
      }
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) throw new Error('Expected valid Ref value schema vector');
      for (const [values, ok] of [[vector.validValues, true], [vector.invalidValues, false]] as const) {
        for (const value of values) {
          expect(compiled.validate(value) === undefined).toBe(ok);
        }
      }
    },
  );

  it('strips title, $comment, and examples only at schema positions while preserving same-named business properties and data', () => {
    const view = defineViewType<object>()({
      name: 'Annotated',
      multiplicity: 'single',
      tools: {
        save: {
          description: 'Save document',
          inputSchema: standard({
            title: 'SaveInput',
            $comment: 'Root comment',
            examples: [{ title: 'hello', $comment: 'c', examples: ['x'], $schema: 'v1' }],
            type: 'object',
            properties: {
              title: { type: 'string', title: 'Document Title', $comment: 'Title field', examples: ['Readme'] },
              $comment: { type: 'string', $comment: 'Comment field' },
              examples: {
                type: 'array',
                examples: [['a']],
                items: { type: 'string', title: 'Example item', examples: ['a'] },
              },
              $schema: { type: 'string', title: 'User schema field' },
              nested: {
                type: 'object',
                title: 'Nested',
                properties: {
                  fixed: {
                    const: { title: 123, $comment: false, examples: 'literal', $schema: 'not-a-dialect' },
                    title: 'Constant',
                  },
                  choice: {
                    enum: [{ title: 'a', $comment: 'b', examples: [1], $schema: 's' }],
                    examples: [{ title: 'a', $comment: 'b', examples: [1], $schema: 's' }],
                  },
                  fallback: {
                    type: 'object',
                    default: { title: 'd', $comment: 'c', examples: [2], $schema: 'x' },
                    $comment: 'Has default',
                  },
                  tuple: {
                    type: 'array',
                    prefixItems: [
                      { type: 'string', title: 'First' },
                      { type: 'integer', $comment: 'Second', examples: [1] },
                    ],
                    items: false,
                    minItems: 2,
                  },
                  union: {
                    anyOf: [
                      { type: 'string', title: 'Text' },
                      { type: 'null', $comment: 'Empty', examples: [null] },
                    ],
                  },
                },
              },
            },
            required: ['title', '$comment', 'examples', '$schema'],
            additionalProperties: false,
          }),
          execute: () => ({ success: true }),
        },
      },
    });
    const { inputSchema } = view.tools.save;
    expect(inputSchema).not.toHaveProperty('title');
    expect(inputSchema).not.toHaveProperty('$comment');
    expect(inputSchema).not.toHaveProperty('examples');
    expect(inputSchema).not.toHaveProperty('$schema');
    const props = inputSchema.properties as Record<string, any>;
    expect(Object.keys(props).sort()).toEqual(['$comment', '$schema', 'examples', 'nested', 'title']);
    expect(props.title).toEqual({ type: 'string' });
    expect(props.$comment).toEqual({ type: 'string' });
    expect(props.examples).toEqual({ type: 'array', items: { type: 'string' } });
    expect(props.$schema).toEqual({ type: 'string' });
    expect(props.nested.properties.fixed).toEqual({
      const: { title: 123, $comment: false, examples: 'literal', $schema: 'not-a-dialect' },
    });
    expect(props.nested.properties.choice).toEqual({
      enum: [{ title: 'a', $comment: 'b', examples: [1], $schema: 's' }],
    });
    expect(props.nested.properties.fallback).toEqual({
      type: 'object',
      default: { title: 'd', $comment: 'c', examples: [2], $schema: 'x' },
    });
    expect(props.nested.properties.tuple.prefixItems).toEqual([{ type: 'string' }, { type: 'integer' }]);
    expect(props.nested.properties.union.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);

    // Ref valueSchema entry also strips annotations and preserves business names/data.
    const { refs: [captured] } = collectFrameRefs(({ ref }) => {
      ref('doc', { title: 'a', $comment: 'b', examples: ['c'], $schema: 'd' }, {
        schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          title: 'DocRef',
          $comment: 'Ref comment',
          examples: [{ title: 'x', $comment: 'y', examples: [], $schema: 'z' }],
          type: 'object',
          properties: {
            title: { type: 'string', title: 'T' },
            $comment: { type: 'string', $comment: 'C' },
            examples: { type: 'array', items: { type: 'string' }, examples: [['e']] },
            $schema: { type: 'string' },
          },
          required: ['title', '$comment', 'examples', '$schema'],
          additionalProperties: false,
        },
      });
    }, createFrameCopier());
    expect(captured!.valueSchema).not.toHaveProperty('title');
    expect(captured!.valueSchema).not.toHaveProperty('$comment');
    expect(captured!.valueSchema).not.toHaveProperty('examples');
    expect(Object.keys((captured!.valueSchema as any).properties).sort()).toEqual(['$comment', '$schema', 'examples', 'title']);

    // Invalid annotation types at schema positions fail with TOOL_SCHEMA_INVALID at exact field path.
    expect(() => exportSchema({ type: 'object', properties: { v: { type: 'string', title: 123 } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.v.title' }));
    expect(() => exportSchema({ type: 'object', properties: { v: { type: 'string', $comment: false } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.v.$comment' }));
    expect(() => exportSchema({ type: 'object', properties: { v: { type: 'string', examples: 'bad' } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.v.examples' }));

    // Unsupported keywords & nested $schema remain rejected with TOOL_SCHEMA_UNSUPPORTED at original path.
    const declare = (inputSchema: any) => defineViewType<object>()({
      name: 'Unsupported', multiplicity: 'single',
      tools: { run: { description: 'run', inputSchema, execute: () => ({ success: true }) } },
    });
    expect(() => declare({ type: 'object', properties: { v: { type: 'string', $schema: 'https://json-schema.org/draft/2020-12/schema' } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.v.$schema' }));
    expect(() => declare({ type: 'object', properties: { v: { type: 'string', pattern: '^[a-z]+$' } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.v.pattern' }));
    expect(() => declare({ type: 'object', properties: { v: { type: 'object', additionalProperties: { type: 'string' } } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.v.additionalProperties' }));
    expect(() => declare({ type: 'object', properties: { v: { $ref: '#/$defs/x' } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.v.$ref' }));
  });

  it('normalizes binary nullable type arrays with strict JSON Schema 2020-12 truth-table equivalence and enum/const semantics', () => {
    // Preserves order for [T, "null"] and ["null", T] across all 6 Core non-null types.
    expect(exportSchema({ type: ['string', 'null'], minLength: 2, description: 'Name' })).toEqual({
      description: 'Name',
      anyOf: [{ type: 'string', minLength: 2 }, { type: 'null' }],
    });
    expect(exportSchema({ type: ['null', 'string'], minLength: 2, description: 'Name' })).toEqual({
      description: 'Name',
      anyOf: [{ type: 'null' }, { type: 'string', minLength: 2 }],
    });

    const cases: Array<{ name: string; schema: Record<string, unknown>; valid: unknown[]; invalid: unknown[] }> = [
      {
        name: 'nullable string with enum excluding null',
        schema: { type: ['string', 'null'], minLength: 2, enum: ['ab'] },
        valid: ['ab'],
        invalid: [null, 'a', 'cd', 123],
      },
      {
        name: 'nullable string with enum including null',
        schema: { type: ['null', 'string'], minLength: 2, enum: ['ab', null], default: null },
        valid: ['ab', null],
        invalid: ['a', 'cd', 123],
      },
      {
        name: 'nullable string with enum shorter than minLength plus null',
        schema: { type: ['string', 'null'], minLength: 2, enum: ['a', null] },
        valid: [null],
        invalid: ['a', 'ab', 123],
      },
      {
        name: 'nullable string with unicode minLength',
        schema: { type: ['string', 'null'], minLength: 2 },
        valid: [null, '😀a', '中文', 'a\u0301'],
        invalid: ['', 'a', '😀', 123],
      },
      {
        name: 'nullable const null',
        schema: { type: ['string', 'null'], const: null },
        valid: [null],
        invalid: ['abc', '', 3],
      },
      {
        name: 'nullable const string',
        schema: { type: ['string', 'null'], const: 'abc' },
        valid: ['abc'],
        invalid: [null, 'def', 3],
      },
      {
        name: 'nullable const disjoint number (compiles, empty intersection)',
        schema: { type: ['string', 'null'], const: 3 },
        valid: [],
        invalid: [3, 'abc', null],
      },
      {
        name: 'nullable integer',
        schema: { type: ['integer', 'null'], minimum: 1, maximum: 5 },
        valid: [1, 5, null],
        invalid: [0, 6, 1.5, '1'],
      },
      {
        name: 'nullable number',
        schema: { type: ['null', 'number'], minimum: -1.5, maximum: 2.5 },
        valid: [-1.5, 0.25, 2.5, null],
        invalid: [-2, 3, '0'],
      },
      {
        name: 'nullable boolean',
        schema: { type: ['boolean', 'null'] },
        valid: [true, false, null],
        invalid: [0, 'true'],
      },
      {
        name: 'nullable object with nested nullable fields and stripped annotations',
        schema: {
          type: ['object', 'null'],
          title: 'OptObj',
          properties: { a: { type: ['string', 'null'], minLength: 1, title: 'Field A' } },
          required: ['a'],
          additionalProperties: false,
          default: null,
        },
        valid: [null, { a: 'ok' }, { a: null }],
        invalid: [{}, { a: '' }, { a: 'ok', extra: 1 }, 42],
      },
      {
        name: 'nullable array and tuple',
        schema: {
          type: ['array', 'null'],
          prefixItems: [{ type: ['string', 'null'] }, { type: 'integer', minimum: 0 }],
          items: false,
          minItems: 2,
        },
        valid: [null, ['ok', 0], [null, 3]],
        invalid: [[], ['ok'], ['ok', -1], ['ok', 1, true]],
      },
    ];

    for (const entry of cases) {
      // Ref root / value schema entry
      const exported = exportSchema(entry.schema);
      const compiledValue = compileValueSchema(exported);
      expect(compiledValue.ok, entry.name).toBe(true);
      if (!compiledValue.ok) throw new Error(compiledValue.issue.message);
      for (const value of entry.valid) expect(compiledValue.validate(value), `${entry.name} valid ${JSON.stringify(value)}`).toBeUndefined();
      for (const value of entry.invalid) expect(compiledValue.validate(value), `${entry.name} invalid ${JSON.stringify(value)}`).toBeDefined();

      // Tool nested property entry
      const compiledTool = compileToolParameters(exportSchema({
        type: 'object',
        properties: { field: entry.schema },
        required: ['field'],
        additionalProperties: false,
      }));
      expect(compiledTool.ok, `${entry.name} tool`).toBe(true);
      if (!compiledTool.ok) throw new Error(compiledTool.issue.message);
      for (const value of entry.valid) expect(compiledTool.contract.validateResolvedInput({ field: value }).ok).toBe(true);
      for (const value of entry.invalid) expect(compiledTool.contract.validateResolvedInput({ field: value }).ok).toBe(false);
    }

    // Out-of-domain enum rejected at declaration time pointing to .enum.
    const declare = (inputSchema: any) => defineViewType<object>()({
      name: 'NullableChecks', multiplicity: 'single',
      tools: { run: { description: 'run', inputSchema, execute: () => ({ success: true }) } },
    });
    expect(() => declare({ type: 'object', properties: { s: { type: ['string', 'null'], enum: [123] } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.s.enum' }));
    expect(() => declare({ type: 'object', properties: { n: { type: ['integer', 'null'], enum: [1.5, null] } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.n.enum' }));
    expect(() => collectFrameRefs(({ ref }) => {
      ref('bad_enum', null, { schema: { type: ['string', 'null'], enum: [123] } as any });
    }, createFrameCopier())).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: 'Ref bad_enum.schema.enum' }));

    // default: null when enum excludes null is rejected at .default.
    expect(() => declare({ type: 'object', properties: { s: { type: ['string', 'null'], minLength: 2, enum: ['ab'], default: null } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.s.default' }));

    // Tool root nullable object rejected at $.type, while Ref root nullable object succeeds.
    expect(() => declare({ type: ['object', 'null'], properties: { a: { type: 'string' } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.type' }));
    const { refs: [nullableObjRef] } = collectFrameRefs(({ ref }) => {
      ref('maybe_obj', null, { schema: { type: ['object', 'null'], properties: { a: { type: 'string' } } } as any });
    }, createFrameCopier());
    expect(nullableObjRef!.valueSchema).toEqual({
      anyOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'null' }],
    });

    // Non-equivalent array types or same-node anyOf forms stay rejected at .type.
    for (const badField of [
      { type: ['string', 'number', 'null'] },
      { type: ['null', 'null'] },
      { type: ['string', 'string'] },
      { type: ['string', 'number'] },
      { type: ['string', 'null'], anyOf: [{ type: 'string' }] },
    ]) {
      expect(() => declare({ type: 'object', properties: { bad: badField } }))
        .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.bad.type' }));
    }

    // Unsupported keywords on binary nullable nodes or inside relocated subtrees report exact original author paths.
    for (const [schemaField, expectedPath] of [
      [{ type: ['string', 'null'], pattern: '^a' }, '$.properties.value.pattern'],
      [{ type: ['string', 'null'], $ref: '#/$defs/x' }, '$.properties.value.$ref'],
      [{ type: ['string', 'null'], $schema: 'https://json-schema.org/draft/2020-12/schema' }, '$.properties.value.$schema'],
      [{ type: ['string', 'null'], minimum: 1 }, '$.properties.value.minimum'],
      [{ type: ['object', 'null'], additionalProperties: { type: 'string' } }, '$.properties.value.additionalProperties'],
      [{ type: ['null', 'object'], additionalProperties: { type: 'string' } }, '$.properties.value.additionalProperties'],
      [{ type: ['object', 'null'], properties: { child: { type: 'string', pattern: '^a' } } }, '$.properties.value.properties.child.pattern'],
      [{ type: ['null', 'array'], items: { $ref: '#/$defs/x' } }, '$.properties.value.items.$ref'],
      [{ type: ['array', 'null'], prefixItems: [{ type: 'string' }, { type: 'string', pattern: '^a' }], items: false, minItems: 2 }, '$.properties.value.prefixItems[1].pattern'],
      // Nested nullable inside nullable preserves exact author path without synthetic anyOf segments.
      [{ type: ['object', 'null'], properties: { inner: { type: ['object', 'null'], properties: { child: { type: 'string', pattern: '^a' } } } } }, '$.properties.value.properties.inner.properties.child.pattern'],
      // Authored anyOf inside a nullable parent keeps its real authored anyOf segment while omitting the parent's synthetic one.
      [{ type: ['object', 'null'], properties: { union: { anyOf: [{ type: 'string', pattern: '^a' }, { type: 'number' }] } } }, '$.properties.value.properties.union.anyOf[0].pattern'],
      // Nullable inside an authored anyOf keeps the outer authored anyOf segment and omits the child's synthetic one.
      [{ anyOf: [{ type: ['object', 'null'], properties: { child: { type: 'string', pattern: '^a' } } }, { type: 'number' }] }, '$.properties.value.anyOf[0].properties.child.pattern'],
      // Control: plain authored anyOf keeps its real anyOf segment.
      [{ anyOf: [{ type: 'string', pattern: '^a' }] }, '$.properties.value.anyOf[0].pattern'],
    ] as const) {
      expect(() => declare({ type: 'object', properties: { value: schemaField } }))
        .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_UNSUPPORTED', path: expectedPath }));
    }

    // Relocated invalid rules (e.g. non-boolean non-object additionalProperties, bad bounds, missing required) also report exact author paths.
    expect(() => declare({ type: 'object', properties: { value: { type: ['object', 'null'], additionalProperties: 'bad' } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.value.additionalProperties' }));
    expect(() => declare({ type: 'object', properties: { value: { type: ['object', 'null'], properties: { child: { type: 'string', minLength: -1 } } } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.value.properties.child.minLength' }));
    expect(() => declare({ type: 'object', properties: { value: { type: ['string', 'null'], minLength: -1 } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: '$.properties.value.minLength' }));

    // Ref root nullable object with unsupported child keyword preserves Ref data.schema author path without synthetic anyOf[0].
    expect(() => collectFrameRefs(({ ref }) => {
      ref('data', null, { schema: { type: ['object', 'null'], properties: { child: { type: 'string', pattern: '^a' } } } as any });
    }, createFrameCopier())).toThrow(expect.objectContaining({
      code: 'TOOL_SCHEMA_UNSUPPORTED',
      path: 'Ref data.schema.properties.child.pattern',
    }));
    expect(() => collectFrameRefs(({ ref }) => {
      ref('data', null, { schema: { type: ['string', 'null'], $ref: '#/$defs/x' } as any });
    }, createFrameCopier())).toThrow(expect.objectContaining({
      code: 'TOOL_SCHEMA_UNSUPPORTED',
      path: 'Ref data.schema.$ref',
    }));
  });

  it('enforces independent input and output depth, node, and byte budgets', () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

    // 1. Oversized annotations cannot escape the input budget.
    expect(() => exportSchema({ type: 'object', properties: { v: { type: 'string', title: 'x'.repeat(66_000) } } }))
      .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));
    expect(() => exportSchema({
      type: 'object',
      properties: { v: { type: 'string', examples: Array.from({ length: 5_000 }, (_, i) => String(i)) } },
    })).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));

    // 2. Both input and output individually fit within 24 depth / 5,000 nodes / 64 KiB,
    //    even though input + output combined exceed both 64 KiB and 5,000 nodes.
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      props[`f_${i}`] = {
        type: ['string', 'null'],
        title: `Field ${i}`,
        description: 'd'.repeat(2_000),
      };
    }
    const largeValid = { type: 'object', properties: props, additionalProperties: false };
    const inputBytes = bytes(largeValid);
    expect(inputBytes).toBeGreaterThan(40 * 1024);
    expect(inputBytes).toBeLessThan(64 * 1024);
    const exportedLarge = exportSchema(largeValid);
    const outputBytes = bytes(exportedLarge);
    expect(outputBytes).toBeGreaterThan(40 * 1024);
    expect(outputBytes).toBeLessThan(64 * 1024);
    expect(inputBytes + outputBytes).toBeGreaterThan(64 * 1024);
    expect(compileToolParameters(exportedLarge)).toMatchObject({ ok: true });

    // Also verify independent node budget (input > 2,000 nodes, output > 3,000 nodes, sum > 5,000, both < 5,000).
    const nodeProps: Record<string, unknown> = {};
    for (let i = 0; i < 520; i++) {
      nodeProps[`n_${i}`] = { type: ['string', 'null'] };
    }
    const nodeValid = { type: 'object', properties: nodeProps, additionalProperties: false };
    const exportedNodes = exportSchema(nodeValid);
    expect(compileToolParameters(exportedNodes)).toMatchObject({ ok: true });

    // 3. Input at depth 23–24 pushed past MAX_DEPTH = 24 by anyOf rewrite (+2 depth) fails output budget.
    let deepLeaf: Record<string, unknown> = { type: 'string' };
    // Root(0) -> properties(1) -> wrapper(2) -> [rewritten anyOf(3) -> branch(4)] -> properties(5) -> ...
    // Build depth 23 input inside a nullable object so input depth === 23 (valid <= 24) and output depth === 25 (> 24).
    for (let i = 0; i < 9; i++) {
      deepLeaf = { type: 'object', properties: { child: deepLeaf } };
    }
    // deepLeaf itself has internal depth 19 (9*2 + 1 for 'string').
    // Wrapping in { type: 'object', properties: { wrapper: { type: ['object', 'null'], properties: { inner: deepLeaf } } } }
    // Input depths: root=0, properties=1, wrapper=2, properties=3, inner=4, deepLeaf string = 4 + 19 = 23 <= 24.
    // Output depths: wrapper -> anyOf=3 -> branch=4 -> properties=5 -> inner=6 -> deepLeaf string = 6 + 19 = 25 > 24!
    const depthOverflow = {
      type: 'object',
      properties: {
        wrapper: {
          type: ['object', 'null'],
          properties: { inner: deepLeaf },
        },
      },
    };
    expect(() => exportSchema(depthOverflow)).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));

    // 4. Input < 64 KiB whose rewritten anyOf output exceeds 64 KiB fails output budget.
    const byteOverflowProps: Record<string, unknown> = {};
    for (let i = 0; i < 1_050; i++) {
      byteOverflowProps[`k_${String(i).padStart(4, '0')}`] = { type: ['string', 'null'] };
    }
    const byteOverflow = { type: 'object', properties: byteOverflowProps };
    expect(bytes(byteOverflow)).toBeLessThan(64 * 1024);
    expect(() => exportSchema(byteOverflow)).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_CAPACITY' }));
  });
});

it('checks Ref IDs and preserves the declared Schema while formatting simple local markers', () => {
  const targets: string[] = [];
  const person = standard({ type: 'object', properties: { 'display.name': { type: 'string' } }, required: ['display.name'] }, targets);
  const payload = { 'display.name': '小梅' };
  const options = { schema: person } as const;
  const listOptions = { schema: standard({ type: 'array', items: { type: 'object' } }) } as const;
  const { refs: [captured, array, typed] } = collectFrameRefs(({ ref }) => {
    for (const id of ['2fa', 'items[0]', 'items.name', '$note', '名字']) {
      expect(() => ref(id, payload, options)).toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: 'Ref ' + id }));
    }
    const published = ref('_person2', payload, options);
    expect(published.link('小梅')).toBe('[小梅](_person2:object)');
    const list = ref('people', [payload], listOptions);
    expect(list.link('People')).toBe('[People](people:object[])');
    const typedRoot = ref('team', [payload], { ...listOptions });
    expect(typedRoot.link('Team')).toBe('[Team](team:object[])');
    expect(typedRoot.link('小梅', 0)).toBe('[小梅](team[0]:object)');
    expect(() => ref('person', payload, { ...options, itemType: 'Person' } as typeof options))
      .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: 'Ref person.options' }));
    expect(list.link('小梅', 0)).toBe('[小梅](people[0]:object)');
    expect(list.link('First [note]\nNext', 0)).toBe('[First \\[note\\]&#10;Next](people[0]:object)');
    expect(() => list.link('Missing', 1)).toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID' }));
  }, createFrameCopier());
  expect(targets).toEqual(['draft-2020-12']);
  expect(captured).toMatchObject({
    id: '_person2', value: payload,
    valueSchema: { type: 'object', properties: { 'display.name': { type: 'string' } } },
  });
  expect(captured).not.toHaveProperty('refType');
  expect(array).toMatchObject({ id: 'people' });
  expect(typed).toMatchObject({ id: 'team' });
});

describe('Ref Markdown link type annotations', () => {
  const SAFE_TYPE_EXPR = /^[A-Za-z0-9_?,\[\]]+$/;
  const PersonSchema = {
    title: 'Person',
    type: 'object',
    properties: {
      email: { type: 'string', title: 'Primary Email (Display)' },
      tags: { type: 'array', items: { type: 'string', title: 'Tag With Spaces' } },
    },
    required: ['email'],
    additionalProperties: false,
  } as const;
  const OrgSchema = {
    title: 'Org',
    type: 'object',
    properties: { name: { type: 'string' } },
    required: ['name'],
  } as const;

  function assertSafeRefLink(link: string, expectedLocalPath: string, expectedType: string) {
    const match = /^\[[^\]]*\]\(([^)]+)\)$/.exec(link);
    expect(match).not.toBeNull();
    const dest = match![1]!;
    const colonParts = dest.split(':');
    expect(colonParts).toHaveLength(2);
    expect(colonParts[0]).toBe(expectedLocalPath);
    expect(colonParts[1]).toBe(expectedType);
    expect(colonParts[1]).toMatch(SAFE_TYPE_EXPR);
    expect(dest).not.toMatch(/[\s|()<>]/);
  }

  it('derives named objects, scalars, 1D/2D homogeneous arrays, tuples, nullable, anyOf, and const/enum types', () => {
    const personValue = { email: 'a@example.test' };
    const orgValue = { name: 'Acme' };
    const { refs } = collectFrameRefs(({ ref }) => {
      // Named object + untitled scalars/object
      const selected = ref('selected', personValue, { schema: PersonSchema });
      assertSafeRefLink(selected.link('当前联系人'), 'selected', 'Person');

      const strRef = ref('label', 'hi', { schema: { type: 'string' } });
      assertSafeRefLink(strRef.link('L'), 'label', 'string');
      const numRef = ref('count', 1.5, { schema: { type: 'number' } });
      assertSafeRefLink(numRef.link('N'), 'count', 'number');
      const intRef = ref('age', 10, { schema: { type: 'integer' } });
      assertSafeRefLink(intRef.link('I'), 'age', 'number');
      const boolRef = ref('flag', true, { schema: { type: 'boolean' } });
      assertSafeRefLink(boolRef.link('B'), 'flag', 'boolean');
      const nullRef = ref('empty_val', null, { schema: { type: 'null' } });
      assertSafeRefLink(nullRef.link('Null'), 'empty_val', 'null');
      const rawObjRef = ref('raw', { a: 1 }, { schema: { type: 'object' } });
      assertSafeRefLink(rawObjRef.link('Raw'), 'raw', 'object');
      const namedScalar = ref('memo_id', 'm-1', { schema: { title: 'MemoryId', type: 'string' } });
      assertSafeRefLink(namedScalar.link('ID'), 'memo_id', 'MemoryId');

      // Homogeneous 1D & 2D arrays (outer array title never swallows [])
      const people = ref('people', [personValue], {
        schema: { title: 'PeopleList', type: 'array', items: PersonSchema },
      });
      assertSafeRefLink(people.link('全部联系人'), 'people', 'Person[]');
      assertSafeRefLink(people.link('第一项', 0), 'people[0]', 'Person');

      const matrix = ref('groups', [[personValue]], {
        schema: { type: 'array', items: { title: 'Group', type: 'array', items: PersonSchema } },
      });
      assertSafeRefLink(matrix.link('Groups'), 'groups', 'Person[][]');
      assertSafeRefLink(matrix.link('Group 0', 0), 'groups[0]', 'Person[]');

      const tags = ref('tags', ['a'], { schema: { type: 'array', items: { type: 'string' } } });
      assertSafeRefLink(tags.link('Tags'), 'tags', 'string[]');
      assertSafeRefLink(tags.link('First', 0), 'tags[0]', 'string');

      // Fixed tuples (untitled, named, empty, and out-of-bounds element fallback)
      const tuple = ref('pair', [personValue, 42], {
        schema: { type: 'array', items: false, prefixItems: [PersonSchema, { type: 'integer' }], minItems: 2 },
      });
      assertSafeRefLink(tuple.link('Pair'), 'pair', '[Person,number]');
      assertSafeRefLink(tuple.link('Who', 0), 'pair[0]', 'Person');
      assertSafeRefLink(tuple.link('Score', 1), 'pair[1]', 'number');

      const namedTuple = ref('named_pair', [personValue, 42], {
        schema: { title: 'ScorePair', type: 'array', items: false, prefixItems: [PersonSchema, { type: 'number' }], minItems: 2 },
      });
      assertSafeRefLink(namedTuple.link('Named'), 'named_pair', 'ScorePair');
      assertSafeRefLink(namedTuple.link('First', 0), 'named_pair[0]', 'Person');

      const emptyTuple = ref('empty_tuple', [], {
        schema: { type: 'array', items: false, minItems: 0 },
      });
      assertSafeRefLink(emptyTuple.link('Empty'), 'empty_tuple', '[]');

      const oobTuple = ref('oob_tuple', [personValue, 'extra'], {
        schema: { type: 'array', items: false, prefixItems: [PersonSchema], minItems: 1 },
      });
      assertSafeRefLink(oobTuple.link('Extra', 1), 'oob_tuple[1]', 'unknown');

      // Nullable type: [T, 'null'] & ['null', T] & anyOf equivalence (no ??)
      const nullablePersonA = ref('maybe_a', null, {
        schema: { ...PersonSchema, type: ['object', 'null'] as const },
      });
      const nullablePersonB = ref('maybe_b', personValue, {
        schema: { ...PersonSchema, type: ['null', 'object'] as const },
      });
      const nullablePersonC = ref('maybe_c', null, {
        schema: { anyOf: [PersonSchema, { type: 'null' }] },
      });
      const nestedNullable = ref('maybe_d', null, {
        schema: { anyOf: [{ anyOf: [PersonSchema, { type: 'null' }] }, { type: 'null' }] },
      });
      assertSafeRefLink(nullablePersonA.link('A'), 'maybe_a', 'Person?');
      assertSafeRefLink(nullablePersonB.link('B'), 'maybe_b', 'Person?');
      assertSafeRefLink(nullablePersonC.link('C'), 'maybe_c', 'Person?');
      assertSafeRefLink(nestedNullable.link('D'), 'maybe_d', 'Person?');

      const nullableList = ref('maybe_people', [personValue], {
        schema: { title: 'PeopleOpt', type: ['array', 'null'] as const, items: PersonSchema },
      });
      assertSafeRefLink(nullableList.link('OptList'), 'maybe_people', 'Person[]?');
      assertSafeRefLink(nullableList.link('OptItem', 0), 'maybe_people[0]', 'Person');

      const nullableItems = ref('sparse_names', ['a', null], {
        schema: { type: 'array', items: { type: ['string', 'null'] as const } },
      });
      assertSafeRefLink(nullableItems.link('Names'), 'sparse_names', 'string?[]');
      assertSafeRefLink(nullableItems.link('Name 0', 0), 'sparse_names[0]', 'string?');

      // anyOf unions: heterogeneous -> unknown, outer type inheritance, named anyOf, array branch reduction
      const hetero = ref('actor', personValue, {
        schema: { anyOf: [PersonSchema, OrgSchema] },
      });
      assertSafeRefLink(hetero.link('Actor'), 'actor', 'unknown');

      const heteroNull = ref('actor_opt', null, {
        schema: { anyOf: [PersonSchema, OrgSchema, { type: 'null' }] },
      });
      assertSafeRefLink(heteroNull.link('ActorOpt'), 'actor_opt', 'unknown');

      const namedUnion = ref('named_actor', orgValue, {
        schema: { title: 'Actor', anyOf: [PersonSchema, OrgSchema] },
      });
      assertSafeRefLink(namedUnion.link('NamedActor'), 'named_actor', 'Actor');

      const allNullUnion = ref('only_null', null, {
        schema: { anyOf: [{ type: 'null' }, { const: null }] },
      });
      assertSafeRefLink(allNullUnion.link('OnlyNull'), 'only_null', 'null');

      const inheritedUnion = ref('constrained_str', 'abc', {
        schema: { type: 'string', anyOf: [{ description: 'branch A' }, { description: 'branch B' }] },
      });
      assertSafeRefLink(inheritedUnion.link('Str'), 'constrained_str', 'string');

      const knownArray = ref('known_arr', [1, 2], {
        schema: { anyOf: [{ type: 'array', items: { type: 'number' } }, { type: 'string' }] },
      });
      assertSafeRefLink(knownArray.link('All'), 'known_arr', 'unknown');
      assertSafeRefLink(knownArray.link('First', 0), 'known_arr[0]', 'number');

      const narrowedUnionArr = ref('narrow_arr', [orgValue, orgValue], {
        schema: {
          anyOf: [
            { type: 'array', items: PersonSchema, maxItems: 1 },
            { type: 'array', items: OrgSchema },
          ],
        },
      });
      assertSafeRefLink(narrowedUnionArr.link('First', 0), 'narrow_arr[0]', 'unknown');
      assertSafeRefLink(narrowedUnionArr.link('Second', 1), 'narrow_arr[1]', 'Org');

      // Untyped enum & const
      const strEnum = ref('status', 'pending', { schema: { enum: ['pending', 'completed'] } });
      assertSafeRefLink(strEnum.link('Status'), 'status', 'string');
      const nullableEnum = ref('opt_status', null, { schema: { enum: ['a', null] } });
      assertSafeRefLink(nullableEnum.link('OptStatus'), 'opt_status', 'string?');
      const mixedEnum = ref('mixed', 1, { schema: { enum: ['a', 1] } });
      assertSafeRefLink(mixedEnum.link('Mixed'), 'mixed', 'unknown');
      const constNum = ref('answer', 42, { schema: { const: 42 } });
      assertSafeRefLink(constNum.link('Answer'), 'answer', 'number');
      const constNull = ref('nothing', null, { schema: { const: null } });
      assertSafeRefLink(constNull.link('Nothing'), 'nothing', 'null');
      const constArr = ref('fixed_tags', ['a', 'b'], { schema: { const: ['a', 'b'] } });
      assertSafeRefLink(constArr.link('FixedTags'), 'fixed_tags', 'string[]');
      assertSafeRefLink(constArr.link('Tag 0', 0), 'fixed_tags[0]', 'string');

      // GFM table cell safety: generated link contains zero `|` characters
      const tableRow = `| Row | ${hetero.link('Actor')} | ${people.link('All')} | ${tuple.link('Pair')} |`;
      expect(tableRow.split('|')).toHaveLength(6);
    }, createFrameCopier());

    // Exported wire schemas still strip title everywhere on spine & properties
    const selectedRef = refs.find(entry => entry.id === 'selected')!;
    expect(selectedRef.valueSchema).not.toHaveProperty('title');
    expect((selectedRef.valueSchema.properties as Record<string, Record<string, unknown>>).email).not.toHaveProperty('title');
  });

  it('calls Standard Schema exporter strictly once while extracting spine titles and stripping them from valueSchema', () => {
    const targets: string[] = [];
    const standardPersonList = standard({
      type: 'array',
      items: {
        title: 'Person',
        type: 'object',
        properties: { name: { type: 'string', title: 'Display Name' } },
        required: ['name'],
      },
    }, targets);
    const { refs: [entry] } = collectFrameRefs(({ ref }) => {
      const people = ref('people', [{ name: 'Alice' }], { schema: standardPersonList });
      expect(people.link('People')).toBe('[People](people:Person[])');
      expect(people.link('Alice', 0)).toBe('[Alice](people[0]:Person)');
    }, createFrameCopier());
    expect(targets).toEqual(['draft-2020-12']);
    expect(entry!.valueSchema).not.toHaveProperty('title');
    expect(entry!.valueSchema.items).not.toHaveProperty('title');
  });

  it('rejects invalid titles only on the Ref type spine while keeping properties and Tool schemas unrestricted', () => {
    const invalidTitles = [
      '',
      'Bad Name',
      'Person:Other',
      'Person[]',
      'Fn()',
      'Person|Org',
      '1Person',
      'A'.repeat(65),
    ];

    collectFrameRefs(({ ref }) => {
      for (const bad of invalidTitles) {
        expect(() => ref('root_bad', { a: 1 }, { schema: { title: bad, type: 'object' } }))
          .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: 'Ref root_bad.schema.title' }));
        expect(() => ref('item_bad', [{ a: 1 }], { schema: { type: 'array', items: { title: bad, type: 'object' } } }))
          .toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: 'Ref item_bad.schema.items.title' }));
        expect(() => ref('tuple_bad', ['x'], {
          schema: { type: 'array', items: false, prefixItems: [{ title: bad, type: 'string' }], minItems: 1 },
        })).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: 'Ref tuple_bad.schema.prefixItems[0].title' }));
        expect(() => ref('union_bad', 'x', {
          schema: { anyOf: [{ title: bad, type: 'string' }, { type: 'null' }] },
        })).toThrow(expect.objectContaining({ code: 'TOOL_SCHEMA_INVALID', path: 'Ref union_bad.schema.anyOf[0].title' }));
      }

      // 64-character identifier boundary succeeds
      const maxTitle = 'A' + 'b'.repeat(63);
      const boundary = ref('max_ok', { a: 1 }, { schema: { title: maxTitle, type: 'object' } });
      expect(boundary.link('Max')).toBe(`[Max](max_ok:${maxTitle})`);

      // Properties subtree titles may contain spaces, colons, pipes, and parentheses
      const okProps = ref('prop_titles', { label: 'x', list: ['y'] }, {
        schema: {
          title: 'Record',
          type: 'object',
          properties: {
            label: { type: 'string', title: 'Full Label (A|B:C)' },
            list: { type: 'array', items: { type: 'string', title: 'Nested Item Title' } },
          },
          required: ['label', 'list'],
        },
      });
      expect(okProps.link('Rec')).toBe('[Rec](prop_titles:Record)');
    }, createFrameCopier());

    // Ordinary Tool inputSchema root title remains unrestricted
    expect(exportSchema({
      title: 'Save Input (v1|v2)',
      type: 'object',
      properties: { title: { type: 'string', title: 'Field Title' } },
      required: ['title'],
    })).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    });
  });
});
