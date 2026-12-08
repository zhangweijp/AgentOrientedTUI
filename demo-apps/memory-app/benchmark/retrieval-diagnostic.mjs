import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { MemoryRepository } from '../dist/storage/repository.js';
import { searchOptions } from '../dist/model.js';

// Separate fixed labeled retrieval diagnostic; NOT an autonomous-memory score.
const cases=[
  ['架构独立性','应用应保持宿主解耦；业务留在 App，共享能力单独评审。','App 宿主解耦 职责边界','宿主解耦'],
  ['连接池归还','异常分支漏归还连接，修复 finally 后恢复。','连接池 连接泄漏 finally','连接泄漏'],
  ['时间里程碑','Juniper-48 于三月十二日完成预发布。','Juniper-48 预发布 milestone','Juniper-48'],
  ['恢复权限','离线归档恢复前校验清单与访问范围。','灾备 恢复权限 离线归档','灾备'],
  ['发布更新','Oriole-93 现行审批为 ORI-8NV，旧值失效。','Oriole-93 发布审批','ORI-8NV'],
  ['流程组合','Nimbus-76 正式导出经过审核，目标 VAULT-8YK。','Nimbus-76 正式导出 审核','VAULT-8YK'],
  ['安全评审偏好','Cedar-32 安全评审先列证据再给结论。','Cedar-32 安全评审 用户偏好','安全评审'],
  ['已证实代理队列','Delta-19 的已证实根因是代理队列饱和。','Delta-19 代理队列 超时','代理队列'],
  ['技术别名','服务用 PostgreSQL，团队内部简称 PG。','PostgreSQL PG 数据库','ＰＧ'],
  ['代码标识','工具支持 C++ 的编译检查。','C++ 编译检查','C++']
];
const dir=await mkdtemp(join(tmpdir(),'amb-retrieval-'));
let repo;
try{
  let clock=Date.UTC(2026,11,7);
  repo=new MemoryRepository({spaceId:'amb-fixed-retrieval',dbPath:join(dir,'memory.sqlite')},()=>clock++);
  const gold=repo.transaction(()=>cases.map(([label,content,keywords,query])=>{
    const ids=[repo.insert({content,keywords:keywords.split(' ')}).id];
    // A second known relevant atom, rather than automatically labeling every lexical match.
    ids.push(repo.insert({content:'独立知识条目：'+label+'。适用于该事实已验证的情境。',keywords:[query.normalize('NFKC'),label]}).id);
    return {label,query,ids};
  }));
  repo.transaction(()=>{
    for(let i=0;i<80;i++){
      const [label,,,query]=cases[i%cases.length];
      const distractor=i%4===0?'非目标项目的历史草稿，未经验证，不属于已知目标事实。':'与目标无关的虚构测试文档编号 '+i;
      // Partial overlap deliberately introduces noise; these are curated irrelevant documents.
      repo.insert({content:distractor,keywords:i%4===0?[query,'非目标草稿']:['杂项','fixture-'+i,label+' 附录']});
    }
  });
  const results=gold.map(g=>{
    const candidates=repo.searchCandidates(searchOptions({query:g.query})).ids;
    const recall=k=>candidates.slice(0,k).filter(id=>g.ids.includes(id)).length/g.ids.length;
    const first=candidates.findIndex(id=>g.ids.includes(id));
    return {label:g.label,query:g.query,gold:g.ids,top10:candidates.slice(0,10),recall5:recall(5),recall10:recall(10),reciprocalRank:first<0?0:1/(first+1)};
  });
  assert.equal(results.length,10);
  const mean=key=>results.reduce((n,x)=>n+x[key],0)/results.length;
  console.log(JSON.stringify({kind:'FIXED_SYNTHETIC_RETRIEVAL_DIAGNOSTIC_NOT_AGENT_SCORE',corpusSize:100,queries:10,recallAt5:mean('recall5'),recallAt10:mean('recall10'),mrr:mean('reciprocalRank'),results},null,2));
}finally{repo?.close();await rm(dir,{recursive:true,force:true});}
