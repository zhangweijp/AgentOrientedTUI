import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const packages = ['./core', './sdk', './runtime', './agent-driver-v2', './agent-driver-adapter'];
const verifier = fileURLToPath(new URL('../fixtures/verify-provider-modes.mjs', import.meta.url));
let scratch: string;
let evidence: string;

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'));

beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'aotui-installed-provider-'));
    const configured = process.env.AOTUI_PACKAGE_CONSUMER_DIR;
    const consumer = configured ?? join(scratch, 'consumer');
    evidence = process.env.AOTUI_PHASE5_PROVIDER_EVIDENCE ?? join(scratch, 'evidence');
    if (!configured) {
        const packed = await run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', scratch, ...packages], { cwd: root });
        const archives = packed.stdout.trim().split('\n').map(name => join(scratch, name));
        expect(archives).toHaveLength(packages.length);
        await run('npm', ['install', '--prefix', consumer, '--ignore-scripts', '--prefer-offline',
            '--no-audit', '--no-fund', ...archives, 'typebox@1.4.3', 'typescript@7.0.2', '@types/node@24']);
    }
    await run(process.execPath, [verifier, consumer, evidence]);
}, 120_000);

afterAll(async () => { if (scratch) await rm(scratch, { recursive: true, force: true }); });

it('drives the packaged Files App through an independent Host and the actual Provider encoders', async () => {
    const { localCases } = await readJson(join(evidence, 'summary.json'));
    expect(Object.keys(localCases)).toHaveLength(24);
    const proof = await readJson(join(evidence, 'independent-host/evidence.json'));
    expect(proof).toMatchObject({ disk: { A: 'Original A', B: 'Original A' }, writes: [{ name: 'B.txt' }],
        finalSchema: { required: ['view_id', 'args', 'refSlots'], properties: { args: { required: ['text'] } } } });
    expect(proof.requests.map(({ label }: { label: string }) => label)).toEqual(['open both', 'copy A to B', 'finish']);
    for (const provider of ['openai', 'anthropic', 'deepseek']) {
        for (const prefix of ['group-A-', 'group-C-dispatch-', 'group-C-console-']) {
            expect(localCases[prefix + provider]).toMatchObject({ finalDisk: proof.disk, writes: 1 });
        }
    }
    for (const label of ['group-A-openai', 'group-C-dispatch-openai', 'group-C-console-openai']) {
        expect(await readJson(join(evidence, label, 'evidence.json'))).toMatchObject({
            mounts: { closedA: 'VIEW_INSTANCE_REVOKED', staleB: 'VIEW_INSTANCE_REVOKED', writesWhileStale: 0 },
        });
    }
    expect(await readJson(join(evidence, 'group-B-claude-background/evidence.json'))).toMatchObject({ writes: [] });
});

it('uses two distinct installed Workers for the typed Ref contract and its protected, public, and explicit grants', async () => {
    for (const label of ['ref-strategy-1', 'ref-strategy-2', 'ref-strategy-3', 'ref-strategy-2-explicit-grant']) {
        const folder = join(evidence, label);
        const proof = await readJson(join(folder, 'evidence.json'));
        expect(proof.facts).toMatchObject({
            whole: { edit: { value: { field: 'to', value: ['first@example.test', 'second@example.test', 'first@example.test'] } } },
            wrongArray: { result: { error: { code: 'REF_VALUE_UNSUPPORTED' } }, writes: 0 },
            closedSource: { result: { error: { code: 'REF_NOT_VISIBLE' } }, writes: 0 },
            literalAfterClose: { value: { field: 'count', value: 8 } },
        });
        expect(proof.selected).toEqual(proof.empty);
        const [draft] = [...new Set(proof.writes.map((record: { threadId: number }) => record.threadId))];
        const [started, stopped] = (await readFile(join(folder, 'contacts-lifecycle.jsonl'), 'utf8')).trim().split('\n')
            .map(line => JSON.parse(line));
        expect(stopped).toEqual({ ...started, event: 'stop' });
        expect(draft).toBeGreaterThan(0);
        expect(started.threadId).toBeGreaterThan(0);
        expect(draft).not.toBe(started.threadId);
        for (const [thread, entry] of [[draft, 'provider-mode-values.js'], [started.threadId, 'batch-three-contacts.js']]) {
            const modules = await readFile(join(evidence, 'worker-modules', thread + '.jsonl'), 'utf8');
            expect(modules).toContain('/@aotui/runtime/dist/worker-runtime/index.js');
            expect(modules).toContain('/dist/' + entry);
            expect(modules).not.toMatch(/(?:\/|\+)acorn(?:\/|@)/);
        }
        expect(await readJson(join(folder, 'shutdown.json'))).toMatchObject({ resourcesReleased: true });
    }
});
