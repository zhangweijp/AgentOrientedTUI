// Independent producer: no SDK/Core implementation dependency.
import assert from 'node:assert/strict';
import {measureOpening} from './frame-profile-metrics.mjs';
const mib=1024*1024, routeType='T'.repeat(512);
const names=Array.from({length:100},(_,i)=>'t'+i);
const schema={type:'object',properties:{},additionalProperties:false};
const guideText='s'.repeat(2*mib-32*1024);
function declarations(mode){
 return [
    {name:'Guide',id:'guide',staticText:mode==='bad-declarations'?'s'.repeat(4*mib):guideText},
    {name:'Page',multiplicity:'multiple',contextual:true,hasClose:false,tools:[]},
    {name:routeType,multiplicity:'multiple',contextual:false,hasClose:false,
      tools:names.map(name=>({name,description:'Read',inputSchema:schema}))},
 ];
}
function frame(mode){
 const page=(body='',context={},mount=1)=>({id:'p_'+mount,type:'Page',viewInstanceId:'m:'+mount,name:'Page',body,tools:[],canClose:false,context});
 const routes=n=>Array.from({length:n},(_,i)=>({id:'r_'+(i+1),type:routeType,viewInstanceId:'m:'+(i+1),name:'Route',body:'b',tools:names,canClose:false}));
 let views;
 switch(mode){
    case 'cjk':views=[page('汉'.repeat(3_490_000))];break;
    case 'static':views=[{id:'guide',type:'Guide',viewInstanceId:'m:1'},page('汉'.repeat(2_750_000),{},2)];break;
    case 'dense':views=[page('',{dense:Array.from({length:199_500},()=>[])})];break;
    case 'routes':views=routes(175);break;
    case 'bad-frame':views=[page('x'.repeat(10*mib))];break;
    case 'bad-dense':views=[page('',{dense:Array.from({length:200_001},()=>[])})];break;
    case 'bad-routes':views=routes(800);break;
    case 'bad-raw-line':views=[page('汉'.repeat(5_600_000))];break;
    default:views=[page('ready')];
 }
 return {sourceEpoch:1,views,refs:[]};
}
export default measureOpening({app_name:'frame_profile',connect(send){
 let identity,mode;
 return request=>{
    if(request.type==='hello'){assert.equal(request.major,8);send({type:'hello',protocol:'aotui-app',major:8,capabilities:[],requires:[]});return;}
    if(request.type==='initialize'){identity={appId:request.appId,instanceId:request.instanceId};mode=request.config.mode;}
    const reply={type:'reply',id:request.id,...identity};
    if(request.type==='initialize')send({...reply,status:'ready'});
    else if(request.type==='open')send({...reply,status:'done',frame:frame(mode),viewTypes:declarations(mode)});
    else if(request.type==='observe')send({...reply,status:'done',frame:frame(mode)});
    else if(request.type==='stop')send({...reply,status:'done'});
    else if(request.type==='close')send({...reply,status:'done',cleanup:{status:'completed'}});
    else throw Error('Unexpected independent producer request');
 };
}});
