import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { createTurnCoordinator } from '@aotui/core/host';
import type { AppExecutionBackend } from '../../../spi/runtime/execution-backend.js';
import type { AppManager } from '../manager.js';
import type { AppWorkerHost } from '../worker-host.js';

const runtime = fileURLToPath(new URL('../../../../', import.meta.url));
export const authorSdk = pathToFileURL(join(runtime, '../sdk/dist/index.js')).href;

export async function executionHostFixture() {
    const directory = await mkdtemp(join(tmpdir(), 'aotui-worker-host-test-'));
    const remove = () => rm(directory, { recursive: true, force: true });
    try {
        const modules = join(directory, 'node_modules', '@aotui');
        await mkdir(modules, { recursive: true });
        await symlink(join(runtime, '../core'), join(modules, 'core'), 'dir');
        await writeFile(join(directory, 'package.json'), '{"type":"module"}');
        await build({
            entryPoints: {
                'engine/app/manager': join(runtime, 'src/engine/app/manager.ts'),
                'engine/app/worker-host': join(runtime, 'src/engine/app/worker-host.ts'),
                'transport/node-worker-transport': join(runtime, 'src/transport/node-worker-transport.ts'),
                'worker-runtime/index': join(runtime, 'src/worker-runtime/index.ts'),
            },
            outdir: directory, bundle: true, platform: 'node', format: 'esm', packages: 'external',
        });
        const modulePath = join(directory, 'fixture.mjs');
        await writeFile(modulePath, `
            export { AppManager } from './engine/app/manager.js';
            export { AppWorkerHost } from './engine/app/worker-host.js';
            export { nodeWorkerBackend } from './transport/node-worker-transport.js';
            export { createTurnCoordinator } from '@aotui/core/host';
        `);
        const api: {
            AppManager: typeof AppManager;
            AppWorkerHost: typeof AppWorkerHost;
            nodeWorkerBackend: AppExecutionBackend;
            createTurnCoordinator: typeof createTurnCoordinator;
        } = await import(pathToFileURL(modulePath).href);
        async function app(source: string) {
            const folder = await mkdtemp(join(directory, 'app-'));
            const entry = join(folder, 'app.mjs');
            await writeFile(entry, source);
            return { folder, modulePath: pathToFileURL(entry).href };
        }
        return { ...api, app, remove, workerFile: join(directory, 'worker-runtime/index.js') };
    } catch (error) {
        await remove();
        throw error;
    }
}
