/** Real Topic and IM storage, actual Driver, Source, Console child and SDK Worker. */
import assert from 'node:assert/strict';
import { watch, existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { createRuntime, type DesktopID, type IDesktop } from '@aotui/runtime';
import { AgentDriverV2, type AgentDriverV2Config, type LLMConfig, type ToolResult } from '@aotui/agent-driver-v2';
import type { PendingAppReceipt } from '@aotui/agent-driver-adapter';
import type { DesktopManager } from '../src/core/desktop-manager.js';
import { fixtureProvider, watchUntil } from '../../tests/fixtures/batch-two-support.mjs';

const folder = await mkdtemp(join(tmpdir(), 'aotui-b2-host-'));
process.env.DB_PATH = join(folder, 'chat.sqlite');
process.env.AOTUI_DATA_DIR = join(folder, 'state');
delete process.env.AOTUI_SYSTEM_INSTRUCTION_PATH;
const db = await import('../src/db/index.js');
const { Config } = await import('../src/config/config.js');
const { HostManagerV2 } = await import('../src/core/host-manager-v2.js');
const { MessageService } = await import('../src/core/message-service.js');
const { listIMMessages } = await import('../src/im/message-store.js');
const { PendingAppReceipts } = await import('../src/core/pending-app-receipts.js');
const provider = await fixtureProvider();
const runtime = createRuntime({ worker: { timeoutMs: 10000 } });
const app = join(folder, 'app.mjs');
const sdk = new URL('../../sdk/dist/index.js', import.meta.url).href;
const kinds = ['native', 'console', 'close'] as const;
const topicId = 'b2-topic', imId = 'agent:b2:local:direct:b2-peer';
const config = mock.method(Config, 'get', async () => ({
    agents: { list: [{ id: 'b2', prompt: 'Use the presented app.', enabledApps: ['b2receipt'], enabledMCPs: [], enabledSkills: [] }] },
    im: { enabled: true }, experimental: { contextCompaction: { enabled: false } },
}));
const host = new HostManagerV2({} as ConstructorParameters<typeof HostManagerV2>[0]);
const messageService = new MessageService();
const llm: LLMConfig = { model: 'receipt-local', provider: { id: 'receipt-fixture', baseURL: provider.url }, apiKey: 'test-only' };
mock.method(host.getLLMConfigService(), 'resolveLLMConfig', async () => llm);
mock.method(host.getLLMConfigService(), 'withModelInputBudget', (settings: LLMConfig) => settings);
const appFolders = new Map<string, string>();
const appDesktops = new Map<string, IDesktop>();
const remembered = new Map<string, { locator: PendingAppReceipt; result: Readonly<ToolResult>; subcallId?: string }>();
const remember = PendingAppReceipts.prototype.remember;
const capture = mock.method(PendingAppReceipts.prototype, 'remember', function (this: InstanceType<typeof PendingAppReceipts>, locator: PendingAppReceipt, result: Readonly<ToolResult>, subcallId?: string) {
    remembered.set(result.toolCallId, { locator, result, subcallId });
    return remember.call(this, locator, result, subcallId);
});
function marker(path: string) {
    const done = Promise.withResolvers<void>();
    const watcher = watch(join(path, '..'), () => { if (existsSync(path)) done.resolve(); });
    if (existsSync(path)) done.resolve();
    const timer = setTimeout(() => done.reject(Error('Worker entry not observed: ' + path)), 5000);
    return done.promise.finally(() => { watcher.close(); clearTimeout(timer); });
}
function within<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([promise, new Promise<never>((_,reject) => { timer = setTimeout(() => reject(Error(label)), 5000); })])
        .finally(() => clearTimeout(timer!));
}
try {
    await writeFile(app, `
import {createApp,defineViewType} from ${JSON.stringify(sdk)};
import {watch,existsSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
export default createApp({app_name:'b2receipt',initialize(a){
    const folder=a.launchConfig.folder;
    async function once(name) {
        const entered=join(folder,'entered-'+name),release=join(folder,'release-'+name);
        appendFileSync(join(folder,'calls'),name+'\\n');
        await new Promise(resolve=>{
            const done=()=>{if(existsSync(release)){w.close();resolve();}};
            const w=watch(folder,done);writeFileSync(entered,'entered');done();
        });
        return {success:true,data:{written:name}};
    }
    let shortCalls=0;
    const Work=defineViewType({name:'Work',multiplicity:'single',onClose:{async execute(){
        const value=await once('close');
        const commit=a.publish(()=>[]);
        if(!commit.ok)throw Error(commit.issue.message);
        return value;
    }},tools:{
        write:{description:'Write once',inputSchema:{type:'object',properties:{name:{enum:['native','console']}},required:['name']},
            execute:({input})=>once(input.name)}
    }});
    const Aux=defineViewType({name:'Aux',multiplicity:'single',onClose:{execute(){return {success:true,data:{calls:++shortCalls}};}},tools:{
        probe:{description:'Ordinary tool not allowed by close-only selection',inputSchema:{type:'object',properties:{}},execute:()=>{throw Error('must not enter from a close-only turn')}}
    }});
    a.defineViewTypes([Work,Aux]);
    const commit=a.publish(()=>[Work.frame({body:'ready'}),Aux.frame({body:'independent close'})]);
    if(!commit.ok)throw Error(commit.issue.message);
}});
`);
    await db.initDatabase();
    const now=Date.now();
    db.createTopic({id:topicId,agentId:'b2',title:'B2 receipt',createdAt:now,updatedAt:now,
        sourceControls:{apps:{enabled:true,disabledItems:[]},skill:{enabled:false,disabledItems:[]},mcp:{enabled:false,disabledItems:[],allowedServers:[]}}});
    const desktops={
        async createDesktop(id:DesktopID){
            const desktop=await runtime.createDesktop({id});appDesktops.set(id,desktop);
            const data=join(folder,'app-'+appFolders.size);await mkdir(data);appFolders.set(id,data);
            desktop.registerApp({installationId:'b2receipt',name:'b2receipt',modulePath:app,config:{folder:data}});
            await desktop.openApp('b2receipt');
            return desktop;
        },
        async getAppsConfig(){return {b2receipt:{}};},
    } as unknown as DesktopManager;
    await host.initAgentDriver(desktops);
    await host.ensureSessionForTopic(topicId);
    await host.sendIMMessage({sessionKey:imId,agentId:'b2',channel:'local',chatType:'direct',peerId:'b2-peer',
        body:'B2 receipts',messageId:'b2-initial',senderId:'b2-peer',chatId:'test-chat',timestamp:Date.now(),triggerAgent:false});
    const topic=host.getSessionManager()!.getSession(topicId)!;
    const im=host['imSessionManager']!.getSession(imId)!;
    assert.ok(topic && im);
    assert.ok(im.agentDriver instanceof AgentDriverV2);
    for (const [sessionId,driver] of [[topicId,topic.agentDriver],[imId,im.agentDriver]] as const) {
        const data=appFolders.get(sessionId)!; assert.ok(data);
        // Only the real Host's save callback is wrapped with a barrier. Driver,
        // Source and receipt storage retain their production implementations.
        const driverConfig=(driver as unknown as {config:AgentDriverV2Config}).config;
        const originalSave=driverConfig.onToolResult!;
        const invocationIds = new Set<string>();
        for(const kind of kinds){
            const id=sessionId+'-'+kind;
            const saveEntered=Promise.withResolvers<readonly ToolResult[]>(),allowSave=Promise.withResolvers<void>();
            let saved=false,closed=false;
            driverConfig.onToolResult=async(message,results)=>{
                saveEntered.resolve(results);
                await allowSave.promise;
                await originalSave(message,results);
                saved=true;
            };
            try {
                const name=kind==='native'?'b2receipt-Work-write':kind==='console'?'run_code':'system-close_view';
                const args=kind==='native'?{args:{name:kind}}:kind==='console'?{code:'await tools["b2receipt-Work-write"]({args:{name:"console"}});'}:{app_id:'b2receipt',view_id:'Work'};
                const entered=marker(join(data,'entered-'+kind));
                provider.replyNext({label:id,calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
                driver.start();driver.resume();
                await driver.trigger();
                await entered;
                const closing=driver.closeToolTurn().then(()=>{closed=true;});
                const results=await within(saveEntered.promise,'Driver did not enter actual save callback');
                const record=remembered.get(id);assert.ok(record);
                assert.equal(results.length,1);assert.equal(results[0],record.result);
                assert.equal(record.result.toolCallId,id);
                assert.equal(saved,false);assert.equal(closed,false);
                assert.equal(record.locator.desktopId,sessionId);
                assert.equal(record.locator.appId,'b2receipt');
                assert.notEqual(record.locator.invocationId,id);
                assert.ok(!invocationIds.has(record.locator.invocationId));
                invocationIds.add(record.locator.invocationId);
                if(kind==='console') {
                    assert.equal(record.subcallId,record.locator.invocationId);
                    const value=record.result.result;
                    assert.ok(value && typeof value==='object' && 'subcalls' in value && Array.isArray(value.subcalls));
                    assert.equal(value.subcalls.length,1);
                    assert.equal(value.subcalls[0].invocationId,record.subcallId);
                } else {
                    assert.equal(record.subcallId,undefined);
                    assert.ok(!JSON.stringify(record.result).includes(record.locator.invocationId));
                }
                async function checkCloseOnly() {
                    const desktop=appDesktops.get(sessionId)!;
                    const entry=desktop.listApps().find(app=>app.appId==='b2receipt')!;
                    assert.equal(entry.status,'running');
                    const access=desktop.getRunningApp(entry.appId!,entry.instanceId!);assert.equal(access.status,'ready');
                    const turn=desktop.beginTurn();
                    try{
                        const sampled=await turn.observe([access.app]);assert.equal(sampled.status,'observed');
                        const observed=sampled.apps[0];assert.equal(observed?.status,'observed');
                        const {observation}=observed;
                        const {appId,instanceId}=observation;
                        const aux=observation.views.find(v=>v.type==='Aux')!;assert.equal(aux.canClose,true);
                        const selected=turn.adopt({apps:[{appId,instanceId,views: [],refs:[],closeViewIds:[aux.id]}]});
                        assert.equal(selected.status,'adopted');
                        assert.deepEqual(selected.cleanupIssues,[]);
                        const probe=observation.tools.find(t=>t.name==='probe')!;
                        const denied=await turn.invoke({kind:'tool',appId,toolId:probe.id,viewId:aux.id,invocationId:sessionId+'-not-granted',args:{}});
                        assert.equal(denied.status,'rejected');assert.equal(denied.admitted,false);
                        const request={kind:'closeView' as const,appId,viewId:aux.id,invocationId:sessionId+'-short-close'};
                        const one=await turn.invoke(request);assert.equal(one.status,'completed',JSON.stringify(one));
                        assert.equal(one.admitted,true);
                        assert.deepEqual(JSON.parse(JSON.stringify(one.result)),{success:true,data:{calls:1}});
                        assert.equal(one.instanceId,instanceId);
                        assert.equal(one.turnId,turn.id);
                        const duplicate=await turn.invoke(request);
                        assert.equal(duplicate.status,'rejected');
                        assert.equal(duplicate.admitted,false);
                        assert.equal(duplicate.issue?.code,'INVOCATION_ALREADY_ADMITTED');
                        const preview=await access.app.preview();assert.equal(preview.status,'previewed');
                        assert.ok(preview.views.some(v=>v.viewInstanceId===aux.viewInstanceId));
                        assert.deepEqual(await desktop.readReceipt({appId:one.appId,instanceId:one.instanceId,turnId:one.turnId,invocationId:one.invocationId}),one);
                    }finally{assert.deepEqual(turn.release(),[]);}
                    console.log('PASS',sessionId,'short close-only after actual save; original locator; callback once; mount remains');
                }
                allowSave.resolve();await within(closing,'closeToolTurn did not await real save');
                assert.equal(saved,true);
                await (driver as unknown as {runInFlight?:Promise<void>}).runInFlight;
                const messages=sessionId===topicId?messageService.getMessages(topicId):listIMMessages(imId);
                const message=messages.find(m=>m.role==='tool' && Array.isArray(m.content) && m.content.some(part=>part.type==='tool-result' && part.toolCallId===id));
                assert.ok(message && 'id' in message && typeof message.id==='string', JSON.stringify(messages));
                const query={messageId:message.id,toolCallId:id,...(record.subcallId?{subcallId:record.subcallId}:{})};
                const read=()=>sessionId===topicId?host.getSessionManager()!.readAppReceipt(topicId,query,5000):host.readIMAppReceipt(imId,query,5000);
                const pending=await read();
                assert.equal(pending.status,'pending',JSON.stringify(pending));
                assert.equal(pending.admitted,true);
                assert.equal(pending.invocationId,record.locator.invocationId);
                assert.equal(pending.turnId,record.locator.turnId);
                await writeFile(join(data,'release-'+kind),'release');
                const receipt=await watchUntil(async()=>{
                    const status=await read();
                    return status.status==='pending' ? undefined : status;
                });
                assert.equal(receipt.status,'completed',JSON.stringify(receipt));
                assert.equal(receipt.admitted,true);
                assert.deepEqual(JSON.parse(JSON.stringify(receipt.result)),{success:true,data:{written:kind}});
                assert.equal(receipt.invocationId,record.locator.invocationId);
                assert.equal(receipt.instanceId,record.locator.instanceId);
                const {appId,instanceId,turnId,invocationId}=record.locator;
                assert.equal(receipt.turnId,turnId);
                const desktop=appDesktops.get(sessionId)!;
                assert.deepEqual(await desktop.readReceipt({appId,instanceId,turnId,invocationId}),receipt);
                assert.equal((await desktop.readReceipt({appId,instanceId,turnId,invocationId:id})).status,'unavailable');
                if(kind==='native') await checkCloseOnly();
                console.log('PASS',sessionId,kind,'actual result identity, save barrier, stored message, original late Receipt');
            } finally {allowSave.resolve();driverConfig.onToolResult=originalSave;await writeFile(join(data,'release-'+kind),'release');}
        }
        assert.equal(await readFile(join(data,'calls'),'utf8'),'native\nconsole\nclose\n');
    }
    assert.deepEqual(provider.failures,[]);
    assert.equal(provider.requests.length,6);
} finally {
    for(const data of appFolders.values())for(const kind of kinds)await writeFile(join(data,'release-'+kind),'release');
    capture.mock.restore();config.mock.restore();
    await host.dispose();const shutdown=await runtime.beginClose().completion;
    await provider.close();db.closeDatabase();await rm(folder,{recursive:true,force:true});
    assert.equal(shutdown.resourcesReleased,true);
}
console.log('PASS B2 real Topic/IM three action kinds; no replay; all resources released');
