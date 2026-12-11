import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fixtureProvider } from '../../../tests/fixtures/batch-two-support.mjs';
import {
    AgentDriver, jsonSchema, type AgentDriverConfig, type ContextDrivenSource, type DriverWorkState, type DrivenSourceContext,
    type FinalWireAttempt, type ManagedWorkLoop, type ResponseCandidate, type RunPermit, type RunSettlement,
    type ToolOutcomeRecord,
} from '../../src/index.js';

const key = 'loopback-fixture';
const llm = { model: 'fixture', provider: { id: 'compatible', baseURL: 'http://fixture.invalid/v1' }, credentialMode: 'explicit' as const, apiKey: key };
const fixtureTool = { inputSchema: jsonSchema({ type: 'object', properties: {}, additionalProperties: false }) };
const committed = { status: 'committed', recordRef: 'record' } as const;
const armed = { status: 'armed', authorizationRef: 'auth' } as const;
const problem = { code: 'TEST_REJECTION', message: 'Fixture deliberately rejected this step.' };

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { resolve, promise };
}

function chat(calls: string[] = [], text = calls.length ? '' : 'Ready.', options: { finish?: string; done?: boolean; role?: boolean } = {}) {
    const delta = { ...(options.role !== false && { role: 'assistant' }), content: text,
        ...(calls.length && { tool_calls: calls.map((id, index) => ({ index, id, type: 'function', function: { name: 'apply', arguments: '{}' } })) }) };
    const frame = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
        id: 'response-1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    const body = frame(delta, null) + frame({}, options.finish ?? (calls.length ? 'tool_calls' : 'stop')) + (options.done === false ? '' : 'data: [DONE]\n\n');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function fixture(overrides: Partial<ManagedWorkLoop> = {}, input?: {
    context?: DrivenSourceContext; initialUpdate?: boolean; llm?: AgentDriverConfig['llm']; debounceMs?: number
}) {
    const events: string[] = [], settlements: RunSettlement[] = [], attempts: FinalWireAttempt[] = [], candidates: ResponseCandidate[] = [];
    const outcomes: ToolOutcomeRecord[] = [], states: DriverWorkState[] = [];
    const release = vi.fn(() => { events.push('release-permit'); });
    const permit = { permitId: 'permit', isCurrent: () => true, release };
    const config: ManagedWorkLoop = {
        maxWaitMs: 40, acquireRunPermit: async () => ({ status: 'granted', permit }),
        prepareRun: () => ({ status: 'ready' }),
        execution: {
            transportGate(wire) {
                attempts.push(wire); events.push('C' + wire.attempt.attemptOrdinal);
                return { status: 'prepared', commitBeforeSend: () => { events.push('commit-C'); return armed; } };
            },
            acceptResponse(candidate) {
                candidates.push(candidate); events.push('D');
                if (candidate.classification === 'unacceptable') return { status: 'not-accepted', issue: problem };
                const batchRef = 'batch-' + candidate.attempt.requestCorrelation;
                return { status: 'committed', batchRef, intents: candidate.calls.map(({ args, ...call }) => ({
                    ...call, attempt: candidate.attempt, batchRef, operationId: batchRef + '-' + call.ordinal,
                })), presentations: attempts.at(-1)!.sources.map(source => ({ captureRef: source.captureRef, finalWireProof: {} })) };
            },
            armToolDispatch: ({ intent }) => { events.push('E' + intent.ordinal); return armed; },
            recordToolOutcome: row => { outcomes.push(row); events.push(row.phase + row.intent.ordinal); return committed; },
            publishToolBatch: () => { events.push('G'); return committed; },
            settleRun: row => { settlements.push(row); events.push('H'); return committed; },
        },
        recovery: { choose: () => ({ kind: 'no_progress', issue: problem }), rebuildPresentation: () => ({ status: 'rejected', issue: problem }),
            compactHistory: () => ({ status: 'rejected', issue: problem }) },
        onWorkChanged: state => states.push(state),
        ...overrides,
    };
    const signal = { emit: () => {} }, unsubscribe = vi.fn(), adopt = vi.fn(), confirm = vi.fn(), capture = { source: 'original' };
    const context: DrivenSourceContext = input?.context ?? {
        messages: [{ role: 'user', region: 'projection', content: '检查', timestamp: 1 },
            { role: 'user', region: 'projection', content: '检查', timestamp: 2 }],
        sidecar: { captureRef: capture, messages: [{ index: 0, proof: { origin: 1 } }, { index: 1, proof: { origin: 2 } }] },
        tools: { apply: fixtureTool }, driverArmedTools: new Set(['apply']), adopt, confirmAcceptedPresentation: confirm,
        executeManagedTool: async intent => { events.push('execute' + intent.ordinal); return { status: 'needs-recording',
            result: { toolName: 'apply', toolCallId: intent.toolCallId, result: { data: 'x'.repeat(6144) }, outcomeStatus: 'succeeded' },
            fact: { kind: 'source-result', dispatch: 'attempted', proof: { actual: true } } }; },
        release: () => { events.push('release-context'); },
    };
    const getContext = vi.fn(async () => context);
    const source: ContextDrivenSource = { name: 'source', onUpdate(fn) { signal.emit = fn; if (input?.initialUpdate) fn(); return unsubscribe; }, getContext };
    const driver = new AgentDriver({ sources: [source], llm: input?.llm ?? llm,
        workLoop: { debounceMs: input?.debounceMs ?? 3 }, managed: config });
    return { driver, config, events, settlements, attempts, candidates, outcomes, states, release, signal, context, getContext, adopt, confirm, unsubscribe };
}
const drained = (driver: AgentDriver) => driver.waitForQuiescence({ timeoutMs: 6000 });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('managed AgentDriver through public source, admission, SDK transport and delivery', () => {
    it('retains synchronous demand before start, merges while waiting, and returns a late unused permit after pause', async () => {
        const grant = deferred<{ status: 'granted'; permit: RunPermit }>(), lateRelease = vi.fn(), actualRelease = vi.fn();
        const acquisitionSignals: AbortSignal[] = [];
        const acquire = vi.fn(async (signal: AbortSignal) => {
            acquisitionSignals.push(signal);
            return acquisitionSignals.length === 1 ? grant.promise : { status: 'granted' as const, permit: { permitId: 'current', isCurrent: () => true, release: actualRelease } };
        });
        const f = fixture({ acquireRunPermit: acquire }, { initialUpdate: true });
        vi.stubGlobal('fetch', vi.fn(async () => chat()));
        expect(f.driver.getWorkState()).toMatchObject({ running: false, pending: true, debounceArmed: true });
        await f.driver.trigger();
        expect(acquire).not.toHaveBeenCalled();
        f.driver.start();
        await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
        f.signal.emit(); expect(f.driver.getWorkState()).toMatchObject({ demand: 'explicit', waitingAdmission: true });
        f.driver.pause();
        expect(acquisitionSignals[0]!.aborted).toBe(true);
        grant.resolve({ status: 'granted', permit: { permitId: 'stale', isCurrent: () => true, release: lateRelease } });
        expect((await drained(f.driver)).status).toBe('quiescent');
        expect(lateRelease).toHaveBeenCalledOnce(); expect(f.getContext).not.toHaveBeenCalled();
        f.driver.resume(); await drained(f.driver);
        expect(actualRelease).toHaveBeenCalledOnce(); expect(f.settlements[0]?.kind).toBe('normal-final');
        expect(f.settlements[0]?.run.permitId).toBe('current');
        expect((await f.driver.closeAndDrain()).sealed).toBe(true); f.signal.emit(); f.driver.start(); await f.driver.trigger();
        expect(f.getContext).toHaveBeenCalledOnce(); expect(f.unsubscribe).toHaveBeenCalledOnce();
    });

    it('bounds a sustained debounce and parks until a fresh wake changes admission', async () => {
        vi.useFakeTimers();
        const acquire = vi.fn(async () => ({ status: 'parked' as const, issue: problem }));
        const f = fixture({ acquireRunPermit: acquire, maxWaitMs: 40 }, { debounceMs: 30 });
        f.driver.start();
        for (let i = 0; i < 4; i++) { f.signal.emit(); await vi.advanceTimersByTimeAsync(10); }
        expect(acquire).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(500);
        expect(acquire).toHaveBeenCalledOnce(); expect(f.driver.getWorkState().pending).toBe(true);
        await f.driver.trigger(); await vi.advanceTimersByTimeAsync(10); expect(acquire).toHaveBeenCalledTimes(2);
        await f.driver.closeAndDrain();
    });

    it('gates each actual retry with the same request and journals original tool operations before publishing full model parts', async () => {
        const f = fixture();
        const fetch = vi.fn(async () => {
            f.events.push('send');
            return fetch.mock.calls.length === 1 ? new Response('{}', { status: 503, headers: { 'retry-after-ms': '2' } }) : chat(['a','b']);
        });
        vi.stubGlobal('fetch', fetch);
        f.driver.start(); await f.driver.trigger(); expect((await drained(f.driver)).status).toBe('quiescent');
        expect(f.events).toEqual(['C1','commit-C','send','C2','commit-C','send','D','E0','execute0','execution0','E1','execute1','execution1',
            'delivery0','delivery1','G','release-context','H','release-permit']);
        const [first, second] = f.attempts;
        expect(first!.attempt.requestCorrelation).toBe(second!.attempt.requestCorrelation);
        expect(first!.attempt.inputDigest).toBe(createHash('sha256').update(first!.encodedBody).digest('hex'));
        expect(first!.inputBytes).toBe(Buffer.byteLength(first!.encodedBody));
        expect(first!.expectedProjectionText).toBe('检查\n\n检查');
        expect(first!.sources.map(s => s.textRange)).toEqual([{ startUtf8: 0, endUtf8: 6 }, { startUtf8: 8, endUtf8: 14 }]);
        expect(f.candidates[0]?.attempt).toBe(second!.attempt);
        const part = f.outcomes.find(row => row.phase === 'delivery');
        expect(part?.phase === 'delivery' && part.part.output).toEqual({ type: 'json', value: { data: 'x'.repeat(6144) } });
        expect(f.adopt).toHaveBeenCalledOnce();
        expect(f.settlements[0]).toMatchObject({ kind: 'tool-round', unresolvedOperationIds: [], attempts: [
            { transport: 'attempted', acceptance: 'not-accepted' }, { transport: 'attempted', acceptance: 'committed' }] });
        await f.driver.closeAndDrain();
    }, 10000);

    it.each([
        ['duplicate ID', () => chat(['same','same'])], ['truncated', () => chat(['a'], '', { done: false })],
        ['missing header', () => chat(['a'], '', { role: false })], ['empty stop', () => chat([], '')],
        ['output limit', () => chat([], 'Partial', { finish: 'length' })],
    ] as const)('rejects %s before any client dispatch and keeps identical input eligible after D failure', async (_case, first) => {
        const f = fixture();
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(first()).mockImplementation(async () => chat(['a'])));
        f.driver.start(); await f.driver.trigger(); await drained(f.driver);
        expect(f.candidates[0]).toMatchObject({ classification: 'unacceptable' });
        expect(f.outcomes).toEqual([]); expect(f.confirm).not.toHaveBeenCalled();
        expect(f.settlements[0]?.kind).toBe('incomplete-or-failed');
        await f.driver.trigger(); await drained(f.driver);
        expect(f.settlements[1]?.kind).toBe('tool-round');
        await f.driver.trigger(); await drained(f.driver);
        expect(f.settlements[2]?.kind).toBe('input-skipped');
        await f.driver.closeAndDrain();
    });

    it('stops at a failed execution journal and retains the remaining operation IDs', async () => {
        const f = fixture();
        vi.stubGlobal('fetch', vi.fn(async () => chat(['a','b'])));
        f.config.execution.recordToolOutcome = () => ({ status: 'unconfirmed', issue: problem });
        f.driver.start(); await f.driver.trigger(); await drained(f.driver);
        expect(f.events).toContain('execute0'); expect(f.events).not.toContain('E1'); expect(f.events).not.toContain('G');
        expect(f.settlements[0]!.unresolvedOperationIds).toHaveLength(2);
        await f.driver.closeAndDrain();
    });

    it('retains original local execution through abort and H failure, then releases only after a durable settlement', async () => {
        const f = fixture(), finish = deferred<void>(), started = deferred<void>();
        f.context.executeManagedTool = async (intent, _args, signal) => {
            started.resolve(); await finish.promise; expect(signal.aborted).toBe(true);
            return { status: 'recorded', result: { toolName: 'apply', toolCallId: intent.toolCallId, outcomeStatus: 'accepted' }, executionRecordRef: 'pending' };
        };
        const settle = vi.fn(() => ({ status: 'unconfirmed', issue: problem } as const));
        f.config.execution.settleRun = settle;
        vi.stubGlobal('fetch', vi.fn(async () => chat(['a','b'])));
        f.driver.start(); await f.driver.trigger(); await started.promise;
        const waiting = await f.driver.closeAndDrain({ timeoutMs: 10 });
        expect(waiting.status).toBe('unconfirmed'); expect(f.release).not.toHaveBeenCalled(); expect(settle).not.toHaveBeenCalled();
        finish.resolve(); expect((await drained(f.driver)).status).toBe('unconfirmed'); expect(f.release).not.toHaveBeenCalled();
        f.config.execution.settleRun = row => { f.settlements.push(row); return committed; };
        expect((await drained(f.driver)).status).toBe('quiescent');
        expect(f.release).toHaveBeenCalledOnce(); expect(f.settlements[0]!.unresolvedOperationIds).toHaveLength(1);
        expect(f.outcomes.find(r => r.phase === 'execution' && r.intent.ordinal === 1)).toMatchObject({ fact: { kind: 'not-dispatched' } });
    });
});

it('rechecks the original permit after asynchronous C preparation and records the attempt as not dispatched', async () => {
    let current = true;
    const prepare = deferred<void>(), entered = deferred<void>(), commit = vi.fn(() => armed);
    const f = fixture({ acquireRunPermit: async () => ({ status: 'granted', permit: { permitId: 'one', isCurrent: () => current, release() {} } }) });
    f.config.execution.transportGate = async () => { entered.resolve(); await prepare.promise; return { status: 'prepared', commitBeforeSend: commit }; };
    const transport = vi.fn(async () => chat()); vi.stubGlobal('fetch', transport);
    f.driver.start(); await f.driver.trigger(); await entered.promise;
    current = false; prepare.resolve(); await drained(f.driver);
    expect(commit).not.toHaveBeenCalled(); expect(transport).not.toHaveBeenCalled();
    expect(f.settlements[0]).toMatchObject({ kind: 'denied-or-cancelled', attempts: [{ transport: 'not-dispatched' }] });
    await f.driver.closeAndDrain();
});

it('retains failed cleanup until the original source returns a genuine later release fact', async () => {
    const f = fixture();
    let released = false;
    f.context.release = () => { throw new Error('original release failed'); };
    f.context.waitForRelease = async () => [{ resourceRef: 'runtime-original', stage: 'runtime', state: released ? 'released' : 'unconfirmed' }];
    vi.stubGlobal('fetch', vi.fn(async () => chat()));
    f.driver.start(); await f.driver.trigger(); expect((await drained(f.driver)).status).toBe('unconfirmed');
    expect(f.settlements[0]!.kind).toBe('cleanup-incomplete'); expect(f.release).not.toHaveBeenCalled();
    released = true; const result = await f.driver.closeAndDrain({ timeoutMs: 1500 });
    expect(result.status).toBe('quiescent'); expect(f.release).toHaveBeenCalledOnce();
    expect(result.evidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 'context', state: 'failed' }),
        { resourceRef: 'runtime-original', stage: 'runtime', state: 'unconfirmed' },
        { resourceRef: 'runtime-original', stage: 'runtime', state: 'released' },
    ]));
});

it('recovers an over-budget input on the same Run after releasing old captures; summary encoding and transport use no tools', async () => {
    let compacted = false; const evidence = Object.freeze({ epoch: 'e' });
    const f = fixture({}, { llm: { ...llm, inputBudget: () => ({ contextWindow: 4200, maxOutputTokens: 500 }) } });
    const releases: string[] = [];
    f.getContext.mockImplementation(async () => ({
        messages: [{ role: 'user', region: 'projection', timestamp: 0, content: compacted ? 'Now fits.' : 'large '.repeat(1500) }],
        tools: { apply: fixtureTool }, release() { releases.push(compacted ? 'new' : 'old'); },
    }));
    f.config.recovery.choose = () => ({ kind: 'history_compaction', hint: {} });
    f.config.recovery.compactHistory = async ctx => {
        expect(releases).toEqual(['old']);
        const first = await ctx.runSummary({ excerpt: 'Summarize the completed fixture.', sourceEvidence: [evidence] });
        expect(first).toMatchObject({ status: 'ready', text: 'Ready.', attempt: { purpose: 'compaction' } });
        expect((await ctx.runSummary({ excerpt: 'second', sourceEvidence: [] })).status).toBe('rejected');
        compacted = true; return { status: 'checkpoint-committed', checkpointRef: 'checkpoint' };
    };
    const actual = vi.fn(async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (!compacted) expect([undefined, 0]).toContain(body.tools?.length);
        else expect(body.tools).toHaveLength(1);
        return chat();
    });
    vi.stubGlobal('fetch', actual);
    f.driver.start(); await f.driver.trigger(); await drained(f.driver);
    expect(actual).toHaveBeenCalledTimes(2);
    expect(f.attempts.map(w => w.attempt.purpose)).toEqual(['compaction','business']);
    expect(new Set(f.attempts.map(w => w.attempt.requestCorrelation)).size).toBe(2);
    expect(new Set(f.attempts.map(w => w.attempt.run.runId)).size).toBe(1);
    expect(releases).toEqual(['old','new']); expect(f.settlements[0]?.kind).toBe('normal-final');
    await f.driver.closeAndDrain();
});

it.each([true,false])('recaptures a token-fitting presentation once before C, fresh=%s', async fresh => {
    const f = fixture();
    let rebuilt = false;
    const released: boolean[] = [];
    f.getContext.mockImplementation(async () => {
        const original = !rebuilt;
        return { messages: [{ role: 'user', content: 'short', timestamp: 0 }], tools: {},
            requiresPresentationRebuild: original || !fresh, release() { released.push(original); } };
    });
    f.config.recovery.choose = vi.fn(input => {
        expect(input.reason).toBe('source-presentation-rebuild');
        return { kind: 'presentation_rebuild', hint: {} };
    });
    f.config.recovery.rebuildPresentation = () => {
        expect(released).toEqual([true]); rebuilt = true;
        return { status: 'rebuilt' };
    };
    const actual = vi.fn(async () => chat());
    vi.stubGlobal('fetch', actual);
    f.driver.start(); await f.driver.trigger(); await drained(f.driver);
    expect(actual).toHaveBeenCalledTimes(fresh ? 1 : 0);
    expect(f.getContext).toHaveBeenCalledTimes(2);
    expect(f.config.recovery.choose).toHaveBeenCalledOnce();
    expect(released).toEqual([true,false]);
    expect(f.settlements[0]?.kind).toBe(fresh ? 'normal-final' : 'incomplete-or-failed');
    expect(f.settlements[0]?.attempts.length).toBe(fresh ? 1 : 0);
    await f.driver.closeAndDrain();
});

it('applies the zero-cost OpenRouter policy to the actual SDK wire and requires explicit credentials', async () => {
    const model = 'fixture/model:free';
    const profile = { ...llm, model, provider: { id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', openRouterFreeOnly: true },
        inputBudget: () => ({ contextWindow: 12000, maxOutputTokens: 256 }) };
    expect(() => fixture({}, { llm: { ...profile, apiKey: undefined } })).toThrow(/explicit/i);
    expect(() => fixture({}, { llm: { ...profile, model: 'fixture/paid' } })).toThrow(/free/i);
    expect(() => fixture({}, { llm: { ...profile, provider: { ...profile.provider, baseURL: 'https://fixture.invalid/v1' } } })).toThrow(/endpoint/i);
    const f = fixture({}, { llm: profile });
    const fetch = vi.fn(async (_url, init) => {
        expect(init.redirect).toBe('error');
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({ model, modalities: ['text'], provider: { require_parameters: true, allow_fallbacks: false,
            max_price: { prompt: 0, completion: 0, request: 0, image: 0 } } });
        expect(body.models).toBeUndefined(); expect(body.plugins).toBeUndefined();
        return chat();
    });
    vi.stubGlobal('fetch', fetch);
    f.driver.start(); await f.driver.trigger(); await drained(f.driver);
    expect(fetch).toHaveBeenCalledOnce(); expect(f.settlements[0]?.kind).toBe('normal-final');
    await f.driver.closeAndDrain();
});

describe('observed OpenRouter usage trailers and safe transport diagnostics', () => {
    const profile: AgentDriverConfig['llm'] = { ...llm, model: 'fixture/model:free',
        provider: { id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', openRouterFreeOnly: true } };
    function trailerStream(change?: string) {
        const model = profile.model;
        const frame = (delta: object, finish_reason: string|null, usage = false, id = 'same-original', index = 0) =>
            'data: ' + JSON.stringify({ id, object:'chat.completion.chunk', created:1, model,
                choices:[{ index, delta, finish_reason, native_finish_reason:finish_reason }],
                ...(usage && {service_tier:'default',usage:{prompt_tokens:40,completion_tokens:10,total_tokens:50}}) }) + '\n\n';
        const start=frame({role:'assistant',content:''},null);
        const call=frame({tool_calls:[{index:0,id:'original-call',type:'function',function:{name:'apply',arguments:'{}'}}]},null);
        const end=frame({content:'',role:'assistant',reasoning:null},'tool_calls');
        const summary=frame({role:'assistant',content:change==='late-text'?'private response text':'',
            ...(change==='late-reasoning' && {reasoning:'private provider reasoning'}),...(change==='late-call' && {tool_calls:[{index:0}]})},
            change==='conflicting-finish'?'stop':'tool_calls',change!=='missing-usage',change==='different-id'?'different-original':undefined,change==='different-index'?1:0);
        return new Response(start+call+end+summary+(change==='twice'?summary:'')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
    }

    it.each([undefined,'late-text','late-reasoning','late-call','conflicting-finish','missing-usage','different-id','different-index','twice'] as const)
    ('keeps the original terminal and dispatches only for its identical empty usage trailer (%s)', async mode => {
        const f=fixture({}, {llm:profile});
        vi.stubGlobal('fetch',vi.fn(async()=>trailerStream(mode)));
        f.driver.start();await f.driver.trigger();await drained(f.driver);
        const attempt=f.settlements[0]?.attempts[0];
        expect(attempt?.httpStatus).toBe(200);
        if (!mode) {
            expect(f.settlements[0]?.kind).toBe('tool-round');expect(f.events.filter(e=>e==='execute0')).toHaveLength(1);
            expect(attempt?.usage).toEqual({ inputTokens: 40, outputTokens: 10, totalTokens: 50 });
        } else {
            expect(f.settlements[0]?.kind).toBe('incomplete-or-failed');expect(f.events).not.toContain('execute0');
            expect(attempt).not.toHaveProperty('usage');
            expect(attempt?.issue).toMatchObject({code:'E_MODEL_RESPONSE_INVALID',validationReason:
                mode==='different-id'?'response_id_mismatch':mode==='different-index'?'invalid_choice':'post_finish_output'});
            expect(JSON.stringify(attempt?.issue)).not.toContain('private');
        }
        await f.driver.closeAndDrain();
    });

    it('preserves actual non-2xx headers, without admitting a D or exposing a Provider error payload', async () => {
        const f=fixture({}, {llm:profile});
        vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({error:{code:401,message:'private-provider-payload'}}),
            {status:401,headers:{'content-type':'application/json'}})));
        f.driver.start();await f.driver.trigger();await drained(f.driver);
        expect(f.candidates).toHaveLength(0);
        expect(f.settlements[0]).toMatchObject({kind:'incomplete-or-failed',issue:{code:'E_PROVIDER_HTTP',httpStatus:401},
            attempts:[{httpStatus:401,transport:'attempted',issue:{code:'E_PROVIDER_HTTP'}}]});
        expect(JSON.stringify(f.settlements[0])).not.toContain('private-provider-payload');
        await f.driver.closeAndDrain();
    });
});

describe('provider-reported usage on the original transport attempt', () => {
    // Reuse the provider ID on different physical responses. It cannot identify a request or attempt by itself.
    const chunk = (choices: object[], usage?: object, id = 'shared-provider-id') => ({
        id, object: 'chat.completion.chunk', created: 1, model: 'fixture', choices, ...(usage && { usage }),
    });
    const start = [{ index: 0, delta: { role: 'assistant', content: 'Ready.' }, finish_reason: null }];
    const end = [{ index: 0, delta: {}, finish_reason: 'stop' }];

    it('journals the tool-free summary, the failed HTTP attempt and its successful business retry separately', async () => {
        const provider = await fixtureProvider();
        let compacted = false;
        const f = fixture({}, { llm: { ...llm, provider: { id: 'compatible', baseURL: provider.url },
            inputBudget: () => ({ contextWindow: 4200, maxOutputTokens: 500 }) } });
        f.getContext.mockImplementation(async () => ({
            messages: [{ role: 'user', region: 'projection', timestamp: 1, content: compacted ? 'Short.' : 'large '.repeat(1500) }],
            tools: { apply: fixtureTool },
        }));
        f.config.recovery.choose = () => ({ kind: 'history_compaction', hint: {} });
        f.config.recovery.compactHistory = async ctx => {
            const summary = await ctx.runSummary({ excerpt: 'Summarize.', sourceEvidence: [] });
            expect(summary).toMatchObject({ status: 'ready', text: 'Ready.' });
            compacted = true;
            return { status: 'checkpoint-committed', checkpointRef: 'short' };
        };
        const summary = { prompt_tokens: 101, completion_tokens: 7, total_tokens: 108, private_detail: 'excluded' };
        const business = { prompt_tokens: 202, completion_tokens: 11 };
        provider.replyNext({ label: 'summary', frames: [chunk(start), chunk(end, summary), chunk([], summary)], beforeReply() {
            provider.replyNext({ label: 'business-failure', errorStatus: 503, beforeReply() {
                provider.replyNext({ label: 'business-retry', frames: [chunk(start), chunk(end), chunk([], business)] });
            } });
        } });
        try {
            f.driver.start(); await f.driver.trigger(); await drained(f.driver);
            expect(provider.failures).toEqual([]);
            expect(provider.requests.map((request: {label: string}) => request.label)).toEqual(['summary', 'business-failure', 'business-retry']);
            expect(provider.requests[0].body.tools ?? []).toHaveLength(0);
            expect(f.settlements).toHaveLength(1);
            const [summaryAttempt, failedAttempt, retryAttempt] = f.settlements[0]!.attempts;
            expect(f.settlements[0]?.kind).toBe('normal-final');
            expect(summaryAttempt).toMatchObject({ attempt: { purpose: 'compaction', attemptOrdinal: 1 }, acceptance: 'committed' });
            expect(summaryAttempt?.usage).toEqual({ inputTokens: 101, outputTokens: 7, totalTokens: 108 });
            expect(failedAttempt).toMatchObject({ attempt: { purpose: 'business', attemptOrdinal: 1 }, httpStatus: 503 });
            expect(failedAttempt).not.toHaveProperty('usage');
            expect(retryAttempt).toMatchObject({ attempt: { purpose: 'business', attemptOrdinal: 2 }, acceptance: 'committed' });
            expect(retryAttempt?.usage).toEqual({ inputTokens: 202, outputTokens: 11 });
            expect(retryAttempt?.attempt.requestCorrelation).toBe(failedAttempt?.attempt.requestCorrelation);
            expect(retryAttempt?.attempt.requestCorrelation).not.toBe(summaryAttempt?.attempt.requestCorrelation);
        } finally { await f.driver.closeAndDrain(); await provider.close(); }
    }, 15_000);

    it('takes only exact nonnegative original terminal counters and keeps a completed response linked after a rejected D', async () => {
        const provider = await fixtureProvider();
        const f = fixture({}, { llm: { ...llm, provider: { id: 'compatible', baseURL: provider.url } } });
        const measured = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 7 };
        const cases = [
            { frames: [chunk(start), chunk(end, measured)], expected: { inputTokens: 0, outputTokens: 0, totalTokens: 7 } },
            { frames: [chunk(start), chunk(end)], expected: undefined },
            { frames: [chunk(start, measured), chunk(end)], expected: undefined },
            { frames: [chunk(start), chunk(end, { prompt_tokens: -4, completion_tokens: 1.5, total_tokens: 2 ** 54 })], expected: undefined },
            { frames: [chunk(start), chunk(end, { input_tokens: 9, output_tokens: 4, total_tokens: 0 })], expected: { totalTokens: 0 } },
            { frames: [chunk(start), chunk(end, measured), chunk([], { ...measured, total_tokens: 8 })], expected: undefined },
            { frames: [chunk(start), chunk(end, measured), chunk([], measured, 'another-response')], expected: undefined },
        ];
        try {
            f.config.execution.acceptResponse = () => ({ status: 'not-accepted', issue: problem });
            f.driver.start();
            for (const [index, entry] of cases.entries()) {
                provider.replyNext({ frames: entry.frames });
                await f.driver.trigger(); await drained(f.driver);
                const attempt = f.settlements[index]?.attempts[0];
                expect(attempt).toMatchObject({ transport: 'attempted', httpStatus: 200, acceptance: 'not-accepted' });
                if (entry.expected) expect(attempt?.usage).toEqual(entry.expected);
                else expect(attempt).not.toHaveProperty('usage');
            }
            expect(provider.requests).toHaveLength(cases.length);
            expect(provider.failures).toEqual([]);
        } finally { await f.driver.closeAndDrain(); await provider.close(); }
    });

    it('reads the native Responses completed envelope under its original response ID', async () => {
        const provider = await fixtureProvider();
        const f = fixture({}, { llm: { ...llm, provider: { id: 'xai', baseURL: provider.url } } });
        let turn = 0;
        f.getContext.mockImplementation(async () => ({
            messages: [{ role: 'user', region: 'projection', timestamp: 1, content: 'Native request ' + ++turn }], tools: {},
        }));
        const id = 'native-id', item = { type: 'message', id: 'original-item', role: 'assistant', content: [] };
        const usage = { input_tokens: 17, output_tokens: 5, total_tokens: 29, prompt_tokens: 99, extra: 'discard' };
        const frames = [
            { type: 'response.created', response: { id, created_at: 1, model: 'fixture' } },
            { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } },
            { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'Ready.' },
            { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', content: [{ type: 'output_text', text: 'Ready.' }] } },
        ];
        try {
            f.driver.start();
            for (const [index, terminalId] of [id, 'other-native-id'].entries()) {
                provider.replyNext({ path: '/v1/responses', frames: [...frames, {
                    type: 'response.completed', response: { id: terminalId, model: 'fixture', status: 'completed', usage },
                }] });
                await f.driver.trigger(); await drained(f.driver);
                const attempt = f.settlements[index]?.attempts[0];
                if (terminalId === id) {
                    expect(attempt?.acceptance).toBe('committed');
                    expect(attempt?.usage).toEqual({ inputTokens: 17, outputTokens: 5, totalTokens: 29 });
                } else {
                    expect(attempt?.acceptance).toBe('not-accepted');
                    expect(attempt).not.toHaveProperty('usage');
                }
            }
            expect(provider.failures).toEqual([]);
        } finally { await f.driver.closeAndDrain(); await provider.close(); }
    });

    it('omits a cancelled partial stream even when a frame already included provider counts', async () => {
        const f = fixture(), waiting = deferred<void>(), cancelled = vi.fn();
        const prefix = [chunk(start), chunk(end, { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 })]
            .map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
        vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new TextEncoder().encode(prefix)); },
            pull() { waiting.resolve(); },
            cancel: cancelled,
        }), { headers: { 'content-type': 'text/event-stream' } })));
        try {
            f.driver.start(); await f.driver.trigger(); await waiting.promise;
            f.driver.stop();
            expect((await drained(f.driver)).status).toBe('quiescent');
            expect(cancelled).toHaveBeenCalledOnce();
            const attempt = f.settlements[0]?.attempts[0];
            expect(attempt).toMatchObject({ httpStatus: 200, transport: 'attempted' });
            expect(attempt).not.toHaveProperty('usage');
        } finally { await f.driver.closeAndDrain(); }
    });
});

describe('managed client tool error feedback and vendor SSE tolerance', () => {
    const sse = (frames: object[]) => new Response(
        frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
    );
    const openRouterProfile: AgentDriverConfig['llm'] = {
        ...llm,
        model: 'fixture/model:free',
        provider: { id: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', openRouterFreeOnly: true },
    };

    it('feeds back E_TOOL_NOT_FOUND for an undeclared tool without dispatching it, then replays cleanly so the model self-corrects', async () => {
        const history: import('ai').ModelMessage[] = [];
        const f = fixture({}, { llm: openRouterProfile });
        f.getContext.mockImplementation(async () => ({
            ...f.context,
            messages: [
                { role: 'user', region: 'projection', content: 'Run apply', timestamp: 1 },
                ...history.map((m, i) => ({ ...m, region: 'session' as const, timestamp: i + 2 })),
            ],
            sidecar: {
                captureRef: f.context.sidecar!.captureRef,
                messages: [
                    { index: 0, proof: { origin: 'u' } },
                    ...history.map((_, i) => ({ index: i + 1, proof: { origin: 'h' + i } })),
                ],
            },
        }));
        f.config.execution.publishToolBatch = batch => {
            const assistant = f.candidates.at(-1)?.assistant;
            if (assistant) history.push(assistant);
            history.push(batch.toolMessage);
            f.events.push('G');
            return committed;
        };
        const streams = [
            // Turn 1: model hallucinates an undeclared tool name
            sse([
                { id: 'r1', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{
                    index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc_ghost', type: 'function', function: { name: 'ghost_tool', arguments: '{"x":1}' } }] },
                    finish_reason: null,
                }] },
                { id: 'r1', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
            ]),
            // Turn 2: model sees E_TOOL_NOT_FOUND + available tools and calls the declared tool
            sse([
                { id: 'r2', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{
                    index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc_ok', type: 'function', function: { name: 'apply', arguments: '{}' } }] },
                    finish_reason: null,
                }] },
                { id: 'r2', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
            ]),
            // Turn 3: final answer
            chat(),
        ];
        const requestBodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
            requestBodies.push(JSON.parse(String(init.body)));
            return streams.shift()!;
        }));
        try {
            f.driver.start();
            await f.driver.trigger();
            await drained(f.driver);
            expect(f.settlements[0]?.kind).toBe('tool-round');
            expect(f.events).not.toContain('E0');
            expect(f.events).not.toContain('execute0');
            const execOutcome = f.outcomes.find(o => o.phase === 'execution');
            expect(execOutcome?.phase === 'execution' && execOutcome.fact.kind).toBe('not-dispatched');
            expect(execOutcome?.phase === 'execution' && execOutcome.result).toMatchObject({
                toolCallId: 'tc_ghost',
                toolName: 'ghost_tool',
                outcomeStatus: 'rejected',
                error: { code: 'E_TOOL_NOT_FOUND', message: expect.stringContaining('apply') },
            });
            // Turn 2 replays Turn 1's assistant call + error tool result cleanly through verifyManagedInput
            await f.driver.trigger();
            await drained(f.driver);
            expect(f.settlements[1]?.kind).toBe('tool-round');
            expect(f.events).toContain('execute0');
            const replayMessages = requestBodies[1]!.messages;
            const toolReplay = replayMessages.find(m => m.role === 'tool' && m.tool_call_id === 'tc_ghost');
            expect(toolReplay).toBeDefined();
            expect(String(toolReplay?.content)).toContain('E_TOOL_NOT_FOUND');
            expect(String(toolReplay?.content)).toContain('apply');
            // Turn 3 finishes cleanly
            await f.driver.trigger();
            await drained(f.driver);
            expect(f.settlements[2]?.kind).toBe('normal-final');
        } finally { await f.driver.closeAndDrain(); }
    });

    it('feeds back E_TOOL_INVALID_ARGS for invalid outer schema args and executes only the valid call in a mixed batch', async () => {
        const strictTool = { inputSchema: z.object({ n: z.number() }) };
        const f = fixture({}, { llm: openRouterProfile });
        f.getContext.mockImplementation(async () => ({ ...f.context, tools: { apply: strictTool } }));
        vi.stubGlobal('fetch', vi.fn(async () => sse([
            { id: 'rmix', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{
                index: 0, delta: { role: 'assistant', tool_calls: [
                    { index: 0, id: 'tc_valid', type: 'function', function: { name: 'apply', arguments: '{"n":42}' } },
                    { index: 1, id: 'tc_bad_args', type: 'function', function: { name: 'apply', arguments: '{"n":"wrong"}' } },
                    { index: 2, id: 'tc_missing', type: 'function', function: { name: 'missing_tool', arguments: '{}' } },
                ] }, finish_reason: null,
            }] },
            { id: 'rmix', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ])));
        try {
            f.driver.start(); await f.driver.trigger(); await drained(f.driver);
            expect(f.settlements[0]?.kind).toBe('tool-round');
            expect(f.events.filter(e => e.startsWith('execute'))).toEqual(['execute0']);
            const execs = f.outcomes.filter(o => o.phase === 'execution');
            expect(execs).toHaveLength(3);
            expect(execs[0]?.phase === 'execution' && execs[0].result.outcomeStatus).toBe('succeeded');
            expect(execs[1]?.phase === 'execution' && execs[1].fact.kind).toBe('not-dispatched');
            expect(execs[1]?.phase === 'execution' && execs[1].result.error?.code).toBe('E_TOOL_INVALID_ARGS');
            expect(execs[2]?.phase === 'execution' && execs[2].fact.kind).toBe('not-dispatched');
            expect(execs[2]?.phase === 'execution' && execs[2].result.error?.code).toBe('E_TOOL_NOT_FOUND');
        } finally { await f.driver.closeAndDrain(); }
    });

    it('canonicalizes interleaved parallel tool calls back to wire index order', async () => {
        const f = fixture({}, { llm: openRouterProfile });
        vi.stubGlobal('fetch', vi.fn(async () => sse([
            { id: 'rpar', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{
                index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc_first', type: 'function', function: { name: 'apply', arguments: '{' } }] },
                finish_reason: null,
            }] },
            { id: 'rpar', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{
                index: 0, delta: { tool_calls: [{ index: 1, id: 'tc_second', type: 'function', function: { name: 'apply', arguments: '{}' } }] },
                finish_reason: null,
            }] },
            { id: 'rpar', object: 'chat.completion.chunk', created: 1, model: openRouterProfile.model, choices: [{
                index: 0, delta: { tool_calls: [{ index: 0, id: 'tc_first', function: { name: 'apply', arguments: '}' } }] },
                finish_reason: 'tool_calls',
            }] },
        ])));
        try {
            f.driver.start(); await f.driver.trigger(); await drained(f.driver);
            expect(f.settlements[0]?.kind).toBe('tool-round');
            expect(f.candidates[0]?.calls.map(c => c.toolCallId)).toEqual(['tc_first', 'tc_second']);
            const assistant = f.candidates[0]?.assistant;
            const callParts = Array.isArray(assistant?.content) ? assistant.content.filter(p => p.type === 'tool-call') : [];
            expect(callParts.map(p => p.toolCallId)).toEqual(['tc_first', 'tc_second']);
            expect(f.events.filter(e => e.startsWith('execute'))).toEqual(['execute0', 'execute1']);
        } finally { await f.driver.closeAndDrain(); }
    });

    it('accepts a non-OpenRouter empty-delta usage trailer and still rejects malformed JSON arguments or conflicting tool declarations', async () => {
        const f = fixture();
        let turn = 0;
        f.getContext.mockImplementation(async () => ({
            ...f.context,
            messages: [{ role: 'user', region: 'projection', content: 'Turn ' + ++turn, timestamp: turn }],
            sidecar: { captureRef: f.context.sidecar!.captureRef, messages: [{ index: 0, proof: { origin: turn } }] },
        }));
        const cases = [
            // Non-OpenRouter compatible provider sending empty-delta usage trailer with refusal:null / reasoning_details:[]
            sse([
                { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: null }] },
                { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
                { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: '', refusal: null, reasoning_details: [] }, finish_reason: null }],
                    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } },
            ]),
            // Malformed JSON arguments must still be rejected
            sse([
                { id: 'c2', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{
                    index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc_malformed', type: 'function', function: { name: 'apply', arguments: '{bad' } }] },
                    finish_reason: 'tool_calls',
                }] },
            ]),
            // Conflicting tool name on continuation chunk must still be rejected
            sse([
                { id: 'c3', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{
                    index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc_conflict', type: 'function', function: { name: 'apply', arguments: '{' } }] },
                    finish_reason: null,
                }] },
                { id: 'c3', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{
                    index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'other_tool', arguments: '}' } }] },
                    finish_reason: 'tool_calls',
                }] },
            ]),
        ];
        vi.stubGlobal('fetch', vi.fn(async () => cases.shift()!));
        try {
            f.driver.start();
            await f.driver.trigger(); await drained(f.driver);
            expect(f.settlements[0]?.kind).toBe('normal-final');
            expect(f.settlements[0]?.attempts[0]?.usage).toEqual({ inputTokens: 12, outputTokens: 3, totalTokens: 15 });
            await f.driver.trigger(); await drained(f.driver);
            expect(f.settlements[1]?.kind).toBe('incomplete-or-failed');
            expect(f.settlements[1]?.attempts[0]?.issue).toMatchObject({ code: 'E_MODEL_RESPONSE_INVALID', validationReason: 'invalid_tool_arguments' });
            await f.driver.trigger(); await drained(f.driver);
            expect(f.settlements[2]?.kind).toBe('incomplete-or-failed');
            expect(f.settlements[2]?.attempts[0]?.issue).toMatchObject({ code: 'E_MODEL_RESPONSE_INVALID', validationReason: 'conflicting_tool_declaration' });
        } finally { await f.driver.closeAndDrain(); }
    });
});
