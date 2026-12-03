import { describe, expect, it } from 'vitest';
import { mapExecutionFact, mapExecutionResult } from './invocation-outcome.js';
import {
    boundedDiagnosticText, canonicalJson, copyJson, copyWireJson,
    isSafeJsonNumber, isWellFormedUnicode, sanitizeDiagnosticText, utf8Size,
} from '../snapshot/json.js';
import type { JsonValue } from '../snapshot/types.js';
const limits = { maxDepth: 52, maxNodes: 32032, maxApproxBytes: 520 * 1024, maxCanonicalBytes: 520 * 1024 };
const error = { code: 'E_INVALID_ARGS', message: 'Business failure', context: { synthetic: true } };
describe('bounded invocation JSON measurement', () => {
    it('matches canonical UTF-8 bytes for escaped, Unicode, numeric and unusual object keys', () => {
        const record = Object.create(null) as Record<string, unknown>;
        record['10'] = 'line\u2028 paragraph\u2029 quote " slash \\ nul \u0000 esc \u001b nonchar \ufffe';
        record['2'] = -0;
        record.__proto__ = { nested: [null, true, false, 9007199254740991, -9007199254740991, 1e-7, '漢字😀'] };
        record.toJSON = 'ordinary JSON data';
        record.constructor = { empty: [] };
        const input = { record, tuple: [null, true, false, -0, 9007199254740991, 1e-7, '😀\uffff'] };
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
        const input = { nested: [{ value: '漢字😀\u001b\ufffe' }, 9007199254740991, -0] };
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

    it('enforces LT-01 C1 number bounds, well-formed Unicode, and Unicode-safe diagnostic helpers', () => {
        expect(copyJson({ ok: [0, -0, 0.1, 1.5, 9007199254740991, -9007199254740991, 1.0000000000000001, 1e-400] }, limits))
            .toEqual({ ok: [0, 0, 0.1, 1.5, 9007199254740991, -9007199254740991, 1, 0] });
        expect(Object.is((copyJson({ z: -0 }, limits) as { z: number }).z, 0)).toBe(true);
        // Preserves controls, surrogate pairs, noncharacters, backslashes without Unicode normalization.
        const special = { s: 'e\u0301', c: '\u00e9', raw: '\u0000\u001b\r\n😀\ufffe\uffff\\', big: '9007199254740993' };
        expect(copyJson(special, limits)).toEqual(special);
        for (const bad of [9007199254740992, -9007199254740992, 9007199254740993, 1e20, 1e400, NaN, Infinity, -Infinity]) {
            expect(isSafeJsonNumber(bad)).toBe(false);
            expect(() => copyJson({ bad }, limits)).toThrow(/safe magnitude/);
            expect(() => copyWireJson({ bad }, limits)).toThrow(/safe magnitude/);
        }
        for (const badStr of ['\uD800', '\uDC00', '\uDFFF', '\uDC00\uD800', 'ok\uD800end']) {
            expect(isWellFormedUnicode(badStr)).toBe(false);
            expect(() => copyJson({ s: badStr }, limits)).toThrow(/well-formed Unicode/);
            expect(() => copyJson({ [badStr]: 1 }, limits)).toThrow(/well-formed Unicode/);
        }
        expect(sanitizeDiagnosticText('ab😀cd', 3)).toBe('ab');
        expect(sanitizeDiagnosticText('ab😀cd', 4)).toBe('ab😀');
        expect(sanitizeDiagnosticText('ab😀cd', 4, '…')).toBe('ab…');
        expect(sanitizeDiagnosticText('bad\uD800\uDC00pair\uD800x', 50)).toBe('bad\uD800\uDC00pair\uFFFDx');
        expect(isWellFormedUnicode(sanitizeDiagnosticText('bad\uD800end', 50))).toBe(true);
        const bounded = boundedDiagnosticText('😀'.repeat(20) + '\uD800', 20);
        expect(isWellFormedUnicode(bounded)).toBe(true);
        expect(utf8Size(bounded)).toBeLessThanOrEqual(20);
        expect(bounded.endsWith('…')).toBe(true);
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

    it('diagnoses invalid and over-budget ToolResult values from the single authoritative validator without leaking raw values', () => {
        expect(mapExecutionResult({ success: true, data: { ok: 1 } }, limits)).toEqual({
            terminal: { status: 'completed', result: { success: true, data: { ok: 1 } } },
        });
        expect(mapExecutionResult({ success: false, error }, limits)).toEqual({
            terminal: { status: 'completed', result: { success: false, error } },
        });

        expect(mapExecutionResult(undefined, limits)).toEqual({
            terminal: unknown,
            diagnostic: { code: 'TOOL_RESULT_INVALID', path: '$.result', message: expect.stringContaining('undefined') },
        });
        const badData = mapExecutionResult({ success: true, data: 'author-secret-value' }, limits);
        expect(badData).toEqual({
            terminal: unknown,
            diagnostic: { code: 'TOOL_RESULT_INVALID', path: '$.result.data', message: 'Expected ToolResult.data to be a JSON object.' },
        });
        expect(JSON.stringify(badData)).not.toContain('author-secret-value');

        const cases: Array<[unknown, string]> = [
            ['secret-string', '$.result'],
            [{ success: 'yes' }, '$.result.success'],
            [{ success: true, error }, '$.result.error'],
            [{ success: false }, '$.result.error'],
            [{ success: false, error: { code: '', message: 'x' } }, '$.result.error.code'],
            [{ success: false, error: { code: 'E', message: 1 } }, '$.result.error.message'],
            [{ success: false, error: { code: 'E', message: 'x', context: [] } }, '$.result.error.context'],
            [{ success: false, error: { code: 'E', message: 'x', extra: 1 } }, '$.result.error["extra"]'],
            [{ success: true, extra: 'secret' }, '$.result["extra"]'],
        ];
        for (const [candidate, expectedPath] of cases) {
            const mapped = mapExecutionResult(candidate, limits);
            expect(mapped.terminal).toEqual(unknown);
            expect(mapped.diagnostic).toMatchObject({ code: 'TOOL_RESULT_INVALID', path: expectedPath });
        }

        const emojiKey = 'k'.repeat(128) + '😀';
        const emojiMapped = mapExecutionResult({ success: true, [emojiKey]: 'secret' }, limits);
        expect(emojiMapped.terminal).toEqual(unknown);
        expect(emojiMapped.diagnostic?.code).toBe('TOOL_RESULT_INVALID');
        expect(isWellFormedUnicode(emojiMapped.diagnostic!.path)).toBe(true);
        expect(emojiMapped.diagnostic!.path).toBe('$.result["' + 'k'.repeat(128) + '…"]');

        let getterReads = 0;
        const withGetter = { success: true, get data() { getterReads++; return { secret: true }; } };
        const getterMapped = mapExecutionResult(withGetter, limits);
        expect(getterReads).toBe(0);
        expect(getterMapped).toEqual({
            terminal: unknown,
            diagnostic: { code: 'TOOL_RESULT_INVALID', path: '$["result"]["data"]', message: 'Accessors/hidden properties are forbidden' },
        });

        const unsafeNumber = mapExecutionResult({ success: true, data: { count: 9007199254740992 } }, limits);
        expect(unsafeNumber.terminal).toEqual(unknown);
        expect(unsafeNumber.diagnostic).toMatchObject({ code: 'TOOL_RESULT_INVALID', path: '$["result"]["data"]["count"]' });

        const loneSurrogate = mapExecutionResult({ success: true, data: { bad: '\uD800' } }, limits);
        expect(loneSurrogate.terminal).toEqual(unknown);
        expect(loneSurrogate.diagnostic).toMatchObject({ code: 'TOOL_RESULT_INVALID', path: '$["result"]["data"]["bad"]' });
        expect(isWellFormedUnicode(loneSurrogate.diagnostic!.message)).toBe(true);

        const overBudget = mapExecutionResult({ success: true, data: { big: '字'.repeat(180_000) } }, limits);
        expect(overBudget.terminal).toEqual(unknown);
        expect(overBudget.diagnostic?.code).toBe('TOOL_RESULT_CAPACITY');

        const proxyFailure = new Error('proxy-secret');
        const hostile = new Proxy({}, { ownKeys() { throw proxyFailure; } });
        const proxyMapped = mapExecutionResult(hostile, limits);
        expect(proxyMapped.terminal).toEqual(unknown);
        expect(proxyMapped.diagnostic).toMatchObject({ code: 'TOOL_RESULT_INVALID', path: '$.result', cause: proxyFailure });
        expect(proxyMapped.diagnostic!.message).not.toContain('proxy-secret');
    });
});
