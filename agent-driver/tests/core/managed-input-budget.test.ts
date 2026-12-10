import { afterEach, expect, it, vi } from 'vitest';
import { AgentDriver, ModelInputError, type ContextDrivenSource, type DrivenSourceContext, type ManagedBudgetRecovery,
    type RunSettlement } from '../../src/index.js';

const receipt = 'Ledger row 017. '.repeat(384);
const history: DrivenSourceContext = { messages: [
    { role: 'assistant', region: 'session', timestamp: 1, content: [{ type: 'tool-call', toolName: 'read', toolCallId: 'original', input: {} }] },
    { role: 'tool', region: 'session', timestamp: 2, content: [
        { type: 'tool-result', toolName: 'read', toolCallId: 'original', output: { type: 'json', value: { receipt } } },
    ] },
], tools: {} };
function fixture(getContext: ContextDrivenSource['getContext'], recovery: ManagedBudgetRecovery) {
    const errors: Error[] = [], settlements: RunSettlement[] = [];
    const fetch = vi.fn(async () => new Response(
        'data: {"id":"local","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"Ready."},"finish_reason":null}]}\n\n' +
        'data: {"id":"local","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetch);
    const unexpected = () => { throw Error('Unexpected tool operation.'); };
    const driver = new AgentDriver({ llm: { model: 'fixture', provider: { id: 'compatible', baseURL: 'http://fixture.invalid/v1' },
        credentialMode: 'explicit', apiKey: 'offline-fixture', inputBudget: () => ({ contextWindow: 768, maxOutputTokens: 256 }) },
        sources: [{ name: 'receipt', getContext, onUpdate: () => () => {} }], workLoop: { debounceMs: 1 },
        onRunError(error) { errors.push(error); }, managed: { maxWaitMs: 10, recovery,
            acquireRunPermit: () => ({ status: 'granted', permit: { permitId: 'local', isCurrent: () => true, release() {} } }),
            prepareRun: () => ({ status: 'ready' }), execution: {
                transportGate: () => ({ status: 'prepared', commitBeforeSend: () => ({ status: 'armed', authorizationRef: 'local' }) }),
                acceptResponse: c => ({ status: 'committed', batchRef: c.attempt.requestCorrelation, intents: [], presentations: [] }),
                armToolDispatch: unexpected, recordToolOutcome: unexpected, publishToolBatch: unexpected,
                settleRun(row) { settlements.push(row); return { status: 'committed', recordRef: row.run.runId }; },
            },
        },
    });
    const run = async () => { await driver.trigger(); expect((await driver.waitForQuiescence({ timeoutMs: 2500 })).status).toBe('quiescent'); };
    return { driver, fetch, errors, settlements, run };
}
afterEach(() => vi.unstubAllGlobals());

it('keeps the measured budget failure on its own H and preserves ordinary failures and successful recovery', async () => {
    let mode: 'oversized' | 'recover' | 'fits' | 'source-failure' = 'oversized';
    const ordinary = Object.assign(new Error('Model input exceeds the available budget.'), { code: 'MODEL_INPUT_BUDGET_EXCEEDED' });
    const f = fixture(async () => {
        if (mode === 'source-failure') throw ordinary;
        if (mode !== 'fits') return history;
        return { messages: [{ role: 'user', region: 'projection', timestamp: 1, content: 'Short.' }], tools: {} };
    }, {
        choose: () => ({ kind: 'presentation_rebuild', hint: {} }),
        rebuildPresentation: () => { if (mode === 'recover') mode = 'fits'; return { status: 'rebuilt' }; },
        compactHistory: () => { throw Error('Unexpected compaction.'); },
    });
    f.driver.start();
    try {
        expect(Buffer.byteLength(receipt)).toBe(6144);
        await f.run();
        expect(f.errors[0]).toBeInstanceOf(ModelInputError);
        expect(f.errors[0]).toMatchObject({ code: 'MODEL_INPUT_BUDGET_EXCEEDED', details: { inputLimit: 512 } });
        expect(f.settlements[0]).toMatchObject({ kind: 'incomplete-or-failed', attempts: [], issue: { code: 'MODEL_INPUT_BUDGET_EXCEEDED' } });
        expect(JSON.stringify(f.settlements[0]?.issue)).not.toContain(receipt);
        expect(f.fetch).not.toHaveBeenCalled();
        mode = 'recover'; await f.run();
        expect(f.settlements[1]?.kind).toBe('normal-final'); expect(f.settlements[1]?.issue).toBeUndefined();
        expect(f.fetch).toHaveBeenCalledTimes(1);
        mode = 'source-failure'; await f.run();
        expect(f.settlements[2]).toMatchObject({ kind: 'incomplete-or-failed', attempts: [], issue: { code: 'E_RUN_INCOMPLETE' } });
        expect(f.errors).toHaveLength(2); expect(f.errors[1]).toBe(ordinary);
        expect(new Set(f.settlements.map(row => row.run.runId)).size).toBe(3);
    } finally { await f.driver.closeAndDrain(); }
});

it('reports a rejected tool-free summary input before either model request reaches transport', async () => {
    const f = fixture(async () => history, {
        choose: () => ({ kind: 'history_compaction', hint: {} }), rebuildPresentation: () => { throw Error('Unexpected rebuild.'); },
        async compactHistory(ctx) {
            const summary = await ctx.runSummary({ excerpt: receipt, sourceEvidence: [] });
            expect(summary).toMatchObject({ status: 'rejected', issue: { code: 'MODEL_INPUT_BUDGET_EXCEEDED' } });
            if (summary.status === 'rejected') return summary;
            throw Error('Unexpected summary approval.');
        },
    });
    f.driver.start();
    try {
        await f.run();
        expect(f.settlements[0]).toMatchObject({ attempts: [], issue: { code: 'MODEL_INPUT_BUDGET_EXCEEDED' } });
        expect(f.fetch).not.toHaveBeenCalled();
    } finally { await f.driver.closeAndDrain(); }
});
