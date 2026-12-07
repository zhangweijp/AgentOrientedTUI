import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { createRuntime } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

it('AC-GC-1: blocks direct model >32 KiB inspectRef while letting PTC imports and tools["system-inspect_ref"] read exact values', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-gc1-ptc-'));
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    const entry = join(folder, 'big-refs.mjs');
    const hugeStr = 'Z'.repeat(60 * 1024);

    try {
        await writeFile(entry, `
import { createApp, defineViewType } from ${JSON.stringify(pathToFileURL(resolve('sdk/dist/index.js')).href)};
export default createApp({
    app_name: 'notes',
    initialize(app) {
        const Page = defineViewType({ name: 'Page', multiplicity: 'single' });
        app.defineViewTypes([Page]);
        const frame = app.publish(() => [Page.frame(({ ref }) => {
            ref('largeObj', { huge: ${JSON.stringify(hugeStr)}, small: 'subpath-ok' }, {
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
            ref('largeStr', ${JSON.stringify(hugeStr)}, {
                schema: { type: 'string' },
            });
            return { body: 'Page with largeObj and largeStr refs.' };
        })]);
        if (!frame.ok) throw new Error(frame.issue.message);
    },
});
`, 'utf8');

        desktop.registerApp({ installationId: 'notes', name: 'notes', modulePath: entry });
        await desktop.openApp('notes');

        // Part A: With Console / PTC enabled (`run_code` delivered)
        const ptcSource = new SemanticAOTUIDrivenSource(desktop);
        try {
            const context = await ptcSource.getContext();
            try {
                await context.adopt!();
                expect(context.tools['run_code']).toBeDefined();
                expect(context.tools['system-inspect_ref']).toBeDefined();

                // 1. Direct model read of >32 KiB object -> rejected with < 2 KiB hint mentioning run_code.
                const directObj = await context.executeTool!(
                    'system-inspect_ref',
                    { address: 'notes.Page.largeObj', mode: 'value' },
                    'direct-obj',
                );
                expect(directObj).toMatchObject({
                    outcomeStatus: 'rejected',
                    error: { code: 'REF_INSPECT_TOO_LARGE' },
                });
                expect(Buffer.byteLength(JSON.stringify(directObj), 'utf8')).toBeLessThan(2048);
                expect(directObj?.error?.message).toContain('"huge"');
                expect(directObj?.error?.message).toContain('run_code');
                expect(directObj?.error?.message).not.toContain('more keys');

                // 2. Direct model read of small subpath -> succeeds with exact value.
                const directSmall = await context.executeTool!(
                    'system-inspect_ref',
                    { address: 'notes.Page.largeObj.small', mode: 'value' },
                    'direct-small',
                );
                expect(directSmall).toMatchObject({
                    outcomeStatus: 'succeeded',
                    result: { value: 'subpath-ok' },
                });

                // 3. PTC run_code via `imports` reads exact >32 KiB Ref value and computes exact length.
                const viaImports = await context.executeTool!(
                    'run_code',
                    {
                        imports: ['notes.Page.largeObj'],
                        code: 'inspect(JSON.stringify({ len: refs.notes.Page.largeObj.huge.length, small: refs.notes.Page.largeObj.small }));',
                    },
                    'ptc-imports',
                );
                expect(viaImports).toMatchObject({
                    outcomeStatus: 'succeeded',
                    result: {
                        output: [JSON.stringify({ len: 60 * 1024, small: 'subpath-ok' })],
                    },
                });

                // 4. PTC run_code via `tools["system-inspect_ref"]` bypasses 32 KiB model guard and reads exact value.
                const viaSubcall = await context.executeTool!(
                    'run_code',
                    {
                        code: `
const res = await tools["system-inspect_ref"]({ address: "notes.Page.largeObj", mode: "value" });
inspect(JSON.stringify({ len: res.value.huge.length, small: res.value.small }));
`,
                    },
                    'ptc-subcall',
                );
                expect(viaSubcall).toMatchObject({
                    outcomeStatus: 'succeeded',
                    result: {
                        output: [JSON.stringify({ len: 60 * 1024, small: 'subpath-ok' })],
                    },
                });
            } finally {
                await context.release?.();
            }
        } finally {
            await ptcSource.dispose();
        }

        // Part B: Console excluded by provider toolSchemaPolicy (no `run_code` delivered)
        const nativeOnlySource = new SemanticAOTUIDrivenSource(desktop);
        try {
            const context = await nativeOnlySource.getContext({
                label: 'native-only-test',
                check: (schema) => {
                    const props = schema && typeof schema === 'object' && 'properties' in schema
                        ? (schema as { properties?: Record<string, unknown> }).properties
                        : undefined;
                    if (props && 'code' in props && 'imports' in props) {
                        return { path: '$', reason: 'Console disabled for this test model' };
                    }
                    return undefined;
                },
            });
            try {
                await context.adopt!();
                expect(context.tools['run_code']).toBeUndefined();
                expect(context.tools['system-inspect_ref']).toBeDefined();

                const directStr = await context.executeTool!(
                    'system-inspect_ref',
                    { address: 'notes.Page.largeStr', mode: 'value' },
                    'direct-str-no-console',
                );
                expect(directStr).toMatchObject({
                    outcomeStatus: 'rejected',
                    error: { code: 'REF_INSPECT_TOO_LARGE' },
                });
                expect(Buffer.byteLength(JSON.stringify(directStr), 'utf8')).toBeLessThan(2048);
                expect(directStr?.error?.message).toContain('cannot be sliced');
                expect(directStr?.error?.message).not.toContain('run_code');
                expect(directStr?.error?.message).not.toContain('Console');
            } finally {
                await context.release?.();
            }
        } finally {
            await nativeOnlySource.dispose();
        }
    } finally {
        try {
            expect((await runtime.beginClose().completion).resourcesReleased).toBe(true);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    }
});
