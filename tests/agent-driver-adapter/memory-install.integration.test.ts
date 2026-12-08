import { expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRuntime, createDesktopId, readAppManifest, type IDesktop } from '@aotui/runtime';
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
import { AppCatalog } from '../../host/src/app-distribution/app-catalog.js';
import { DesktopManager } from '../../host/src/core/desktop-manager.js';

const appDir=resolve('demo-apps/memory-app');

async function access(desktop:IDesktop, fn:(source:SemanticAOTUIDrivenSource)=>Promise<void>){
    const source=new SemanticAOTUIDrivenSource(desktop,{includeInstruction:false});
    try{await fn(source);}finally{await source.dispose();}
}
async function invoke(source:SemanticAOTUIDrivenSource,name:string,args:object,refSlots:string[]=[]){
    const ctx=await source.getContext();
    try{
        await ctx.adopt?.();
        return await ctx.executeTool!('memory-'+name,{args,refSlots},'memory-install-test');
    }finally{await ctx.release?.();}
}
async function body(source:SemanticAOTUIDrivenSource){
    const ctx=await source.getContext();
    try{await ctx.adopt?.();return JSON.stringify(ctx.messages);}
    finally{await ctx.release?.();}
}
async function pin(source:SemanticAOTUIDrivenSource,text:string){
    const w=await invoke(source,'MemoryHome-write',{content:text,keywords:['resident']});
    expect(w).toMatchObject({outcomeStatus:'succeeded'});
    const id=(w!.result as {id:string}).id;
    expect(await invoke(source,'MemoryHome-search',{ids:[id]})).toMatchObject({outcomeStatus:'succeeded'});
    expect(await invoke(source,'SearchResults-read',{memories:'memory.search.results'},['memories'])).toMatchObject({outcomeStatus:'succeeded'});
    expect(await invoke(source,'RecalledMemories-pin',{memories:'memory.recall.recalledMemo'},['memories'])).toMatchObject({outcomeStatus:'succeeded'});
    return id;
}

it('installs through unchanged Agentina AppCatalog, honors autoStart, restores the same Desktop, isolates other Desktops',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'memory-stock-host-'));
    const configPath=join(dir,'config.json');
    await writeFile(configPath,'{}');
    const catalog=new AppCatalog({configPath});
    const manager=new DesktopManager({appCatalog:catalog});
    const config={AOTUI_DATA_DIR:join(dir,'data')};
    const a=createDesktopId('memory-topic-a'), b=createDesktopId('memory-topic-b');
    try{
        expect(await catalog.install('local:'+appDir)).toMatchObject({name:'memory',distributionType:'local'});
        await manager.initialize();
        const first=await manager.createDesktop(a,config);
        expect(first.listApps()).toContainEqual(expect.objectContaining({installationId:'memory',status:'running'}));
        let id='';
        await access(first,async source=>{
            id=await pin(source,'STOCKHOSTDESKTOPAONLY');
            expect(await body(source)).toContain('STOCKHOSTDESKTOPAONLY');
        });
        const other=await manager.createDesktop(b,config);
        await access(other,async source=>{
            expect(await body(source)).not.toContain('STOCKHOSTDESKTOPAONLY');
            expect(await invoke(source,'MemoryHome-search',{ids:[id]})).toMatchObject({outcomeStatus:'succeeded',result:{loadedCount:0}});
            const c=await source.getContext();try{expect(c.tools).not.toHaveProperty('memory-SearchResults-read');}finally{await c.release?.();}
        });
        expect(await first.beginClose().completion).toMatchObject({ok:true,resourcesReleased:true});
        const reopened=await manager.createDesktop(a,config);
        await access(reopened,async source=>{
            const text=await body(source);
            expect(text).toContain('STOCKHOSTDESKTOPAONLY');
            expect(text).not.toContain('# [Recalled Memories]');
            expect(text).not.toContain('# [Search results');
        });
        await catalog.setAutoStart('memory',false);
        const manual=await manager.createDesktop(createDesktopId('memory-topic-manual'),config);
        expect(manual.listApps()).toContainEqual(expect.objectContaining({installationId:'memory',status:'registered'}));
        await manual.openApp('memory');
        await access(manual,async source=>expect(await body(source)).toContain('# Memory'));
    }finally{
        expect(await manager.getKernel().beginClose().completion).toMatchObject({ok:true,resourcesReleased:true});
        await rm(dir,{recursive:true,force:true});
    }
},20000);

it('supports a stable explicitly trusted cross-Desktop scope with only the existing public Runtime registration API',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'memory-explicit-space-'));
    const runtime=createRuntime();
    const config={memory:{spaceId:'trusted-agent',dbPath:join(dir,'agent.sqlite')}};
    try{
        const {metadata,modulePath}=await readAppManifest(appDir);
        const open=async(name:string)=>{
            const d=await runtime.createDesktop({id:createDesktopId(name)});
            d.registerApp({installationId:'memory',name:metadata.app_name,modulePath,config});
            await d.openApp('memory');return d;
        };
        const first=await open('explicit-first');
        await access(first,async source=>{await pin(source,'EXPLICITSCOPE RESIDENT');});
        expect(await first.beginClose().completion).toMatchObject({ok:true,resourcesReleased:true});
        const second=await open('explicit-second');
        await access(second,async source=>{
            const text=await body(source);
            expect(text).toContain('EXPLICITSCOPE RESIDENT');
            expect(text).not.toContain('# [Recalled Memories]');
        });
    }finally{
        expect(await runtime.beginClose().completion).toMatchObject({ok:true,resourcesReleased:true});
        await rm(dir,{recursive:true,force:true});
    }
},20000);
