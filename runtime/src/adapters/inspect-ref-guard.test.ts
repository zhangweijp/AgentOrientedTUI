import { describe, expect, it } from 'vitest';
import { createRuntime } from '../../dist/index.js';
import { adoptPresentation, projectDesktop } from '../../dist/adapters/index.js';
import {
    encodedInspectRefGuardBytes,
    exceedsCompactJsonBytes,
    guardModelInspectRef,
    MAX_MODEL_INSPECT_REF_BYTES,
} from './inspect-ref-guard.js';
import { parseRefAddress } from '@aotui/core/host';
import type { InspectRefResult, JsonObject, JsonValue, Turn } from '@aotui/core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function fakeTurn(
    value: JsonValue,
    schema: JsonObject,
    path: readonly (string | number)[] = [],
): Pick<Turn<never>, 'inspectRef'> {
    return {
        inspectRef(_address, mode) {
            if (mode === 'schema') {
                return Object.freeze({ status: 'ready' as const, schema, path });
            }
            return Object.freeze({ status: 'ready' as const, value });
        },
    };
}

describe('exceedsCompactJsonBytes (G3.1 early-stop streaming UTF-8 check)', () => {
    it('matches exact compact UTF-8 byte boundary including multi-byte and surrogate-pair chunks', () => {
        // {"value":"..."} has 12 bytes of wrapper overhead.
        const exact = { value: 'a'.repeat(MAX_MODEL_INSPECT_REF_BYTES - 12) };
        expect(Buffer.byteLength(JSON.stringify(exact), 'utf8')).toBe(MAX_MODEL_INSPECT_REF_BYTES);
        expect(exceedsCompactJsonBytes(exact, MAX_MODEL_INSPECT_REF_BYTES)).toBe(false);

        const overByOne = { value: 'a'.repeat(MAX_MODEL_INSPECT_REF_BYTES - 11) };
        expect(Buffer.byteLength(JSON.stringify(overByOne), 'utf8')).toBe(MAX_MODEL_INSPECT_REF_BYTES + 1);
        expect(exceedsCompactJsonBytes(overByOne, MAX_MODEL_INSPECT_REF_BYTES)).toBe(true);

        // Surrogate pair crossing the 4096 UTF-16 code unit chunk boundary.
        const emojiStr = 'a'.repeat(4095) + '😀' + '中'.repeat(100);
        const emojiObj = { value: emojiStr };
        const exactEmojiBytes = Buffer.byteLength(JSON.stringify(emojiObj), 'utf8');
        expect(exceedsCompactJsonBytes(emojiObj, exactEmojiBytes)).toBe(false);
        expect(exceedsCompactJsonBytes(emojiObj, exactEmojiBytes - 1)).toBe(true);
    });

    it('bails out immediately on giant strings, arrays, and huge objects', () => {
        const giantString = 'x'.repeat(2_000_000);
        const giantArray = new Array(500_000).fill(1);
        const giantObj: Record<string, number> = {};
        for (let i = 0; i < 50_000; i++) giantObj[`k_${i}`] = i;

        const start = performance.now();
        expect(exceedsCompactJsonBytes({ value: giantString }, MAX_MODEL_INSPECT_REF_BYTES)).toBe(true);
        expect(exceedsCompactJsonBytes({ value: giantArray }, MAX_MODEL_INSPECT_REF_BYTES)).toBe(true);
        expect(exceedsCompactJsonBytes({ value: giantObj }, MAX_MODEL_INSPECT_REF_BYTES)).toBe(true);
        expect(performance.now() - start).toBeLessThan(100);
    });
});

describe('guardModelInspectRef (AC-GC-1 bounded direct-read guidance)', () => {
    const smallSchema: JsonObject = {
        type: 'object',
        properties: {
            huge: { type: 'string' },
            small: { type: 'string' },
        },
    };

    it('intercepts a 1-key huge object without falsely claiming more keys exist', () => {
        const value = { huge: 'x'.repeat(50_000) };
        const turn = fakeTurn(value, smallSchema);
        const guarded = guardModelInspectRef(turn, 'app.view.big', 'value', { status: 'ready', value }, { consoleAvailable: false });

        expect(guarded.status).toBe('rejected');
        if (guarded.status !== 'rejected') throw new Error('expected rejected');
        expect(guarded.issue.code).toBe('REF_INSPECT_TOO_LARGE');
        expect(Buffer.byteLength(JSON.stringify(guarded), 'utf8')).toBeLessThan(2048);
        expect(guarded.issue.message).toContain('"huge"');
        expect(guarded.issue.message).toContain('app.view.big.huge');
        expect(guarded.issue.message).toContain('mode="schema"');
        expect(guarded.issue.message).not.toContain('more keys');
        expect(guarded.issue.message).not.toContain('run_code');
        expect(guarded.issue.message).not.toContain('Console');
    });

    it('samples at most 8 keys on huge multi-key objects and marks more keys without full key count', () => {
        const value: Record<string, string> = {};
        for (let i = 0; i < 200; i++) value[`field_${i}`] = 'v'.repeat(300);
        const turn = fakeTurn(value, smallSchema);
        const guarded = guardModelInspectRef(turn, 'app.view.many', 'value', { status: 'ready', value }, { consoleAvailable: true });

        expect(guarded.status).toBe('rejected');
        if (guarded.status !== 'rejected') throw new Error('expected rejected');
        expect(Buffer.byteLength(JSON.stringify(guarded), 'utf8')).toBeLessThan(2048);
        expect(guarded.issue.message).toContain('"field_0"');
        expect(guarded.issue.message).toContain('"field_7"');
        expect(guarded.issue.message).not.toContain('"field_8"');
        expect(guarded.issue.message).toContain('(more keys exist)');
        expect(guarded.issue.message).not.toContain('200');
        expect(guarded.issue.message).toContain('run_code');
    });

    it('handles huge arrays and omits mode="schema" hint when root schema itself exceeds 32 KiB', () => {
        const bigProps: Record<string, JsonObject> = {};
        for (let i = 0; i < 400; i++) {
            bigProps[`prop_${i}`] = { type: 'string', description: 'd'.repeat(120) };
        }
        const giantSchema: JsonObject = { type: 'object', properties: bigProps };
        expect(Buffer.byteLength(JSON.stringify({ schema: giantSchema, path: [] }), 'utf8')).toBeGreaterThan(MAX_MODEL_INSPECT_REF_BYTES);

        const value = Array.from({ length: 1200 }, (_, i) => `item_${i}_${'z'.repeat(40)}`);
        const turn = fakeTurn(value, giantSchema);
        const guarded = guardModelInspectRef(turn, 'app.view.items', 'value', { status: 'ready', value }, { consoleAvailable: false });

        expect(guarded.status).toBe('rejected');
        if (guarded.status !== 'rejected') throw new Error('expected rejected');
        expect(Buffer.byteLength(JSON.stringify(guarded), 'utf8')).toBeLessThan(2048);
        expect(guarded.issue.message).toContain('array (length: 1200)');
        expect(guarded.issue.message).toContain('app.view.items[0]');
        expect(guarded.issue.message).not.toContain('mode="schema"');
        expect(guarded.issue.message).not.toContain('run_code');
    });

    it('handles huge strings without promising slicing, and mentions run_code ONLY when consoleAvailable is true', () => {
        const bigStr = 's'.repeat(50_000);
        const turn = fakeTurn(bigStr, { type: 'string' });

        const noConsole = guardModelInspectRef(turn, 'app.view.doc', 'value', { status: 'ready', value: bigStr }, { consoleAvailable: false });
        expect(noConsole.status).toBe('rejected');
        if (noConsole.status !== 'rejected') throw new Error('expected rejected');
        expect(Buffer.byteLength(JSON.stringify(noConsole), 'utf8')).toBeLessThan(2048);
        expect(noConsole.issue.message).toContain('length: 50000');
        expect(noConsole.issue.message).toContain('cannot be sliced');
        expect(noConsole.issue.message).not.toContain('run_code');
        expect(noConsole.issue.message).not.toContain('Console');

        const withConsole = guardModelInspectRef(turn, 'app.view.doc', 'value', { status: 'ready', value: bigStr }, { consoleAvailable: true });
        expect(withConsole.status).toBe('rejected');
        if (withConsole.status !== 'rejected') throw new Error('expected rejected');
        expect(Buffer.byteLength(JSON.stringify(withConsole), 'utf8')).toBeLessThan(2048);
        expect(withConsole.issue.message).toContain('cannot be sliced');
        expect(withConsole.issue.message).toContain('run_code');
    });

    it('intercepts oversized root valueSchema in mode="schema" without suggesting schema again or partial sub-schema', () => {
        const bigProps: Record<string, JsonObject> = {};
        for (let i = 0; i < 400; i++) {
            bigProps[`col_${i}`] = { type: 'string', description: 'x'.repeat(120) };
        }
        const giantSchema: JsonObject = {
            type: 'object',
            properties: {
                nested: {
                    type: 'object',
                    properties: bigProps,
                },
            },
        };
        const raw: InspectRefResult = { status: 'ready', schema: giantSchema, path: ['nested'] };
        const turn = fakeTurn({}, giantSchema, ['nested']);

        const guarded = guardModelInspectRef(turn, 'app.view.root.nested', 'schema', raw, { consoleAvailable: false });
        expect(guarded.status).toBe('rejected');
        if (guarded.status !== 'rejected') throw new Error('expected rejected');
        expect(guarded.issue.code).toBe('REF_INSPECT_TOO_LARGE');
        expect(Buffer.byteLength(JSON.stringify(guarded), 'utf8')).toBeLessThan(2048);
        expect(guarded.issue.message).toContain('not a partial sub-schema');
        expect(guarded.issue.message).toContain('"col_0"');
        expect(guarded.issue.message).toContain('mode="value"');
        expect(guarded.issue.message).not.toContain('inspect the root schema');
        expect(guarded.issue.message).not.toContain('run_code');
    });

    it('keeps full encoded wire envelope strictly < 2 KiB and emits only valid untruncated Ref addresses for numeric, long, and heavily escaped keys', () => {
        // 1. Numeric object key -> bracket string syntax `["123"]`, never `.123`.
        const numericVal = { '123': 'ok', large: 'x'.repeat(50_000) };
        const numericRes = guardModelInspectRef(
            fakeTurn(numericVal, smallSchema),
            'waveguard.File.numeric',
            'value',
            { status: 'ready', value: numericVal },
            { consoleAvailable: true },
        );
        expect(numericRes.status).toBe('rejected');
        if (numericRes.status !== 'rejected') throw new Error('expected rejected');
        expect(encodedInspectRefGuardBytes(numericRes.issue.message)).toBeLessThan(2048);
        expect(numericRes.issue.message).toContain('waveguard.File.numeric["123"]');
        expect(numericRes.issue.message).not.toContain('waveguard.File.numeric.123');
        expect(parseRefAddress('waveguard.File.numeric["123"]')).not.toBeNull();

        // 2. 60-character identifier key -> untruncated valid address (never truncated with "...").
        const longKey = 'k'.repeat(60);
        const longVal = { [longKey]: 'ok', large: 'x'.repeat(50_000) };
        const longRes = guardModelInspectRef(
            fakeTurn(longVal, smallSchema),
            'waveguard.File.long',
            'value',
            { status: 'ready', value: longVal },
            { consoleAvailable: true },
        );
        expect(longRes.status).toBe('rejected');
        if (longRes.status !== 'rejected') throw new Error('expected rejected');
        expect(encodedInspectRefGuardBytes(longRes.issue.message)).toBeLessThan(2048);
        expect(longRes.issue.message).toContain(`waveguard.File.long.${longKey}`);
        expect(longRes.issue.message).not.toContain('...]');
        expect(parseRefAddress(`waveguard.File.long.${longKey}`)).not.toBeNull();

        // 3. Key exceeding 4096-byte address limit -> never emits a truncated or invalid example address.
        const ultraKey = 'u'.repeat(4200);
        const ultraVal = { [ultraKey]: 'x'.repeat(50_000) };
        const ultraRes = guardModelInspectRef(
            fakeTurn(ultraVal, smallSchema),
            'waveguard.File.ultra',
            'value',
            { status: 'ready', value: ultraVal },
            { consoleAvailable: false },
        );
        expect(ultraRes.status).toBe('rejected');
        if (ultraRes.status !== 'rejected') throw new Error('expected rejected');
        expect(encodedInspectRefGuardBytes(ultraRes.issue.message)).toBeLessThan(2048);
        expect(ultraRes.issue.message).not.toContain('such as ');
        expect(ultraRes.issue.message).toContain('read a smaller subfield by key');

        // 4. Heavily quote/backslash-escaped keys -> full worst-case double-escaped OpenAI / Anthropic / stdio wire envelope stays < 2 KiB!
        const escapedVal: Record<string, string> = {};
        for (let i = 0; i < 12; i++) {
            escapedVal[`p${i}` + '\\"'.repeat(24)] = 'z'.repeat(4000);
        }
        const escapedRes = guardModelInspectRef(
            fakeTurn(escapedVal, smallSchema),
            'waveguard.File.escaped',
            'value',
            { status: 'ready', value: escapedVal },
            { consoleAvailable: true },
        );
        expect(escapedRes.status).toBe('rejected');
        if (escapedRes.status !== 'rejected') throw new Error('expected rejected');
        expect(encodedInspectRefGuardBytes(escapedRes.issue.message)).toBeLessThan(2048);
        // Verify encodedInspectRefGuardBytes uses protocol-neutral double-escaped payload + fixed allowance (160 B).
        const doubleEscaped = Buffer.byteLength(
            JSON.stringify(JSON.stringify({ code: 'REF_INSPECT_TOO_LARGE', message: escapedRes.issue.message })),
            'utf8',
        );
        expect(encodedInspectRefGuardBytes(escapedRes.issue.message)).toBe(doubleEscaped + 160);
        const addrMatch = escapedRes.issue.message.match(/such as (waveguard\.File\.escaped\S+) with mode="value"/);
        if (addrMatch) {
            expect(parseRefAddress(addrMatch[1]!)).not.toBeNull();
        }
    });
});

describe('invokeNative system-inspect_ref audience split (real Node Worker)', () => {
    it('guards model audience at 32 KiB, returns small subpaths, and lets program audience read exact values', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'aotui-inspect-guard-'));
        const sdkUrl = pathToFileURL(join(process.cwd(), '..', 'sdk', 'dist', 'index.js')).href;
        const appFile = join(dir, 'big-ref-app.mjs');
        const bigText = 'A'.repeat(48 * 1024);

        const bigSchemaProps: string[] = [];
        for (let i = 0; i < 320; i++) {
            bigSchemaProps.push(`f_${i}: { type: 'string', description: '${'D'.repeat(120)}' }`);
        }

        await writeFile(appFile, `
import { createApp, defineViewType } from ${JSON.stringify(sdkUrl)};

export default createApp({
    app_name: 'big_ref_app',
    initialize(app) {
        const BigView = defineViewType({
            name: 'main',
            multiplicity: 'single',
        });
        app.defineViewTypes([BigView]);
        const result = app.publish(() => [
            BigView.frame(({ ref }) => {
                const payload = ref('payload', { huge: ${JSON.stringify(bigText)}, small: 'tiny-ok' }, {
                    schema: {
                        type: 'object',
                        properties: {
                            huge: { type: 'string' },
                            small: { type: 'string' },
                        },
                        required: ['huge', 'small'],
                        additionalProperties: false,
                    },
                });
                const giantSchemaRef = ref('giantSchemaRef', { f_0: 'ok' }, {
                    schema: {
                        type: 'object',
                        properties: { ${bigSchemaProps.join(', ')} },
                    },
                });
                return {
                    body: 'Big Ref view ' + payload.link('Payload') + ' ' + giantSchemaRef.link('GiantSchema'),
                };
            }),
        ]);
        if (!result.ok) throw new Error('publish failed: ' + result.issue.code + ' ' + result.issue.message);
    },
});
`, 'utf8');

        const runtime = createRuntime();
        try {
            const desktop = await runtime.createDesktop();
            desktop.registerApp({ installationId: 'big', name: 'big_ref_app', modulePath: appFile });
            const opened = await desktop.openApp('big');
            const turn = desktop.beginTurn();
            const observed = await turn.observe([opened]);
            expect(observed.status).toBe('observed');

            const plan = projectDesktop({
                turn,
                apps: [{ appId: opened.appId, instanceId: opened.instanceId }],
                catalog: desktop.listApps().map(app => ({ app })),
                capabilities: ['inspectRef'],
            });
            const binding = adoptPresentation(desktop, turn, plan);
            expect(binding.status).toBe('adopted');
            if (binding.status !== 'adopted') throw new Error('expected adopted');

            const payloadAddr = `${opened.appId}.main.payload`;
            const smallSubAddr = `${opened.appId}.main.payload.small`;
            const giantSchemaAddr = `${opened.appId}.main.giantSchemaRef`;

            // 1. Direct model read of oversized object -> blocked at 32 KiB with < 2 KiB hint.
            const modelBig = await binding.invokeNative(
                'system-inspect_ref',
                { address: payloadAddr, mode: 'value' },
                'call-model-big',
                { inspectRefAudience: 'model', consoleAvailable: false },
            );
            expect(modelBig.kind).toBe('inspectRef');
            if (modelBig.kind !== 'inspectRef' || modelBig.result.status !== 'rejected') {
                throw new Error('expected model direct read rejection');
            }
            expect(modelBig.result.issue.code).toBe('REF_INSPECT_TOO_LARGE');
            expect(Buffer.byteLength(JSON.stringify(modelBig.result), 'utf8')).toBeLessThan(2048);
            expect(modelBig.result.issue.message).not.toContain('run_code');

            // 2. Direct model read of small subpath -> exact value returned.
            const modelSmall = await binding.invokeNative(
                'system-inspect_ref',
                { address: smallSubAddr, mode: 'value' },
                'call-model-small',
                { inspectRefAudience: 'model', consoleAvailable: false },
            );
            expect(modelSmall).toEqual({
                kind: 'inspectRef',
                result: { status: 'ready', value: 'tiny-ok' },
            });

            // 3. Direct model read of oversized root schema -> blocked with < 2 KiB hint.
            const modelGiantSchema = await binding.invokeNative(
                'system-inspect_ref',
                { address: giantSchemaAddr, mode: 'schema' },
                'call-model-giant-schema',
                { inspectRefAudience: 'model', consoleAvailable: false },
            );
            expect(modelGiantSchema.kind).toBe('inspectRef');
            if (modelGiantSchema.kind !== 'inspectRef' || modelGiantSchema.result.status !== 'rejected') {
                throw new Error('expected oversized schema rejection');
            }
            expect(modelGiantSchema.result.issue.code).toBe('REF_INSPECT_TOO_LARGE');
            expect(Buffer.byteLength(JSON.stringify(modelGiantSchema.result), 'utf8')).toBeLessThan(2048);
            expect(modelGiantSchema.result.issue.message).toContain('"f_0"');
            expect(modelGiantSchema.result.issue.message).toContain('mode="value"');
            expect(modelGiantSchema.result.issue.message).not.toContain('run_code');

            // 4. Program audience bypasses 32 KiB guard and receives exact frozen value and schema.
            const programBig = await binding.invokeNative(
                'system-inspect_ref',
                { address: payloadAddr, mode: 'value' },
                'call-program-big',
                { inspectRefAudience: 'program', consoleAvailable: true },
            );
            expect(programBig).toEqual({
                kind: 'inspectRef',
                result: { status: 'ready', value: { huge: bigText, small: 'tiny-ok' } },
            });

            const programSchema = await binding.invokeNative(
                'system-inspect_ref',
                { address: giantSchemaAddr, mode: 'schema' },
                'call-program-schema',
                { inspectRefAudience: 'program', consoleAvailable: true },
            );
            expect(programSchema.kind).toBe('inspectRef');
            if (programSchema.kind !== 'inspectRef' || programSchema.result.status !== 'ready' || !('schema' in programSchema.result)) {
                throw new Error('expected ready giant schema for program audience');
            }
            expect(Object.keys(programSchema.result.schema.properties as Record<string, unknown>)).toHaveLength(320);

            expect(turn.release()).toEqual([]);
        } finally {
            try {
                expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        }
    });
});
