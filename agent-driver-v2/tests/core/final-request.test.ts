import { afterEach, expect, it, vi } from 'vitest';
import { jsonSchema, type ModelMessage } from 'ai';
import { openai } from '@ai-sdk/openai';
import { google } from '@ai-sdk/google';
import { AgentDriverV2 } from '../../src/core/agent-driver-v2.js';
import { LLMClient } from '../../src/core/llm-client.js';
import type { ContextDrivenSource, DrivenSourceContext, LLMConfig, MessageWithTimestamp, ModelInputMeasurement, ToolResult } from '../../src/core/interfaces.js';
import { fixtureProvider, watchUntil } from '../../../tests/fixtures/batch-two-support.mjs';

const messages = [{ role: 'user' as const, content: 'Check the current context.' }];
const schema = { type: 'object' as const, properties: { value: {type:'string' as const} }, required: ['value'], additionalProperties: false };
const tools = { apply: {inputSchema: jsonSchema(schema)} };
const chat: LLMConfig = { model: 'fixture', apiKey: 'test-only', provider: { id: 'compatible', baseURL: 'https://fixture.invalid/v1' } };
const limits = {contextWindow: 20000, maxOutputTokens: 256};
function frames(values: object[]) {
    return new Response(values.map(value => 'data: '+JSON.stringify(value)+'\n\n').join('')+'data: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
}
function chatReply(toolName?: string) {
    return frames([{id:'fixture',model:chat.model,created:1,choices:[{index:0,
        delta:toolName ? {tool_calls:[{index:0,type:'function',id:'call',function:{name:toolName,arguments:'{"value":"ok"}'}}]} : {content:'Done'},
        finish_reason:toolName?'tool_calls':'stop'}]}]);
}
function googleReply() {
    return frames([{candidates:[{content:{role:'model',parts:[{text:'Done'}]},finishReason:'STOP'}]}]);
}
function source(name: string, context: Partial<DrivenSourceContext> = {}) {
    const adopt = vi.fn(), release = vi.fn();
    const executeTool = vi.fn(async (toolName: string, _args: unknown, toolCallId: string) =>
        ({toolName,toolCallId,result:{owner:name}}));
    const captured: DrivenSourceContext = {messages:[{role:'user',content:name,timestamp:1,region:'projection'}],
        tools:{[name]:{inputSchema:jsonSchema(schema)}},adopt,release,executeTool,...context};
    const value: ContextDrivenSource = {name, getContext: vi.fn(async ()=>captured), onUpdate:()=>()=>{}};
    return {value,captured,adopt,release,executeTool};
}
const drivers: AgentDriverV2[] = [];
afterEach(() => { for(const driver of drivers.splice(0)) driver.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function driver(sources: ContextDrivenSource[], llm: LLMConfig = chat) {
    const onRunError=vi.fn(), onAssistantMessage=vi.fn(), onToolResult=vi.fn();
    const d=new AgentDriverV2({sources,llm,onRunError,onAssistantMessage,onToolResult});
    drivers.push(d);
    return {d,onRunError,onAssistantMessage,onToolResult,run:async()=>{await d.trigger();await d['runInFlight'];}};
}

it('C2-T01 adopts exactly the management context whose actual tools are sent and routed', async () => {
    const a=source('first',{managementOnly:true}), b=source('second',{managementOnly:true}), other=source('other');
    const fetch=vi.fn(async (_url: string, init:RequestInit)=> {
        expect(JSON.parse(String(init.body)).tools.map((tool:any)=>tool.function.name)).toEqual(['first']);
        return chatReply('first');
    });
    vi.stubGlobal('fetch',fetch);
    const f=driver([a.value,b.value,other.value]);
    await f.run();
    expect(fetch).toHaveBeenCalledOnce();
    expect(a.adopt).toHaveBeenCalledOnce();
    expect(b.adopt).not.toHaveBeenCalled();
    expect(other.adopt).not.toHaveBeenCalled();
    expect(a.executeTool).toHaveBeenCalledOnce();
    expect(b.executeTool).not.toHaveBeenCalled();
    expect(other.executeTool).not.toHaveBeenCalled();
    for (const s of [a,b,other]) expect(s.release).toHaveBeenCalledOnce();
    expect(f.onRunError).not.toHaveBeenCalled();
});

it.each([false,true])('C2-T05 rejects the real Google mixed function/search encoder omission (budget=%s)', async budget=>{
    const llm: LLMConfig = { model:'gemini-2.5-flash',apiKey:'test-only',provider:{id:'google',baseURL:'https://google.invalid/v1beta'},
        ...(budget?{inputBudget:()=>limits}:{}) };
    const fetch=vi.fn(async()=>googleReply()), adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    const client=new LLMClient(llm);
    const openSchema={type:'object' as const,properties:{value:{type:'string' as const}},required:['value']};
    await expect(client.call(messages,{apply:{inputSchema:jsonSchema(openSchema)},google_search:google.tools.googleSearch({})},
        {beforeRequest:adopt,preserveTools:true})).rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',path:expect.any(String)});
    expect(adopt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
});

const strictChat: LLMConfig = {...chat, provider:{id:'openai',baseURL:'https://fixture.invalid/v1',toolSchemaMode:'strict'}};
const googleConfig: LLMConfig = {model:'gemini-2.5-flash',apiKey:'test-only',provider:{id:'google',baseURL:'https://google.invalid/v1beta'}};
const callPart = (id: string) => ({type:'tool-call' as const,toolCallId:id,toolName:'historical',input:{}});
const resultPart = (id: string) => ({type:'tool-result' as const,toolCallId:id,toolName:'historical',output:{type:'text' as const,value:'old-result-'+id}});

it('keeps each reused Provider ID with its own Tool group through stable append and history compaction', async () => {
    const id = 'provider-request-local';
    const call = (value: string, timestamp: number): MessageWithTimestamp => ({
        role: 'assistant', timestamp, content: [{ ...callPart(id), input: { value } }],
    });
    const result = (value: string, timestamp: number): MessageWithTimestamp => ({
        role: 'tool', timestamp, content: [{ ...resultPart(id), output: { type: 'text', value } }],
    });
    const guide: MessageWithTimestamp = { role: 'user', region: 'static', content: 'First App guide', timestamp: 3 };
    const recent = [call('B', 9), result('result B', 11)];
    const history: MessageWithTimestamp[] = [
        { role: 'user', content: 'First request', timestamp: 1 }, call('A', 2), guide, result('result A', 4),
        { role: 'user', content: 'Second request', timestamp: 6 },
    ];
    const from = source('history', { messages: history, tools: {} });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => chatReply());
    vi.stubGlobal('fetch', fetch);
    const f = driver([from.value]);
    const captured = (index: number) => {
        const body = JSON.parse(String(fetch.mock.calls[index]![1].body)) as { messages: {
            role: string; content: string; tool_call_id?: string;
            tool_calls?: { id: string; function: { arguments: string } }[];
        }[] };
        return body.messages.map(message => message.tool_calls?.length
            ? ['call', message.tool_calls[0]!.id, JSON.parse(message.tool_calls[0]!.function.arguments).value]
            : message.role === 'tool' ? ['result', message.tool_call_id, message.content] : [message.role, message.content]);
    };
    await f.run();
    expect(fetch).toHaveBeenCalledTimes(1);
    const first = captured(0);
    expect(first).toEqual([
        ['user', 'First request'], ['call', id, 'A'], ['result', id, 'result A'], ['user', 'First App guide'],
        ['user', 'Second request'],
    ]);

    history.push(...recent, { role: 'user', region: 'static', content: 'New App guide', timestamp: 10 },
        { role: 'user', content: 'Third request', timestamp: 12 });
    await f.run();
    expect(f.onRunError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(captured(1)).toEqual([...first, ['call', id, 'B'], ['result', id, 'result B'], ['user', 'New App guide'],
        ['user', 'Third request']]);

    history.splice(0, history.length, { role: 'user', content: 'Compacted history', timestamp: 8 }, ...recent,
        { ...guide, timestamp: 13 }, { role: 'user', content: 'After compaction', timestamp: 14 });
    await f.run();
    expect(f.onRunError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(captured(2)).toEqual([
        ['user', 'Compacted history'], ['call', id, 'B'], ['result', id, 'result B'], ['user', 'First App guide'],
        ['user', 'After compaction'],
    ]);
});

it('repairs a timestamp-skewed Tool group and drops duplicate and orphan result parts', async () => {
    const from = source('history', { tools: {}, messages: [
        { role: 'user', content: 'First request', timestamp: 1 },
        { role: 'tool', content: [resultPart('early'), resultPart('orphan')], timestamp: 2 },
        { role: 'assistant', content: [callPart('early'), callPart('later')], timestamp: 3 },
        { role: 'tool', content: [{ ...resultPart('early'), output: { type: 'text', value: 'duplicate' } }, resultPart('later')], timestamp: 4 },
        { role: 'user', content: 'Next request', timestamp: 5 },
    ] });
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        const { messages } = JSON.parse(String(init.body)) as { messages: { role: string; content: string; tool_call_id?: string }[] };
        expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
        expect(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message.content]))
            .toEqual([['early', 'old-result-early'], ['later', 'old-result-later']]);
        return chatReply();
    });
    vi.stubGlobal('fetch', fetch);
    const f = driver([from.value]);
    await f.run();
    expect(f.onRunError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
});

it('C2-T02 preserves only recovery history from nonselected sources, without their schema/protection policy',async()=>{
    const first=source('directory',{managementOnly:true,preserveTools:false});
    const hidden=source('hidden',{managementOnly:true,preserveTools:true,
        tools:{hidden:{inputSchema:jsonSchema({type:'object',properties:{optional:{type:'string'}},additionalProperties:false})}},
        messages:[
            {role:'system',content:'system instruction',timestamp:1,region:'static'},
            {role:'user',content:'old user',timestamp:2},
            {role:'assistant',content:[callPart('a'),callPart('b')],timestamp:3},
            {role:'tool',content:[resultPart('a'),resultPart('b')],timestamp:4},
            {role:'user',content:'last user',timestamp:5},
            {role:'user',content:'UNSELECTED PRIVATE VIEW',timestamp:6,region:'projection'},
            {role:'system',content:'UNSELECTED PROJECTION SYSTEM VIEW',timestamp:7,region:'projection'},
        ]});
    const call=vi.spyOn(LLMClient.prototype,'call');
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        const body=JSON.parse(String(init.body)), text=JSON.stringify(body.messages);
        expect(body.tools.map((tool:any)=>tool.function.name)).toEqual(['directory']);
        for(const value of ['system instruction','last user','old-result-a','old-result-b','directory']) expect(text).toContain(value);
        for(const value of ['old user','UNSELECTED PRIVATE VIEW','UNSELECTED PROJECTION SYSTEM VIEW']) expect(text).not.toContain(value);
        expect(body.messages.filter((m:any)=>m.role==='tool').map((m:any)=>m.tool_call_id)).toEqual(['a','b']);
        return chatReply('directory');
    });
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value,hidden.value],strictChat);
    await f.run();
    expect(call.mock.calls[0]?.[2]?.preserveTools).toBe(false);
    expect(f.onRunError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(first.adopt).toHaveBeenCalledOnce();
    expect(hidden.adopt).not.toHaveBeenCalled();
    expect(hidden.executeTool).not.toHaveBeenCalled();
    expect(first.executeTool).toHaveBeenCalledOnce();
    expect(first.release).toHaveBeenCalledOnce();
    expect(hidden.release).toHaveBeenCalledOnce();
});

it('C2-T02 does not keep an incomplete tool-call pair during recovery',async()=>{
    const first=source('directory',{managementOnly:true});
    const hidden=source('hidden',{messages:[
        {role:'assistant',content:[callPart('a'),callPart('b')],timestamp:1},
        {role:'tool',content:[resultPart('a')],timestamp:2},
        {role:'user',content:'latest user',timestamp:3},
    ]});
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        const body=JSON.parse(String(init.body));
        expect(JSON.stringify(body.messages)).toContain('latest user');
        expect(body.messages.some((m:any)=>m.role==='tool'||m.tool_calls)).toBe(false);
        return chatReply();
    });
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value,hidden.value]);
    await f.run();
    expect(fetch).toHaveBeenCalledOnce();
    expect(hidden.adopt).not.toHaveBeenCalled();
    expect(hidden.release).toHaveBeenCalledOnce();
    expect(f.onRunError).not.toHaveBeenCalled();
});

it('C2-T02 adopts all normal selected sources, including an observation with no tools',async()=>{
    const first=source('first'), second=source('second',{tools:{},preserveTools:true});
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        expect(first.adopt).toHaveBeenCalledOnce();
        expect(second.adopt).toHaveBeenCalledOnce();
        expect(JSON.parse(String(init.body)).tools.map((t:any)=>t.function.name)).toEqual(['first']);
        expect(String(init.body)).toContain('second');
        return chatReply('first');
    });
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value,second.value]);
    await f.run();
    expect(fetch).toHaveBeenCalledOnce();
    expect(f.onRunError).not.toHaveBeenCalled();
    expect(first.executeTool).toHaveBeenCalledOnce();
    for(const s of [first,second]) expect(s.release).toHaveBeenCalledOnce();
});

it('C2-T02 rejects a route collision that would leave a wider adopted grant',async()=>{
    const first=source('first',{tools,preserveTools:true}),second=source('second',{tools,preserveTools:true});
    const fetch=vi.fn(async()=>chatReply());
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value,second.value]);
    await f.run();
    expect(f.onRunError).toHaveBeenCalledWith(expect.objectContaining({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'apply',path:'$.tools'}));
    expect(fetch).not.toHaveBeenCalled();
    for(const s of [first,second]) {
        expect(s.adopt).not.toHaveBeenCalled();
        expect(s.release).toHaveBeenCalledOnce();
    }
});

it('C2-T02 does not conceal a capture error just because an earlier management context was selected',async()=>{
    const first=source('directory',{managementOnly:true}), second=source('failed');
    const error=new Error('capture failed');
    vi.mocked(second.value.getContext).mockRejectedValueOnce(error);
    const fetch=vi.fn(async()=>chatReply());
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value,second.value]);
    await f.run();
    expect(f.onRunError.mock.calls[0]?.[0]).toBe(error);
    expect(first.adopt).not.toHaveBeenCalled();
    expect(first.release).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
});

it('C2-T02 capability filtering cannot send a narrower list while adopting an original wider context',async()=>{
    const first=source('first');
    const fetch=vi.fn(async()=>chatReply());
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value],{...chat,modelCapabilities:{toolCall:false}});
    await f.run();
    expect(f.onRunError).toHaveBeenCalledWith(expect.objectContaining({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'first'}));
    expect(first.adopt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(first.release).toHaveBeenCalledOnce();
});

it('C2-T03 checks each candidate with its own selection and adopts/dispatches the final fit context',async()=>{
    const initial=source('initial'), other=source('other',{preserveTools:true});
    const final=source('final',{managementOnly:true,preserveTools:false});
    const fetched: string[]=[];
    const trials: string[]=[];
    // Observe the actual encoder inputs at its transport seam, both trials and real send.
    const encode = LLMClient.prototype['createProvider'];
    vi.spyOn(LLMClient.prototype as any,'createProvider').mockImplementation(function(this:LLMClient,chatFetch?:typeof fetch,httpFetch?:typeof fetch){
        const tap=(send:typeof fetch|undefined):typeof fetch|undefined=>send && ((url,init)=>{
            trials.push(String(init?.body));
            return send(url,init);
        });
        return encode.call(this,tap(chatFetch),tap(httpFetch));
    });
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        fetched.push(String(init.body));
        expect(final.adopt).toHaveBeenCalledOnce();
        expect(initial.adopt).not.toHaveBeenCalled();
        expect(other.adopt).not.toHaveBeenCalled();
        return chatReply('final');
    });
    vi.stubGlobal('fetch',fetch);
    let measuredBytes=0;
    const adoption=final.captured.adopt!;
    final.captured.adopt=function(){
        expect(this).toBe(final.captured);
        return adoption();
    };
    const execute=final.captured.executeTool!;
    final.captured.executeTool=function(...args:Parameters<typeof execute>){
        expect(this).toBe(final.captured);
        return execute(...args);
    };
    initial.captured.fitModelBudget=async measure=>{
        const first=await measure(initial.captured);
        expect(first.inputBytes).toBeGreaterThan(0);
        const next=await measure(final.captured);
        measuredBytes=next.inputBytes;
        expect(fetch).not.toHaveBeenCalled();
        expect(final.adopt).not.toHaveBeenCalled();
        expect(initial.adopt).not.toHaveBeenCalled();
        expect(other.adopt).not.toHaveBeenCalled();
        return {measurement:next,context:final.captured};
    };
    const f=driver([initial.value,other.value],{...chat,inputBudget:()=>limits});
    await f.run();
    expect(f.onRunError).not.toHaveBeenCalled();
    expect(trials).toHaveLength(3);
    expect(trials.map(value=>JSON.parse(value).tools.map((tool:any)=>tool.function.name))).toEqual([['initial','other'],['final'],['final']]);
    expect(fetched).toEqual([trials[1]]);
    expect(Buffer.byteLength(fetched[0]!)).toBe(measuredBytes);
    expect(JSON.stringify(JSON.parse(fetched[0]!).messages)).not.toMatch(/initial|other/);
    expect(final.executeTool).toHaveBeenCalledOnce();
    expect(initial.executeTool).not.toHaveBeenCalled();
    expect(other.executeTool).not.toHaveBeenCalled();
    expect(initial.release).toHaveBeenCalledOnce();
    expect(other.release).toHaveBeenCalledOnce();
    expect(final.release).not.toHaveBeenCalled(); // the initial capture owns the entire fit scope
});

type WireMutation = (body: any, attempt: number) => void;
function injectEncodedMutation(mutate:WireMutation) {
    const create=LLMClient.prototype['createProvider'];
    let attempt=0;
    vi.spyOn(LLMClient.prototype as any,'createProvider').mockImplementation(function(this:LLMClient,chatFetch?:typeof fetch,httpFetch?:typeof fetch){
        const wrap=(send:typeof fetch|undefined):typeof fetch|undefined=>send && ((url,init)=>{
            const body=JSON.parse(String(init?.body));
            mutate(body,++attempt);
            return send(url,{...init,body:JSON.stringify(body)});
        });
        return create.call(this,wrap(chatFetch),wrap(httpFetch));
    });
}

const wireFaults: [string,WireMutation,string,string][]=[
    ['missing',body=>{body.tools=[];},'apply','$.tools'],
    ['extra',body=>{body.tools.push({type:'function',function:{...body.tools[0].function,name:'extra'}});},'extra','$.tools'],
    ['same-count rename',body=>{body.tools[0].function.name='renamed';},'renamed','$.tools'],
    ['duplicate',body=>{body.tools.push(body.tools[0]);},'apply','$.tools'],
    ['field presence',body=>{body.tools[0].function.parameters.required=[];},'apply','$.required'],
    ['field type',body=>{body.tools[0].function.parameters.properties.value.type='integer';},'apply','$.properties.value.type'],
    ['object relaxation',body=>{delete body.tools[0].function.parameters.additionalProperties;},'apply','$.additionalProperties'],
    ['unreachable',body=>{body.tool_choice='none';},'request','$.tool_choice'],
];
for(const [label,mutate,tool,path] of wireFaults) {
    it.each([false,true])('C2-T04 rejects '+label+' from the actual encoded list before adopting or sending (budget=%s)',async budget=>{
        injectEncodedMutation(mutate);
        const captured=source('source',{tools,preserveTools:true});
        const fetch=vi.fn(async()=>chatReply());
        vi.stubGlobal('fetch',fetch);
        const f=driver([captured.value],{...strictChat,...(budget?{inputBudget:()=>limits}:{})});
        await f.run();
        expect(f.onRunError).toHaveBeenCalledOnce();
        expect(f.onRunError).toHaveBeenCalledWith(expect.objectContaining({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool,path}));
        expect(captured.adopt).not.toHaveBeenCalled();
        expect(captured.executeTool).not.toHaveBeenCalled();
        expect(captured.release).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });
}

it('C2-T04 checks local trial encoding without adoption or network traffic',async()=>{
    injectEncodedMutation(body=>{body.tools=[];});
    const fetch=vi.fn(async()=>chatReply());
    vi.stubGlobal('fetch',fetch);
    const measure=await new LLMClient({...chat,inputBudget:()=>limits}).createInputMeasurement();
    await expect(measure!(messages,tools,true)).rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'apply',path:'$.tools'});
    expect(fetch).not.toHaveBeenCalled();
});

it('C2-T04 no-budget inline media still reaches the real encoder; budgeted media remains rejected',async()=>{
    const input:ModelMessage[]=[{role:'user',content:[{type:'text',text:'Look'},{type:'image',image:new Uint8Array([137,80,78,71,13,10,26,10]),mediaType:'image/png'}]}];
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        expect(String(init.body)).toContain('data:image/png;base64,');
        return chatReply();
    }),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await new LLMClient(chat).call(input,tools,{beforeRequest:adopt});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();
    await expect(new LLMClient({...chat,inputBudget:()=>limits}).call(input,tools,{beforeRequest:adopt}))
        .rejects.toMatchObject({code:'MODEL_INPUT_UNMEASURABLE'});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();
});

it.each([false,true])('C2-T05 retains a supported native Google search in the actual wire body (budget=%s)',async budget=>{
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        expect(JSON.parse(String(init.body)).tools).toEqual([{googleSearch:{}}]);
        return googleReply();
    }),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await new LLMClient({...googleConfig,...(budget?{inputBudget:()=>limits}:{})})
        .call(messages,{google_search:google.tools.googleSearch({})},{beforeRequest:adopt,preserveTools:true});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();
});

it('C2-T06 accepts only schema-node annotation/key-order changes and const to singleton enum',async()=>{
    const declaration={type:'object' as const,properties:{value:{type:'string' as const,const:'yes',description:'label'}},required:['value']};
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        expect(JSON.parse(String(init.body)).tools[0].functionDeclarations[0].parameters.properties.value.enum).toEqual(['yes']);
        return googleReply();
    }),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    // Actual installed Google OpenAPI encoder converts const to enum.
    await new LLMClient(googleConfig).call(messages,{apply:{inputSchema:jsonSchema(declaration)}},{beforeRequest:adopt,preserveTools:true});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();

    injectEncodedMutation(body=>{
        const fn=body.tools[0].function, original=fn.parameters;
        fn.parameters={required:original.required,properties:{value:{description:'renamed annotation',type:'string'}},
            additionalProperties:false,type:'object'};
    });
    const chatFetch=vi.fn(async()=>chatReply());
    vi.stubGlobal('fetch',chatFetch);
    await new LLMClient(strictChat).call(messages,tools,{beforeRequest:adopt,preserveTools:true});
    expect(chatFetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledTimes(2);
});

it.each([
    ['enum', (body:any)=>{delete body.tools[0].function.parameters.properties.value.enum[0].description;}],
    ['default', (body:any)=>{body.tools[0].function.parameters.properties.value.default.const='other';}],
] as const)('C2-T06 treats business %s JSON as opaque data, not schema nodes',async (field,mutate)=>{
    const value={const:'literal',description:'business',additionalProperties:false};
    const declaration={type:'object' as const,properties:{value:{type:'object' as const,enum:[value],default:value}}};
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        expect(JSON.parse(String(init.body)).tools[0].function.parameters.properties.value).toEqual(declaration.properties.value);
        return chatReply();
    }),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    const input={apply:{inputSchema:jsonSchema(declaration)}};
    await new LLMClient(chat).call(messages,input,{beforeRequest:adopt,preserveTools:true});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();
    injectEncodedMutation(mutate);
    await expect(new LLMClient(chat).call(messages,input,{beforeRequest:adopt,preserveTools:true}))
        .rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'apply',path:'$.properties.value.'+field});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();
});

it.each([
    ['pattern',{type:'string',pattern:'^literal$'},(body:any)=>{delete body.tools[0].function.parameters.properties.value.pattern;},'$.properties.value.pattern'],
    ['tuple',{type:'array',prefixItems:[{type:'string'},{type:'integer'}],items:false},(body:any)=>{const v=body.tools[0].function.parameters.properties.value;delete v.prefixItems;v.items={};},'$.properties.value.prefixItems'],
    ['optional to nullable',{type:'string'},(body:any)=>{const v=body.tools[0].function.parameters;v.required=['value'];v.properties.value={anyOf:[{type:'string'},{type:'null'}]};},'$.properties.value.type'],
] as const)('C2-T06 rejects unapproved %s lowering',async(_label,value,mutate,path)=>{
    injectEncodedMutation(mutate);
    const fetch=vi.fn(async()=>chatReply()),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    const input={apply:{inputSchema:jsonSchema({type:'object',properties:{value},additionalProperties:false} as any)}};
    await expect(new LLMClient(chat).call(messages,input,{beforeRequest:adopt,preserveTools:true}))
        .rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'apply',path});
    expect(adopt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
});

it('C2-T06 rejects a real Google omission of the open-object parameter schema',async()=>{
    const fetch=vi.fn(async()=>googleReply()),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(new LLMClient(googleConfig).call(messages,{apply:{inputSchema:jsonSchema({type:'object'})}},{beforeRequest:adopt}))
        .rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'apply',path:'$'});
    expect(adopt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
});

it('C2-T08 preserves the original partial-adoption fact and error while suppressing the actual send',async()=>{
    const first=source('first'),second=source('second'),third=source('third');
    const events:string[]=[];
    const failure=new Error('second adoption rejected');
    first.adopt.mockImplementation(()=>{events.push('adopt:first');});
    second.adopt.mockImplementation(()=>{events.push('adopt:second');throw failure;});
    for(const s of [first,second,third]) s.release.mockImplementation(()=>{events.push('release:'+s.value.name);});
    const fetch=vi.fn(async()=>chatReply());
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value,second.value,third.value]);
    await f.run();
    expect(f.onRunError.mock.calls[0]?.[0]).toBe(failure);
    expect(events).toEqual(['adopt:first','adopt:second','release:third','release:second','release:first']);
    expect(third.adopt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(f.onAssistantMessage).not.toHaveBeenCalled();
});

function deferred() {
    let resolve!:()=>void;
    const promise=new Promise<void>(done=>{resolve=done;});
    return {promise,resolve};
}

it.each([false,true])('C2-T09 blocks pre-encoding cancellation even if the real provider discards the signal (budget=%s)',async budget=>{
    const entered=deferred(),proceed=deferred(),exited=deferred();
    const create=LLMClient.prototype['createProvider'];
    const seam=vi.spyOn(LLMClient.prototype as any,'createProvider').mockImplementation(function(this:LLMClient,...args:Parameters<typeof create>){
        const provider=create.apply(this,args);
        const doStream=provider.doStream.bind(provider);
        vi.spyOn(provider,'doStream').mockImplementation(async params=>{
            entered.resolve();
            await proceed.promise;
            try{return await doStream({...params,abortSignal:undefined});}
            finally{exited.resolve();}
        });
        return provider;
    });
    const first=source('first'),fetch=vi.fn(async()=>chatReply('first'));
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value],{...chat,...(budget?{inputBudget:()=>limits}:{})});
    await f.d.trigger();
    const work=f.d['runInFlight']!;
    await entered.promise;
    try {
        f.d.stop(); f.d.start();
        proceed.resolve();
        await exited.promise; await work;
        expect(seam).toHaveBeenCalledOnce();
        expect(first.adopt).not.toHaveBeenCalled();
        expect(first.release).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
        expect(first.executeTool).not.toHaveBeenCalled();
        expect(f.onAssistantMessage).not.toHaveBeenCalled();
        expect(f.onToolResult).not.toHaveBeenCalled();
        expect(f.onRunError).not.toHaveBeenCalled();
    } finally {proceed.resolve();}
});

it.each([false,true])('C2-T09 checks a changed retry request without undoing its first adoption (budget=%s)',async budget=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const retry=deferred(),setTimeout=globalThis.setTimeout;
    vi.spyOn(globalThis,'setTimeout').mockImplementation(((fn:any,delay?:number,...args:any[])=>{
        if(delay===1370) retry.resolve();
        return setTimeout(fn,delay,...args);
    }) as typeof setTimeout);
    injectEncodedMutation((body,attempt)=>{if(attempt>1) body.messages[0].content='different logical request';});
    const first=source('first');
    const fetch=vi.fn(async()=>Response.json({error:{message:'temporary',type:'server_error'}},{status:503,headers:{'retry-after-ms':'1370'}}));
    vi.stubGlobal('fetch',fetch);
    const f=driver([first.value],{...chat,...(budget?{inputBudget:()=>limits}:{})});
    await f.d.trigger();
    const work=f.d['runInFlight']!;
    await retry.promise;
    expect(first.adopt).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1370);
    await work;
    expect(f.onRunError).toHaveBeenCalledWith(expect.objectContaining({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'request',path:'$'}));
    expect(first.adopt).toHaveBeenCalledOnce();
    expect(first.release).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(first.executeTool).not.toHaveBeenCalled();
    expect(f.onAssistantMessage).not.toHaveBeenCalled();
});

const responsesConfig: LLMConfig={model:'gpt-5.4',apiKey:'test-only',provider:{id:'openai',baseURL:'https://api.openai.com/v1'}};
function responseItems(items:object[]) {
    return frames([...items.flatMap((item,output_index)=>[
        {type:'response.output_item.added',output_index,item},
        {type:'response.output_item.done',output_index,item},
    ]),{type:'response.completed',response:{usage:{input_tokens:11,output_tokens:7,total_tokens:18}}}]);
}
function responsesText() {
    return frames([
        {type:'response.output_item.added',output_index:0,item:{type:'message',id:'message-1'}},
        {type:'response.output_text.delta',item_id:'message-1',delta:'Done'},
        {type:'response.output_item.done',output_index:0,item:{type:'message',id:'message-1'}},
        {type:'response.completed',response:{usage:{input_tokens:11,output_tokens:7,total_tokens:18}}},
    ]);
}

it.each([['hosted',true],['hosted',false],['client',true],['client',false]] as const)('C2-T07 preserves Responses %s search and encoded history without extra Source dispatch (budget=%s)',async (mode,budget)=>{
    const config: LLMConfig={...responsesConfig,provider:{...responsesConfig.provider,
        openaiResponsesTools:{search:mode,deferredTools:['lookup'],additionalTools:['apply']}},...(budget?{inputBudget:()=>limits}:{})};
    const catalog={lookup:{description:'Lookup a record',inputSchema:jsonSchema(schema)},...tools};
    const lookup={type:'function',name:'lookup',description:'Lookup a record',parameters:schema,strict:false,defer_loading:true};
    const execution=mode==='hosted'?'server':'client';
    const searchCall={type:'tool_search_call',id:'ts_fixture',status:'completed',execution,
        call_id:mode==='hosted'?null:'call_search',arguments:mode==='hosted'?{paths:['lookup']}:{names:['lookup','not_available']}};
    const searchOutput={type:'tool_search_output',id:'tso_fixture',status:'completed',execution,call_id:null,tools:[lookup]};
    const wires:string[]=[];
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        wires.push(String(init.body));
        if(wires.length===1) return responseItems([searchCall,...(mode==='hosted'?[searchOutput]:[])]);
        return responsesText();
    }),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    const client=new LLMClient(config);
    const measure=await client.createInputMeasurement();
    const firstCost=await measure?.(messages,catalog,true);
    expect(fetch).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
    const first=await client.call(messages,catalog,{beforeRequest:adopt,preserveTools:true});
    expect(first.toolCalls).toEqual([]); // search execution belongs to the SDK/provider, not Source
    expect(first.toolMessages?.length??0).toBe(mode==='client'?1:0);
    const wire=JSON.parse(wires[0]!);
    expect(wire.tools.find((t:any)=>t.type==='tool_search').execution).toBe(execution);
    expect(wire.tools.some((t:any)=>t.name==='lookup')).toBe(mode==='hosted');
    if(mode==='hosted') expect(wire.tools.find((t:any)=>t.name==='lookup')).toEqual(lookup);
    expect(wire.input.filter((item:any)=>item.type==='additional_tools').map((item:any)=>item.tools.map((t:any)=>t.name))).toEqual([['apply']]);
    if(budget) expect(firstCost?.inputBytes).toBe(Buffer.byteLength(wires[0]!));
    expect(adopt).toHaveBeenCalledOnce();

    const history:ModelMessage[]=[...messages,first.assistantMessage!,...(first.toolMessages??[]),{role:'user',content:'Continue'}];
    const secondCost=await measure?.(history,catalog,true);
    expect(fetch).toHaveBeenCalledOnce();
    const second=await client.call(history,catalog,{beforeRequest:adopt,preserveTools:true});
    expect(second.toolCalls).toEqual([]);
    expect(adopt).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    if(budget) expect(secondCost?.inputBytes).toBe(Buffer.byteLength(wires[1]!));
    const replay=JSON.parse(wires[1]!).input;
    const calls=replay.filter((item:any)=>item.type==='tool_search_call');
    const outputs=replay.filter((item:any)=>item.type==='tool_search_output');
    expect(calls).toHaveLength(1);
    expect(outputs).toHaveLength(1);
    expect(calls[0]).toMatchObject({execution,call_id:searchCall.call_id});
    expect(outputs[0]).toMatchObject({execution,call_id:searchCall.call_id,tools:[lookup]});
    expect(replay.indexOf(calls[0])).toBeLessThan(replay.indexOf(outputs[0]));
    expect(replay.filter((item:any)=>item.type==='additional_tools')).toHaveLength(1);
});

it('C2-T07 verifies rewritten historical tool definitions, not just the pre-rewrite registration list',async()=>{
    const config: LLMConfig={...responsesConfig,provider:{...responsesConfig.provider,
        openaiResponsesTools:{search:'hosted',additionalTools:['apply']}},inputBudget:()=>limits};
    const past={type:'function',name:'apply',parameters:{type:'object',properties:{value:{type:'integer'}},required:['value'],additionalProperties:false},strict:false};
    const history:ModelMessage[]=[...messages,{role:'assistant',content:[
        {type:'text',text:'',providerOptions:{openai:{aotuiToolsLoaded:[past]}}},
        {type:'text',text:'Earlier response'},
    ]},{role:'user',content:'Continue'}];
    const wires:string[]=[];
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{wires.push(String(init.body));return responsesText();}),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    const client=new LLMClient(config);
    const measure=(await client.createInputMeasurement())!;
    const cost=await measure(history,tools,true);
    await client.call(history,tools,{beforeRequest:adopt,preserveTools:true});
    expect(fetch).toHaveBeenCalledOnce();
    expect(cost.inputBytes).toBe(Buffer.byteLength(wires[0]!));
    expect(wires[0]).not.toContain('aotui_previous_');
    const groups=JSON.parse(wires[0]!).input.filter((item:any)=>item.type==='additional_tools');
    expect(groups.map((group:any)=>group.tools[0].parameters.properties.value.type)).toEqual(['integer','string']);
    expect(groups.map((group:any)=>group.tools[0].name)).toEqual(['apply','apply']);
    injectEncodedMutation(body=>{
        const older=body.input.find((item:any)=>item.type==='additional_tools'&&item.tools[0].name.startsWith('aotui_previous_'));
        expect(older).toBeDefined();
        older.tools[0].parameters.properties.value.type='boolean';
    });
    await expect(client.call(history,tools,{beforeRequest:adopt,preserveTools:true}))
        .rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'apply',path:'$.properties.value.type'});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();
});

it('C2-T05 preserves a compatible Responses web search and function combination',async()=>{
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        expect(JSON.parse(String(init.body)).tools).toEqual([
            expect.objectContaining({type:'function',name:'apply',parameters:schema}),
            expect.objectContaining({type:'web_search_preview'}),
        ]);
        return responsesText();
    }),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await new LLMClient(responsesConfig).call(messages,{...tools,web_search:openai.tools.webSearchPreview({})},{beforeRequest:adopt,preserveTools:true});
    expect(fetch).toHaveBeenCalledOnce();
    expect(adopt).toHaveBeenCalledOnce();
});

it('C2-T04 also checks the actual budgeted output limit before adopting',async()=>{
    injectEncodedMutation(body=>{body.max_tokens=limits.maxOutputTokens*2;});
    const fetch=vi.fn(async()=>chatReply()),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(new LLMClient({...chat,inputBudget:()=>limits}).call(messages,tools,{beforeRequest:adopt}))
        .rejects.toMatchObject({code:'MODEL_INPUT_UNMEASURABLE'});
    expect(adopt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
});

it('C2-T04 refuses an unselected function list outside the normal tools field',async()=>{
    injectEncodedMutation(body=>{body.functions=[{name:'hidden',parameters:{type:'object'}}];});
    const fetch=vi.fn(async()=>chatReply()),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(new LLMClient(chat).call(messages,tools,{beforeRequest:adopt}))
        .rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',path:'$.tools'});
    expect(fetch).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
});

it('C2-T07 refuses a current positioned tool definition moved before its intended input',async()=>{
    const config:LLMConfig={...responsesConfig,provider:{...responsesConfig.provider,openaiResponsesTools:{search:'hosted',additionalTools:['apply']}}};
    injectEncodedMutation(body=>{body.input.unshift(body.input.pop());});
    const fetch=vi.fn(async()=>responsesText()),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(new LLMClient(config).call(messages,tools,{beforeRequest:adopt}))
        .rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',path:'$.input'});
    expect(fetch).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
});

it('C2-T05 refuses a function colliding with a native capability name after provider mapping',async()=>{
    const fetch=vi.fn(async()=>responsesText()),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(new LLMClient(responsesConfig).call(messages,{
        web_search_preview:tools.apply, search:openai.tools.webSearchPreview({}),
    },{beforeRequest:adopt})).rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'search',path:'$.tools'});
    expect(fetch).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
});

it('C2-T03 a final fit may select a different captured management owner, not the planner',async()=>{
    const planner=source('planner',{managementOnly:true,preserveTools:true});
    const other=source('other',{managementOnly:true,preserveTools:false});
    const candidate=source('candidate',{managementOnly:false,preserveTools:true});
    const call=vi.spyOn(LLMClient.prototype,'call');
    const fetch=vi.fn(async (_url:string,init:RequestInit)=>{
        expect(JSON.parse(String(init.body)).tools.map((tool:any)=>tool.function.name)).toEqual(['other']);
        expect(other.adopt).toHaveBeenCalledOnce();
        expect(candidate.adopt).not.toHaveBeenCalled();
        expect(planner.adopt).not.toHaveBeenCalled();
        return chatReply('other');
    });
    vi.stubGlobal('fetch',fetch);
    planner.captured.fitModelBudget=async measure=>{
        const initial=await measure(planner.captured);
        const final=await measure(candidate.captured);
        expect(initial.inputBytes).toBeGreaterThan(0);
        expect(fetch).not.toHaveBeenCalled();
        expect(other.adopt).not.toHaveBeenCalled();
        return {measurement:final,context:candidate.captured};
    };
    const f=driver([planner.value,other.value],{...chat,inputBudget:()=>limits});
    await f.run();
    expect(f.onRunError).not.toHaveBeenCalled();
    expect(call.mock.calls[0]?.[2]?.preserveTools).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    expect(other.executeTool).toHaveBeenCalledOnce();
    expect(candidate.executeTool).not.toHaveBeenCalled();
    expect(planner.executeTool).not.toHaveBeenCalled();
    expect(planner.release).toHaveBeenCalledOnce();
    expect(other.release).toHaveBeenCalledOnce();
    expect(candidate.release).not.toHaveBeenCalled();
});

it.each([
    ['unsupported options', googleConfig, google.tools.googleSearch({dynamicThreshold:1})],
    ['unverified model', {...googleConfig,model:'example-unverified-model'}, google.tools.googleSearch({})],
] as const)('C2-T05 refuses Google Search with %s before adoption or send',async(_label,config,search)=>{
    const fetch=vi.fn(async()=>googleReply()),adopt=vi.fn();
    vi.stubGlobal('fetch',fetch);
    await expect(new LLMClient(config).call(messages,{google_search:search},{beforeRequest:adopt,preserveTools:true}))
        .rejects.toMatchObject({code:'MODEL_TOOL_SCHEMA_UNSUPPORTED',tool:'google_search',path:'$.tools'});
    expect(fetch).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
});

it.each(['budgeted', 'unbudgeted'] as const)('preserves positioned Responses tool revisions, aotui_previous_1 real collision, exact trial bytes, and E_TOOL_NOT_FOUND across 5 turns (%s)', async budgetMode => {
    const provider = await fixtureProvider();
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((request: RequestInfo | URL, options?: RequestInit) => {
        expect(new URL(request instanceof Request ? request.url : request).href).toBe('https://api.openai.com/v1/responses');
        return origFetch(new URL('/v1/responses', provider.url), options);
    }) as typeof globalThis.fetch;

    const path = '/v1/responses';
    const collisionName = 'aotui_previous_1', oldRegistration = 'aotui_previous_2';
    const history: MessageWithTimestamp[] = [];
    const errors: string[] = [];
    const deliveries: Array<{ phase: string; results: readonly ToolResult[] }> = [];
    const executed: Array<{ toolName: string; input: unknown; toolCallId: string }> = [];
    const trials: Array<ModelInputMeasurement & { phase: string }> = [];
    const adoptions: string[] = [];
    let timestamp = 0;
    let phase = '';
    let pickType: 'string' | 'integer' | null = 'string';
    const save = (message: ModelMessage) => history.push({ ...message, timestamp: ++timestamp });
    const functionTool = (description: string, key: string, type: string) => ({
        description,
        inputSchema: jsonSchema({ type: 'object', properties: { [key]: { type } }, required: [key], additionalProperties: false }),
    });
    const completedFrame = (text: string) => {
        const item = { type: 'message', id: 'message-1' };
        return [
            { type: 'response.output_item.added', output_index: 0, item },
            { type: 'response.output_text.delta', item_id: item.id, delta: text },
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response: { usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
        ];
    };
    const functionCallFrames = (name: string, input: object, callId: string) => {
        const item = { type: 'function_call', id: 'fc_' + callId, call_id: callId, name, arguments: JSON.stringify(input), status: 'completed' };
        return [
            { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
            { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments },
            { type: 'response.output_item.done', output_index: 0, item },
            completedFrame('').at(-1)!,
        ];
    };

    const revDriver = new AgentDriverV2({
        llm: {
            model: 'gpt-5.4',
            apiKey: 'loopback-only',
            provider: {
                id: 'openai',
                baseURL: 'https://api.openai.com/v1',
                openaiResponsesTools: { search: 'hosted', additionalTools: ['select_note'] },
            },
            ...(budgetMode === 'unbudgeted' ? {} : { inputBudget: () => ({ contextWindow: 65_536, maxOutputTokens: 512 }) }),
        },
        sources: [{
            name: 'notes',
            onUpdate: () => () => {},
            async getContext() {
                const context: DrivenSourceContext = {
                    messages: history.slice(),
                    tools: {
                        [collisionName]: functionTool('The real collision test function.', 'flag', 'boolean'),
                        ...(pickType ? { select_note: functionTool('Choose a note.', 'pick', pickType) } : {}),
                    },
                    adopt: () => { adoptions.push(phase); },
                    fitModelBudget: async measure => {
                        const measurement = await measure(context);
                        trials.push({ phase, ...measurement });
                        return { measurement };
                    },
                    async executeTool(toolName, input, toolCallId) {
                        executed.push({ toolName, input, toolCallId });
                        return { toolName, toolCallId, outcomeStatus: 'succeeded', result: { ok: true } };
                    },
                };
                return context;
            },
        }],
        onAssistantMessage: save,
        onToolResult: (message, results) => { save(message); deliveries.push({ phase, results: results ?? [] }); },
        onRunError: error => { errors.push(String(error)); },
    });

    async function step(label: string, type: 'string' | 'integer' | null, wireFrames = completedFrame(label + ' done')) {
        phase = label;
        pickType = type;
        save({ role: 'user', content: label });
        const count = provider.requests.length;
        provider.replyNext({ label, path, frames: wireFrames });
        await revDriver.trigger();
        await watchUntil(() => revDriver.getState() === 'idle' && (provider.requests.length > count || errors.length || provider.failures.length));
        expect([...errors, ...provider.failures]).toEqual([]);
        expect(provider.requests).toHaveLength(count + 1);
        const request = provider.requests.at(-1)!;
        if (budgetMode !== 'unbudgeted') expect(trials.find(trial => trial.phase === label)?.inputBytes).toBe(request.inputBytes);
        expect(request.path).toBe(path);
        expect(adoptions).toHaveLength(count + 1);
        expect(JSON.stringify(request.body)).not.toContain(oldRegistration);
        expect(request.body.tools.find((tool: { name: string }) => tool.name === collisionName)?.parameters.properties)
            .toEqual({ flag: { type: 'boolean' } });
        return request.body.input as Array<{ type?: string; role?: string; tools?: Array<{ name: string; parameters: { properties: { pick: { type: string } } } }> }>;
    }

    const loads = (input: Awaited<ReturnType<typeof step>>) => input.filter(item => item.type === 'additional_tools');
    try {
        const first = await step('Original', 'string');
        const second = await step('Changed', 'integer', functionCallFrames(collisionName, { flag: true }, 'real_collision'));
        expect(loads(second)[0]).toEqual(loads(first)[0]);
        expect(loads(second).map(item => item.tools![0]!.parameters.properties.pick.type)).toEqual(['string', 'integer']);
        expect(loads(second).map(item => item.tools![0]!.name)).toEqual(['select_note', 'select_note']);
        const assistant = second.findIndex(item => item.role === 'assistant');
        expect(second.indexOf(loads(second)[0]!)).toBeLessThan(assistant);
        expect(assistant).toBeLessThan(second.indexOf(loads(second)[1]!));
        expect(loads(await step('Repeat', 'integer'))).toEqual(loads(second));
        expect(loads(await step('Closed', null, functionCallFrames('select_note', { pick: 'old' }, 'closed_logical')))).toEqual(loads(second));
        expect(loads(await step('Unknown', null, functionCallFrames(oldRegistration, { pick: 'old' }, 'guessed_registration')))).toEqual(loads(second));
        expect(executed).toEqual([{ toolName: collisionName, input: { flag: true }, toolCallId: 'real_collision' }]);
        expect(deliveries.slice(-2).map(({ results: [result] }) => [result?.toolCallId, result?.error?.code])).toEqual([
            ['closed_logical', 'E_TOOL_NOT_FOUND'],
            ['guessed_registration', 'E_TOOL_NOT_FOUND'],
        ]);
    } finally {
        revDriver.dispose();
        globalThis.fetch = origFetch;
        await provider.close();
    }
});

it('ends assistant-replied continuations with the current user Projection across Anthropic, Google, OpenAI Responses, and DeepSeek', async () => {
    const providers: Array<{ name: string; llm: LLMConfig; roles: (body: any) => string[]; reply: () => Response }> = [
        {
            name: 'anthropic-claude-4-6',
            llm: { model: 'claude-opus-4-6', apiKey: 'test-only', provider: { id: 'anthropic', baseURL: 'https://anthropic.invalid/v1' } },
            roles: (body) => body.messages.map((m: { role: string }) => m.role),
            reply: () => new Response(
                'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"claude-opus-4-6","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
                'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Noted."}}\n\n' +
                'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n' +
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                { headers: { 'content-type': 'text/event-stream' } },
            ),
        },
        {
            name: 'google',
            llm: googleConfig,
            roles: (body) => body.contents.map((m: { role: string }) => m.role),
            reply: () => googleReply(),
        },
        {
            name: 'openai-responses',
            llm: { model: 'gpt-5', apiKey: 'test-only', provider: { id: 'openai' } },
            roles: (body) => body.input.map((m: { role: string }) => m.role),
            reply: () => new Response(
                'data: {"type":"response.created","response":{"id":"r1","created_at":1,"model":"gpt-5"}}\n\n' +
                'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"m1","role":"assistant","status":"in_progress","content":[]}}\n\n' +
                'data: {"type":"response.output_text.delta","item_id":"m1","output_index":0,"content_index":0,"delta":"Noted."}\n\n' +
                'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"m1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Noted."}]}}\n\n' +
                'data: {"type":"response.completed","response":{"id":"r1","model":"gpt-5","status":"completed","usage":{"input_tokens":1,"output_tokens":2,"total_tokens":3}}}\n\n',
                { headers: { 'content-type': 'text/event-stream' } },
            ),
        },
        {
            name: 'deepseek',
            llm: { model: 'deepseek-chat', apiKey: 'test-only', provider: { id: 'deepseek', baseURL: 'https://deepseek.invalid/v1' } },
            roles: (body) => body.messages.map((m: { role: string }) => m.role),
            reply: () => chatReply(),
        },
    ];

    for (const target of providers) {
        const seenBodies: any[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            seenBodies.push(JSON.parse(String(init.body)));
            return target.reply();
        }));
        const history: MessageWithTimestamp[] = [
            { role: 'user', content: 'Run the background job.', timestamp: 1 },
            { role: 'assistant', content: 'Started; waiting for notification.', timestamp: 2 },
        ];
        const env = source('aotui', {
            tools: {},
            messages: [{ role: 'user', region: 'projection', timestamp: 3, content: '<aotui_projection>\n<aotui_attention app_id="terminal" source="host">\nThis App requests your attention now. Read its latest View.\n</aotui_attention>\n</aotui_projection>' }],
        });
        const session = source('session', { tools: {}, messages: history });
        const run = driver([env.value, session.value], target.llm);
        await run.run();
        expect(run.onRunError, target.name).not.toHaveBeenCalled();
        expect(seenBodies, target.name).toHaveLength(1);
        const expectedRoles = target.name === 'google' ? ['user', 'model', 'user'] : ['user', 'assistant', 'user'];
        expect(target.roles(seenBodies[0]), target.name).toEqual(expectedRoles);
        const lastMessage = target.name === 'google'
            ? seenBodies[0].contents.at(-1).parts[0].text
            : target.name === 'anthropic-claude-4-6'
                ? seenBodies[0].messages.at(-1).content[0].text
                : target.name === 'openai-responses'
                    ? seenBodies[0].input.at(-1).content[0].text
                    : seenBodies[0].messages.at(-1).content;
        expect(lastMessage, target.name).toContain('<aotui_attention app_id="terminal" source="host">');
        run.d.dispose();
    }
});

it('keeps normal stableOrder intact across a managementOnly recovery turn', async () => {
    let managementOnly = false;
    let projection = 'Normal page 1';
    const history: MessageWithTimestamp[] = [
        { role: 'user', content: 'First task', timestamp: 30 },
    ];
    const staticMessages: MessageWithTimestamp[] = [
        { role: 'user', region: 'static', content: 'Guide A', timestamp: 40 },
    ];
    const envSource: ContextDrivenSource = {
        name: 'aotui',
        onUpdate: () => () => {},
        getContext: async () => managementOnly
            ? {
                managementOnly: true,
                tools: { manage: { inputSchema: jsonSchema(schema) } },
                messages: [{ role: 'user', region: 'projection', timestamp: 100, content: 'Management directory' }],
            }
            : {
                tools: {},
                messages: [...staticMessages, { role: 'user', region: 'projection', timestamp: 50, content: projection }],
            },
    };
    const sessionSource: ContextDrivenSource = {
        name: 'session',
        onUpdate: () => () => {},
        getContext: async () => ({ tools: {}, messages: [...history] }),
    };
    const seen: string[][] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
        seen.push(body.messages.map(m => m.content));
        return chatReply();
    }));

    const f = driver([envSource, sessionSource]);
    // Turn 1: Static=[Guide A], Projection=[Normal page 1], Tail=[First task]
    await f.run();
    expect(seen[0]).toEqual(['Guide A', 'Normal page 1', 'First task']);

    // Turn 2: First task settles AFTER Guide A despite earlier timestamp 30 < 40 because Guide A was already frozen!
    history.push({ role: 'user', content: 'Second task', timestamp: 80 });
    projection = 'Normal page 2';
    await f.run();
    expect(seen[1]).toEqual(['Guide A', 'First task', 'Normal page 2', 'Second task']);

    // Turn 3: managementOnly recovery turn must NOT overwrite normal stableOrder
    managementOnly = true;
    await f.run();
    expect(seen[2]).toEqual(['Management directory', 'Second task']);

    // Turn 4: Return to normal with a new Static Guide B and Third task — Guide A MUST still precede First task!
    managementOnly = false;
    staticMessages.push({ role: 'user', region: 'static', content: 'Guide B', timestamp: 90 });
    history.push({ role: 'user', content: 'Third task', timestamp: 120 });
    projection = 'Normal page 3';
    await f.run();
    expect(seen[3]).toEqual(['Guide A', 'First task', 'Second task', 'Guide B', 'Normal page 3', 'Third task']);
    expect(f.onRunError).not.toHaveBeenCalled();
});

it('prepends optional tool diagnostics ahead of AOTUI projection in one user message and omits <aotui_projection> when standalone', async () => {
    const badSchema = { type: 'object' as const, properties: { optional: { type: 'string' as const } }, additionalProperties: false };
    const seen: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        seen.push(JSON.parse(String(init.body)));
        return chatReply();
    }));

    const mcp = source('mcp', {
        adopt: undefined,
        messages: [],
        tools: { bad_optional: { inputSchema: jsonSchema(badSchema) } },
    });
    const aotui = source('aotui', {
        tools: {},
        messages: [{ role: 'user', region: 'projection', timestamp: 50, content: '<aotui_projection>\n<desktop/>\n</aotui_projection>' }],
    });
    const session = source('session', {
        tools: {},
        messages: [{ role: 'user', content: 'Hello', timestamp: 60 }],
    });

    const combined = driver([mcp.value, aotui.value, session.value], strictChat);
    await combined.run();
    expect(combined.onRunError).not.toHaveBeenCalled();
    expect(seen[0].messages).toHaveLength(2);
    expect(seen[0].messages[0].role).toBe('user');
    expect(seen[0].messages[0].content).toMatch(/^Optional tools unavailable for this request\.[\s\S]+\n\n<aotui_projection>\n<desktop\/>\n<\/aotui_projection>$/);
    expect(seen[0].messages[1]).toEqual({ role: 'user', content: 'Hello' });

    const standalone = driver([mcp.value, session.value], strictChat);
    await standalone.run();
    expect(standalone.onRunError).not.toHaveBeenCalled();
    expect(seen[1].messages).toHaveLength(2);
    expect(seen[1].messages[0].content).toMatch(/^Optional tools unavailable for this request\./);
    expect(seen[1].messages[0].content).not.toContain('<aotui_projection>');
});

it('validates region and Projection shape before filtering and omits empty user projections', async () => {
    const cases: Array<{ label: string; message: MessageWithTimestamp }> = [
        { label: 'empty assistant projection', message: { role: 'assistant', region: 'projection', content: '', timestamp: 1 } },
        { label: 'unknown region on empty assistant', message: { role: 'assistant', region: 'unexpected' as never, content: '', timestamp: 1 } },
        { label: 'non-string projection parts', message: { role: 'user', region: 'projection', content: [{ type: 'text', text: 'parts' }], timestamp: 1 } },
    ];
    for (const item of cases) {
        const fetch = vi.fn(async () => chatReply());
        vi.stubGlobal('fetch', fetch);
        const bad = source('bad', { tools: {}, messages: [item.message] });
        const f = driver([bad.value]);
        await f.run();
        expect(f.onRunError, item.label).toHaveBeenCalledWith(expect.any(TypeError));
        expect(fetch, item.label).not.toHaveBeenCalled();
        expect(bad.adopt, item.label).not.toHaveBeenCalled();
        expect(bad.release, item.label).toHaveBeenCalledOnce();
    }

    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: string }> };
        expect(body.messages).toEqual([{ role: 'user', content: 'Only user task' }]);
        return chatReply();
    });
    vi.stubGlobal('fetch', fetch);
    const emptyProjection = source('empty', {
        tools: {},
        messages: [
            { role: 'user', region: 'projection', content: '', timestamp: 1 },
            { role: 'user', content: 'Only user task', timestamp: 2 },
        ],
    });
    const ok = driver([emptyProjection.value]);
    await ok.run();
    expect(ok.onRunError).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
});

it('preserves a 4-call multi-app, multi-message, out-of-order mixed-outcome batch in Active Tail and settles it atomically into Static on real wire encoding', async () => {
    const batchAssistant: MessageWithTimestamp = {
        role: 'assistant',
        timestamp: 10,
        content: [
            { type: 'tool-call', toolCallId: 'tc_ide_1', toolName: 'ide_edit', input: { file: 'a.ts' } },
            { type: 'tool-call', toolCallId: 'tc_ide_2', toolName: 'ide_diag', input: { file: 'a.ts' } },
            { type: 'tool-call', toolCallId: 'tc_term_3', toolName: 'term_exec', input: { cmd: 'pnpm test' } },
            { type: 'tool-call', toolCallId: 'tc_plan_4', toolName: 'plan_update', input: { task: '1' } },
        ] as any,
    };
    const outOfOrderResults: MessageWithTimestamp[] = [
        {
            role: 'tool',
            timestamp: 11,
            content: [
                { type: 'tool-result', toolCallId: 'tc_term_3', toolName: 'term_exec', output: { type: 'json', value: { exitCode: 0 } } },
                { type: 'tool-result', toolCallId: 'tc_ide_1', toolName: 'ide_edit', output: { type: 'json', value: { saved: true } } },
            ] as any,
        },
        {
            role: 'tool',
            timestamp: 12,
            content: [
                { type: 'tool-result', toolCallId: 'tc_plan_4', toolName: 'plan_update', output: { type: 'error-json', value: { code: 'INVOCATION_RESULT_UNKNOWN', retryable: false } } },
            ] as any,
        },
        {
            role: 'tool',
            timestamp: 13,
            content: [
                { type: 'tool-result', toolCallId: 'tc_ide_2', toolName: 'ide_diag', output: { type: 'error-json', value: { code: 'DIAGNOSTICS_FAILED' } } },
            ] as any,
        },
        // Trailing orphan tool message must be dropped without splitting or displacing the valid 4-call batch.
        {
            role: 'tool',
            timestamp: 14,
            content: [
                { type: 'tool-result', toolCallId: 'orphan_id', toolName: 'ghost', output: { type: 'json', value: { ignored: true } } },
            ] as any,
        },
    ];
    const history: MessageWithTimestamp[] = [
        { role: 'user', content: 'Update code, test, and mark plan.', timestamp: 1 },
        batchAssistant,
        ...outOfOrderResults,
    ];
    let projText = '<aotui_projection>\n<desktop>turn-1</desktop>\n</aotui_projection>';
    const envSource: ContextDrivenSource = {
        name: 'aotui',
        onUpdate: () => () => {},
        getContext: async () => ({
            tools: {},
            messages: [
                { role: 'user', region: 'static', content: 'Guide', timestamp: 2 },
                { role: 'user', region: 'projection', content: projText, timestamp: 20 },
            ],
        }),
    };
    const sessionSource: ContextDrivenSource = {
        name: 'session',
        onUpdate: () => () => {},
        getContext: async () => ({ tools: {}, messages: [...history] }),
    };

    const seen: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        seen.push(JSON.parse(String(init.body)));
        return chatReply();
    }));

    const f = driver([envSource, sessionSource]);
    // Turn 1: Projection MUST precede the entire 4-call batch; all 4 tool results present (orphan dropped)
    await f.run();
    expect(f.onRunError).not.toHaveBeenCalled();
    const msgs1 = seen[0].messages as Array<{ role: string; content?: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
    const projIdx1 = msgs1.findIndex(m => m.role === 'user' && m.content === projText);
    const asstIdx1 = msgs1.findIndex(m => m.role === 'assistant' && m.tool_calls?.length === 4);
    expect(projIdx1).toBeGreaterThan(0);
    expect(asstIdx1).toBe(projIdx1 + 1);
    const tailTools1 = msgs1.slice(asstIdx1 + 1);
    expect(tailTools1.map(m => m.tool_call_id)).toEqual(['tc_term_3', 'tc_ide_1', 'tc_plan_4', 'tc_ide_2']);
    expect(tailTools1[2]!.content).toContain('INVOCATION_RESULT_UNKNOWN');
    expect(tailTools1[3]!.content).toContain('DIAGNOSTICS_FAILED');

    // Turn 2: Next user turn -> entire 4-call batch settles atomically into Static BEFORE new Projection, preserving Static prefix
    history.push({ role: 'user', content: 'Proceed to next step.', timestamp: 30 });
    projText = '<aotui_projection>\n<desktop>turn-2</desktop>\n</aotui_projection>';
    await f.run();
    expect(f.onRunError).not.toHaveBeenCalled();
    const msgs2 = seen[1].messages as Array<{ role: string; content?: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
    const projIdx2 = msgs2.findIndex(m => m.role === 'user' && m.content === projText);
    const asstIdx2 = msgs2.findIndex(m => m.role === 'assistant' && m.tool_calls?.length === 4);
    expect(msgs2.slice(0, projIdx1)).toEqual(msgs1.slice(0, projIdx1));
    expect(asstIdx2).toBeLessThan(projIdx2);
    expect(msgs2.slice(asstIdx2 + 1, projIdx2).map(m => m.tool_call_id)).toEqual(['tc_term_3', 'tc_ide_1', 'tc_plan_4', 'tc_ide_2']);
    expect(msgs2[projIdx2 + 1]).toEqual({ role: 'user', content: 'Proceed to next step.' });
});

it('keeps a mid-dispatch queued user follow-up after Projection while settling the completed 4-call batch into Static across refreshes', async () => {
    let timestamp = 0;
    const histories: MessageWithTimestamp[] = [];
    const append = (message: Omit<MessageWithTimestamp, 'timestamp'>) => { histories.push({ ...message, timestamp: ++timestamp }); };
    append({ role: 'system', region: 'static', content: 'Help with the current task.' });
    append({ role: 'user', region: 'static', content: 'Existing guide.' });
    append({ role: 'user', content: 'Run the four operations.' });

    const callIds = ['edit', 'diagnostics', 'execute', 'update'];
    const callNames = ['ide_edit', 'ide_diagnostics', 'terminal_execute', 'planning_update'];
    const outcomes: Record<string, Partial<ToolResult>> = {
        edit: { outcomeStatus: 'succeeded', result: { revision: 2 } },
        diagnostics: { outcomeStatus: 'failed', error: { code: 'DIAGNOSTIC_ERROR', message: 'Diagnostics unavailable.' } },
        execute: { outcomeStatus: 'unknown', error: { code: 'EXECUTION_UNKNOWN', message: 'Completion is unknown.' } },
        update: { outcomeStatus: 'succeeded', result: { updated: true } },
    };
    const followUpText = 'User follow-up arrived while dispatch was running.';
    let projection = '<aotui_projection>Initial observation</aotui_projection>';

    const historySource: ContextDrivenSource = { name: 'history', onUpdate: () => () => {}, getContext: async () => ({ messages: histories.slice(), tools: {} }) };
    const obsSource: ContextDrivenSource = {
        name: 'observation', onUpdate: () => () => {},
        getContext: async () => ({ messages: [{ role: 'user', region: 'projection', timestamp: 0, content: projection }], tools: {} }),
    };
    const appSource: ContextDrivenSource = {
        name: 'apps', onUpdate: () => () => {},
        getContext: async () => ({
            messages: [],
            tools: Object.fromEntries(callNames.map(name => [name, { inputSchema: jsonSchema({ type: 'object', properties: {}, required: [], additionalProperties: false }) }])),
            async executeTool(toolName, _input, toolCallId) {
                if (toolCallId === 'execute') append({ role: 'user', content: followUpText });
                return { toolName, toolCallId, ...outcomes[toolCallId] };
            },
        }),
    };

    const requests: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)));
        if (requests.length === 1) {
            return frames([{ id: 'fixture', model: chat.model, created: 1, choices: [{ index: 0,
                delta: { tool_calls: callIds.map((id, index) => ({ index, type: 'function', id, function: { name: callNames[index], arguments: '{}' } })) },
                finish_reason: 'tool_calls' }] }]);
        }
        return chatReply();
    }));

    const onRunError = vi.fn();
    const d = new AgentDriverV2({
        sources: [historySource, obsSource, appSource],
        llm: chat,
        onAssistantMessage: (message) => {
            if (Array.isArray(message.content) && message.content.some(part => part.type === 'tool-call')) append(message);
        },
        onToolResult: (message) => append(message),
        onRunError,
    });
    drivers.push(d);

    // Turn 1: model emits 4 tool calls; user follow-up arrives mid-dispatch (before onToolResult persists!)
    await d.trigger();
    await d['runInFlight'];
    expect(onRunError).not.toHaveBeenCalled();

    // Turn 2: old 4-call batch must be settled intact in Static, followed by Projection v2, ending on the queued user follow-up
    projection = '<aotui_projection>Current views, version two</aotui_projection>';
    await d.trigger();
    await d['runInFlight'];
    expect(onRunError).not.toHaveBeenCalled();
    const msgs2 = requests[1].messages as Array<{ role: string; content?: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
    const projIdx2 = msgs2.findIndex(m => m.content === projection);
    const asstIdx2 = msgs2.findIndex(m => m.role === 'assistant' && m.tool_calls?.length === 4);
    expect(asstIdx2).toBe(3);
    expect(msgs2.slice(asstIdx2 + 1, projIdx2).map(m => m.tool_call_id)).toEqual(callIds);
    expect(projIdx2).toBe(8);
    expect(msgs2.at(-1)).toEqual({ role: 'user', content: followUpText });

    // Turn 3: Projection refreshes to version three — Static prefix & 4-call batch remain intact and follow-up stays at tail
    projection = '<aotui_projection>Current views, version three</aotui_projection>';
    await d.trigger();
    await d['runInFlight'];
    expect(onRunError).not.toHaveBeenCalled();
    const msgs3 = requests[2].messages as Array<{ role: string; content?: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
    expect(msgs3.slice(0, projIdx2)).toEqual(msgs2.slice(0, projIdx2));
    expect(msgs3[projIdx2]).toEqual({ role: 'user', content: projection });
    expect(msgs3.at(-1)).toEqual({ role: 'user', content: followUpText });
});

it('pairs static and cross-region static/session tool history by owning assistant and drops static orphan tool results', async () => {
    const archiveCall: MessageWithTimestamp = {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'archive-call', toolName: 'archived_read', input: { file: 'notes.txt' } }] as any,
        timestamp: 4,
        region: 'static',
    };
    const archiveResult: MessageWithTimestamp = {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'archive-call', toolName: 'archived_read', output: { type: 'text', value: 'Archived content' } }] as any,
        timestamp: 6,
    };
    const orphanStatic: MessageWithTimestamp = {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'orphan', toolName: 'archived_read', output: { type: 'text', value: 'Discard' } }] as any,
        timestamp: 7,
        region: 'static',
    };

    const cases: Array<{ label: string; results: MessageWithTimestamp[] }> = [
        { label: 'staticGroup', results: [{ ...archiveResult, region: 'static' }] },
        { label: 'staticCallSessionResult', results: [archiveResult] },
        { label: 'orphanStaticAfterCompleteGroup', results: [{ ...archiveResult, region: 'static' }, orphanStatic] },
    ];

    for (const item of cases) {
        const seen: any[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            seen.push(JSON.parse(String(init.body)));
            return chatReply();
        }));
        const persisted = source('persisted', {
            tools: {},
            messages: [
                { role: 'user', content: 'Earlier conversation', timestamp: 1, region: 'static' },
                archiveCall,
                { role: 'user', content: 'Remember this static guide', timestamp: 5, region: 'static' },
                ...item.results,
                { role: 'user', content: 'Current request', timestamp: 8 },
                { role: 'user', content: 'New environment', timestamp: 9, region: 'projection' },
            ],
        });
        const f = driver([persisted.value]);
        await f.run();
        expect(f.onRunError, item.label).not.toHaveBeenCalled();
        expect(seen, item.label).toHaveLength(1);
        const wire = seen[0].messages.map((m: any) => m.tool_calls
            ? [m.role, m.tool_calls.map((c: any) => c.id)]
            : m.tool_call_id ? [m.role, m.tool_call_id, m.content] : [m.role, m.content]);
        expect(wire, item.label).toEqual([
            ['user', 'Earlier conversation'],
            ['assistant', ['archive-call']],
            ['tool', 'archive-call', 'Archived content'],
            ['user', 'Remember this static guide'],
            ['user', 'New environment'],
            ['user', 'Current request'],
        ]);
        f.d.dispose();
    }
});

it('retains a complete same-ms or trailing-orphan tool batch during managementOnly recovery', async () => {
    const task: MessageWithTimestamp = { role: 'user', content: 'Restore the view and report the result.', timestamp: 1 };
    const call: MessageWithTimestamp = {
        role: 'assistant',
        timestamp: 10,
        content: [
            { type: 'tool-call', toolCallId: 'budget', toolName: 'manage_window', input: {} },
            { type: 'tool-call', toolCallId: 'state', toolName: 'read_state', input: {} },
        ] as any,
    };
    const resultMsg = (id: string, timestamp: number): MessageWithTimestamp => ({
        role: 'tool',
        timestamp,
        content: [{
            type: 'tool-result',
            toolCallId: id,
            toolName: id === 'budget' ? 'manage_window' : 'read_state',
            output: { type: 'text', value: 'Actual result for ' + id },
        }] as any,
    });

    for (const [label, timestamp, orphan] of [
        ['sameMs', 10, false],
        ['trailingOrphan', 11, true],
    ] as const) {
        const seen: any[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            seen.push(JSON.parse(String(init.body)));
            return chatReply();
        }));
        const historySrc = source('history', {
            tools: {},
            messages: [
                task,
                call,
                resultMsg('state', timestamp),
                resultMsg('budget', timestamp),
                ...(orphan ? [resultMsg('orphan', timestamp + 1)] : []),
            ],
        });
        const mgmtSrc = source('window', {
            managementOnly: true,
            tools: {},
            messages: [{ role: 'user', region: 'projection', content: '<aotui_projection>Desktop</aotui_projection>', timestamp: 0 }],
        });
        const f = driver([historySrc.value, mgmtSrc.value]);
        await f.run();
        expect(f.onRunError, label).not.toHaveBeenCalled();
        const wire = seen[0].messages.map((m: any) => m.tool_calls
            ? [m.role, m.tool_calls.map((t: any) => t.id)]
            : m.tool_call_id ? [m.role, m.tool_call_id, m.content] : [m.role, m.content]);
        expect(wire, label).toEqual([
            ['user', 'Restore the view and report the result.'],
            ['user', '<aotui_projection>Desktop</aotui_projection>'],
            ['assistant', ['budget', 'state']],
            ['tool', 'state', 'Actual result for state'],
            ['tool', 'budget', 'Actual result for budget'],
        ]);
        f.d.dispose();
    }
});
