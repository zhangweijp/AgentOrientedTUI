// Test-only measurement of the actual outgoing Frame/first declaration packet.
import {writeFileSync} from 'node:fs';
function measure(value){
 let nodes=0,depth=0;
 function walk(v,d){nodes++;depth=Math.max(depth,d);if(v!==null&&typeof v==='object')for(const item of Object.values(v))walk(item,d+1);}
 walk(value,0);
 return {bytes:Buffer.byteLength(JSON.stringify(value)),nodes,depth};
}
export function measureOpening(factory){
 return {...factory,connect(send){
    let file;
    const receive=factory.connect(packet=>{
        if(file&&packet.status==='done'&&packet.frame&&packet.viewTypes)
            writeFileSync(file,JSON.stringify({frame:measure(packet.frame),viewTypes:measure(packet.viewTypes),packet:measure(packet)}));
        return send(packet);
    });
    return request=>{
        if(request.type==='initialize')file=request.config.metricsFile;
        return receive(request);
    };
 }};
}
