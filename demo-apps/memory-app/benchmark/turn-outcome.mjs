// Benchmark policy, not Driver policy. Already-executed tool receipts are preserved.
export const completionPolicy='finish-reason-and-nonempty-text-v1';
export function classifyTurn(finish,assistant){
  if(!finish)return {status:'ERROR',error:'Model finish event missing'};
  if(finish.finishReason==='length')return {status:'OUTPUT_LIMIT'};
  if(!['stop','tool-calls'].includes(finish.finishReason))return {status:'INCOMPLETE_RESPONSE'};
  const content=assistant?.content;
  if(Array.isArray(content)&&content.some(p=>p.type==='tool-call'))return {status:'CONTINUE'};
  if(finish.finishReason==='tool-calls')return {status:'INCOMPLETE_RESPONSE'};
  const answer=typeof content==='string'?content:(content??[]).filter(p=>p.type==='text').map(p=>p.text).join('');
  return answer.trim()?{status:'COMPLETED',answer}:{status:'EMPTY_RESPONSE'};
}
