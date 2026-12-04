import { expect, it } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentDriverV2Config, MessageWithTimestamp, ToolResult } from '@aotui/agent-driver-v2';
import type { AppInteractionPolicy, AppPolicyTarget } from '@aotui/runtime';
import { completed, fileAddress, fileDesktop, filesApp, filesPreview, operations } from '../fixtures/phase-five-files.js';
import { fixtureProvider, inspectObservation, journal, modelCall, watchUntil } from '../fixtures/batch-two-support.mjs';

const projectFiles: AppInteractionPolicy['project'] = ({ source }) => ({
    refs: Object.values(source.refs).map(({ id, ownerViewId }) => ({ refId: id, viewId: ownerViewId })),
    views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: source.views.filter(view => view.canClose).map(view => view.id),
});

it('binds an edit to both its selected file and the independent source Ref, then detects a real disk conflict', async () => {
    const f = await fileDesktop();
    try {
        const running = await f.desktop.openApp('files');
        const directory = await f.turn(running);
        expect(directory.presentation.tools.map(tool => tool.name)).not.toContain(operations.edit);
        for (const name of ['a.txt', 'b.txt'])
            expect(await directory.invoke(operations.open, 'open-' + name, { args: { name } })).toMatchObject(completed);

        const current = await f.turn(running);
        expect(directory.turn.isCurrent).toBe(false);
        const [a, b] = ['a.txt', 'b.txt'].map(name => current.snapshot.views.find(view => view.name === name)!);
        expect(a.id).not.toBe(b.id);
        expect(current.presentation.tools.filter(tool => tool.name === operations.edit)).toHaveLength(1);
        expect(await current.invoke(operations.edit, 'wrong-expected', { view_id: b.id, args: { expected: fileAddress(a), text: 'must not land' }, refSlots: ['expected'] }))
            .toMatchObject({ status: 'completed', admitted: true, result: { success: false, error: { code: 'FILE_CHANGED' } } });
        expect(await readFile(join(f.folder, 'b.txt'), 'utf8')).toBe('Bravo');
        const changed = await current.invoke(operations.edit, 'edit-b', { view_id: b.id, args: { expected: fileAddress(b), text: fileAddress(a) }, refSlots: ['expected', 'text'] });
        expect(changed).toMatchObject(completed);
        expect(await readFile(join(f.folder, 'a.txt'), 'utf8')).toBe('Alpha');
        expect(await readFile(join(f.folder, 'b.txt'), 'utf8')).toBe('Alpha');
        expect(current.turn.inspectRef(fileAddress(b), 'value')).toEqual({ status: 'ready', value: 'Bravo' });

        await writeFile(join(f.folder, 'a.txt'), 'External');
        expect(await current.invoke(operations.open, 'refresh-disk', { args: { name: 'a.txt' } })).toMatchObject(completed);
        expect(await filesPreview(running)).toContainEqual(expect.objectContaining({
            id: a.id, viewInstanceId: a.viewInstanceId, body: expect.stringContaining('External'),
        }));
        expect(current.turn.inspectRef(fileAddress(a), 'value')).toEqual({ status: 'ready', value: 'Alpha' });
        expect(await current.invoke(operations.edit, 'conflict', { view_id: a.id, args: { expected: fileAddress(a), text: 'must not land' }, refSlots: ['expected'] }))
            .toMatchObject({ status: 'completed', admitted: true, result: { success: false, error: { code: 'FILE_CHANGED' } } });
        expect(await readFile(join(f.folder, 'a.txt'), 'utf8')).toBe('External');
        expect(await journal(f.folder, 'edits')).toEqual([{ name: 'b.txt', text: 'Alpha' }]);
        expect(await f.desktop.readReceipt({ appId: running.appId, instanceId: running.instanceId, invocationId: current.invocationId('edit-b') })).toEqual(changed);
        expect(await running.readReceipt(current.invocationId('edit-b'))).toEqual(changed);
        expect(current.turn.release()).toEqual([]);
    } finally {
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true, unresolvedInvocations: [] });
    }
}, 15_000);

it('uses layout only for future adoption, preserves independent close and never transfers a note to a replacement', async () => {
    const f = await fileDesktop();
    const source = new f.SemanticAOTUIDrivenSource(f.desktop);
    const prepare = () => source.getContext();
    const observe = async () => { const next = await prepare(); await next.adopt!(); return next; };
    try {
        const running = await f.desktop.openApp('files');
        const directory = await observe();
        for (const name of ['a.txt', 'b.txt'])
            expect(await directory.executeTool!(operations.open, { args: { name } }, 'open-' + name)).toMatchObject({ outcomeStatus: 'succeeded' });
        const first = await observe();
        const [a, b] = ['a.txt', 'b.txt'].map(name => (name));
        const visible = await filesPreview(running);
        const left = visible.find(v => v.name === a)!, right = visible.find(v => v.name === b)!;
        const currentAddress = { app_id: filesApp, view_id: left.id };
        const editInput = { view_id: left.id, args: { expected: fileAddress(left), text: 'Edited through original Turn' }, refSlots: ['expected'] };

        expect(await first.executeTool!('system-collapse_view', { ...currentAddress, note: 'Return <A> & check' }, 'fold'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        expect(await first.executeTool!('system-inspect_ref', { address: fileAddress(left), mode: 'value' }, 'read-original'))
            .toMatchObject({ outcomeStatus: 'succeeded', result: { value: 'Alpha' } });

        expect(await first.executeTool!(operations.writable, { args: { name: a, writable: false } }, 'disable-app-edit'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        expect(await first.executeTool!(operations.edit, editInput, 'original-now-readonly'))
            .toMatchObject({ outcomeStatus: 'failed', error: { code: 'FILE_READ_ONLY' } });
        expect(await first.executeTool!(operations.writable, { args: { name: a, writable: true } }, 'enable-app-edit'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        expect(await first.executeTool!(operations.edit, editInput, 'still-original'))
            .toMatchObject({ outcomeStatus: 'succeeded' });

        const folded = await prepare();
        expect(await folded.executeTool!(operations.edit, editInput, 'not-adopted'))
            .toMatchObject({ error: { code: 'SEMANTIC_CONTEXT_NOT_ADOPTED' } });
        const foldedText = folded.messages.map(message => String(message.content)).join('\n');
        expect(foldedText).toContain('Return &lt;A&gt; &amp; check');
        expect(foldedText).toContain('Bravo');
        expect(foldedText).not.toContain('Edited through original Turn');
        await folded.adopt!();
        expect(await first.executeTool!(operations.edit, editInput, 'prior-turn-retired'))
            .toMatchObject({ error: { code: 'SEMANTIC_CONTEXT_RELEASED' } });
        expect(await folded.executeTool!(operations.edit, editInput, 'refused-folded'))
            .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'TOOL_UNAVAILABLE' } });
        expect(await folded.executeTool!('system-inspect_ref', { address: fileAddress(left), mode: 'value' }, 'refused-hidden-ref'))
            .toMatchObject({ error: { code: 'REF_NOT_VISIBLE' } });
        expect(await folded.executeTool!(operations.edit, { view_id: right.id, args: { expected: fileAddress(right), text: 'Sibling remains editable' }, refSlots: ['expected'] }, 'right'))
            .toMatchObject({ outcomeStatus: 'succeeded' });

        const closed = await folded.executeTool!('system-close_view', currentAddress, 'close-old');
        expect(closed).toMatchObject({ outcomeStatus: 'succeeded', result: { removal: 'unconfirmed' } });
        expect(await folded.executeTool!('system-close_view', currentAddress, 'close-old')).toEqual(closed);
        expect(await folded.executeTool!(operations.open, { args: { name: a } }, 'open-replacement'))
            .toMatchObject({ outcomeStatus: 'succeeded' });
        const newLeft = (await filesPreview(running)).find(view => view.name === a)!;
        expect(newLeft.viewInstanceId).not.toBe(left.viewInstanceId);
        expect(newLeft.id).not.toBe(left.id);
        expect(await folded.executeTool!('system-close_view', currentAddress, 'replay-old-route'))
            .toMatchObject({ outcomeStatus: 'rejected', error: { code: 'VIEW_INSTANCE_REVOKED' } });
        const latest = await observe();
        const latestText = latest.messages.map(message => String(message.content)).join('\n');
        expect(latestText).toContain('Edited through original Turn');
        expect(latestText).toContain('Sibling remains editable');
        expect(latestText).not.toContain('Return &lt;A&gt;');
    } finally {
        await source.dispose();
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 15_000);

it('surfaces the once-only write and clears projection health after an accepted recovery frame', async () => {
    const f = await fileDesktop();
    try {
        const running = await f.desktop.openApp('files');
        const root = await f.turn(running);
        expect(await root.invoke(operations.open, 'open', { args: { name: 'a.txt' } })).toMatchObject(completed);
        const current = await f.turn(running);
        const a = current.snapshot.views.find(view => view.name === 'a.txt')!;
        const fault = join(f.folder, '.fail-file-view');
        await writeFile(fault, '');
        const input = { view_id: a.id, args: { expected: fileAddress(a), text: 'Once only' }, refSlots: ['expected'] };
        const written = await current.invoke(operations.edit, 'original-write', input);
        expect(written).toMatchObject({ ...completed, result: { success: true, data: { saved: true, projection: 'SNAPSHOT_INVALID' } } });
        await watchUntil(() => f.desktop.listApps()[0]?.issue?.code === 'SNAPSHOT_INVALID');
        expect(await inspectObservation(f.desktop, running)).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(await running.preview()).toMatchObject({ status: 'rejected', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(await current.invoke(operations.edit, 'original-write', input)).toEqual(written);
        expect(await journal(f.folder, 'edits')).toEqual([{ name: 'a.txt', text: 'Once only' }]);
        expect(await readFile(join(f.folder, 'a.txt'), 'utf8')).toBe('Once only');

        let hinted = false;
        f.desktop.output.subscribe(signal => {
            if (signal.reason === 'projection_recovered' && signal.instanceId === running.instanceId) hinted = true;
        });
        await rm(fault);
        await watchUntil(() => hinted);
        expect(f.desktop.listApps()[0]).toMatchObject({ status: 'running', issue: { code: 'SNAPSHOT_INVALID' } });
        expect(await running.readReceipt(current.invocationId('original-write'))).toEqual(written);
        const repaired = await f.turn(running);
        expect(f.desktop.listApps()[0]).not.toHaveProperty('issue');
        expect(repaired.snapshot.views).toContainEqual(expect.objectContaining({
            id: a.id, viewInstanceId: a.viewInstanceId, body: expect.stringContaining('Once only'),
        }));
        expect(repaired.turn.inspectRef(fileAddress(a), 'value')).toEqual({ status: 'ready', value: 'Once only' });
    } finally {
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 15_000);

it('captures policy for each real App owner and denies a forbidden call before acceptance after reopen', async () => {
    const grants: AppInteractionPolicy = {
        project: projectFiles,
        authorize: () => false, canReadReceipt: () => true,
    };
    const cause = new Error('Test Host policy construction failed');
    let fail = true;
    const captures: AppPolicyTarget[] = [];
    const f = await fileDesktop('Bravo', { policyForApp(target) {
        captures.push(target);
        if (fail) throw cause;
        return grants;
    } });
    try {
        await expect(f.desktop.openApp('files')).rejects.toMatchObject({ code: 'APP_INTERACTION_POLICY_CREATION_FAILED', cause });
        expect(f.desktop.listApps()).toEqual([{ installationId: 'files', name: filesApp, status: 'registered', registrationId: expect.any(String) }]);
        fail = false;
        const first = await f.desktop.openApp('files', { policy: { ...grants, authorize: () => true } });
        const allowed = await f.turn(first);
        const opened = await allowed.invoke(operations.open, 'allowed-first', { args: { name: 'a.txt' } });
        expect(opened).toMatchObject(completed);
        expect(await first.readReceipt(allowed.invocationId('allowed-first'))).toEqual(opened);
        const locator = { appId: first.appId, instanceId: first.instanceId, invocationId: allowed.invocationId('allowed-first') };
        const foreign = await f.createDesktop();
        expect(await foreign.readReceipt(locator)).toMatchObject({ status: 'unavailable', issue: { code: 'RESULT_UNAVAILABLE' } });
        expect(await first.beginClose().completion).toMatchObject({ resourcesReleased: true });
        const second = await f.desktop.openApp('files');
        expect(second.instanceId).not.toBe(first.instanceId);
        expect(f.desktop.getRunningApp(first.appId, first.instanceId)).toMatchObject({ status: 'rejected' });
        const denied = await f.turn(second);
        expect(await denied.invoke(operations.open, 'denied-second', { args: { name: 'b.txt' } }))
            .toMatchObject({ status: 'rejected', admitted: false, issue: { code: 'INVOCATION_PERMISSION_DENIED' } });
        expect(await second.readReceipt(denied.invocationId('denied-second'))).toMatchObject({ status: 'unavailable' });
        expect(await f.desktop.readReceipt(locator)).toMatchObject({ status: 'unavailable', issue: { code: 'RESULT_UNAVAILABLE' } });
        expect(captures).toEqual([filesApp, second.appId].map(appId => ({ desktopId: f.desktop.id, installationId: 'files', appId, name: filesApp })));
        expect(await filesPreview(second)).toHaveLength(1);
    } finally {
        expect(await f.close()).toMatchObject({ ok: true, resourcesReleased: true });
    }
}, 15_000);

it('sends the installed Files App pages and native tool schemas in an adopted request to a loopback Provider', async () => {
    const provider = await fixtureProvider({ captureRaw: true });
    const edits: string[] = [];
    const f = await fileDesktop('Bravo', { policyForApp: () => ({
        project: projectFiles,
        authorize(context) {
            if (context.source.kind === 'tool' && context.source.tool.name === 'edit') edits.push(context.invocationId);
            return true;
        },
        canReadReceipt: () => true,
    }) }).catch(async cause => { await provider.close(); throw cause; });
    const source = new f.SemanticAOTUIDrivenSource(f.desktop);
    const history: MessageWithTimestamp[] = [];
    const results = new Map<string, ToolResult>();
    const errors: Error[] = [];
    const save: NonNullable<AgentDriverV2Config['onAssistantMessage']> = message => {
        history.push({ ...message, timestamp: Date.now() });
    };
    const driver = new f.AgentDriverV2({
        llm: { model: 'aotui-turn-fixture', provider: { id: 'local-files', baseURL: provider.url }, apiKey: 'local-fixture' },
        sources: [{ name: source.name, onUpdate: () => () => {}, getContext: policy => source.getContext(policy) },
            { name: 'history', onUpdate: () => () => {}, async getContext() { return { messages: history.slice(), tools: {} }; } }],
        onAssistantMessage: save,
        onToolResult(message, delivered) {
            save(message);
            for (const result of delivered) results.set(result.toolCallId, result);
        },
        onRunError(error) { errors.push(error); },
    });
    const step = async (label: string, calls: ReturnType<typeof modelCall>[] = []) => {
        save({ role: 'user', content: label });
        provider.replyNext({ label, calls });
        await driver.trigger();
        await watchUntil(() => errors.length > 0 || provider.failures.length > 0 ||
            (driver.getState() === 'idle' && provider.requests.some(request => request.label === label)));
        expect(errors).toEqual([]);
        expect(provider.failures).toEqual([]);
        const request = provider.requests.find(request => request.label === label)!;
        return request.body as { messages: { role: string; content: unknown }[];
            tools: { function: { name: string; parameters: unknown } }[] };
    };
    let product: Record<string, unknown> | undefined;
    try {
        const started = await step('open-app', [modelCall('start-files', 'system-open_app', { installation_id: 'files' })]);
        expect(started.tools.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['system-open_app', 'system-close_app']));
        expect(results.get('start-files')).toMatchObject({ outcomeStatus: 'succeeded' });
        const root = await step('open-files', [
            modelCall('open-a', operations.open, { args: { name: 'a.txt' } }), modelCall('open-b', operations.open, { args: { name: 'b.txt' } }),
        ]);
        expect(root.tools.map(tool => tool.function.name)).not.toContain(operations.edit);
        expect(results.get('open-a')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(results.get('open-b')).toMatchObject({ outcomeStatus: 'succeeded' });
        const owner = f.desktop.listApps().find(app => app.status === 'running');
        if (owner?.status !== 'running') throw Error('The Provider did not open the Files App');
        const running = f.desktop.getRunningApp(owner.appId, owner.instanceId);
        if (running.status !== 'ready') throw Error(running.issue.message);
        const preview = await filesPreview(running.app);
        const a = preview.find(view => view.name === 'a.txt')!, b = preview.find(view => view.name === 'b.txt')!;
        const edited = await step('edit-b', [
            modelCall('edit-b', operations.edit, { view_id: b.id, args: { expected: fileAddress(b), text: 'Bravo updated' }, refSlots: ['expected'] }),
        ]);
        const schema = edited.tools.filter(tool => tool.function.name === operations.edit).map(tool => tool.function.parameters);
        expect(schema).toHaveLength(1);
        expect(schema[0]).toMatchObject({ required: ['view_id', 'args', 'refSlots'], properties: {
            view_id: { type: 'string' }, args: { required: ['expected', 'text'] },
        } });
        expect(JSON.stringify(edited.messages)).toContain('# a.txt');
        expect(JSON.stringify(edited.messages)).toContain('# b.txt');
        expect(results.get('edit-b')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(edits).toHaveLength(1);
        const invocationId = edits[0]!;
        expect(invocationId).not.toEqual('edit-b');
        const receipt = await running.app.readReceipt(invocationId);
        expect(receipt).toMatchObject(completed);
        expect(await f.desktop.readReceipt({ appId: owner.appId, instanceId: owner.instanceId, invocationId })).toEqual(receipt);
        const files = { 'a.txt': await readFile(join(f.folder, 'a.txt'), 'utf8'), 'b.txt': await readFile(join(f.folder, 'b.txt'), 'utf8') };
        expect(files).toEqual({ 'a.txt': 'Alpha', 'b.txt': 'Bravo updated' });

        await step('fold-a', [modelCall('fold-a', 'system-collapse_view', { app_id: filesApp, view_id: a.id, note: 'See <A>' }),
            modelCall('read-prior-a', 'system-inspect_ref', { address: fileAddress(a), mode: 'value' })]);
        expect(results.get('fold-a')).toMatchObject({ outcomeStatus: 'succeeded' });
        expect(results.get('read-prior-a')).toMatchObject({ outcomeStatus: 'succeeded', result: { value: 'Alpha' } });
        const folded = await step('folded', [modelCall('read-folded-a', 'system-inspect_ref', { address: fileAddress(a), mode: 'value' }),
            modelCall('read-visible-b', 'system-inspect_ref', { address: fileAddress(b), mode: 'value' })]);
        const foldedPage = folded.messages
            .flatMap(message => message.role === 'user' && typeof message.content === 'string'
                ? [...message.content.matchAll(/<view\b[^>]*>[\s\S]*?<\/view>/g)].map(match => match[0]) : [])
            .find(block => block.startsWith(`<view view_id="${a.id}"`));
        expect(foldedPage).toContain('See &lt;A&gt;');
        expect(foldedPage).not.toContain('Available references');
        expect(foldedPage).not.toContain('Alpha');
        expect(folded.tools.filter(tool => tool.function.name === operations.edit).map(tool => tool.function.parameters)).toEqual(schema);
        expect(results.get('read-folded-a')).toMatchObject({ outcomeStatus: 'rejected', error: { code: 'REF_NOT_VISIBLE' } });
        expect(results.get('read-visible-b')).toMatchObject({ outcomeStatus: 'succeeded', result: { value: 'Bravo updated' } });
        const writes = await journal(f.folder, 'edits');
        expect(writes).toEqual([{ name: 'b.txt', text: 'Bravo updated' }]);
        product = { requests: provider.requests, files, receipts: { 'edit-b': receipt }, writes };
    } finally {
        await driver.closeToolTurn();
        driver.dispose();
        await source.dispose();
        await provider.close();
        const shutdown = await f.close();
        expect(shutdown).toMatchObject({ ok: true, resourcesReleased: true });
        if (product && process.env.AOTUI_TURN_PRODUCT_EVIDENCE)
            await writeFile(process.env.AOTUI_TURN_PRODUCT_EVIDENCE, JSON.stringify({ ...product, shutdown }, null, 2));
    }
}, 20_000);
