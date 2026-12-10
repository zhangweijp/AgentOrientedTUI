# IM02 · 基础包必要通用扩展：Managed Driver / 真实执行与清理

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G1 通用接口一侧。前置 IM00；与 IM01 分支可并行，接口 X02/X03/X04/X06 先审。H01 §7/9、H02 §6–7、H03、H04 §6、H05、JC01–06 权威。未开始。

## 代码切片与分工

| 工作子包 | 已核对路径（实现目标，不承诺签名） |
| --- | --- |
| IM02-A Driver | agent-driver/src/core/agent-driver.ts、llm-client.ts、context-regions.ts、provider-request-tools.ts、provider-tool-schema.ts、tool-result-budget.ts；agent-driver/tests/core/* |
| IM02-B Core/Runtime/SDK | core/src/invocation/app-interaction.ts、tool/snapshot-value-arguments.ts、tool/view-owned-tools.ts、runtime/src/adapters/standard-invocation.ts、engine/app/worker-host.ts、engine/app/manager.ts、transport/external-app-protocol.ts、spi/runtime/close.interface.ts、sdk/src/app-factory/connect-app.ts |
| IM02-C Adapter | agent-driver-adapter/src/semantic-aotui-driven-source.ts、window-budget.ts、runtime/src/adapters/desktop-presentation.ts、实际 Context/Console ownership；与 A/B 同步公开关联与清理接口 |

A、B 可并行但需明确 E/F 归属及 generic hook 错误；C 在公开 shape 稳定后接入，不重写 Adapter。禁止用私有 map、raw Host DB 或通过固定睡眠实现静默；基础包无 Host/业务/SQLite 反向依赖。

## IM02-A1 · Managed RunAdmission
在现有 Driver pending/非重入 drain loop 内增加可选 managed mode，不重建 ReAct。autoStart=false 订阅但不推理，保留 legacy 默认行为。真实 one-run permit、waitAdmission/armed debounce/maxWait/pending/explicit/stopped 状态可观察；等待许可/prepare 不消费 pending，pause 取消等待保留需求，grant-cancel/epoch 竞态幂等归还；最后 check 与实际 Run 进入之间无 await。通知/需求丢失 final recheck，正常 HotIdle 归还 permit，阻塞时 park 不自转。测试 state-machine、request-lifecycle、agent-driver，T01–04/K01/K05。

## IM02-A2 · 真正 transport / accepted response
在 LLMClient 实际每次 transport send gate，保存 logical requestCorrelation、actual attempt 及 opaque final-input evidence；测量/编码不算发送，重试逐次 gate，overflow 重新关联。响应分类覆盖正常 Final/合法完整 Tool/空/length/filter/截断/重复 ID，可靠可 await D 后才执行 Client Tool；旧 onAssistantMessage/onModelFinish 不是提交门。成功输入签名只在合法 D 后推进，未接受可受控定向 retry 不盲重放副作用。保持 Provider 编码/历史配对，给 Host 当前合法 sources/version 证明，零 coverage 不表示允许失权请求发送。测试 final-request、model-finish、provider-routing、context-adoption；T04/T06/S03/S06–10/R06–07。

## IM02-A3 · 逐调用真实结果、完整 Run 清理
实际派发需 E，F-execution 单项真实结果先提交才继续下一 Tool；复用统一可信结果归一化/预算 helper（createToolMessage/toolOutput + trustedOutcome + applyToolResultBudget），保留原回执/必要定位与 32 KiB 模型预算区分，F-delivery/G 完整组。反馈 sampling 只临时合并正确关联，不写半组/删旧同文历史；跨请求 toolCallId 不当唯一键。awaitable H 在本地 feedback、实际在途工作/结果交付、releaseContexts 全部真实结算后才回 permit；收集累计清理 issue，不能用最后成功覆盖早先失败。closeAndDrain 先 seal/解绑/取消等待与新派发，waitForQuiescence 仅报告可证静默，timeout/unknown 不等于结束；失败 toolTurn 按匹配原对象 finally 结算并清引用。测试 tool-execution-owner、tool-result-budget、request-lifecycle、T12/K01/K06/R08–11。

## IM02-A4 · managed Context budget / compaction 扩展
保留现有 ContextDrivenSource/Region 与 onCompactHistory 行为。opaque 关联/恢复 disposition、旧历史与 activeTail/未消费必要结果保护；JC02 先只裁已消费合法 payload，再窗口 fit、有限安全恢复，管理-only 不伪 normal。两个 compaction 调用点必须共享同 permit、真实 send gate、释放旧 Context，独立压缩实际 tools/自动注入为零；只有可靠 J 后可换有效历史。P01 的 Static-only rebuild 独立接口留 IM04 使用，不伪 compaction boolean/J。测试 context-regions/semantic-context、S11–14/K02，真实 wire 在 IM03/04。

## IM02-B1 · Native/Core/Worker 的可信真实 E/F 边界
现有 Core adopted Turn、Ref consumer 与 receiver/schema/effective arguments 校验继续拥有权限；在真正 validated/actual dispatch 和 Native local 系统操作处提供可失败通用 hook，Host 通过公开边界记录 E/F，不在 Core 导入 SQLite。保存原 route/receiver/mount/context/有效参数与真实预拒绝材料，H06 使用 X06 的受限证据输入（摘要由 Host，不在基础包存密钥）；参数校验前后真实区分，摘要不可用不阻止原合法调用，真实可靠 arm/F 失败必须 fail closed。已知预拒绝且未 send 返回结构化拒绝，不 throw 成 unknown；send 抛错可能已发送，保留真实事实。混合 Native local inspect/window/open/close 与 Worker 调用全部逐项结算，迟到回执绑定原操作。测试 core ref/value/turn、runtime standard-invocation、worker-host.a5-unknown/tool-invocation、R08–10。

## IM02-B2 · 生命周期实际 phase gate、关闭证据
Backend start、hello 后真实 initialize write、open/作者 stop/close 各自可靠 arm，跨 await 复核原 Turn/instance/registration/epoch/auth；最后检查到真实入口无可重入 await。动态 system-open_app 不能绕开 Host capacity/Workspace，等待后失权零 initialize；已真实启动不能被事后拒绝掩盖。CloseHandle completion/冻结 inspect 不证明释放，公开新 close/释放证据核查；terminate-only 路径不得触发未 arm 作者 stop/close。公开 Hook/取消语义、actual resource proof 保持平台通用。测试 worker-host.init-lifecycle/resources/projection-refresh、外部 v9 transport；H04 §2.1 专项、K04/T10–13/R08/09/13/14/20。

## IM02-C1 · 真实采样、授权与覆盖
Adapter 现有 SemanticAOTUIDrivenSource/Runtime Presentation 拿当前真实 sample 与 selection；Host source 的可信 Note/历史/continuation 关联经 opaque sidecar 穿透组装/最终 Provider 编码，不让模型自称或同文匹配；current Turn/实际供给、全部 source（含静态/Host history/managementOnly）的 live auth，preview/observe bounded cancel 与累计 cleanup。managementOnly/独立 compaction 零业务 coverage；空帧/仅 wrapper/omitted/hint 按 H03 R3 判据；普通 view_updated 不直接唤醒。现有 Adapter update/feedback/Context release 不能绕过 Driver 许可。测试 semantic-aotui-driven-source、b2-turn-invocation、desktop-presentation、window-budget；S05–09/S15–18。

## IM02-C2 · 兼容、安全出口
所有新增能力公开类型/exports 与 consumer tests；旧模式保持既有默认（不要求 Host 管理证据）。新 managed profile 对未接入真实 hook 路径 fail closed；PTC/Provider 内置执行默认禁用。管理 callback proof JC03 未证明前关闭 Agent 自主管理，不为其擅扩 strict v9 字段；若未来做先 formal capability 协商、实际生命周期/乱序验证，FIFO 不是证明。可信 Human 管理入口独立。P01 正式协商/preview sidecar 属 IM04。

## 退出门 G1
每个通用 hook 有实际触发位置、成功/失败/取消/unknown 与关联类型、真实 native/worker/local 单测和集成 fixture；旧 consumer test/build、pnpm check/contracts、Adapter integration 通过。跨包公开入口与 actual dispatch、full local settlement 可用，IM03 才能接入可靠事务。未证明真实 Provider wire/Host 存储集成不能标为 Host 运行通过。禁止跳过失败的跨层门做 Office。
