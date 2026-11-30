import { describe, expect, it } from 'vitest';
import { mapExecutionFact } from './invocation-outcome.js';
import { canonicalJson, copyJson, copyWireJson, utf8Size } from '../snapshot/json.js';
import type { JsonValue } from '../snapshot/types.js';
const limits = { maxDepth: 52, maxNodes: 32032, maxApproxBytes: 520 * 1024, maxCanonicalBytes: 520 * 1024 };
const error = { code: 'E_INVALID_ARGS', message: 'Business failure', context: { synthetic: true } };
describe('bounded invocation JSON measurement', () => {
    it('matches canonical UTF-8 bytes for escaped, Unicode, numeric and unusual object keys', () => {
        const record = Object.create(null) as Record<string, unknown>;
        record['10'] = 'line\u2028 paragraph\u2029 quote " slash \\ nul \u0000 lone \uD800';
        record['2'] = -0;
        record.__proto__ = { nested: [null, true, false, 1e21, 1e-7, '漢字😀'] };
        record.toJSON = 'ordinary JSON data';
        record.constructor = { empty: [] };
        const input = { record, tuple: [null, true, false, -0, 1e21, 1e-7, '\uDFFF'] };
        const copied = copyJson(input, limits);
        const canonicalBytes = utf8Size(canonicalJson(copied));
        const nativeBytes = utf8Size(JSON.stringify(copied)!);

        expect(nativeBytes).toBe(canonicalBytes);
        expect(copyWireJson(input, { ...limits, maxCanonicalBytes: canonicalBytes })).toEqual(copied);
        expect(() => copyWireJson(input, { ...limits, maxCanonicalBytes: canonicalBytes - 1 }))
            .toThrow(/Encoded JSON exceeds the byte limit/);
        expect(Object.isFrozen(copied)).toBe(true);
        expect(Object.isFrozen((copied as { record: object }).record)).toBe(true);
        expect(Object.isFrozen((copied as { tuple: readonly unknown[] }).tuple)).toBe(true);
        expect(Object.getPrototypeOf((copied as { record: object }).record)).toBeNull();
        expect(Object.getPrototypeOf((copied as { tuple: readonly unknown[] }).tuple)).toBe(Array.prototype);
    });

    it.each(['array', 'object'] as const)('does not invoke inherited %s toJSON while capturing detached JSON', prototype => {
        const input = { nested: [{ value: '漢字😀\uD800' }, 1e21, -0] };
        const expected = utf8Size(canonicalJson(copyJson(input, limits)));
        const target = prototype === 'array' ? Array.prototype : Object.prototype;
        const previous = Object.getOwnPropertyDescriptor(target, 'toJSON');
        let getterReads = 0, functionCalls = 0;
        const descriptor: PropertyDescriptor = prototype === 'array'
            ? { configurable: true, get() { getterReads++; return () => { functionCalls++; return 'changed'; }; } }
            : { configurable: true, writable: true, value() { functionCalls++; return 'changed'; } };
        let result: ReturnType<typeof copyWireJson> | undefined;
        try {
            Object.defineProperty(target, 'toJSON', descriptor);
            result = copyWireJson(input, { ...limits, maxCanonicalBytes: expected });
        } finally {
            if (previous) Object.defineProperty(target, 'toJSON', previous);
            else Reflect.deleteProperty(target, 'toJSON');
        }
        expect(getterReads).toBe(0);
        expect(functionCalls).toBe(0);
        expect(utf8Size(canonicalJson(result!))).toBe(expected);
    });
});

describe('execution terminal capture', () => {
    const unknown = { status: 'unknown', issue: {
        code: 'ACTION_OUTCOME_UNKNOWN', message: 'The final business outcome could not be established',
    } };

    it.each([
        { status: 'completed', result: { success: true, data: { value: 7 } } },
        { status: 'completed', result: { success: false, error, data: { effects: 'business data' } } },
        { status: 'rejected', issue: { code: 'E_INVALID_ARGS', message: 'Before handler entry', path: '$.input' } },
        { status: 'unknown', issue: { code: 'EXECUTION_LOST', message: 'No confirmed result' } },
    ])('preserves the exact valid terminal %j', terminal => {
        expect(mapExecutionFact(terminal, limits)).toEqual(terminal);
    });

    it.each([
        { status: 'completed', result: { success: false, error }, failureEffects: 'none' },
        { status: 'completed', result: { success: false, error, effects: 'none' } },
        { status: 'completed', result: { success: false, extra: true } },
        { status: 'rejected', result: { success: false, error } },
        { status: 'unknown', extra: 'private' },
        { status: 'pending' }, { status: 'unavailable' }, { success: false },
        { kind: 'tool-result', phase: 'entered-returned', result: { success: true } },
        { kind: 'tool-result', phase: 'not-entered', result: { success: false, error } },
        { kind: 'unknown' },
        { kind: 'action', phase: 'entered-returned', outcome: { status: 'accepted', taskId: 'removed' } },
    ])('treats malformed and retired execution terminals as Unknown %j', terminal => {
        expect(mapExecutionFact(terminal, limits)).toEqual(unknown);
    });

    it('does not call accessors on terminal results and issues', () => {
        let reads = 0;
        const data = { get field() { reads++; throw Error('private value'); } };
        const bad = [
            { get status() { reads++; return 'completed'; } },
            { status: 'completed', result: { success: true, data } },
            { status: 'rejected', issue: { code: 'E', get message() { reads++; return ''; } } },
        ];
        for (const terminal of bad) expect(mapExecutionFact(terminal, limits)).toEqual(unknown);
        expect(reads).toBe(0);
    });

    const errors = [
        { code: 'E_RESULT', message: '' }, { code: 'E_RESULT', message: ' \t' },
        { code: ' \t', message: 'business error' }, { code: 'E_RESULT', message: 'business error' },
    ];
    it.each(errors.flatMap(error => [false, true].map(success => ({ error, success }))))('captures detached business JSON %j', ({ error, success }) => {
        const result = { success, data: { retained: 'data' }, ...(success ? {} : { error: { ...error, context: { retained: 'context' } } }) };
        const original = JSON.stringify(result);
        const recovered = mapExecutionFact({ status: 'completed', result }, limits);
        expect(recovered.status).toBe('completed');
        if (recovered.status !== 'completed') throw Error('Expected completed result');
        expect(JSON.stringify(recovered.result)).toBe(original);
        expect(Object.isFrozen(recovered.result)).toBe(true);
        expect(recovered.result).not.toBe(result);
        result.data.retained = 'changed';
        if (result.error) result.error.context.retained = 'changed';
        expect(JSON.stringify(recovered.result)).toBe(original);
    });

    it.each(errors)('preserves lexical fields in the explicitly rejected issue %j', error => {
        const issue = { ...error, path: '$.input' };
        const outcome = mapExecutionFact({ status: 'rejected', issue }, limits);
        expect(outcome).toEqual({ status: 'rejected', issue });
        expect(Object.isFrozen(outcome)).toBe(true);
        if (outcome.status === 'rejected') expect(Object.isFrozen(outcome.issue)).toBe(true);
    });

    it.each([
        { code: '' , message: '' }, { code: 'E', message: null }, { code: 'E', message: '' , path: 1 },
        { code: 'E', message: '', stack: 'private' }, { code: 'E' }, { message: 'No code' }, [],
    ])('requires exact Issue JSON for rejected and unknown %j', issue => {
        expect(mapExecutionFact({ status: 'rejected', issue }, limits)).toEqual(unknown);
        expect(mapExecutionFact({ status: 'unknown', issue }, limits)).toEqual(unknown);
    });

    it.each([
        { success: true, error: { code: 'E', message: 'cannot succeed and fail' } },
        { success: false },
        { success: false, error: { code: '', message: '' } },
        { success: false, error: { code: 'E', message: null } },
        { success: false, error: { code: 'E', message: 1 } },
        { success: false, error: { code: 'E', message: '', extra: true } },
        { success: false, error: { code: 'E', message: '', context: [] } },
        { success: false, error: { code: 'E', message: '', context: null } },
        { success: false, data: [] }, { success: false, data: null }, { success: false, extra: true },
    ])('rejects malformed completed results %j', result => {
        expect(mapExecutionFact({ status: 'completed', result }, limits)).toEqual(unknown);
    });

    it.each([
        ['depth', Array.from({ length: 55 }).reduce<JsonValue>(nested => ({ nested }), null)],
        ['nodes', Array(33_001).fill(null)],
        ['UTF-8 bytes', '字'.repeat(180_000)],
        ['escaped byte amplification', '\u0000'.repeat(100_000)],
    ])('keeps an execution fact above the actual %s profile Unknown', (_, value) => {
        const facts = [
            { status: 'completed', result: { success: true, data: { value } } },
            { status: 'completed', result: { success: false, error: { ...error, context: { value } } } },
        ];
        for (const fact of facts) expect(mapExecutionFact(fact, limits)).toEqual(unknown);
    });
});
