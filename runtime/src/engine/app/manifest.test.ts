import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readAppManifest } from './manifest.js';
import { APP_LIFECYCLE_PROTOCOL, VIEW_TYPE_TOOL_PROTOCOL } from '@aotui/core/producer';
import { createRuntime } from '../../facades/facades.js';

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'aotui-manifest-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

async function app(fields: Record<string, unknown> = {}) {
    const modulePath = join(directory, 'dist/entry.mjs');
    const manifestPath = join(directory, 'aoapp.json');
    await mkdir(join(directory, 'dist'));
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await writeFile(modulePath, 'throw new Error("Discovery must not import the App.");');
    await writeFile(manifestPath, JSON.stringify({
        app_name: '3' + 'a'.repeat(50), version: '1.0.0', description: 'Declared description',
        toolAuthoringProtocol: VIEW_TYPE_TOOL_PROTOCOL, appLifecycleSupport: APP_LIFECYCLE_PROTOCOL,
        entry: { main: './dist/entry.mjs' }, ...fields,
    }));
    return { modulePath, manifestPath };
}

it('discovers the same immutable metadata from a directory or its generated entry without importing it', async () => {
    const { modulePath } = await app();
    const result = await readAppManifest(directory);
    expect(result).toEqual({ metadata: { app_name: '3' + 'a'.repeat(50), description: 'Declared description' }, modulePath });
    expect(Object.isFrozen(result) && Object.isFrozen(result.metadata)).toBe(true);
    expect(await readAppManifest(modulePath)).toEqual(result);
    expect(await readAppManifest(pathToFileURL(modulePath).href)).toEqual(result);
});

it('rejects unmatched and nonexistent explicit files without falling back to the declared entry', async () => {
    const { manifestPath } = await app();
    const other = join(directory, 'dist/other.mjs'), missing = join(directory, 'missing.mjs');
    await writeFile(other, '');
    await expect(readAppManifest(other)).rejects.toMatchObject({
        code: 'APP_IDENTITY_MISMATCH', context: { path: manifestPath + '#entry.main' },
    });
    await expect(readAppManifest(missing)).rejects.toMatchObject({ code: 'APP_MANIFEST_INVALID', context: { path: missing } });
});

it.each([
    [{ app_name: '' }, 'APP_MANIFEST_INVALID', 'app_name'],
    [{ entry: { main: './dist/missing.mjs' } }, 'APP_MANIFEST_INVALID', 'entry.main'],
    [{ toolAuthoringProtocol: 'old' }, 'APP_AUTHORING_PROTOCOL_UNSUPPORTED', 'toolAuthoringProtocol'],
    [{ appLifecycleSupport: 'old' }, 'APP_LIFECYCLE_UNSUPPORTED', 'appLifecycleSupport'],
    [{ appLifecycleSupport: 'app-lifecycle-v3' }, 'APP_LIFECYCLE_UNSUPPORTED', 'appLifecycleSupport'],
] as const)('rejects invalid static fields (%s) with a located diagnostic', async (fields, code, field) => {
    const { manifestPath } = await app(fields);
    const error = await readAppManifest(directory).catch(reason => reason);
    expect(error.code).toBe(code);
    expect(error.path ?? error.context?.path).toContain(manifestPath + '#' + field);
});

it('discovery requires a manifest and explicit bare entry registration does not import it', async () => {
    const bare = join(directory, 'bare.mjs');
    await writeFile(bare, '');
    await writeFile(join(directory, 'package.json'), '{"main":"bare.mjs"}');
    await expect(readAppManifest(directory)).rejects.toMatchObject({ code: 'APP_MANIFEST_INVALID' });
    const runtime = createRuntime();
    try {
        const desktop = await runtime.createDesktop();
        expect(desktop.registerApp({ installationId: 'bare', name: 'bare', modulePath: bare })).toBeUndefined();
        expect(desktop.listApps()[0]).toEqual({ installationId: 'bare', name: 'bare', status: 'registered' });
    } finally { await runtime.beginClose().completion; }
});

it('admits two installations of the same manifest on one empty Desktop without starting either', async () => {
    const { modulePath } = await app();
    const runtime = createRuntime();
    const desktop = await runtime.createDesktop();
    try {
        const declaration = await readAppManifest(modulePath);
        const { app_name: name, description } = declaration.metadata;
        const options = { installationId: 'a', modulePath: declaration.modulePath, name, description };
        desktop.registerApp(options);
        desktop.registerApp({ ...options, installationId: 'b' });
        expect(() => desktop.registerApp(options)).toThrow(expect.objectContaining({ code: 'APP_ALREADY_EXISTS' }));
        expect(desktop.listApps().map(item => [item.installationId, item.status, item.appId, item.description]))
            .toEqual([['a', 'registered', undefined, 'Declared description'], ['b', 'registered', undefined, 'Declared description']]);
    } finally {
        const report = await runtime.beginClose().completion;
        expect(report).toMatchObject({ resourcesReleased: true, appCleanup: [] });
    }
});
