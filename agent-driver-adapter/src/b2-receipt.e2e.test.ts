import { expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '@aotui/runtime';
import type { ToolResult } from '@aotui/agent-driver-v2';
import type { PendingAppReceipt } from './semantic-aotui-driven-source.js';
import { PendingAppReceipts } from '../../host/src/core/pending-app-receipts.js';

// Exercise the emitted Adapter, the actual SDK/Worker, the real isolated Console
// child, Presenter close selection, and the owning Host's receipt table.
const {SemanticAOTUIDrivenSource}:typeof import('./semantic-aotui-driven-source.js')=await import(new URL('../dist/semantic-aotui-driven-source.js',import.meta.url).href);
const sdk=new URL('../../sdk/dist/index.js',import.meta.url).href;
it('associates the exact cancelled Native result and Console outer result with their genuine admitted locators',async()=>{
    const root=await mkdtemp(join(tmpdir(),'aotui-b2-receipt-')),appPath=join(root,'app.mjs');
    const runtime=createRuntime({worker:{timeoutMs:4000}});
    let source:InstanceType<typeof SemanticAOTUIDrivenSource>|undefined;
    try {
        await writeFile(appPath,`
import {createApp,defineViewType} from ${JSON.stringify(sdk)};
import {existsSync,writeFileSync,appendFileSync} from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';
import {join} from 'node:path';
const folder=${JSON.stringify(root)};
async function once(name) {
    const marker=join(folder,'entered-'+name),release=join(folder,'release-'+name);
    appendFileSync(join(folder,'calls'),name+'\\n');
    writeFileSync(marker,'entered');
    while (!existsSync(release)) await pause(10);
    return {success:true,data:{written:name}};
}
export default createApp({app_name:'b2receipt',initialize(app) {
    const Work = defineViewType({name:'Work',multiplicity:'single',onClose:{async execute() {
        const value = await once('close');
        app.publish(() => []);
        return value;
    }},tools:{
        write:{description:'Write once',inputSchema:{type:'object',properties:{name:{enum:['native','console','close']}},required:['name']},
            execute:({input})=>once(input.name)}
    }});
    app.defineViewTypes([Work]);
    const first = app.publish(() => [Work.frame({body:'ready'})]);
    if (!first.ok) throw new Error(first.issue.message);
}});
`);
        const desktop=await runtime.createDesktop();
        desktop.registerApp({installationId:'b2receipt',name:'b2receipt',modulePath:appPath});
        let unblock!: () => void, projectionEntered!: () => void, blockNextProjection = true;
        const gate = new Promise<void>(resolve => { unblock = resolve; });
        const enteredProjection = new Promise<void>(resolve => { projectionEntered = resolve; });
        const app=await desktop.openApp('b2receipt', { policy: {
            async project({source}) {
                if (blockNextProjection) { blockNextProjection = false; projectionEntered(); await gate; }
                return { views: source.views.map(view => ({ viewId: view.id, toolIds: view.toolIds })), refs: [], closeViewIds: source.views.filter(view => view.canClose).map(view => view.id) };
            }, authorize: () => true, canReadReceipt: () => true,
        } });
        const pending=new PendingAppReceipts();
        const remembered:{locator:PendingAppReceipt;result:Readonly<ToolResult>;subcallId?:string}[]=[];
        source=new SemanticAOTUIDrivenSource(desktop,{onReceiptPending(locator,result,subcallId){
            remembered.push({locator,result,subcallId});pending.remember(locator,result,subcallId);
        }});
        const preparation = new AbortController();
        const abandoned = source.getContext(undefined, preparation.signal);
        let ctx;
        try {
            await Promise.race([enteredProjection, abandoned.then(() => { throw new Error('Expected a pending observation.'); })]);
            preparation.abort();
            // Before the old Policy callback is allowed to return, the original
            // Preparing slot is gone and a new request can observe and adopt.
            ctx = await source.getContext();
            await ctx.adopt!();
        } finally { unblock(); }
        expect(await abandoned).toEqual({ messages: [], tools: {} });
        const name=Object.keys(ctx.tools).find(n=>!n.startsWith('system-')&&n!=='run_code');
        if(!name)throw Error('Missing actual Tool');
        const session={desktop,isCurrent:()=>true,isAppEnabled:()=>true};
        try{
            for(const kind of ['native','console','close'] as const){
                const controller=new AbortController(),id='model-'+kind;
                const args=kind==='native'?{args:{name:kind}}:kind==='close'?{app_id:app.appId,view_id:'Work'}:{code:`await tools[${JSON.stringify(name)}]({args:{name:"console"}});`};
                const action=ctx.executeTool!(kind==='native'?name:kind==='close'?'system-close_view':'run_code',args,id,undefined,controller.signal);
                const entered = vi.waitFor(() => expect(existsSync(join(root,'entered-'+kind))).toBe(true), { interval: 10, timeout: 2000 });
                const early = await Promise.race([entered.then(() => false), action.then(result => ({ result }))]);
                expect(early, `${kind} must enter its handler before its wait is cancelled`).toBe(false);
                controller.abort();
                const result=await action;
                expect(result).toBeDefined();
                const saved=remembered.at(-1)!;
                expect(saved.result).toBe(result);
                expect(saved.locator).toMatchObject({desktopId:desktop.id,appId:app.appId,instanceId:app.instanceId});
                expect(result).toMatchObject({ toolCallId: id });
                expect(saved.locator.invocationId).not.toBe(id);
                if(kind!=='console'){
                    expect(result).toMatchObject({outcomeStatus:'accepted',error:{code:'INVOCATION_PENDING'}});
                    expect(saved.subcallId).toBeUndefined();
                } else {
                    expect(saved.subcallId).toBe(saved.locator.invocationId);
                    expect(saved.subcallId).toEqual(expect.any(String));
                    expect(result).toMatchObject({result:{subcalls:expect.arrayContaining([expect.objectContaining({
                        invocationId:saved.subcallId,status:'pending',admitted:true,
                    })])}});
                }
                const messageId='saved-'+kind;pending.associate(messageId,[result!]);
                const query={messageId,toolCallId:id,...(saved.subcallId?{subcallId:saved.subcallId}:{})};
                expect(await pending.read(query,session,4000)).toMatchObject({status:'pending',admitted:true});
                await writeFile(join(root,'release-'+kind),'released');
                await expect.poll(() => pending.read(query,session,4000), { interval: 20, timeout: 3000 })
                    .toMatchObject({status:'completed',admitted:true,result:{success:true,data:{written:kind}}});
            }
            expect(await readFile(join(root,'calls'),'utf8')).toBe('native\nconsole\nclose\n');
            expect(await app.preview()).toMatchObject({status:'previewed',views:[]});
        }finally{await ctx.release?.();}
    }finally{
        for(const n of ['native','console','close'])await writeFile(join(root,'release-'+n),'released');
        await source?.dispose();await runtime.beginClose().completion;await rm(root,{recursive:true,force:true});
    }
},20000);
