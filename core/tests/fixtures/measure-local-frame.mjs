// Run after the Core build: node --expose-gc tests/fixtures/measure-local-frame.mjs
// Local producer + Core host only.
import { performance } from 'node:perf_hooks';
import { strict as assert } from 'node:assert';
import { canonicalJson, utf8Size, copyWireJson } from '../../dist/index.js';
import { createHostedAppInteraction, createSnapshotCore, createTurnCoordinator } from '../../dist/host.js';
import { commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator } from '../../dist/producer.js';
import { EXECUTION_ALLOCATION_LIMITS } from '../../dist/snapshot/snapshot-support.js';

const MiB = 1024 * 1024;
const round = n => Math.round(n * 100) / 100;
const memory = () => Object.fromEntries(Object.entries(process.memoryUsage()).map(([k,v]) => [k,round(v/MiB)]));
const percentile = (values, q) => values.sort((a,b) => a-b)[Math.ceil(q * values.length) - 1];

function measure(label, pages, bodySize, refSize, contextSize, iterations = 20) {
    const identity = {appId:'measure', instanceId:label};
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new SemanticProjectionCoordinator({identity: () => identity});
    const receiver = createSnapshotCore(identity);
    registry.defineViewTypes([
        {name:'View', multiplicity:'multiple', contextual:true, tools:[]},
        {name:'Plain', multiplicity:'multiple', contextual:false, tools:[]},
    ]);
    const keys = Array.from({length:pages}, (_, index) => String(index));
    const body = 'a'.repeat(bodySize), payload = 'r'.repeat(refSize), context = {data:'c'.repeat(contextSize)};
    const durations = [];
    let maxRss = 0, maxHeap = 0, frameBytes = 0, cpuUser = 0, cpuSystem = 0;
    global.gc?.();
    const before = process.memoryUsage();
    try {
        for (let i = 0; i < iterations + 3; i++) {
            const start = performance.now(), cpu = process.cpuUsage();
            const result = commitAppFrame(projection, registry, () => ({
                views: keys.map((key, index) => ({key, type:index === 0 ? 'View' : 'Plain', body:index === 0 ? body + i : '',
                    refs:index === 0 ? [{id:'value',scope:'public',value:payload,valueSchema:{type:'string'}}] : [],
                    ...(index === 0 ? {context} : {})}))
            }));
            assert.equal(result.ok, true, JSON.stringify(result));
            const publication = projection.nextPublication();
            assert.ok('draft' in publication);
            const sampled = receiver.committer.accept(publication.draft, i === 0 ? registry.viewTypes() : undefined);
            assert.equal(sampled.status, 'published', JSON.stringify(sampled.issue));
            const elapsed = performance.now() - start, used = process.cpuUsage(cpu);
            if (i >= 3) {
                durations.push(elapsed); cpuUser += used.user; cpuSystem += used.system;
                const mem = process.memoryUsage();
                maxRss = Math.max(maxRss, mem.rss); maxHeap = Math.max(maxHeap, mem.heapUsed);
            }
            if (i === iterations + 2) frameBytes = utf8Size(canonicalJson(publication.draft));
        }
    } finally { projection.close(); registry.dispose(); receiver.lifecycle.dispose(); }
    global.gc?.();
    const after = process.memoryUsage();
    console.log(JSON.stringify({label, pages, bodySize, refSize, contextSize, iterations, frameBytes,
        p50Ms:round(percentile([...durations], .5)),p95Ms:round(percentile([...durations], .95)),
        totalCpuMs:round((cpuUser + cpuSystem) / 1000), rssBeforeMiB:round(before.rss/MiB),
        rssSampleMaxMiB:round(maxRss/MiB), heapBeforeMiB:round(before.heapUsed/MiB),
        heapSampleMaxMiB:round(maxHeap/MiB), heapAfterDisposeGcMiB:round(after.heapUsed/MiB)}));
}
measure('small', 10, 4096, 4096, 1024);
measure('large', 1202, MiB, 650 * 1024, 256 * 1024);

measure('near-capacity', 300, 2 * MiB, MiB, 768 * 1024, 100);

function sampledInteraction(identity, projection, registry, receiver) {
    const { interaction } = createHostedAppInteraction(receiver.store, { ...identity, policy: {
        project: ({ source }) => ({
            refs: Object.values(source.refs).map(ref => ({ viewId: ref.ownerViewId, refId: ref.id })),
            views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), closeViewIds: [],
        }),
        authorize: () => true,
        canReadReceipt: () => true,
    }, async sampleProjection() {
        assert.ok(projection.healthy);
        const latest = receiver.store.readLatest(identity.appId);
        assert.equal(latest.status, 'ready');
        const acquired = receiver.store.acquire(latest.snapshot.id);
        assert.equal(acquired.status, 'acquired');
        return { status: 'sampled', hold: acquired.hold, execution: {
            resolve: source => source.kind === 'tool' ? {
                execute: ({ effectiveArgs }, context) => registry.invokeTypeTool(source.tool, source.receiver, effectiveArgs, context),
            } : null,
        } };
    } });
    return {
        async sample() {
            // Each measured hold belongs to a separate low-level test owner.
            const turn = createTurnCoordinator().beginTurn();
            try {
                const result = await turn.observe([interaction]);
                assert.equal(result.status, 'observed', JSON.stringify(result.issue));
                const outcome = result.apps[0];
                assert.equal(outcome.status, 'observed', JSON.stringify(outcome.issue));
                return { turn, snapshot: outcome.observation };
            } catch (error) { turn.release(); throw error; }
        },
        adopt({ turn, snapshot }) {
            const result = turn.adopt({ apps: [{
                appId: snapshot.appId, instanceId: snapshot.instanceId,
                views: snapshot.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })),
                refs: snapshot.refs.map(({ viewId, refId }) => ({ viewId, refId })), closeViewIds: [],
            }] });
            assert.equal(result.status, 'adopted', JSON.stringify(result.issue));
            return turn;
        },
        async close() {
            interaction.close();
            await interaction.whenClosed();
        },
    };
}

function toolRequest(snapshot, invocationId, args = {}, refSlots) {
    return { kind: 'tool', appId: snapshot.appId, invocationId, toolId: snapshot.tools[0].id, viewId: snapshot.views[0].id, args,
        ...(refSlots === undefined ? {} : { refSlots }) };
}

// Hold actual frozen Runtime snapshots, never merely a count.
// Distinct contents ensure that the test does not depend on V8 sharing one string.
async function measureRetention(label, bodyBytes, refBytes, contextBytes, expectedLayer) {
    const identity = {appId:'measure', instanceId:label};
    const registry = createViewOwnedTools(identity.appId, identity.instanceId);
    const projection = new SemanticProjectionCoordinator({identity: () => identity});
    const receiver = createSnapshotCore(identity);
    const inputSchema = {type:'object',properties:{},additionalProperties:false};
    registry.defineViewTypes([{name:'View',multiplicity:'single',id:'view',contextual:true,tools:[{
        name:'read',description:'Read captured generation',inputSchema,
        execute:(_,ctx)=>({success:true,data:{generation:ctx.generation,length:ctx.data.length}}),
    }]}]);
    const interaction = sampledInteraction(identity, projection, registry, receiver);
    const holds = [];
    const observations = [];
    let rejectedAt, rejection;
    const commit = i => commitAppFrame(projection, registry, () => ({views:[{
        type:'View',body:(String(i)+'b').repeat(Math.ceil(bodyBytes/(String(i).length+1))).slice(0,bodyBytes),
        context:{ generation:i, data:(String(i)+'c').repeat(Math.ceil(contextBytes/(String(i).length+1))).slice(0,contextBytes) },
        refs:[{id:'value',scope:'public',value:(String(i)+'r').repeat(Math.ceil(refBytes/(String(i).length+1))).slice(0,refBytes),valueSchema:{type:'string'}}],
    }]}));
    global.gc?.(); const before=memory(), start=performance.now(), cpu=process.cpuUsage();
    try {
        for(let i=0;i<48;i++){
            const result=commit(i);
            if(!result.ok){rejectedAt=i; rejection={layer:'producer',issue:result.issue};break;}
            const publication=projection.nextPublication();
            assert.ok('draft' in publication);
            const sampled=receiver.committer.accept(publication.draft,i===0?registry.viewTypes():undefined);
            if (sampled.status === 'rejected') {
                rejectedAt = i;
                rejection = {layer:'receiver', issue:sampled.issue,
                    sourceEpoch:publication.draft.sourceEpoch};
                break;
            }
            holds.push({ ...await interaction.sample(), storedId: sampled.snapshot.id });
            if(i%4===3){global.gc?.();observations.push({holds:holds.length,memory:memory(),registry:registry.inspect(),store:receiver.store.inspect()});}
        }
        assert.ok(rejection,'expected a real retention boundary');
        assert.equal(rejection.layer, expectedLayer);
        assert.equal(rejection.issue.code,'SNAPSHOT_CAPACITY');
        global.gc?.(); const atBoundary={memory:memory(),registry:registry.inspect(),store:receiver.store.inspect()};
        const count=holds.length;
        assert.equal(atBoundary.store.activeHolds, count);
        // Adopt each original sample once. Verify its own Context and Ref before releasing it.
        for (const [i, sample] of holds.entries()) {
            const { snapshot, storedId } = sample;
            assert.equal(receiver.store.getById(storedId).status, 'found');
            const turn = interaction.adopt(sample);
            try {
                const receipt = await turn.invoke(toolRequest(snapshot, 'generation-' + i));
                assert.equal(receipt.status, 'completed', JSON.stringify(receipt.issue));
                assert.equal(receipt.result.data.generation, i);
                assert.equal(receipt.result.data.length, contextBytes);
                const ref = turn.inspectRef('measure.view.value', 'value');
                assert.equal(ref.status, 'ready');
                assert.ok(ref.value.startsWith(String(i) + 'r'));
                assert.equal(ref.value.length, refBytes);
            } finally { assert.deepEqual(turn.release(), []); }
        }
        holds.length=0;
        // A local fault needs a successful Commit. A receiver under pressure can
        // sample the same healthy local Commit again once its own holds are gone.
        if (rejection.layer === 'producer') assert.equal(commit(100).ok, true);
        assert.equal(projection.healthy, true);
        const published = projection.nextPublication();
        assert.ok('draft' in published);
        const {sourceEpoch} = published.draft;
        if (rejection.layer === 'receiver') {
            assert.equal(sourceEpoch, rejection.sourceEpoch);
        }
        assert.equal(receiver.committer.accept(published.draft).status, 'published');
        global.gc?.(); const afterRelease={memory:memory(),registry:registry.inspect(),store:receiver.store.inspect()};
        assert.equal(afterRelease.store.activeHolds,0);assert.equal(afterRelease.store.heldSnapshots,0);
        assert.equal(afterRelease.registry.views, 1);
        assert.ok(afterRelease.store.heldSnapshotBytes < atBoundary.store.heldSnapshotBytes);
        console.log(JSON.stringify({label,bodyBytes,refBytes,contextBytes,heldCount:count,rejectedAt,rejection,
            recovered:{sourceEpoch},
            before,observations,atBoundary,afterRelease,elapsedMs:round(performance.now()-start),cpuMs:round((()=>{const c=process.cpuUsage(cpu);return c.user+c.system})()/1000)}));
    } finally {
        for (const { turn } of holds) turn.release();
        try { await interaction.close(); }
        finally { projection.close(); registry.dispose(); receiver.lifecycle.dispose(); }
    }
}
await measureRetention('retained-context',128*1024,128*1024,1152*1024,'receiver');
await new Promise(resolve=>setImmediate(resolve));global.gc?.();
console.log(JSON.stringify({label:'retained-context-after-dispose',memory:memory()}));
await measureRetention('retained-snapshot',MiB,MiB,64*1024,'receiver');
await new Promise(resolve=>setImmediate(resolve));global.gc?.();
console.log(JSON.stringify({label:'retained-snapshot-after-dispose',memory:memory()}));

async function measureExpansion(){
    const identity={appId:'measure',instanceId:'expand'};
    const registry=createViewOwnedTools(identity.appId,identity.instanceId);
    const projection=new SemanticProjectionCoordinator({identity:()=>identity});
    const receiver=createSnapshotCore(identity);
    const inputSchema={type:'object',properties:{values:{type:'array',items:{type:'string'}}},required:['values'],additionalProperties:false};
    let entered = 0;
    registry.defineViewTypes([{name:'View',id:'view',multiplicity:'single',contextual:false,tools:[{
        name:'read',description:'Read',inputSchema,execute(args) {
            entered++;
            return { success: true, data: { count: args.values.length } };
        },
    }]}]);
    const interaction = sampledInteraction(identity, projection, registry, receiver);
    try{
        const value='字'.repeat(450000);
        assert.equal(commitAppFrame(projection, registry, () => ({ views: [{
            type: 'View', body: 'payload', refs: [{ id: 'value', scope: 'public', value, valueSchema: { type: 'string' } }],
        }] })).ok, true);
        const pub=projection.nextPublication();assert.ok('draft' in pub);
        const received=receiver.committer.accept(pub.draft,registry.viewTypes());assert.equal(received.status,'published');
        const sample = await interaction.sample();
        const { snapshot } = sample;
        const turn = interaction.adopt(sample);
        const run = (n, i) => turn.invoke(toolRequest(snapshot, n + '-' + i, { values: Array(n).fill('measure.view.value') },
            Array.from({ length: n }, (_, index) => ({ param: 'values', index }))));
        global.gc?.();const before=memory(),durations=[],start=performance.now(),cpu=process.cpuUsage();
        for(let i=0;i<50;i++){
            const t=performance.now(),r=await run(3, i);
            assert.equal(r.status, 'completed', JSON.stringify(r.issue));
            assert.equal(r.result.data.count, 3);
            durations.push(performance.now()-t);
            const bad = await run(200, i);
            assert.equal(bad.status, 'rejected');
            assert.equal(bad.admitted, false);
            assert.equal(bad.issue.code, 'REF_ARGUMENT_BUDGET_EXCEEDED');
        }
        assert.equal(entered, 50);
        assert.deepEqual(turn.release(), []);
        const after=memory();global.gc?.();
        console.log(JSON.stringify({label:'expanded-arguments',sourceBytes:utf8Size(value),expandedBytes:utf8Size(JSON.stringify({values:[value,value,value]})),
            iterations:50,path:'Turn.invoke',profile:EXECUTION_ALLOCATION_LIMITS,p50Ms:round(percentile(durations,.5)),p95Ms:round(percentile(durations,.95)),
            before,after,afterGc:memory(),elapsedMs:round(performance.now()-start),cpuMs:round((()=>{const c=process.cpuUsage(cpu);return c.user+c.system})()/1000)}));
    } finally {
        try { await interaction.close(); }
        finally { projection.close(); registry.dispose(); receiver.lifecycle.dispose(); }
    }
}
await measureExpansion();

const sparse=Array(1_000_000_000);
const start=performance.now();
assert.throws(()=>copyWireJson(sparse,{maxCanonicalBytes:48*MiB,maxNodes:2_000_000,maxDepth:160}),/Node budget/);
console.log(JSON.stringify({label:'sparse-array-early-rejection',length:sparse.length,elapsedMs:round(performance.now()-start),memory:memory()}));
console.log(JSON.stringify({label:'process-peak',maxRSSKiB:process.resourceUsage().maxRSS}));
