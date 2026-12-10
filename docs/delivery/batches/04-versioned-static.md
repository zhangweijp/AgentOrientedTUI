# IM04 · P01 Versioned Static View 与动态 Projection 分区

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G3 的 P01 一侧。前置 IM02 通用接口稳定；真实 D 确认依 IM03。权威 P01 R2、H03/H04、JC02、P01 两项复审 Conditions。未开始。

## 1. 跨包分解

| ID | 真实代码入口与任务 | 可检查交付 |
| --- | --- | --- |
| IM04-01 Core 纯类型/转换 | core/src/snapshot/types.ts、app-wire-profile.ts、validate-snapshot.ts、snapshot-support.ts、store.ts、projection/coordinator.ts、producer.ts；新增平台中立 sidecar 数据/完整集合校验。 | snapshotRevision R、logical key、v/content、唯一/排序/安全整数、合法回退/相等/删除重加、完整规范 equality、实际 retained bytes；既有 legacy staticText sealed 不改。 |
| IM04-02 SDK 作者接口 | sdk/src/app-factory/{createApp.ts,frames.ts,connect-app.ts}；按正式公共 API 评审扩展数组 publish 兼容 overload。 | 首次显式完整 sidecar；作者省略继承最近成功 prepared，显式空集合清除；失败不污染锁存；只 Static 变更可产生实质 snapshot。 |
| IM04-03 Runtime wire/Receiver | runtime/src/transport/external-app-protocol.ts、transport/snapshot/receiver.ts、engine/app/worker-host.ts；hello capabilities/requires 协商，字段在 frame 内，与现有 sourceEpoch/views/refs 同级。 | strict v9 白名单不能偷偷扩字段；旧双方兼容、required capability 不支持明确拒绝，启用后 full frame/StoredSnapshot 自包含。unchanged 仅复用同已知健康完整 epoch；接收原子、stale/故障不污染。 |
| IM04-04 只读 preview 与 cancel | Runtime RunningApp.preview 对应公开入口、snapshot sampling/desktop-presentation、Adapter；补最小 CancellationSignal/WaitOptions（兼容默认）。 | collapsed 下实际重采样合法 staticText/vstatic，不展开动态、不授 Tool/Ref，绑定原实例/registration/sample；取消不等于释放 observe 槽位，累计清理真实证据。 |
| IM04-05 Adapter Static 双结构 | agent-driver-adapter/src/semantic-aotui-driven-source.ts、window-budget.ts；activeStaticBySource 与 emittedStaticLog 分离。 | 可信安装来源元组、完整 R/v 校验跨同 incarnation 重开；关闭仍授权 last-known 非当前覆盖；已知旧版本/移除 invalidation、稳定顺序、失败重发、撤权移除全部旧块；reset 不清除验证证据。 |
| IM04-06 动态分区 | Adapter + Driver 原 context 组装/确认 Hook；每次正常输入仍是完整当前动态集合，按 P01 §7 unchanged/updated 分区。 | 以对应实际 normal 请求最终 wire + H04 D 可靠接受确认 projection 基线，按原 requestCorrelation/attempt/实际块；Q2 不追认 Q1，迟到确认不覆盖新 Session/后续基线。不是 delta API，不减少当前 Ref/Tool 权限。 |
| IM04-07 安全预算重建 | Driver managed recovery disposition / Context release 与 Adapter Static 重建；同 Run permit。 | 先保留未消费必要结果、合法裁旧 payload/fit；Static 累积可恢复时先完整清理旧 Context/preview，再同 Session 重建当前合法 prefix；无摘要 LLM、无 J、无假 compaction boolean；真实仍超限明确阻塞。 |

## 2. 关键约束与失败处理
- 可信来源由 Host 安装绑定提供 (agentId,appDefinitionId,installationId,incarnationId,namespace,key)，不由 App 自报；同文不同源不合并。P01 App 版本持久化属 A01/A04，通用层不存业务正文库。
- 同一来源 R 下降/同版异文/已知不存在 key 以旧 v 重入均故障；同版 canonical equality 可幂等；跳 R 合法不要求补传；删除用完整集合缺失，无无限墓碑。成功候选才推进验证基线，失败不得用旧缓存冒充 current；同代际重开不能静默降级丢 sidecar。冷进程丢所有证据只在受信 App 可靠恢复假设下接受，不声称防御业务库恶意回滚。
- 32 KiB canonical sidecar / 128 keys、256 KiB emitted log 候选实测；超限整体拒绝/有界重建，绝不静默裁 key；UTF-8/XML 与模型实际字节独立测。动态窗口仍遵守现有 Frame/Snapshot 限制。
- Static ordinary publish/view_updated 不触发 LLM；现有 Pending 条件变化由 H02 负责。collapsed preview 或 last-known 不能成为业务覆盖；静态真实有效业务供给允许按 H03 交接，空 wrapper 不算。失权/净化 gate 优先于 prefix 稳定性。

## 3. 验收与退出
真实 Core Producer/Receiver 独立校验及 sdk wire-profile/createApp/key-retention；合并 D2/S2 后 D3 作者省略但 Receiver 首见 D3，必须包含 S2；显式空 S2 同理，失败候选不污染。验证新旧 SDK/Runtime capability 组合、未授权/旧 instance/epoch、collapse/reset/Compaction/动态 ViewHint、ordinary view_updated 不唤醒，真实 Provider wire 和 D 后 baseline 确认。执行 P01-01–21 全部、两项 Conditions、S11–17/K02，D01 E2E-P01-01。G3 P01 侧通过才允许正式 MyRole/Resident；早期动态 App 探针独立，不能宣称 P01 通过。源码/协议具体签名先接口 review，不能因实现便利扩 Host 概念或变更冻结 P01 不变量。
