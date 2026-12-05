import {createApp,defineViewType} from '@aotui/sdk';
import {measureOpening} from './frame-profile-metrics.mjs';
const mib = 1024 * 1024;
const routeType = 'T'.repeat(512);
export default measureOpening(createApp({app_name:'frame_profile',initialize(app) {
    let definitionRejected=false, repairs=0;
    const Control = defineViewType({name:'Control',id:'control',multiplicity:'single',tools:{
        change:{description:'Publish a complete test frame',inputSchema:{type:'object',properties:{mode:{type:'string'}},required:['mode']},
            execute({input}) {
                const mode=input.mode;
                if(mode==='repair')repairs++;
                const result=app.publish(()=>frame(mode));
                return {success:true,data:{publishOk:result.ok,definitionRejected,
                    ...(result.ok?{repairId:mode==='repair'?result.viewId(Page,'repair-'+repairs):null}:{issue:result.issue})}};
            }},
    }});
    const Page=defineViewType()({name:'Page',multiplicity:'multiple',idPrefix:'p',onClose:{execute(){return {success:true}}}});
    const Guide=defineViewType({name:'Guide',id:'guide',staticText:'s'.repeat(2*mib-32*1024)});
    const Routes=defineViewType({name:routeType,idPrefix:'r',multiplicity:'multiple',
        tools:Object.fromEntries(Array.from({length:100},(_,i)=>['t'+i,{description:'Read',execute(){return {success:true}}}]))});
    if(app.launchConfig.mode==='transaction-recovery') {
        const tooLarge=defineViewType({name:'Oversize',staticText:'s'.repeat(4*mib)});
        try {app.defineViewTypes([tooLarge,Control]);}
        catch(error){if(error.code!=='SNAPSHOT_CAPACITY'||!error.message.includes('2097152'))throw error;definitionRejected=true;}
        if(!definitionRejected)throw Error('CE-2b declaration unexpectedly installed');
    }
    app.defineViewTypes([Control,Page,Guide,Routes]);
    function page(body='',context={},key='stable'){return Page.frame({key,body,context});}
    function route(count){return Array.from({length:count},(_,i)=>Routes.frame({key:String(i),body:'b'}));}
    function frame(mode){
        const root=Control.frame({body:'control'});
        switch(mode){
            case 'cjk':return [root,page('汉'.repeat(3_490_000))];
            case 'static':return [root,Guide.frame(),page('汉'.repeat(2_750_000))];
            case 'dense':return [root,page('',{dense:Array.from({length:199_500},()=>[])})];
            case 'routes':return [root,...route(175)];
            case 'CE-1a':return [root,page('ready'),page('x'.repeat(26_000_000),{},'bad')];
            case 'CE-1b':return [root,page('ready'),page('汉'.repeat(5_600_000),{},'bad')];
            case 'CE-2':return [root,page('ready'),page('汉'.repeat(8_500_000),{},'bad')];
            case 'CE-3':return [root,page('ready'),page('',{dense:Array.from({length:1_050_000},()=>[])},'bad')];
            case 'CE-7':return [root,page('ready'),...route(800)];
            case 'repair':return [root,page('ready'),page('repaired',{},'repair-'+repairs)];
            default:return [root,page('ready')];
        }
    }
    const first=app.publish(()=>frame(app.launchConfig.mode));
    if(!first.ok)throw Error(first.issue.message);
}}));
