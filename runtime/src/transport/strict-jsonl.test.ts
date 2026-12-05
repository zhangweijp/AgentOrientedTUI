import { describe, expect, it } from 'vitest';
import { parseExactSafeIntegerToken, parseStrictJsonLine } from './strict-jsonl.js';

const limits = {
    maxLineBytes: 1024 * 1024,
    maxDepth: 32,
    maxNodes: 10_000,
    maxApproxBytes: 2 * 1024 * 1024,
    nodeBytes: 48,
};

describe('LT-01 strict JSONL parser (Strategy A)', () => {
    it('enforces C1 numeric bounds and -0 normalization for business values', () => {
        const ok = parseStrictJsonLine(
            Buffer.from('{"id":1,"method":"m","params":{"max":9007199254740991,"min":-9007199254740991,"nz":-0,"r":1.0000000000000001,"u":1e-400,"e":1e2,"f":1.0,"s":"9007199254740993"}}'),
            limits, { stdioMode: true },
        );
        expect(ok.ok).toBe(true);
        if (!ok.ok) throw new Error('expected ok');
        const params = (ok.value as { params: Record<string, unknown> }).params;
        expect(params.max).toBe(9007199254740991);
        expect(params.min).toBe(-9007199254740991);
        expect(Object.is(params.nz, 0)).toBe(true);
        expect(params.r).toBe(1);
        expect(Object.is(params.u, 0)).toBe(true);
        expect(params.e).toBe(100);
        expect(params.f).toBe(1);
        expect(params.s).toBe('9007199254740993');

        for (const bad of ['9007199254740992', '-9007199254740992', '9007199254740993', '1e20', '1e400']) {
            const res = parseStrictJsonLine(Buffer.from(`{"id":7,"method":"m","params":{"x":${bad}}}`), limits, { stdioMode: true });
            expect(res).toMatchObject({ ok: false, kind: 'data', code: 'INVALID_DATA', id: 7 });
        }
    });

    it('validates exact mathematical safe integer top-level stdio id without expanding exponents', () => {
        for (const [token, expected] of [
            ['0', 0], ['-0', 0], ['0e999999999', 0], ['1', 1], ['1.0', 1], ['1e2', 100], ['1.5e1', 15],
            ['9007199254740991', 9007199254740991], ['-9007199254740991', -9007199254740991],
        ] as const) {
            expect(parseExactSafeIntegerToken(token, 0, token.length)).toEqual({ ok: true, value: expected });
            const parsed = parseStrictJsonLine(Buffer.from(`{"id":${token},"method":"desktop"}`), limits, { stdioMode: true });
            expect(parsed.ok).toBe(true);
            if (parsed.ok) {
                expect(parsed.id).toBe(expected);
                expect(Object.is((parsed.value as { id: number }).id, expected)).toBe(true);
            }
        }
        for (const badToken of [
            '1.0000000000000001', '1e-400', '1.25', '9007199254740992', '-9007199254740992',
            '1e16', `1e${'9'.repeat(50_000)}`,
        ]) {
            expect(parseExactSafeIntegerToken(badToken, 0, badToken.length)).toEqual({ ok: false });
            const parsed = parseStrictJsonLine(Buffer.from(`{"id":${badToken},"method":"desktop"}`), limits, { stdioMode: true });
            expect(parsed).toMatchObject({ ok: false, kind: 'request', code: 'INVALID_REQUEST', id: null });
        }
        // Nested business field named "id" still follows C1 business number rules, not top-level exact id rules.
        const nested = parseStrictJsonLine(
            Buffer.from('{"id":7,"method":"invoke","params":{"id":1.0000000000000001,"zero":1e-400}}'),
            limits, { stdioMode: true },
        );
        expect(nested.ok).toBe(true);
        if (nested.ok) {
            expect(nested.id).toBe(7);
            expect((nested.value as { params: { id: number; zero: number } }).params).toEqual({ id: 1, zero: 0 });
        }
    });

    it('correlates trailing/escaped unique top-level id on bad payload and rejects duplicate top-level id with id:null', () => {
        const trailing = parseStrictJsonLine(
            Buffer.from('{"method":"invoke","params":{"bad":9007199254740993},"\\u0069d":7}'),
            limits, { stdioMode: true },
        );
        expect(trailing).toMatchObject({ ok: false, kind: 'data', code: 'INVALID_DATA', id: 7 });

        const dupNested = parseStrictJsonLine(
            Buffer.from('{"method":"invoke","params":{"\\u0061":1,"a":2},"id":"req-9"}'),
            limits, { stdioMode: true },
        );
        expect(dupNested).toMatchObject({ ok: false, kind: 'data', code: 'INVALID_DATA', id: 'req-9' });

        for (const dupId of ['{"id":7,"\\u0069d":7,"method":"desktop"}', '{"id":7,"id":8,"method":"desktop"}', '{"id":7,"params":{"x":9007199254740993},"id":8}']) {
            const res = parseStrictJsonLine(Buffer.from(dupId), limits, { stdioMode: true });
            expect(res).toMatchObject({ ok: false, id: null });
        }
    });

    it('rejects duplicate decoded keys, BOM, invalid UTF-8, lone surrogates, and prevents __proto__ pollution', () => {
        for (const dup of [
            '{"a":1,"a":2}',
            '{"\\u0061":1,"a":2}',
            '{"\\ud83d\\ude00":1,"😀":2}',
            '[{"a":1,"a":2}]',
            '{"context":{"\\ud800":1,"\\ud800":2}}',
            '{"context":{"\\ud800a":1,"\\ud800\\u0061":2}}',
            '{"context":{"\\udc00":1,"\\udc00":2}}',
        ]) {
            expect(parseStrictJsonLine(Buffer.from(dup, 'utf8'), limits, { stdioMode: false, checkValueDomain: false }))
                .toMatchObject({ ok: false, kind: 'data', code: 'APP_PROTOCOL_INVALID' });
        }
        // A single non-duplicate lone-surrogate key in Command mode passes pre-scan so receiver.ts can redact private Context paths.
        expect(parseStrictJsonLine(Buffer.from('{"context":{"\\ud800":1}}', 'utf8'), limits, { stdioMode: false, checkValueDomain: false }).ok).toBe(true);
        expect(parseStrictJsonLine(Buffer.from('[{"a":1},{"a":2}]', 'utf8'), limits, { stdioMode: false }).ok).toBe(true);

        const proto = parseStrictJsonLine(Buffer.from('{"__proto__":{"polluted":true}}', 'utf8'), limits, { stdioMode: false });
        expect(proto.ok).toBe(true);
        expect(('polluted' in ({} as Record<string, unknown>))).toBe(false);

        const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"id":1,"method":"desktop"}')]);
        expect(parseStrictJsonLine(bom, limits, { stdioMode: true })).toMatchObject({ ok: false, kind: 'syntax', code: 'INVALID_JSON', id: null });
        expect(parseStrictJsonLine(bom, limits, { stdioMode: false })).toMatchObject({ ok: false, kind: 'syntax', code: 'APP_PROTOCOL_INVALID', id: null });

        const invalidUtf8 = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]);
        expect(parseStrictJsonLine(invalidUtf8, limits, { stdioMode: true })).toMatchObject({ ok: false, kind: 'syntax', code: 'INVALID_JSON', id: null });

        for (const bad of ['{"id":1,"s":"\\ud800"}', '{"id":1,"s":"\\udc00"}', '{"id":1,"\\ud800":1}']) {
            expect(parseStrictJsonLine(Buffer.from(bad), limits, { stdioMode: true })).toMatchObject({ ok: false, kind: 'data', code: 'INVALID_DATA', id: 1 });
        }
        const legal = parseStrictJsonLine(
            Buffer.from('{"id":1,"s":"\\ud83d\\ude00\\u0000\\u001b\\r\\n\\ufffe\\uffff\\\\","nfd":"e\\u0301","nfc":"\\u00e9"}'),
            limits, { stdioMode: true },
        );
        expect(legal.ok).toBe(true);
        if (legal.ok) {
            const obj = legal.value as Record<string, string>;
            expect(obj.s).toBe('😀\u0000\u001b\r\n\ufffe\uffff\\');
            expect(obj.nfd).not.toBe(obj.nfc);
        }
    });

    it('distinguishes capacity errors from syntax and data errors', () => {
        const deep = Buffer.from('['.repeat(40) + '0' + ']'.repeat(40));
        expect(parseStrictJsonLine(deep, limits, { stdioMode: true })).toMatchObject({ ok: false, kind: 'capacity', code: 'REQUEST_CAPACITY', id: null });
        expect(parseStrictJsonLine(deep, limits, { stdioMode: false })).toMatchObject({ ok: false, kind: 'capacity', code: 'APP_PROTOCOL_CAPACITY', id: null });

        const overLine = Buffer.from('{"id":1,"x":"' + 'a'.repeat(100) + '"}');
        expect(parseStrictJsonLine(overLine, { ...limits, maxLineBytes: 32 }, { stdioMode: true }))
            .toMatchObject({ ok: false, kind: 'capacity', code: 'REQUEST_CAPACITY', id: null });
    });

    it('stops scanning long string values and object keys immediately upon exceeding maxApproxBytes and reports depth lower bound', () => {
        const tight = { maxLineBytes: 1024 * 1024, maxDepth: 8, maxNodes: 1024, maxApproxBytes: 256, nodeBytes: 48 };
        const longVal = Buffer.from(JSON.stringify({ body: 'x'.repeat(200_000) }), 'utf8');
        const valRes = parseStrictJsonLine(longVal, tight, { stdioMode: false });
        expect(valRes).toMatchObject({ ok: false, kind: 'capacity', code: 'APP_PROTOCOL_CAPACITY' });
        if (!valRes.ok) {
            const match = /stopped at >= (\d+) bytes/.exec(valRes.message);
            expect(match).not.toBeNull();
            // Must stop near the 256 B budget (<= 260 B), not scan all 200,000 chars (~400,108 B).
            expect(Number(match![1])).toBeLessThanOrEqual(260);
        }

        const longKey = Buffer.from(`{"${'k'.repeat(200_000)}":1}`, 'utf8');
        const keyRes = parseStrictJsonLine(longKey, tight, { stdioMode: false });
        expect(keyRes).toMatchObject({ ok: false, kind: 'capacity', code: 'APP_PROTOCOL_CAPACITY' });
        if (!keyRes.ok) {
            const match = /stopped at >= (\d+) bytes/.exec(keyRes.message);
            expect(match).not.toBeNull();
            expect(Number(match![1])).toBeLessThanOrEqual(260);
        }

        const deep = Buffer.from('['.repeat(9) + '0' + ']'.repeat(9), 'utf8');
        const deepRes = parseStrictJsonLine(deep, { ...tight, maxApproxBytes: 4096 }, { stdioMode: false });
        expect(deepRes).toMatchObject({ ok: false, kind: 'capacity', code: 'APP_PROTOCOL_CAPACITY' });
        if (!deepRes.ok) {
            expect(deepRes.message).toContain('limit 8 levels; stopped at depth 9');
        }
    });
});
