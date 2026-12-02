import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CreateDesktopOptions, IDesktop, RunningApp } from '@aotui/runtime';
import type { ViewPresentation } from '@aotui/runtime/adapters';

export const filesApp = 'turn_files';
export const operations = {
    open: filesApp + '-Directory-open_file',
    writable: filesApp + '-Directory-set_writable',
    edit: filesApp + '-File-edit',
};
const consumer = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
const runtimeDir = resolve(consumer ? join(consumer, 'node_modules', '@aotui') : '.', 'runtime');

type Packages = {
    runtime: typeof import('@aotui/runtime');
    adapters: typeof import('@aotui/runtime/adapters');
    source: typeof import('@aotui/agent-driver-adapter');
    driver: typeof import('@aotui/agent-driver-v2');
};

async function loadPackages(folder: string): Promise<Packages> {
    if (!consumer) return { runtime: await import('@aotui/runtime'), adapters: await import('@aotui/runtime/adapters'),
        source: await import('@aotui/agent-driver-adapter'), driver: await import('@aotui/agent-driver-v2') };
    const entry = join(folder, 'consumer.mjs');
    await writeFile(entry, ["export * as runtime from '@aotui/runtime';", "export * as adapters from '@aotui/runtime/adapters';",
        "export * as source from '@aotui/agent-driver-adapter';", "export * as driver from '@aotui/agent-driver-v2';"].join('\n'));
    return import(pathToFileURL(entry).href);
}

export async function fileDesktop(b = 'Bravo', options?: CreateDesktopOptions) {
    const scratch = await mkdtemp(join(consumer ?? tmpdir(), 'aotui-phase-five-files-'));
    const folder = join(scratch, 'files');
    try {
        const packages = await loadPackages(scratch);
        const { metadata, modulePath } = await packages.runtime.readAppManifest(join(runtimeDir, 'examples', 'files'));
        await mkdir(folder);
        await Promise.all([writeFile(join(folder, 'a.txt'), 'Alpha'), writeFile(join(folder, 'b.txt'), b)]);
        const runtime = packages.runtime.createRuntime();
        try {
            const desktop = await runtime.createDesktop(options);
            desktop.registerApp({ installationId: 'files', name: metadata.app_name, modulePath,
                config: { folder, traceProjection: true } });
            return { desktop, folder, SemanticAOTUIDrivenSource: packages.source.SemanticAOTUIDrivenSource,
                AgentDriverV2: packages.driver.AgentDriverV2,
                projectDesktop: packages.adapters.projectDesktop,
                turn: (running: RunningApp, layout?: ReadonlyMap<string, ViewPresentation>) =>
                    filesTurn(packages.adapters, desktop, running, layout),
                createDesktop: () => runtime.createDesktop(),
                close: async () => {
                    try { return await runtime.beginClose().completion; }
                    finally { await rm(scratch, { recursive: true, force: true }); }
                } };
        } catch (error) {
            await runtime.beginClose().completion;
            throw error;
        }
    } catch (error) {
        await rm(scratch, { recursive: true, force: true });
        throw error;
    }
}

export async function filesPreview(running: RunningApp) {
    const snapshot = await running.preview();
    if (snapshot.status === 'rejected') throw new Error(snapshot.issue.code + ' ' + snapshot.issue.message);
    return snapshot.views;
}

async function filesTurn({ projectDesktop, adoptPresentation }: Packages['adapters'], desktop: IDesktop, running: RunningApp,
    layout?: ReadonlyMap<string, ViewPresentation>) {
    const turn = desktop.beginTurn();
    try {
        const observed = await turn.observe([running]);
        const first = observed.status === 'observed' ? observed.apps[0]! : observed;
        if (first.status === 'rejected') throw new Error(first.issue.code + ' ' + first.issue.message);
        const snapshot = first.observation;
        const presentation = projectDesktop({ turn, apps: [{ appId: snapshot.appId, instanceId: snapshot.instanceId, ...(layout ? { layout } : {}) }],
            catalog: desktop.listApps().map(app => ({ app })), capabilities: ['closeView', 'inspectRef', 'collapseView', 'expandView'] });
        const adopted = adoptPresentation(desktop, turn, presentation);
        if (adopted.status === 'rejected') throw new Error(adopted.issue.code + ' ' + adopted.issue.message);
        if (adopted.cleanupIssues.length) throw new Error(JSON.stringify(adopted.cleanupIssues));
        return { turn, snapshot, presentation, invocationId: adopted.deriveInvocationId, async invoke(name: string, id: string, input: unknown) {
            const called = await adopted.invokeNative(name, input, id);
            if (called.kind === 'rejected') return { status: 'rejected' as const, admitted: false as const, issue: called.issue };
            if (called.kind !== 'invocation') throw new Error('Expected an App operation');
            return called.result;
        } };
    } finally { if (!turn.isCurrent) turn.release(); }
}

export const fileAddress = (view: { id: string }) => filesApp + '.' + view.id + '.text';
export const fileRef = (view: { id: string }) => '$ref.' + fileAddress(view);
export const completed = { status: 'completed', admitted: true, result: { success: true } };
