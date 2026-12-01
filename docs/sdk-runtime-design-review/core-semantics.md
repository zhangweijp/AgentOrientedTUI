# Core 交互语义

按评审优先级排列。本文记录已确认的目标设计与保持现状的决定，并非新 API 或已完成验收的声明。

<a id="topic-03"></a>

## #03 · P1 · 单 App 串行与并发模型

**状态：已确认，保持现有 Core 合同；无 Core Breaking Change；本轮合同验收尚未执行。**
**决定：方案 B，同 App 实例串行，Host 负责批次调度，跨 App 可独立执行；附两项作者/集成约束。**
**基线：`main@5a15b383c`。**

### 问题与根因

原 Review 担心 LLM 一次返回多个 Tool Call 会与 Runtime 单 App 单在途冲突，造成 Busy 和额外推理，并建议 per-view 锁或 App 可配置并发。源码确认 Core 在异步授权前后及派发前检查单个 active，Worker Host 与执行端保留实际业务槽位；现有 Driver 已按模型返回顺序逐个 await 调用、收集整批结果再交给反馈路径。因此普通成功执行不需要为同 App 每个调用分别发起模型推理。

证据：[Core 调用受理与执行](../../core/src/invocation/app-interaction.ts)、[Worker Host](../../runtime/src/engine/app/worker-host.ts)、[执行端 AppKernel](../../runtime/src/worker-runtime/app-kernel/AppKernel.ts)、[Driver 批次执行与结果反馈](../../agent-driver-v2/src/core/agent-driver-v2.ts)、[适配器收据映射](../../agent-driver-adapter/src/semantic-aotui-driven-source.ts)、[现行开发准则](../../AGENTS.md)。

根因是混淆模型生成多个请求与实际并行执行，以及把 View 当作业务隔离边界。不同 View 可操作同一文件、数据库或 App 状态；不同 App 也可能共享外部资源。同步原子 Frame Commit 不是业务事务，也不保证异步业务操作无冲突。长期保留可预测的 App 实例执行边界，避免把业务对象锁、读写分类、事务依赖或并发策略转嫁给内核或每个 App 作者。

### 备选方案

| 方案 | 设计 | 结论与理由 |
| --- | --- | --- |
| A | 内核强制所有 App 全局串行 | 不选；独立实例无需共同互斥。Host 可自行选择全局串行 |
| B | 同 App 实例串行，Host 调度调用批次 | 已确认；现有 Core 合同足以表达，不新增实体 |
| C | 同 View 串行、不同 View 并发 | 不选；View 不是业务隔离边界 |
| D | App 声明 serial/concurrent | 不选；当前没有证据支持新增作者合同 |
| E | 默认并发 | 不选；增加每个 App 的并发正确性负担 |
| F | Runtime 内置 FIFO 队列 | 不选；批次和等待属于 Host，Runtime 只管理真实受理和执行 |

### 已确认合同

1. 模型可以一次生成多个 Tool Call；Host 按调用顺序调度同一 App 实例的普通业务调用。可以全局串行，也可在独立操作确有需要时跨 App 并行；不强制当前 Driver 改造。分组基于实际接收实例（Desktop + appId + instanceId，单 Desktop 原 Turn 内可按已绑定 appId 分组），不是 ViewType 或 View ID。
2. Runtime 保证每个 App 实例同一时刻至多一个实际受理的业务执行在途。未获受理的并发请求返回 `INVOCATION_BUSY`，不排队、不自动重试。等待结束不等于实际业务结束；等待超时、通道断开、结果 unknown 或收据不可读均不能凭自身证明槽位已释放。已知实际执行终结或后端真实退出才按原合同释放；同 ID 重提按既有防重/收据权限合同，不是第二次业务派发。
3. 同一批普通 Native App Tool Calls 基于同一个已采用的原 Turn。后续调用使用原 Context、原 Ref、原 Tool/close 资格；每次派发仍复核当前 Host 授权、App 可执行状态及实际打开身份，并由 App 检查当前业务前置条件。普通 Commit 不隐式刷新原观察，也不为新打开页面自动授予新资格。显式 Host 控制操作和特殊 Console 流程不因本议题改写；涉及 Turn 替换、App 开关或其它依赖的操作不得无条件并行/重排。
4. Host 收集本批各调用的真实结果，通过 Provider 所需的 Tool Result 消息格式一次批次反馈；保留各 `toolCallId` 与实际 `invocationId`、成功、业务失败、拒绝、pending、unknown 等事实。无需合并为 BatchReceipt，也不承诺 Provider 使用单条物理消息或必然立即触发下一轮推理。不能补造未确认结果。
5. 普通业务失败不构成整批事务回滚，是否继续后续独立调用由 Host 决定。前一个实际调用仍占用 App 时，Host 可在其等待策略内继续等原调用或明确返回后续未派发/Busy；不能在超时后假设可并发进入，不能默默重提已受理的业务。其他独立 App 不因此被内核全局锁定。
6. SDK、Core、Runtime 与 App 协议不新增 Batch、Queue、Scheduler、per-view Lock、ConcurrencyPolicy、业务事务或依赖推导机制。保持现有单槽位及独立 Receipt；若以后有真实吞吐瓶颈，重新按长期价值原则评审。

### 作者与集成的长期推论（已确认）

**App 作者合同：需要在运行中继续交互或取消的长耗时任务，不得让其整个业务生命周期占据 execute 的单在途槽位。** 同步阻塞或异步 await 60 秒都会占用该 App 的业务执行资格，导致同 App 的 cancel_command/kill_task 无法进入。对于构建、终端命令、慢页面等需交互的长任务，应由 App 启动实际后台工作、确认启动事实、提交真实运行状态并尽快返回启动收据；后续由 App 更新 View，必要时在提交后调用现有 `app.requestAttention()`；用已有 Tool 机制提供独立的取消操作，并如实记录完成、失败、取消中/已取消或不确定的真实业务状态。取消请求被受理不证明任务已终止。后台任务生命周期、并发保护、错误处理和关闭清理由 App 负责，利用现有 `app.signal` 与 `registerLifecycle({ close })` 等能力；不新增框架 Job/Task 系统。无需中途交互、需确认真实完成的业务仍可 await；不设固定执行时长，不把尚未完成的业务伪装成成功。跨 App 或后台工作也不能替代业务冲突检查。

**第三方 Host 接入合同：Runtime 不提供同 App 隐式排队。** 若外部执行器将模型批次直接交给 Promise.all / asyncio.gather 等并发机制，同一 App 的调用可能撞上 Busy。Host 必须保证同一原实例按原顺序串行派发，跨实例仅在操作可独立执行时按需并行；最简方式是全局 for...of / Python 顺序 await。不能仅按 Tool 名、View 或可复用 appId 跨生命周期分组。保留原 Turn 和真实执行终结/超时合同；收齐或明确标记整批各结果后反馈。不宣称所有第三方框架都默认并行，无需依赖任何特定 Agent 框架。

这两项是现有合同的文档级澄清，落实于 [SDK README](../../sdk/README.md)、[App Builder](../../.agents/skills/aotui-app-builder/SKILL.md)、[AGENTS.md](../../AGENTS.md)、[Runtime README 的观察与调用和 stdio 集成章节](../../runtime/README.md)。不提前把 #01、#02 的待实施新协议写成现行行为。

### 理想态

Host 从一次模型回复取得 Call 1(A)、Call 2(A)、Call 3(B)、Call 4(A)、Call 5(B)。可按全局原顺序逐个执行，或在确认独立时让 A: 1→2→4、B: 3→5 分别顺序执行。Runtime 每次仅受理一个独立 Invocation，App 每次处理一个真实业务回调。Host 按原调用 ID 对齐各真实结果，统一反馈给模型；下轮正式观察再采用最新健康 Frame。Runtime 不理解模型批次、不管理 Host 等待队列。长任务若需继续交互，启动 handler 迅速释放业务槽位，后续取消/查询依据其可见真实状态；App 自己拥有后台工作。

### 验收条件（尚未执行）

| 场景 | 必须满足 |
| --- | --- |
| 一次模型回复含同 App 三个普通调用 | Host 原顺序派发，每个有真实结果，不因串行而增加中间模型推理 |
| 同 App 多 View 同时派发 | 至多一个真实业务在途，其余未受理 Busy；不存在 per-view 语义 |
| 不同 App 独立调用 | Core 不设置全局业务锁；是否并行由 Host 决定 |
| 原观察与身份 | 前一调用更新 Frame 不替换后续原 Context/Ref；关页重开拒绝旧身份，打开新页不自动授予新资格 |
| 权限与业务错误 | 每次按当前授权和业务前置条件检查；保留部分成功、拒绝、业务失败，不自动回滚 |
| 等待超时/断流/unknown | 不能仅凭等待结束释放槽位，后续不进入 handler 直到实际可执行；不盲目重试 |
| 防重与结果关联 | 相同原调用 ID 不重复业务；每个模型 call ID 与真实结果对齐，按 Provider 合同统一反馈 |
| 长耗时可取消任务 | 启动收据只证明真实启动，释放槽位后可在后续有效 Turn 调用取消；View 如实反映任务状态及实际取消结果 |
| 后台更新及关闭 | 复用现有 publish/requestAttention/生命周期；任务由 App 清理，不把未完成或未知伪装成成功 |
| 第三方并发执行器 | 文档明确串行分组/全局顺序 await、Busy 与 pending 的差异；外部 stdio/直接调用均遵循同一执行合同 |

本轮为设计确认与使用文档澄清，未改 Core、SDK、Runtime 或 Driver 源码，未重新运行并发、故障注入及长任务测试。现有设计无需 Breaking Change，未来仅在验收发现差异时针对真实缺陷修复。下一议题 #04：Host API 与样本资源所有权。
