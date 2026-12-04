import { expect, it } from 'vitest';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime, type AppInteractionPolicy, type IDesktop, type InvocationContext, type RunningApp } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { CHANGED, ORIGINAL, journal, modelCall, watchUntil } from '../fixtures/batch-two-support.mjs';
import { localModel, sourceContext, userText, wireTools } from '../fixtures/provider-mode-local.mjs';

const contactsModule = new URL('../../sdk/tests/fixtures/batch-three-contacts.ts', import.meta.url).href;
const draftModule = new URL('../fixtures/phase-five-mail.mjs', import.meta.url).href;
const tool = 'mail-draft-set_recipients';
const to = 'contacts.list.emails';
const nativeTo = '$ref.' + to;
const project: AppInteractionPolicy['project'] = ({ source }) => ({
    refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
    views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
});
const policy: AppInteractionPolicy = { project, authorize: () => true, canReadReceipt: () => true };

async function setBook(folder: string, revision: string, emails: readonly string[]) {
    const path = join(folder, 'people.json');
    await writeFile(path + '.next', JSON.stringify({ revision, people: [], emails }));
    await rename(path + '.next', path);
}

async function world(record?: readonly string[]) {
    const folder = await mkdtemp(join(tmpdir(), 'aotui-phase-five-mail-'));
    const runtime = createRuntime({ worker: { timeoutMs: 4000 } });
    const desktop = await runtime.createDesktop();
    const tried: InvocationContext[] = [];
    const accept = { ...policy, authorize(context: InvocationContext) {
        if (!record || record.includes(context.invocationId)) tried.push(context);
        return true;
    } };
    desktop.registerApp({ installationId: 'contacts', name: 'contacts', modulePath: contactsModule, config: { folder } });
    desktop.registerApp({ installationId: 'mail', name: 'mail', modulePath: draftModule, config: { folder } });
    await setBook(folder, 'original contacts', ORIGINAL);
    return { desktop, folder, tried, openDraft: () => desktop.openApp('mail', { policy: accept }), close: async () => {
        try {
            await rm(join(folder, 'park-draft'), { force: true });
            return await runtime.beginClose().completion;
        } finally { await rm(folder, { recursive: true, force: true }); }
    } };
}

async function adopt(desktop: IDesktop, apps: readonly RunningApp[]) {
    const turn = desktop.beginTurn();
    try {
        const batch = await turn.observe(apps);
        if (batch.status === 'rejected') throw new Error(batch.issue.message);
        const snapshots = batch.apps.map(observed => {
            if (observed.status === 'rejected') throw new Error(observed.issue.message);
            return observed.observation;
        });
        const adopted = turn.adopt({ apps: snapshots.map(s => ({
            appId: s.appId, instanceId: s.instanceId, views: s.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
            refs: s.refs.map(({viewId,refId,consumers}) => ({ viewId, refId, ...(consumers && { consumers }) })), closeViewIds: [],
        })) });
        if (adopted.status === 'rejected') throw new Error(adopted.issue.message);
        expect(adopted.cleanupIssues).toEqual([]);
        return { turn, request(name: string, invocationId: string, args: { to?: string }) {
            for (const snapshot of snapshots) {
                const tool = snapshot.tools.find(tool => snapshot.appId + '-' + tool.viewType + '-' + tool.name === name);
                if (!tool) continue;
                const receivers = snapshot.views.filter(view => view.toolIds.includes(tool.id));
                expect(receivers).toHaveLength(1);
                return { kind: 'tool' as const, appId: snapshot.appId, toolId: tool.id, viewId: receivers[0]!.id, invocationId, args,
                    ...(args.to === undefined ? {} : { refSlots: [{ param: 'to' }] }) };
            }
            throw new Error('No observed Tool ' + name);
        } };
    } finally { if (!turn.isCurrent) expect(turn.release()).toEqual([]); }
}

it('sends the exact two-App selection, freezes public Ref values across a Provider wait, and filters a disabled source', async () => {
    const f = await world();
    const source = new SemanticAOTUIDrivenSource(f.desktop);
    const run = await localModel('openai', [sourceContext(source.name, source.getContext.bind(source))]);
    try {
        const contacts = await f.desktop.openApp('contacts', { policy });
        const mail = await f.openDraft();
        const request = await run.step('Capture both Apps', [modelCall('capture', tool, { args: { to: nativeTo } })], async () => {
            await setBook(f.folder, 'updated contacts', CHANGED);
            await watchUntil(async () => {
                const next = await contacts.preview();
                return next.status === 'previewed' && next.views.some(view => view.body.includes('updated contacts'));
            });
        });
        expect(userText(request.body).join('\n')).toContain('original contacts');
        expect(userText(request.body).join('\n')).not.toContain('updated contacts');
        expect(wireTools(request.body).find((entry: { name: string }) => entry.name === tool)?.schema)
            .toMatchObject({ required: ['args'], additionalProperties: false,
                properties: { args: { required: ['to'], additionalProperties: false } } });
        expect(run.results.get('capture')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(f.tried).toMatchObject([{ rawArgs: { to }, effectiveArgs: { to: ORIGINAL },
            source: { instanceId: mail.instanceId }, refSources: [{ appId: contacts.appId, scope: 'public', param: 'to' }] }]);
        const { invocationId } = f.tried[0]!;
        expect(invocationId).not.toBe('capture');
        const original = await mail.readReceipt(invocationId);
        expect(original).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
        expect(f.tried[0]?.refSources[0]?.snapshotId).not.toBe(f.tried[0]?.source.snapshotId);

        source.setAppEnabled('contacts', false);
        const targetOnly = await run.step('The source is disabled', [modelCall('denied', tool, { args: { to: nativeTo } })]);
        expect(userText(targetOnly.body).join('\n')).not.toContain('app_id="contacts"');
        expect(run.results.get('denied')).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_NOT_VISIBLE' } });
        expect(f.tried).toHaveLength(1);
        expect(await journal(f.folder, 'draft-writes')).toEqual(await journal(f.folder, 'draft-handler'));
        expect(await journal(f.folder, 'draft-writes')).toMatchObject([{ to: ORIGINAL, threadId: expect.any(Number) }]);
        expect(await f.desktop.readReceipt({ appId: mail.appId, instanceId: mail.instanceId, invocationId })).toEqual(original);
    } finally {
        await run.close();
        await source.dispose();
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 20_000);

it('holds a closed origin and one admitted late write, then resolves the same original receipt without retry', async () => {
    const f = await world(['late', 'duplicate']);
    try {
        const contacts = await f.desktop.openApp('contacts', { policy });
        const mail = await f.openDraft();
        const original = await adopt(f.desktop, [contacts, mail]);
        expect(await contacts.beginClose().completion).toMatchObject({ resourcesReleased: true });
        expect(original.turn.inspectRef(to, 'value')).toEqual({ status: 'ready', value: ORIGINAL });
        const park = join(f.folder, 'park-draft');
        await writeFile(park, '');
        const request = original.request(tool, 'late', { to });
        expect(await original.turn.invoke(request, { timeoutMs: 100 })).toMatchObject({ status: 'pending', admitted: true });
        await watchUntil(async () => (await journal(f.folder, 'draft-handler')).length === 1);
        expect(await original.turn.invoke(request, { timeoutMs: 25 })).toMatchObject({ status: 'pending', admitted: true });
        expect(await original.turn.invoke(original.request(tool, 'duplicate', { to }))).toMatchObject({
            status: 'rejected', admitted: false, issue: { code: 'INVOCATION_BUSY' },
        });
        expect(await f.desktop.readReceipt({ appId: mail.appId, instanceId: mail.instanceId, invocationId: 'late' }))
            .toMatchObject({ status: 'pending', admitted: true });
        expect(await journal(f.folder, 'draft-writes')).toEqual([]);

        const next = await adopt(f.desktop, [mail]);
        expect(original.turn.isCurrent).toBe(false);
        expect(next.turn.inspectRef(to, 'value')).toMatchObject({ status: 'rejected', issue: { code: 'REF_NOT_VISIBLE' } });
        await rm(park);
        const late = await watchUntil(async () => {
            const receipt = await mail.readReceipt('late');
            return receipt.status !== 'pending' && receipt;
        });
        expect(late).toMatchObject({ status: 'completed', admitted: true, result: { success: true } });
        expect(await mail.readReceipt('late')).toEqual(late);
        expect(f.tried).toHaveLength(1);
        expect(await journal(f.folder, 'draft-handler')).toEqual(await journal(f.folder, 'draft-writes'));
        expect(await journal(f.folder, 'draft-writes')).toMatchObject([{ to: ORIGINAL, threadId: expect.any(Number) }]);
        expect(next.turn.release()).toEqual([]);
    } finally {
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true, unresolvedInvocations: [] });
    }
}, 15_000);

it('keeps the grant on the exact single Draft opening despite same-name siblings and fixed-ID replacement', async () => {
    const f = await world(['allowed', 'wrong-owner', 'old-opening', 'new-opening']);
    try {
        const mail = await f.openDraft();
        const views = await mail.preview();
        if (views.status === 'rejected') throw new Error(views.issue.message);
        const old = views.views.find(view => view.id === 'draft')!;
        const other = join(f.folder, 'other');
        await mkdir(other);
        f.desktop.registerApp({ installationId: 'mail2', name: 'mail', modulePath: draftModule, config: { folder: other } });
        const otherDraft = await f.desktop.openApp('mail2');
        expect(otherDraft.appId).not.toBe(mail.appId);
        const contacts = await f.desktop.openApp('contacts', { policy: { ...policy, async project(context) {
            const original = await project(context);
            return { ...original, refs: original.refs.map(grant => ({
                ...grant, consumers: [{ appId: mail.appId, instanceId: mail.instanceId, viewId: old.id, viewInstanceId: old.viewInstanceId }],
            })) };
        } } });
        const first = await adopt(f.desktop, [contacts, mail, otherDraft]);
        expect(await first.turn.invoke(first.request(tool, 'allowed', { to }))).toMatchObject({ status: 'completed', admitted: true });
        expect(await first.turn.invoke(first.request(otherDraft.appId + '-draft-set_recipients', 'wrong-owner', { to })))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'REF_NOT_VISIBLE' } });
        expect(await first.turn.invoke(first.request('mail-control-replace', 'replace', {}))).toMatchObject({ status: 'completed', admitted: true });
        const changed = await mail.preview();
        expect(changed).toMatchObject({ status: 'previewed', views: expect.arrayContaining([
            expect.objectContaining({ id: old.id, viewInstanceId: expect.not.stringContaining(old.viewInstanceId) }),
        ]) });
        expect(await first.turn.invoke(first.request(tool, 'old-opening', { to })))
            .toMatchObject({ status: 'rejected', admitted: true, issue: { code: 'VIEW_INSTANCE_REVOKED' } });
        const latest = await adopt(f.desktop, [contacts, mail]);
        expect(await latest.turn.invoke(latest.request(tool, 'new-opening', { to })))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'REF_NOT_VISIBLE' } });
        expect(await journal(f.folder, 'draft-handler')).toMatchObject([{ to: ORIGINAL }]);
        expect(await journal(other, 'draft-handler')).toEqual([]);
    } finally {
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 15_000);
