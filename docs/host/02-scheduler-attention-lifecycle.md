# H02 — Scheduler / Attention / Lifecycle

- 状态：R2 复审候选稿。Astra R1 REQUEST CHANGES（4 P1、2 P2）；Carbon R1 APPROVE WITH CONDITIONS（4 P1、3 P2、1 P3）。两份均无 P0，核心架构认可；本稿合并处置，待独立复审及 Owner 确认。
- 上游：[Architecture Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md) §4–5、§7–9；[H01 R2](01-host-architecture.md)、[H05 R2](05-security-permission.md)；[H01 复审交接](../noise/H01-R2-Review-Summary.md)（含激活中途失败）、[H05 复审交接](../noise/H05-R2-Review-Summary.md)（含三项 P2）。Owner 已要求进入 H02，据此在索引冻结阶段一，保持两份已审正文不变。
- 源码依据：HEAD `342953d6`，定向阅读 Driver/LLMClient（drain、admission、去重、响应、反馈释放）、Adapter、Runtime 标准生命周期派发/Kernel/Desktop/AppManager/WorkerCapacity、严格 v9 SDK 调用契约；工作区已有 34 个已跟踪文件未提交变更。本篇为设计，不声称测试通过。
- H02 是运行语义、执行权、准入和生命周期的权威设计。H03 定义认知输入与 Session；H04 定义持久化 Schema、提交屏障和重启对账；三篇需联合评审。本文明确交接不变量，不提前复制其详细数据模型。

## 1. 目标、边界与五项职责

**One Agent, One Active Mind。** Host 负责决定谁能在何时执行；已有 AgentDriver 负责其内部 Source 合并、模型请求、Tool 执行及下一轮推进；业务 App 决定何时发出 Attention，并保存真实业务状态。没有工作时不周期性调用所有 Agent，不创建 Sleep Tool、中央业务任务调度器、外部 Event Manager 或额外 LLM Router。

| 职责 | H02 负责 | 不负责 |
| --- | --- | --- |
| Attention Admission | 授权、可靠受理、去重、请求与调度责任 | 外部业务事件、订阅、消息内容 |
| Execution Ownership | 单 Agent 单执行包及当前代际、重建栅栏 | Task 执行人的业务分派 |
| Ready Queue | 等待激活/获取认知配额的 Agent | 为每条消息创建 Run 或 Session |
| Concurrency Limit | 全局认知许可，与实际 App 容量协调 | 替 Runtime 重写 WorkerCapacity |
| Lifecycle Coordination | 激活、热驻留、休眠、暂停、关闭、故障收敛 | 解释业务结果、自动重放副作用 |

V1 建议单 Host、单共享 Kernel、进程内 FIFO 调度、有界技术重试与显式配置；不分布式、不增加优先级规则引擎。Watchdog 只使用同一准入边界，不另建调度器。

## 2. 运行对象与不可混淆的三种资源

H01 的 AgentDefinition/Workspace/Operational Control/Host Attention 不再重新定义。运行登记建议按 agentId 维护一个 Execution Slot（内存记录而非新的业务实体），激活开始即拥有它，字段按实际实现可简化。

| 对象 | 语义 / 所有权 |
| --- | --- |
| Execution ownership / epoch | Scheduler 为每次执行包激活分配不可混淆的代际；包含 Activating、部分初始化、热驻留、关闭/受限等待。任何阶段至多一个。旧 epoch 回调不能推进新 epoch。 |
| Cognitive permit | 全局有界、可释放的认知执行许可；一个 Agent 至多一个。覆盖实际 Driver Run 从开始采样到模型/Tool、结果交付及 Context release 收敛；冷激活首次 Run 前可预留。热驻留无 Run 时不持许可。 |
| App capacity | Runtime 对实际 App Worker（含启动、等待退出）reserve/release 的硬限制；Host 协调启动与热空闲回收。与认知许可、实例所有权不同。 |
| Work demand | Driver 尚未处理的 Source/explicit 更新及 Host 尚待交接的可靠 Attention/恢复责任。持久事实与进程内提示区分。 |
| Lifecycle fence | Scheduler 的运行准入拒绝原因（暂停/撤权/关闭/资源阻塞等），独立于 AgentDefinition.enabled 与单纯认知配额。 |

**关键不变量：**

1. 同一 agentId 至多一个可执行的 Driver/Execution Slot；创建 Desktop 前获得 ownership，失败回滚完成前不得释放该栅栏。数据空间独占由 H04；旧外部执行器未知时不得自动接管。
2. 认知许可只允许当前 epoch 使用；可重试的未授予请求不占认知配额。任何新 Run 均先获许可；实际模型传输/Tool/管理提交还必须通过当下的权限与治理 gate。许可不是永久授权。
3. 终止旧执行包时，只有旧 Driver 后续执行能力已永久关闭、完整本地执行静默且相关结果/未决事实可靠交付后，才归还其认知许可；Runtime 未实际释放则继续保持实例所有权栅栏。正常热驻留允许在完整 Run 结束后释放许可，但必须在下一次 Run 前重新获准。
4. 不依据 idle、timeout、settled、取消信号、历史 Running 字段或弱一致性缓存声称资源释放。Host 不占用同一份 WorkerCapacity 的第二个硬计数器；保守启动预约只防止 Host 过量提交，Runtime reserve 最终裁决。
5. 所有跨 await 的状态提交均重新核对 epoch、当前控制事实及必要版本。以单 Host 的串行决策段/事务实现原子性，不能持有调度全局锁等待 LLM、App 初始化、关闭、用户审批或另一个 Agent 的许可。

## 3. 生命周期模型（运行状态与控制原因正交）

V1 不把每一种暂停/限制/异常都做成独立主状态。建议主状态如下；持久控制原因单独存储，Queued 是等待事实，不必另造一份持久生命周期表。

| 主状态 | 当前资源 | 运行语义 |
| --- | --- | --- |
| Dormant | 无执行包，无 Driver/App | 可有待交接 Attention；若有效且未受限，可入队 |
| Activating | 已有 ownership，逐项取得资源；可预留首次许可 | 不能创建第二包；未完成准备不得推理 |
| Resident | Desktop/Adapter/Driver 可用 | 有许可时 Run；无许可时待调度或热空闲；两者由 Driver work state 区分 |
| Closing | 关闭准入，旧包仍归属当前 epoch | 收敛 Driver、App、Context；新 Attention 只可靠受理，不另建包 |
| ResourceBlocked | 部分资源/旧执行器或恢复条件未确认 | 保持 ownership/重建栅栏，等待确定性核查或授权处置；不自动重开 |

```mermaid
stateDiagram-v2
    [*] --> Dormant
    Dormant --> Activating: ready + ownership + initial permit
    Activating --> Resident: assemble successfully
    Activating --> Closing: failure / control change
    Resident --> Resident: Run permit granted / released
    Resident --> Closing: idle deadline / eviction / revoke / stop
    Closing --> Dormant: full release + durable closure facts
    Closing --> ResourceBlocked: incomplete release / unsafe recovery
    ResourceBlocked --> Closing: authorized retry / release evidence
```

Resident 中区分 WaitingPermit、Running、HotIdle（逻辑子状态，不重复定义 Driver 的 thinking/executing）。管理暂停、禁用、Watchdog、撤权/净化、退役、恢复阻塞由 Operational Control + gate 表达，可与任一主状态并存。H04 不把历史主状态直接当进程事实；重启先恢复控制和未决资源证据，再由 Scheduler 建立真实状态。正常 Dormant 不因重启全部唤醒。

## 4. 通用 Attention：可靠入口与热路径

### 4.1 外部可靠受理

保持 H05 授权语义。建议本地 Unix domain socket 作为 V1 跨进程传输，CLI 是同一协议的薄客户端；同进程可信组件可调用同一个受理函数。Windows/远程网络扩展不在首验，不能用 localhost 或文件权限替代主体认证。Socket 位于受保护的 Host 数据目录；请求认证使用已授权的 scoped credential，密钥不放命令行参数、Prompt、日志或进程环境。具体编码、凭证存储及错误结构待 H04/H05 联合定稿。

候选逻辑入口（不是最终 wire Schema）：

```ts
type AttentionRequest = {
  requestId: string;             // 同一业务通知的可靠重试 ID
  agentId: AgentId;
  installationId: string;
  incarnationId: string;         // 已授权的持久安装代际（逻辑绑定）
  grantId: string;               // 生成请求时的授权代际，不是凭证本身
};
// principal 由可信认证通道给出，不由请求体声明
requestAttention(authenticatedPrincipal, request): Promise<AdmissionResult>;
```

- H05 §4 允许显式 incarnation 参数可选，H02 将其具象化为请求必须具有可验证的 incarnation/grant 绑定（显式字段或 per-grant 凭证中的等价绑定）；管理员签发/导出 scoped credential 时同步给出已授权目标/代际/grant 配置，无需让 Helper 访问管理查询接口。Helper 在业务数据/待发送 Outbox 可靠写入时固定 requestId、目标、incarnation 和当次 grant 绑定。普通冷重开不换代际；卸载重装换 incarnation；同一安装重新授权也产生新 grant。重试必须使用原绑定的凭证/可信证明，不以新授权自动重签旧请求。知道 grantId 不是认证；认证材料必须证明主体与授权绑定，Host 同时校验当前 grant 有效。若一个可信 Helper 恶意把旧业务事实伪装成新业务请求，Host 无业务语义不能凭空识别，仍受其授权和限流；这不等于业务 exactly-once。
- 受理事务：认证 → 当前 caller/target/安装/grant 校验 → 以 (callerPrincipal, requestId) 幂等查验原目标及授权绑定 → 持久写入待交接事实及可重建调度责任 → 提交后 ACK。相同主体同 ID 不能更换目标、incarnation 或 grant；不同主体的同 ID 独立。撤权/受理并发由 H04 原子排序，重复 receipt 查询也需当前权限，不泄露旧授权数据。
- 不携带外部消息正文/业务 payload。ACK 只表示 Host 可靠受理，不等于已经排队执行、已读、业务成功或 Task 完成。禁止/退役/安装失效拒绝新请求；有效但 paused/restricted/容量不足可按有界策略可靠受理后阻塞。新请求超过有界受理/存储限额时明确可重试拒绝，不 ACK 后丢弃。拒绝审计可聚合，鉴权不得跳过。
- 持久记录逻辑状态：Pending（仍有认知交接责任，可附 blocked/retry 原因）、HandedOff（已可靠交接至认知历史/执行事实）、TerminalRejected（受理后失权/显式取消/不可恢复等有证据的终结；不是业务失败）。可有尝试与快照记录，但不需要持久 Processing 来代表实际进程。未交接/未解决责任不能 TTL 清除；已终结 receipt 的去重保留窗口与 Helper 重试期限由 H04 确认，不能宣称永久全局恰好一次。
- commit 后的进程内队列通知只是门铃；若 ACK 丢失，Helper 按原请求重试；若通知丢失或 Host 重启，按持久 Pending/恢复责任重建 Ready Queue。允许确定性的调度对账，不以定时 LLM 巡检业务。失效授权拒绝路径不变更其他合法 grant/目标。

### 4.2 热路径与本地更新

复用 SDK requestAttention() → Desktop.output → SemanticAOTUIDrivenSource → Driver.onUpdate。Adapter 只接受当前 running、enabled 的实例，按 installationId 合并 pendingAttention，成功 Adopt 后消费对应 signal；普通 view_updated 不触发模型。此为进程内提示，不能保证跨崩溃。

Host 的运行监听只用于：① 状态/资源/Workspace 对账；② 休眠 cutoff 附近的有效热 Attention 竞态；③ 唤醒/准入协调。正常运行中不再把每个热信号复制进持久 Attention 或额外 trigger；Adapter/Driver 已负责相应更新。关闭前收到的有效新提示须取消正常休眠或作为下一轮 best-effort demand 保留，不能在同一进程里静默吞掉；关闭后旧实例不能发送可靠通知。必须跨关闭/崩溃传递的业务通知走可靠入口或 Helper 补偿机制。无有效实例、已撤权、普通 view update/回执不得触发全体 Agent。

### 4.3 从可靠受理到认知交接

可靠请求进入 Host 自有 Session/Note ContextDrivenSource，不伪造 Adapter 的 aotui_attention。Scheduler 是 Pending 及续跑责任的唯一权威；H03 负责呈现，H04 负责可靠提交。按目标就绪态挑选有界批次，不能把所有 Pending 都等同于可运行需求。

**准备与交接分离。** 已受理、当前有效但目标尚未运行的请求可产生一次有界的环境准备需求，不直接进入业务 Note 的 coverage。冷激活与 Resident 的每轮预备共用 Host 生命周期协调：获得首次预留/本轮认知许可后、交还 permit 给 Driver 进入 captureContexts 之前，按当前授权尝试打开有限数量的必要目标；这段准备可取消、有 deadline，计入本轮认知许可占用，不无限等待其他 Agent 释放认知许可。绝不在 getContext、Adopt、输入预算测量、反馈采样或重新组装消息时触发 openApp。准备完成后重新核对 epoch、授权、真实 running 状态。目标已经 running 不新占 Worker 槽位。

| Pending 的调度资格 | 处理规则 |
| --- | --- |
| ready | 当前授权有效、目标 running、允许当前认知交接；可进入有界业务批次 |
| needs preparation | 目标合法但未开，具备一次有界准备机会；准备结束再判定 ready/blocked |
| waiting_capacity | 目标不能获得容量；不进入本轮业务 Note/coverage，不驱动 LLM 重试；真实容量/相关环境变化时重新评估 |
| app_unavailable / retry_at | 启动失败按有限技术重试和退避尝试（代码调度）；耗尽后保持阻塞，直到可信修复/配置变化或显式授权重试 |
| context_blocked / control_blocked | 预算/权限/恢复/运行控制不允许交接；条件实质改变才重新进入，不由相同 Note 自己反复唤醒 |

这些是 Pending 的资格/原因，不增加新的持久业务状态机；H04 决定如何存储可恢复阻塞、退避及必要的变化版本。批次只包含已准备就绪的合法目标，避免被一个不可用目标挡住其他健康目标。准备后无任何合法工作（含其他 Driver/恢复需求）时取消本次实际 Run、退还未使用许可并按 §8 收敛，不发空 LLM 请求。不可用目标的系统诊断可以随其他合法工作一次性呈现，不等于业务交接，不反复生成新的工作需求。自动打开目标保持 Workspace 偏好语义（§7.3）。

**交接屏障绑定确切请求与响应，而不是绑定整个 Run。** Driver 最终组装及 LLMClient 实际发送路径为每个逻辑模型请求提供可信关联（下称 request correlation，字段名待 H03/H04）。由最终输入中的真实有效 Note 与可用目标供给生成 coverage manifest；保存必要标识、关联/完整性证据，不要求持久化全部 Prompt。诊断/试探 getContext、仅 capture 或 Adopt、预算测量都不生成可交接覆盖证据。最终编码/Provider 重写后须验证对应 Note 仍真实存在；无法证明则 coverage 为空。临时可靠 Note 建议属于 projection，不能借 session latestUser/recoveryHistory 假装完成交接。**managementOnly 请求对业务 Pending 的 coverage 恒为空**，即使 recoveryHistory 偶然保留了同一 Note 的文本；当前有可用的业务观察/交互入口而非仅能管理窗口，才可能交接。单独的 Compaction 请求同样不交接业务 Pending。

相同已验证输入的传输重试可复用逻辑请求关联（实际尝试仍单独准入/计量）；上下文溢出后重新 capture/组装必须分配新关联、重新计算 coverage。由可信返回路径将可接受完整响应与实际产生它的逻辑请求绑定；禁止将先前失败发送的 coverage 与后续成功响应做 Run 级并集。例如第一次含 A 被拒，第二次 managementOnly 成功但不含 A，A 仍 Pending。新到达或不在该请求实际 coverage 的记录同样保留。撤权与响应提交按 H04 确定性排序；失效 grant 不被旧响应复活。

收到完整可接受响应后，通过可等待、可失败的响应提交屏障（§6.2–6.3），将该响应、此 request correlation 的确切交接集合、必要 Tool 意图/已有 Provider 执行事实可靠提交，才可将相应 Pending 转为 HandedOff。完整正常 Final 或合法完整 Tool 响应可交接；空/截断/异常响应不交接，提交失败不派发新的外部 Tool。已交接但 Tool 失败/unknown，由 H04 恢复已发生事实，不把业务工作视为完成或重放副作用。H03/H04 定义实际关联、覆盖证据及原子提交，不在本篇冻结字段格式。

**剩余需求的续跑责任归 Host。** 每次可靠交接提交、Run 结算、有效受理或阻塞条件解除后，由 Scheduler 对当前 epoch 重查 eligible Pending、可准备需求及恢复责任。若仍有合格需求且没有已经安排/合并的下一轮，通过现有 Host Source 发一次合并更新（若已有下一轮则只保留事实）；Driver 正常进 FIFO 申请下一许可。已运行中则记下一轮需求，不立即抢占或重复授予；Dormant 入队，Closing 保留待实际释放后入队。检查与登记通知在短协调段内，Driver drain 结束与新更新交错也须保证重查，持久事实可经确定性对账恢复丢失的内存通知。不能把“Final 历史写入不自唤醒”解释为“未交接的第二批也不续跑”。只有 waiting_capacity、app_unavailable、context_blocked 或尚在退避的需求时不重复触发。批次上限为 1 且 A、B 都在激活前 ACK 时，首轮无 Tool 的 A 正常交接后仍必须主动安排 B，无须等待外部新事件。无进展的相同输入/预算阻塞按 §8.1 的有界策略处理，不改写 Note 文本强迫重复推理。

## 5. Ready Queue 与执行许可

Ready Queue 只按 agentId 合并待运行需求（冷激活、热 Driver 的 Run admission、恢复需要），不以 requestId 建立多个执行任务。V1 FIFO，同一 Agent 同时只有一个等待条目；多次提示不反复插队。有效需求重新排队放在尾部。被控制状态/容量/恢复阻塞的 Agent 退出可运行队列并保留其持久责任，条件变化后重新入队；不让队头卡死全局。无需中央业务优先级引擎。

设显式配置 maxConcurrentRuns（正整数）和 worker.maxWorkers（有限正整数）；数值由 D01 实测/部署配置决定。认知许可覆盖启动预留及每次完整 Run，包含 H03 Compaction 的模型调用；在获得许可之前不得创建模型请求或开始 Turn。Run 内 H03 onCompactHistory 直接复用当前 permit，不再次入队、不申请第二张许可；每次实际模型发送仍过 transport gate。一个冷 Agent 先由 Scheduler 取得 ownership 与首次许可，再装配；不让所有等待 Agent 提前打开 App。已有 Resident 等待许可不新建 Driver；同一许可不能被冷激活和 Driver admission 重复扣减。预留未被认领、激活失败、需求撤销、取消等待与 grant 竞态均必须明确归还路径；许可带 epoch，不允许重复释放其他 Agent 的计数。

**推荐执行策略：按完整 Run 归还许可，不在模型调用之间的微小间隙归还。** 单次 run()（含必要预备）持有 permit，不把私有 drain 循环的 runInFlight 当作单次 Run。Driver 处理自身 pending；Host 按 §4.3 负责持续存在的可运行可靠需求续跑，再通过同一 admission 获取下一许可；多个 Agent 在安全 Run 边界公平轮转。工具长时间执行会占用本次认知许可；可长期等待的业务工作应由 App 异步 Job + 后续 Attention 处理，不让 Driver 占据线程轮询。不得为了公平中断有副作用的正在执行 Tool。

```text
Ready(Agent A) -> acquire permit -> Driver runs one complete round
   -> durable assistant/Tool facts + releaseContexts -> release permit
   -> recheck Driver demand + eligible durable Pending / recovery
   -> if runnable: coalesced Source update -> FIFO tail
   -> otherwise normal Final -> HotIdle -> timer / cold close
   -> abnormal/no runnable work: bounded resource reclamation / Closing
```

Host 的调度循环只授予、取消或回收许可，不手动调用模型，也不写第二套 ReAct Loop；Driver 自己仍拥有 pending/runInFlight 的单飞行。对 gate/队列的控制通知不自动生成业务消息或任务。


## 6. AgentDriver 集成：最小通用生命周期扩展

### 6.1 已核实能力与缺口

| 当前源码 | H02 的真实影响 |
| --- | --- |
| agent-driver/src/core/agent-driver.ts：构造时 setupUpdateListeners + start；start 仅置 running=true，Source 可在订阅时同步发信号 | 不保证静默构造；须先获得 ownership、准备 gate 和配置，不能假定构造本身就是一次推理 |
| requestRun + drainPendingRuns：pending 合并，runInFlight 单飞行，while pending 才继续 | 保留 Driver 的内部循环，不由 Host 重写 |
| setupUpdateListeners → debounce 默认 300ms；hasPendingUpdate 只检查 pending | 防抖武装态尚未进入 pending，不能据此安全休眠 |
| pause 保留 pending，未公开 paused demand 唤醒；resume 直接 drain | pause 不是硬权限 gate；若热空闲释放认知许可，须有重新准入机制 |
| run finally 等待 feedbackWork、releaseContexts 后置 idle；closeToolTurn 仅等 toolTurn；dispose 同步 void | toolTurn 交付不等于整个 Run 静默，需完整 drain 与可观察结算 |
| executeToolCalls 对部分 Source 使用 Promise.race(execution, turn.interrupted)，会报告 unknown | Driver 结束等待不证明外部副作用或被遗弃的本地回调均已结束 |
| LLMClient.call 内部 guard(send) 每次真实 fetch 校验输入；beforeRequest 的 admitted Promise 只执行一次，onModelRequest 只读且吞异常 | 一次 Adopt 不能替代每次真实传输/重试的硬准入；H06 不靠 observer 强制 |
| onModelFinish 先于 assistant/Tool 交付；onAssistantMessage void 且空响应不一定调用；onToolResult 可 await；失败时 toolTurn 可能残留 | 真实可等待响应/意图提交、可信请求响应关联、失败 turn 清理是明确缺口，见 §6.2 |
| beforeRequest 提前设置 lastInputSignature；空/异常但未抛错可能未置失败 | managed 成功去重基线须在接受/提交后生效，有限重试不被误跳过 |
| feedbackWork 释放返回值可能被忽略；Adapter Context owner 清理 issues 可能只走诊断 | 累积实际清理证据，不以末次 release 成功覆盖先前失败 |

### 6.2 Managed Run Admission：最小通用扩展（R2）

保留 Driver 现有 Source 聚合、pending 合并与非重入 drain 循环。新增可选 managed mode，不在 Host 重写 Run Loop；@aotui/agent-driver 继续零 @aotui/* 依赖，现有 consumer 默认行为保持兼容。以下接口只示意责任，后续实现可合并方法/回调，不以伪代码冒充已有 API。

```ts
type RunPermit = { release(): void }; // current epoch, idempotent
type DriverWorkState = {
  running: boolean; paused: boolean; sealed: boolean;
  debounceArmed: boolean; pending: boolean;
  waitingAdmission: boolean;
  runInFlight: boolean; // one actual Run, NOT the whole private drain loop
};
type ManagedWorkLoop = {
  autoStart?: boolean; // default true; Host false
  acquireRunPermit(signal: AbortSignal): Promise<RunPermit>;
  onWorkChanged?(snapshot: DriverWorkState): void;
};
// Also: bounded debounce; observable full settlement;
// waitForQuiescence / closeAndDrain; awaited response/dispatch barriers;
// per-transport admission; request/response correlation.
```

**许可生命周期是 drain 循环内的一次 run()，不是当前私有 runInFlight Promise（它包住整个 drain while，可能跨多轮）。** 建议公开实际 Run 状态与 admission-wait 状态，保持现有 drain 所有者非重入。managed autoStart=false 时仍订阅 Source 并记录需求，但不自行推理；Host 完成装配才 start/trigger。构造失败的自身订阅清理与 Host 外层资源清理由各自所有者承担。

一次许可的关键时序（非最终实现代码）：

```text
Source/explicit -> retain/merge pending (explicit dominates update)
 -> waitingAdmission=true, cancellable acquire (pending NOT consumed)
 -> Host grants same-epoch token, bounded preflight of required Apps (§4.3)
 -> revalidate running && !paused && !sealed && live gate/epoch
 -> no await between final check and consuming pending / entering actual Run
 -> merge and cancel already armed debounce for this batch, atomically capture intent
 -> run(): capture, model, tools, awaited delivery, full local cleanup
 -> publish actual settlement, return eligible permit
 -> recheck pending and Host demand; requeue at FIFO tail or park/idle
```

- 等待许可及 Host 预备期间 pending 保留，Source 更新原地合并，explicit 优先级不降级；获准后、真实 Run 开始前的同步切点合并已武装防抖并清除本批 pending，随后到达的信号保留给下一轮。不能在 await acquire 之前把 pending 清零，或把等待期间已纳入本次采样的更新错误地当第二次执行。只有取得有效许可且确认仍有可运行需求时消费；过期/暂停/停止/拒绝/预备失败不启动 capture，已授予未使用 token 幂等归还；暂停保留需求，终止旧 epoch 仅按持久责任/过渡提示恢复。
- pause() 在等待 admission 时必须取消该等待及 FIFO 位置，保留 pending；resume 重新进入同一 gate。stop/seal 取消等待、防抖及后续派发。grant 与 cancel/epoch 变更在统一协调边界判定；不能出现许可已发但无人认领/双重归还。若阻塞条件还未改变，park 不在 drain while 中立即重试。drain 结束清除所有者与新需求到达的竞态需最终重查（或等效同步移交），不丢最后一次唤醒。
- managed 防抖在收到有效更新的同步时刻标记需求与 armed 状态；在尾缘合并之外配置从该批首个信号起算的有限 maxWait（例如与 debounceMs 独立的有限配置，数值待实测），后续更新不能延后最迟入队时间。首信号期限到达即请求 FIFO，不保证越过其他许可持有者。已在等待许可则继续合并，不为每个信号新建队列节点。既有 Tool 结果提交后的 300ms 防抖延迟仅是优化点，可用已提交轮次的无额外延迟合并唤醒，仍经正常 Run 边界/FIFO；不提前为性能新增第二条执行路径。
- work snapshot/通知覆盖 armed debounce、pending、等待许可、已获许可准备、实际 Run、清理/结算与 seal；通知只唤醒 Host 重查，不能成为权限或成功证据。普通 HotIdle 由 gate 重新准入，不需要长期占用许可。正常热驻留在完整 Run 结算后归还许可（不要求销毁 Driver）；终止旧包的归还须 seal 并证明完整静默。异常清理保留 token/栅栏直至具备对应证据，见 §10.2。

**完整结算与清理事实不得只依赖最外层 Promise。** 当前 releaseContexts 捕获异常并返回 failed，反馈采样 finally 可能忽略该返回值；Adapter 的 ContextOwner.release 先移除 owner 再报告 issues，部分报告经 onCleanupIssues 走诊断回调。重复 release 空集合成功不能证明第一次释放成功。managed 模式必须按本次 Run/epoch 汇总采样、Adopt、模型/Tool、结果交付、反馈采样、溢出/压缩重建、所有 Context 释放及相关 Adapter/Runtime cleanup 的实际结果；保留资源关联的未确认/失败事实直到取得该资源的后续真实释放或隔离证明。可复用现有 onCleanupIssues 等可靠关联入口，但不能靠被吞异常的普通日志；若需小幅扩展 Adapter 清理结果契约，按实际缺口处理。不得把最后一次 release 成功覆盖先前错误。对 Promise.race 已返回 unknown 的 Source 执行，仍跟踪原本地执行及可能回调；必要时受控关闭对应资源/隔离并验证不再执行。独立业务 Job/外部 unknown 与本地仍可执行的工作不同，不能用 unknown receipt 代替本地 drain。

waitForQuiescence 等待当前本地执行、反馈、释放、必要交付与实际尚未完成的回调收敛，返回结构化结算事实（不是保证无下一轮需求）；closeAndDrain 先永久 seal、取消未获许可等待、防抖及新派发、解绑订阅、请求取消，再取得完整静默证据。二者均不得因超时、错误被捕获、turn delivered 或最后一个清理 Promise resolved 而误报 clean。若无法证明本地静默或资源安全，返回未确认事实，保留相应栅栏。纯观测/遥测回调不承担资源/控制责任，不与实际业务执行混为一谈。

**统一的 Driver 最小扩展清单（H02/H03/H04 联合确认接口）：** 可选 managed admission（含静默启用、取消、work state、有限防抖与结算）、完整 drain/close 证据、可靠请求与响应关联、可等待/可失败响应提交屏障（每个返回响应含空/异常响应均能明确分类，合法响应+Tool 意图在 executeToolCalls 前提交）、每次实际 transport 发送 gate、每个实际 Tool 派发 gate。当前 onAssistantMessage 为 void 且空响应可能不调用，onModelFinish 为只读早期观察，onToolResult 可 await 但不能代替前置提交。不能用同步 observer 假装异步屏障；即使选择同步持久化也必须通过真实执行边界。响应提交失败不派发新的 Tool，并保留已发生的 Provider 事实/未决责任。若响应/Tool 交付抛错，当前 toolTurn 可能未重置；managed 路径必须在 finally 按原 turn 对象完成/失败结算、观察失败 Promise、清除匹配的本轮引用，绝不清掉其他轮次或把旧 rejected turn 永久留给 closeToolTurn。先保留失败/未决事实，清引用不等于成功。

### 6.2.1 Settlement、去重与重试契约

可信 settlement 在完整本地清理及必要交付结算后提供 normal-final / tool-round / input-skipped / denied-or-cancelled / incomplete-or-failed / cleanup-incomplete 等分类、请求关联、实际发送/接受/持久提交、Tool 意图及结果、资源失败证据；类别不替代具体事实。finishReason/rawFinishReason 必须核实；length、content-filter、截断、空 stop 或缺少可验证完整响应不算正常 Final。

当前 Driver 在 beforeRequest 已经设置 lastInputSignature 且清 lastRunFailed，空/异常但未抛错的响应可能锁死相同输入的重试。**managed 模式只以已接受且完成响应提交屏障的逻辑请求作为成功输入去重基线**；未发送、拒绝、未接受或未提交的响应不锁定该签名。保持旧成功基线以防正常重复更新；若失败输入恰与旧成功签名相同，需有明确定向重试资格而非仅比较签名。一次有界重试是同一待交接/恢复责任下、由 Host 授予的可消耗重试机会，允许绕过本次相同输入去重；不得改写 Note/时间戳伪造新输入或因每次失败无限重置计数。重试仍过 FIFO、权限/真实传输 gate；记录可诊断原因和退避。已提交 Tool 意图/已派发副作用不可被相同输入盲目重跑；先 H04 对账并由新的可靠认知输入继续。managementOnly 成功但未交接业务 Note，不等于业务批次已处理；只有窗口/预算实质变化或受控有限恢复机会才再试，否则 context_blocked。input-skipped 未满足可靠责任同样有界恢复或明确阻塞，不自转。具体重试计数/持久化及错误分类由 H04/测试确定，须跨重启不能无限绕过；不引入额外 Watchdog 业务规则。

### 6.3 真实请求、调用与持久交付边界

Run permit 是资源准入，不是最终权限检查。复用 LLMClient.call 已有 guard(send) 传输边界；添加或包装每次实际发送前可失败/可等待的通用 transport gate，覆盖 SDK/Provider retry、溢出后重建及独立压缩请求。当前 beforeRequest 的 admitted Promise 只执行一次，onModelRequest 吞异常，不能代替每次 send gate。异步检查完成后最后发送前再次核对 gate/epoch/授权版本/abort，明确与撤权的线性化顺序；拒绝不进入真实发送。测量/编码/诊断不是实际请求，不计频率。H06 只复用此入口实施已确认单规则。实际请求关联与响应/Tool 意图的可靠提交遵循 §4.3、§6.2，不保存完整 Prompt 作为唯一证明。

ModelProfile 装配按 H05 §7.1：可信启动器非敏感环境白名单，显式解析非空 apiKey、明确 baseURL（含官方默认端点）、允许的 headers/model；缺失或撤权 fail-closed。共享 Profile 的每个 Agent 下一次实际请求/内部重试均检查当前有效授权与配置版本，不使用环境回退或旧客户端绕过。当前 LLMClient 在构造时取得配置，Driver 无公开动态 LLMConfig 更新入口；凭证轮换、endpoint/model、AgentDefinition.modelProfileId/instructions 等影响认知/执行配置的变更，V1 经 §10 受控收敛并重建旧 Driver/所需 Source（首版可关闭整个执行包，避免热替换复杂度），以当前配置恢复；不就地篡改已采用请求，不自动唤醒无待办 Dormant。已 admission 的外部响应无法追回，按真实事实处理。

H03 onCompactHistory 在当前 run 内调用（预算分支与溢出分支的旧 Context 释放时点不同，不能假定二者都已释放）。压缩仅复用该 (agentId, epoch) 当前认知许可，仍每次真实传输准入；不得递归申请第二张 permit/排队或启动第二 Driver/业务 Turn。H03/H04 必须安全组织压缩输入与 checkpoint，避免与旧采样/Turn 所有权冲突；独立压缩请求不计业务 Attention coverage。

每个 Native Tool 实际派发前校验当前 epoch、gate、当前安装/Turn 权限及必要落盘意图；若 await 后仍可失效，在真正 dispatch 前复核，不把模型请求准入当作 Tool 准入。Runtime 保留 adopted Turn/Ref/实例真实校验。H04 通过 §6.2 的 awaitable 响应/意图提交和实际派发屏障确保外部操作前记录；onToolResult await 真实结果提交，不自动重放 unknown。Provider 内部执行工具与 PTC subcalls 并非普通 Native 派发边界；Native-only 首验只启用有完整可验证恢复契约的能力，其他 profile 未通过对应准入/逐调用验证不得声称可靠支持。

**管理 App 当次调用证明（H05 与交接记录）。** 源码核实 core APP_PROTOCOL_MAJOR=9；worker-host 的 InvocationContext 虽含 turnId/invocationId，但构造 invoke packet 时未传该元数据，external-app-protocol 与 SDK connect-app 使用严格字段白名单，SDK ToolCall 只含 input/context。不存在可直接复用的逐调用证明透传，不能随意加报文字段而声称兼容。可评审两条最小路径：

1. 不改 wire 的受控单飞行派发租约：Host 在真实管理 Tool admission 绑定 callerAgentId/epoch/安装代际/grant/instanceId/实际 Tool 与经验证的有效参数、当次 invocation，管理 App 经专用可信通道仅在对应实际执行回调内使用租约，管理提交一次消费、返回/失效/撤权立即吊销。当前 Core/SDK 单 App 活跃业务调用及 Driver 顺序派发有助于收敛，但单飞行和长期实例 token 本身不能证明某次 callback；必须证明旧/后台回调、未知仍在途调用或同参数重放均无法借用新租约，且绑定发生在真实授权/参数解析后的 dispatch，不能仅凭模型参数或“当前存在租约”。无法证明即不选此路径。
2. 对 Core/Runtime/SDK 设计显式、兼容性受控的逐调用可信元数据/短期证明能力（严格 v9 白名单需正式协议扩展/协商，非私有字段注入），由实际派发路径向对应管理回调提供、不进入模型/View；提交点核对并原子消费。

H04/A01 核实最小可实现路径（优先验证不改 wire 的方案，不预先认定其安全可行），并落实目标当前权限、自修改、既有管理 Agent 的行为配置、私有 configRef 与创建限额。没有可靠当次调用绑定时不得启用 Agent 自主管理，人工管理员入口仍可受权直接操作；不以长期凭证或新 Host Tool Source 降低 H05 安全契约。

## 7. 激活、装配失败与 Workspace

### 7.1 正常冷激活

1. Scheduler 从持久事实与当前授权判断 ready；不符合条件则保留阻塞原因。预估恢复所需 App 容量（§9），无法合理尝试时先等容量/回收热 Idle，不占许可等待无穷资源。
2. 在短原子决策段取得该 Agent ownership/epoch 与首次许可，建立部分装配登记（资源槽先存在，非等完整 bundle 才登记）。加载可信 Profile、安装/控制和恢复输入；未决旧资源/撤权未完成则 fail-closed。
3. 按稳定 desktopId 创建 Desktop；取得后立即登记，注册仍有授权的安装（incarnation 与 Runtime registrationId 映射）。按 Workspace 恢复已选择 App，优先本批需要 Attention 的目标，必要时打开默认配置的 App。每次打开都经过容量和授权准入。没有事件时不为了初始化全部 Agent 而启动。
4. 组装 Session/Note Source、AOTUI Adapter（首验显式 Native-only）及 managed Driver；热信号/可靠请求在装配期间保留；准备最新 Context 与恢复事实，完成安全检查后将首次许可交给 Driver、start/trigger。Driver 下次 capture 时读取当前 Source/最新视图，不复用旧 Turn。
5. 根据实际 Run settlement 与 pending 进入下一许可请求或 HotIdle。持久 Attention 仍按 §4.3 交接，不因 App 已打开或 Driver 已创建而消费。

### 7.2 部分装配失败

每个实际资源取得/交接都登记当前 epoch 的责任（Desktop、打开/starting App、Source 订阅、Adapter、Driver、许可），允许内存记录逐项填充；不新增专用 Recovery Manager。若 createDesktop 返回前失败，Kernel 可能已经登记该 id（kernel/index.ts:35 附近）；在独占 ownership 下检查原稳定 ID 的 getDesktop/关闭报告，不能假定没有资源。若 Source 在 Driver 构造时订阅失败，构造器只尝试清理自身订阅，不负责 Host 已取得的 Desktop/App/Adapter。

失败后进入 Closing，按 §10 收敛全部已经取得及仍在启动中的资源；保持已受理请求/失败原因可追踪。无法完成 rollback 则 ResourceBlocked，保留实例栅栏；其他 Agent 可使用已安全释放的认知许可与实际释放的 Worker 槽位。初始化失败、能力缺失、容量不足和撤权分别记录，不将失败简单映射为业务 Task Failed。技术暂态失败可配置有界退避重试（不自动重放业务 Tool），达到上限保留待办并报告阻塞；明确配置/授权错误等条件变化后再试。

### 7.3 Workspace 打开偏好

Scheduler/Lifecycle 是 Workspace 语义权威；持久记录按 agentId + 当前安装代际绑定 installationId。Runtime 的 appId/instanceId/registrationId 只用于当前执行核对。用户/Agent 显式系统 open/close 与 Host 自动打开/关闭原因不同：

| 变化 | Workspace 处理 |
| --- | --- |
| 首次初始化 | 按可信默认打开偏好；不把每个已安装 App 都设为打开 |
| Agent 显式 system-open_app | 可靠记录意图/当前代际；确认实际打开结果后更新偏好 |
| Agent 显式 system-close_app | 关闭前捕获 appId、instanceId → 安装代际；可靠记录显式关闭意图及实际 admission/结果，确认该关闭意图被受理后更新关闭偏好，即使释放仍 pending，不能误报实际已关闭 |
| Attention 自动打开目标 | 本次需要的临时环境；默认不覆盖用户/Agent 的持久偏好 |
| 冷休眠、容量驱逐、故障关闭 | 只改变实际资源；不清空 Workspace |
| 卸载/撤权/配置变更 | 按当前授权清理/屏蔽失效偏好；恢复仅允许当前合法代际 |

当前 standard-invocation.ts 的 Native 系统操作直接调用 IDesktop.openApp/beginCloseApp；app_closed 在 AppManager.release 移除 appId 映射后发出，单独监听不足以证明显式关闭。两位 Reviewer 已核实公开 IDesktop 委托可保留原 beginTurn/ownsTurn/getRunningApp、Turn/RunningApp/CloseHandle 对象身份；但 OpenAppOptions 只有 registrationId，**仅异步 facade.openApp 无法证明等待后原 Turn 仍有效**。当前 invokeNative 在 ensureOpen 前校验，originalOpen 在启动返回后重查，这不是安全的异步启动前 gate。

R2 选择在 Runtime 标准生命周期的已绑定调用边界（standard-invocation 的实际 open/close dispatch）补最小通用可等待准入/意图记录 hook，Adapter 通过公开选项接入。可保留公开 facade 做无等待的资源登记/委托和 Host 内部 lifecycle 协调，不把需要原 Turn 的等待藏进缺上下文的 facade。hook 必须绑定原 Turn/callId/当前注册或运行实例、取消 signal 与可信 Host epoch/安装代际；不凭模型输入认证，不改变 Core ownsTurn/Ref grant。具体签名与兼容测试待实现。Host 自动打开走同一容量/授权协调但使用内部原因与 ownership，不伪造模型 Turn。

- 先通过原有 route/Turn/allowedEntry/sameInstance 校验，再可靠记录原始意图、准备容量/等待回收；等待结束后真实启动/关闭之前重新校验原 Turn.isCurrent、signal、原 registrationId 或 appId+instanceId、当前授权/epoch/gate。最后校验与实际原 Desktop 调用之间不得再跨 await；如底层尚有可等待的启动边界，需保持同样的准入证明直到真实 admission。不能把 originalOpen 的事后失效错误当作零启动证明。明确无权/已取消时不调用原 openApp/beginCloseApp。若重复调用已在 running/starting，同样复核原授权后才允许复用，不另扣容量。
- 显式 close 的意图锚定在已验证原 app_id 路由及 sameInstance 后的真实派发边界，关闭前捕获持久安装身份；不能在 invokeNative 初始解析前盲改 Workspace。同步 beginCloseApp 不能假装 await 异步数据库操作；可等待 hook 或可证明的同步提交屏障完成后重查，再返回原始 CloseHandle。关闭后 appId 映射消失也能依据原捕获对账。
- 错误分类是明确的最小 Runtime/Adapter 契约调整：有可信证据未 dispatch 的容量/gate/取消/目标失效，返回可识别的 rejected（或按既有语义明确 failed）与 reason/retryable；不抛普通异常任由 dispatchFailure 统一变成 APP_LIFECYCLE_UNKNOWN。使用可信阶段/结构化结果或限定的预准入错误映射，不凭任意业务错误字符串认定无副作用。已 admission 并有明确成功/失败/accepted 回执按实际记录；只有已派发而结局不可确认才 unknown。启动后原 Turn 才失效，模型侧路由可失效，但真实启动/初始化事实、资源及可能副作用仍由 Host 记录和对账；不能把事后 rejected 回执覆盖已发生事实。禁止后台自动重放。
- Workspace 只依据明确受理的显式操作意图及实际 receipt 更新，未派发拒绝不改偏好；open 成功需真实打开证据，close 接受可记录关闭偏好与实际释放状态分离。启动后才失效/回执丢失时保留原意图与实际事实，按 H04 对账；后来撤权/卸载的当前授权优先，不让旧 epoch 覆盖新偏好。新代际不继承旧授权偏好。




## 8. Final Response、热空闲与冷休眠

### 8.1 本次认知活动何时结束

一次 Run 是 Driver 的一次采样/模型/Tool 轮次；认知活动可包含多个 Run，Task/异步 Job 是 App 业务对象，Session 是持久认知历史。正常结束条件：完整正常最终响应（V1 可信 finishReason=stop、有效最终文本、无待派发 Source Tool/未结算 Provider 工具单元）、响应及必要交接可靠提交、完整本地执行/Context 清理确认、没有可运行后续需求（含 armed debounce、pending、待许可、已准备/可准备 Pending、恢复需求、本地未决交付）。onModelFinish 和 idle 都不足以单独判定。

| Run 结算 | 后续调度 |
| --- | --- |
| tool-round | History Source 在完整可用 assistant/tool 单元可靠提交后发一次合并更新，Driver 正常申请下一轮；仅写 Tool 意图不提前触发；不把工具轮间 idle 当 Final |
| normal-final | 最终历史写入不自行触发；Host 仍必须按 §4.3 重查并安排剩余合格 Pending。无其他可运行需求才启动正常 HotIdle |
| input-skipped / managementOnly | 不替代可靠交接；有未处理责任时依据真实输入变化或有限恢复机会重试，否则明确 context_blocked；无需求且已有正常完成可回 HotIdle |
| 空 stop、截断/length/filter、失败、拒绝、取消、未提交响应 | 不是正常 Final；根据 §6.2.1 有界可诊断重试或明确阻塞，未完成责任保留；不因去重误跳过后自转 |
| cleanup-incomplete | 记录未释放/未静默事实，进入受控关闭/ResourceBlocked，不能作为普通 idle 或干净归还许可 |

**非正常结束也必须收敛资源。** 结算后不符合重试条件、重试耗尽或只剩不可运行需求时，记录阻塞/失败并启动有界异常/阻塞空闲回收（可复用 idleTimeout 计时机制，但不标为 normal-final），或直接进入 Closing；不能因为没有 Final 就无限保留 Resident/Worker。退避期间可安全释放热包，未来条件变化从持久责任恢复。若仍有在途本地执行/未交付事实，先走 §10.2 收敛/保留栅栏，不能用计时器强行宣告释放。正常休眠仍采用 Final Response + Idle Timeout；异常资源回收是确定性治理，不新增 Sleep Tool、强制 Reflection 或额外 LLM 自检。

Core/Runtime accepted/pending 并不自动证明存在独立持久业务 Job；只有 App 具备明确持久 Job/Outbox 与后续 Attention 契约，且本地执行静默/必要事实已可靠保存，才可独立等待，不持续占认知许可。其他 pending/unknown 必须在 H04 保留可对账事实，必要时先收敛本地调用；不自动重放、静默消费或认为业务完成。

### 8.2 Idle Timeout 与丢失唤醒

正常 Final 后使用 idleTimeout；非正常/仅阻塞需求的资源回收见 §8.1，不另加模型唤醒。V1 idleTimeoutMs 为显式可配置的空闲时限；具体生产默认值经评审/实测决定，测试使用虚拟时钟。HotIdle 仍保留资源包但不持 Run permit。有效可运行热/可靠需求立即取消 idle 计时并触发 Driver 自己的 pending/admission；Host 对原有剩余批次承担 §4.3 续跑重查，阻塞需求不无限延迟资源回收；普通 View 刷新或内部无意义状态通知不重置计时。已在运行的 Agent 收到新 Attention 不抢占当前有副作用的 Tool，只进入下一安全推理边界。

休眠决定与 Attention 受理/新 Run 准入必须共用短协调边界。建议使用内存 workRevision（每次有效需求、控制/epoch 变化递增）及持久 Pending 查询/事务，不要求将所有热信号都写入业务事件表。计时器捕获 epoch 和 revision，回调不能仅依赖旧快照。

```text
Normal Final + complete settlement + no runnable demand
  -> arm idle timer(epoch, revision)
new demand before cutoff
  -> cancel timer / retain demand / schedule next Run
timer wins
  -> under coordination: recheck epoch, actual Driver work state,
     control + durable eligible Pending + revision
  -> seal new Run admission and mark Closing
new demand after cutoff
  -> durable Pending remains; valid hot hint can be latched best-effort
  -> do NOT reopen while old ownership exists
  -> after actual release, recheck current authorization and demand
  -> queue same Agent once if eligible
```

可靠 Attention 的线性化点是受理事务提交；提交在 cutoff 前应使休眠检查失败，提交在 cutoff 后仍可靠受理，由释放后的再调度处理。commit 与队列通知之间宕机，由持久事实恢复。Run permit 等待取消/授予竞态要在相同协调边界内处理；已 armed debounce 不能假阴性。Host 为当前 Desktop 在打开 App 前安装轻量有效 Attention/生命周期监听，覆盖 Adapter 尚未订阅及关闭过渡窗口；在通常运行状态不复制热 signal，装配/Closing 边界可保留有来源的临时安装提示，由当前或后继 Host Source 送达（明确非可靠请求，不生成虚假 ACK）。关闭后旧 instance 信号不再有效；不能跨崩溃保证热提示，Helper 仍负责补偿。长期处于不可运行阻塞的 Pending 不应导致热资源永不回收；可关闭该包并保留阻塞原因，等待条件变化。

## 9. App 容量协调与动态打开

当前 Kernel 共享 WorkerCapacity，maxWorkers 默认 16，reserve/release 为真实硬上限；公开 IKernel 尚未提供容量读数。listApps() 可以看到 starting/running/closing，但不是精确 slot 计数（例如退出后槽位可能已释放而 Context 清理尚未完成）。建议将现有 WorkerCapacity.getReport 的必要只读 limit/total/state 通过 Kernel 公共入口暴露，不另造容量 Manager；不对外公开 reserve/release。若实现证明保守计量足够且不会长期阻塞已释放容量，也可用现有公开状态作为首验，不能读私有字段。

V1 采用简单的显式有限容量 + 受控打开入口 + 热 Idle 按需回收。具体 LRU/公平算法不是新增核心抽象；优先选择最长未执行且真正可安全关闭的 Resident（包括可安全释放的暂停包），不驱逐活跃 Agent。先由 Scheduler 原子取得被选者的关闭权并重新核查其 demand/permit/epoch，再关闭。没有可回收资源则等待或返回明确容量不足，不抬高无限上限、不自动取消其他业务 Tool。

- 冷激活前估计所需安装数，不足时先回收热空闲资源或进入 capacity-blocked；不能因估计失败就丢弃 Attention。一个 Agent 所需集合本身超过有限容量时，按当前必要目标及 Workspace 分批/裁减可选恢复 App；若最小必要集合仍放不下，报告配置/容量阻塞，不无限重试或饥饿其他 Agent。不能永久要求恢复所有历史打开 App 才允许处理一个可用目标。
- 所有 Host 自动 open 与 Native system-open_app 经 §7.3 真实派发准入。先检查原合法 registration 是否已 running/starting，复用当前开/启动中的同一实例时零新增槽位，不预约或驱逐。新启动可串行化准入短协调段登记预约；不持全局 Scheduler 锁跨 initialize/close。并发同安装启动只占一份真实预约/Worker；已反映为真实 reserve 的项不可重复扣减，未确认启动终结不可提前归还预约。真实 reserve 仍由 Runtime 执行。
- 运行中动态 openApp 不能让当前 Agent 等待自己或其他活跃 Agent 的认知许可；只在能安全回收的有限等待内准备容量。等待/落盘后在原绑定 Turn 的实际 dispatch 前复核所有准入条件（§7.3）。无容量且确定未派发时返回明确的预准入容量拒绝/可重试语义，不映射 unknown；已启动后失效保留真实事实。不能后台自动重放 Tool。冷/热可靠 Attention 目标准备发生在已获许可、进入 captureContexts 前；无容量则该目标 waiting_capacity，未使用许可归还，不循环发空模型请求。
- 实际关闭确认/容量释放及其他条件变化通知等待队列；必要时做有界确定性对账/退避（不调用 LLM）。不能仅从冻结 CloseHandle 猜测是否已退出；已有资源可能释放一部分，已真实返还的槽位可以被其他 Agent 使用，即使旧 Agent 仍有重建栅栏。
- maxConcurrentRuns、worker.maxWorkers、idleTimeoutMs、必要启动/关闭等待/技术重试与可靠受理上限是有限运行配置，不是由 LLM 调整的参数。Runtime worker.timeoutMs 已存在，Host 等待 deadline 不是替代其真实 close 语义。

## 10. 管理暂停、撤权、关闭与恢复协调

### 10.1 控制状态先于新准入

Scheduler 在实际 Run/模型传输/Tool/管理提交入口检查当前 epoch、ownership、AgentDefinition.enabled/退役、Operational Control、安装及 grant 等约束。控制变更与提交具有确定性顺序；管理员与 Watchdog 的限制分别保存，resume 不能自动解除其他原因。管理员 pause 不等于 Agent disable/uninstall；有效 Attention 可可靠积压，但不触发推理。

普通暂停：先关闭新的 admission gate，再持久化/确认控制事实，立即取消未获许可的等待并保留 pending；协调已经 admission 的工作，阻止后续新请求/Tool，必要时取消而不伪造外部未执行。Driver.pause() 只是停止下一 Run，不能拦截已运行的后续派发，必须配合 §6.3 真 gate。若需复用热包，待旧 Run 完整静默、更新上下文与当前控制许可后再重新准入；否则安全关闭。自动恢复不得因 Attention 清除 pause/restriction。ModelProfile/凭证、endpoint/model 或 AgentDefinition 的 instructions/modelProfileId 等变更须经受控 gate 与可靠配置提交、旧 Driver/必要 Source 收敛重建（§6.3），不就地复用旧 LLMConfig 客户端；无待办不因此自动唤醒。

**安装撤权/权限变更** 严格继承 H05 §6.1：同一协调边界立 Agent 准入栅栏 + 持久提交控制与待收敛记录 → Adapter.setAppEnabled(false) 使旧路由失效（update 不得误唤醒）→ 立即对禁用/卸载/toolsEnabled 降级/configRef 或实际权限变更的 starting/running/closing Run 发起或加入 beginCloseApp（先记录必要未决事实），与 Driver drain 协同等待完整静默及真实 resourcesReleased，不能先等待依赖该 App 关闭的 Tool 无限完成 → 注销/重注册获授权的安装、处理 grant/Attention/Workspace → H03 按撤权等级建立有效上下文 → 重新校验并允许新执行。撤权期间不需要整个 Host 停止；目标 Agent 未安全收敛则保持限制。H04 负责重启时先恢复控制栅栏再激活。

标准撤权保留既有合法历史；敏感净化干净 Session 还需阻断污染的 Memory/Knowledge/静态供给；若 PTC 启用，必须证明旧 Console/变量/对象和相关本地执行不可被后继使用，关闭或等效隔离旧环境，失败则保持 gate。Native-only 首验不承担 PTC 完整实现。

### 10.2 关闭执行包的确定性顺序

正常冷休眠/资源驱逐在已静默时执行；主动取消、撤权、失败激活、Host shutdown 也走同一资源收敛原则。关闭可重入并合并为当前 epoch 的一项关闭协调，不重复构造 CloseHandle 或释放别人的所有权。

1. 原子关闭新执行 gate，标记 Closing；保留 durable Pending、当前 Workspace（不把资源关闭当用户偏好）、已取得资源及未决事实。取消排队与 debounce，永久 seal 旧 Driver 后续执行能力；显式处理未认领许可。
2. 正常路径先 await Driver 完整 drain/结果交付，释放 Adapter/Source（含 await dispose）。按 §6.2 汇总所有采样/反馈/原始在途执行和释放阶段的失败/未确认事实（包括 Adapter 诊断 issues），重复 release/末次空集合成功不覆盖先前失败；取得对应资源新的真实释放/隔离证据才清除。若在途 Tool 或 Context 必须借 App/Turn 关闭才能收敛，先保留必要未决事实并阻止新派发，然后受控发起必要关闭/失效以打断旧路径，与 drain 协同等待；不可先无限 await 一个需要资源关闭才能完成的 Promise。取消不意味着外部操作撤销。
3. 使用原始 Desktop.beginClose（或撤权范围内 beginCloseApp）与真实 CloseReport；保存 unresolvedInvocations、failures、resourcesReleased。CloseHandle.wait deadline / completion settled 均不保证释放。旧报告冻结，重新 beginClose 或等效公开释放证据核查；不轮询旧 inspect，不盲目 createDesktop 试错。长期失败进入 ResourceBlocked，按有界退避/上限核查，必要时通知有权管理员。
4. 若旧 Driver 已永久 seal 且完整本地静默、交付/未决事实符合可靠恢复条件，可归还其认知许可，即使其他 App 资源仍未释放；若尚有能继续执行的本地 Run/回调则不得归还。实际 App 槽位由 Runtime 释放。只有确认所有相关旧实例/Context/资源已收敛、持久控制与关闭事实一致，才释放 Agent ownership，进入 Dormant；未确认的资源保留栅栏而不阻塞其他健康 Agent 的可用容量。
5. 清理后重新查询当前 grant、Pending、控制和最新热过渡提示；有合法可运行需求则入队一次。旧 epoch 回调不能释放新包资源或改写新状态。若只持有 blocked demand，不无限尝试激活。

### 10.3 Host 重启与 shutdown

H04 的恢复是运行前置条件而不是 Scheduler 替业务恢复：取得数据空间独占 → 加载 Registry/Workspace/Operational Control/撤权待收敛和执行日志 → 校验旧资源/Backend profile 与必要恢复事实 → 重建可运行 Ready Queue → 启用 admission。正常 Dormant 无待办不唤醒。只有中断认知、未决执行、待交接 Attention 或需要确定性关闭核查的 Agent 被相应协调；不为系统扫描周期性调用全部 Agent。需要认知恢复时由 Host Source 提供 Crash Note（H03/H04），Agent 通过当前 App 状态核对，Host 不推断业务结果或自动重放 unknown。首个可靠恢复 profile 为受控 Node Worker + Native；command/custom/独立子进程无退出或等效隔离证明时阻止自动重开，不由 Host 接管第三方 Helper。

Shutdown 先停止新的可靠受理（或明确可重试拒绝），已 ACK 的事实不得丢弃；关闭准入、取消/收敛队列和所有活跃/部分装配包，保存未决事实，确认实际 Kernel 资源释放后关闭存储及所有权。无法正常释放时报告未确认退出，不声称成功；若进程被外部终止，重启依据 H04 恢复约束，不能只凭新进程获得数据空间锁就启动旧外部执行器。Host 进程外启动/监督由部署方负责，不额外建设 Event Manager。

## 11. H03 / H04 / H06 的交接契约（阶段二联合评审）

| 归属 | H02 要求的输入 / 输出边界 |
| --- | --- |
| H03 Session/Context | 当前 Session/可信 Instruction 与 Host Notes；临时 Attention 采用防 recoveryHistory 混入的 projection 或等效契约；按最终实际逻辑请求生成 coverage manifest，绑定返回响应，managementOnly/独立 Compaction 零业务 coverage；History Source 完整 Tool 单元提交后发更新、Final 写入不自唤醒，Host 负责剩余 eligible 批次续跑；Compaction 复用当前许可、不递归申请或新 Turn，仍过实际 transport gate；标准撤权与敏感净化不恢复旧授权。 |
| H04 Persistence/Recovery | 可靠受理+授权+去重原子提交，Pending/阻塞原因/有界重试恢复及有限保留；epoch/控制栅栏与撤权事实；真实派发前显式生命周期意图、未派发拒绝/已派发/失效后的实际 receipt 对账；仅产生该可接受响应的 request correlation/coverage 与响应、必要 Tool 意图同提交；空/异常/未提交响应不交接；执行事实、unknown、累积清理证据、checkpoint、恢复/清理。管理逐调用证明/防重放、创建限额及当前目标权限复核，严格 v9 下的可实现路径。 |
| H06 Watchdog | 只采用同一实际模型传输准入与持久 Operational Control；统计每次实际请求尝试（非一次 Adopt），软 Note 和硬限制；不额外添加业务/任务监控规则。 |
| P01 / A04 | Versioned Static View 的有效来源/版本与撤权失效由 P01；Memory By Agent 稳定空间，不随 installation incarnation 重置；敏感净化不可重新注入旧供给。 |
| A00 / A01 / 各 App | 可靠 Attention 的业务 Outbox、原 grant 绑定、重试/补偿、业务权限与持久结果；管理操作是普通 AOTUI App，需可信当次调用准入；Calendar 的定时 Helper 自行管理。 |

上述接口在 H02 R2 中确定运行语义，H03/H04 具体 Schema、签名及事务选择还未冻结。若发现联合设计不能满足这些不变量，应显式修订 H02 并重新评审，而不是由下游悄悄改变准入/消费语义。

## 12. 验收矩阵（D01 必须继承）

使用可控时钟、fake Provider/Source、真实 Runtime 探针 App、故障注入和持久存储重启测试。区分单元契约与真实集成，不依赖任意 sleep 时间推断正确性。

| 编号 | 故障/场景 | 必须成立的结果 |
| --- | --- | --- |
| T01 | 两 Agent 并行，同一 Agent 多次 trigger/Attention；maxConcurrentRuns=1/2 | 同身份单 execution/Run；FIFO 安全边界轮转，等待者不持 Turn/许可，不超全局上限 |
| T02 | HotIdle 释放许可；等待 permit 时新 update/explicit；pause/cancel/grant 竞态；暂停后 resume | pending 在等待中不消费且保持 explicit；同批更新合并、未使用 token 幂等归还，resume 正常重新入队；无重复扣减/无冗余轮次 |
| T03 | Debounce 武装期间 idle cutoff；持续高频合法更新；Final/Closing 前后新可靠与热 Attention；drain 退出与 update 竞争 | 首信号 maxWait 内进入 FIFO（不保证立即获许可）；截止前取消休眠、截止后可靠 Pending 保留；旧资源释放后一次再调度，无最后一轮丢失 |
| T04 | 正常 Final、Tool round、空 stop/截断/length/filter、响应提交失败及相同签名重试 | 只有接受并提交的请求成为成功去重基线；有界显式重试不被误跳过，无待办/耗尽时关闭或有界回收 Resident，不盲重放已派发 Tool |
| T05 | ACK/队列通知丢失、重复并发、重启；A/B 均先于激活到达、批次=1、首轮无 Tool 后无新外部事件 | 可靠 Pending 可恢复；按主体幂等；A 交接后 Host 明确续跑 B，不能因 Final 不自唤醒而停滞 |
| T06 | 第一次请求含 A 后溢出失败，重建 managementOnly 不含 A 后成功；recoveryHistory 偶然含 Note；独立 Compaction；未发/剔除/落盘失败；批次后新请求 | 只提交产生该响应的实际请求 coverage；managementOnly/Compaction 零业务交接，A/新请求仍 Pending；异常响应/相同输入有界恢复或阻塞，不 busy-loop |
| T07 | 旧 grant 的迟到首次请求；同一安装重新授权；同名卸载重装；授权与受理/投递竞争 | 验证原 grant 与 incarnation，不用新凭证重签旧请求；拒绝旧首次/重复请求，独立有效目标不误伤 |
| T08 | 冷/热 Attention 含 running X 和容量不足/启动失败 Y；目标自动打开；多次 getContext/fit/feedback | 预备在许可后、采样前一次有界执行；X 正常交接，Y 不进入业务 Note/coverage，waiting_capacity/app_unavailable 保留；无其他合法工作不发空 LLM，真实条件变化再调度 |
| T09 | App 已打开后 Driver 构造 Source 订阅抛错；Desktop 创建已登记但返回失败 | 部分资源逐项归属与回滚，已受理请求可追踪；未释放同 Agent 不重建，其他 Agent 可用真实释放容量 |
| T10 | 热 Idle 占满 Worker；运行中动态 open 等容量/落盘时原 Turn 失效；并发同安装/已打开复用；容量预拒绝 | 不超上限、只安全回收；等待后失效初始化次数为 0；running/starting 复用零新增预约；确定未派发的容量拒绝为可识别 rejected/failed（非 unknown），不自动重放 |
| T11 | 显式 open/close 真实派发前失效、已启动后 Turn 才失效、关闭临时 appId 消失；自动休眠/驱逐/异常关闭 | 预拒绝不改偏好；真实已启动/关闭意图与 receipt 不被事后失效覆盖；捕获原代际，真实 Run 与偏好分离，当前授权优先，不误删恢复清单 |
| T12 | thinking closeToolTurn 立即返回；feedback release 首次失败随后空集合 release 成功；Adapter cleanup issues；Tool unknown 后原本地执行仍回调；响应/Tool 提交异常留旧 toolTurn；冻结 close report | 累积所有本地清理/交付事实；失败旧 turn 正确结算/清引用；不能因最后 Promise 成功或 unknown 误报静默；有新释放/隔离证据才归还许可/ownership，实际槽位可被其他 Agent 使用 |
| T13 | 热 Idle/运行中撤权、慢 Tool 依赖 App 关闭才结束；Adapter.update；toolsEnabled/configRef 变化；resume/Watchdog 并发 | 先 gate+持久控制，再 Adapter 失效并及时发起相关 beginCloseApp，与 drain 协同；确认真实释放后才重注册/准入，其他限制不清除 |
| T14 | 共享 Profile 撤权/轮换、endpoint/model/Instruction 改变、Provider retry 与 env fallback；maxConcurrentRuns=1 的 Run 内 Compaction | 每次真实发送检查授权/版本与显式凭证；受控重建旧 Driver/Source；压缩复用当前许可，不自死锁、不交接业务 Pending |
| T15 | 管理 App 只有长期实例凭证，无当次证明；旧/后台同参数 callback、租约重放、提交前撤权、既有管理 Agent 提权 | 无可信当次真实派发绑定即拒绝；验证 v9 不兼容扩字段、或受控协议/无 wire 方案的真实证明；H05 目标权限/限额原子生效，不新增 Tool Source |
| T16 | Host 崩溃有 pending/unknown、未完成撤权、正常休眠 Agent；外部旧执行器未验证退出 | 控制先恢复，不全员唤醒；可靠 Crash Note/未决事实；未知旧资源阻止自动接管 |
| T17 | 受控 PTC profile 的净化（如以后启用） | 旧 Console 值不可访问；未采用 reset/清理失败仍阻止准入；Native-only 首验独立 |
| T18 | shutdown 与新受理、关闭失败并发 | 不 ACK 未提交请求；已受理可恢复；真实资源释放与数据空间所有权顺序明确，不假报关闭 |
| T19 | 多 Worker/独立 SQLite + Host 事务与强制退出 | 继承 H01/D01 的实际原生模块稳定性验证；仅源码阅读不足以通过 |

本篇尚未运行这些测试。后续实现必须优先用真实契约测试证明新增 Driver 能力不破坏现有默认 consumer，新增通用 API 遵守各包依赖边界。

## 13. R2 设计取舍与待联合确认

本轮提交 Reviewer 重点挑战：

1. **Run permit 模型：** 是否可以用少量可选 Driver managed work-loop 扩展获得可靠准入、work state 与完整 drain，同时保持原 Source/pending/runInFlight 循环？冷激活首次许可、热驻留与等待取消是否无死锁或重复所有权？
2. **可靠 Attention：** Pending 记录 + 按 Agent 合并 Ready Queue + 实际输入 coverage/可靠响应提交的认知交接是否足够简单且不丢唤醒？原 grant、冷目标 App、预算剔除及重启是否明确？
3. **资源协调：** 单 Kernel 显式有限 Worker 上限、受控公开 Desktop lifecycle facade、按需回收热 Idle 与真实关闭证据是否可实现？若确需通用 Runtime 扩展，应限定在可证明缺口；不要预建复杂资源管理器。
4. **跨层边界：** H05 的撤权/逐调用绑定/真实 Provider 重试 gate 是否被落实，H03/H04 的提交、Session 与恢复契约能否衔接？请指出必须在 H02 修正的阻塞与可合理留给 H03/H04 的实现细节。

本篇选择是 Architect 的 R2 候选方案，不代表 Owner 已确定全部接口、数值或实际后端；H01/H05 已经冻结的约束不得被这些候选接口绕过。阶段二最终仍需 H02/H03/H04 联合一致性审核。当前仅创建设计文档与索引状态，未修改源码、创建新 Host package、运行测试或实施权限/调度改动。

## 14. 双 Reviewer R1 审核处置与复审门槛

R1 原始送审 SHA-256：`c47aee1426f73bd9de790857cf6171c57af22ede4f18afd70473cfae20e52bdb`（350 行）。Astra REQUEST CHANGES：0 P0、4 P1、2 P2、0 P3；Carbon APPROVE WITH CONDITIONS：0 P0、4 P1、3 P2、1 P3。双方均认可单 Driver、完整 Run permit、五主状态、独立 Operational Control、持久 Pending 与按 Agent 合并 FIFO、Worker 容量分离。以下合并裁定是设计修改，不代表 Reviewer 已复审通过。

| 合并项 | 来源 | Architect 裁定与 R2 落点 |
| --- | --- | --- |
| C01 等待许可/Pending/防抖饥饿 | Carbon P1-1；Astra P2（持续更新） | 接受。§5/§6.2：许可前不消费 pending，暂停取消等待、explicit 合并，首信号 maxWait，单次 run 而非整 drain 持证；T02/T03。 |
| C02 批次续跑与目标就绪 | Astra P1-1；Carbon P1-4 | 接受。§4.3/§5/§8/§9：Host 在提交/结算/解阻后重查合并续跑；许可后、采样前有界准备目标，按 ready/blocked 分流，getContext 无 open 副作用；T05/T08。 |
| C03 请求响应/coverage 精确关联 | Astra P1-2；Carbon P1-4 | 接受。§4.3/§6.2–6.3/§11：最终实际输入与产生响应的逻辑请求对应；溢出重建新关联，传输重试复用逻辑关联，managementOnly/独立压缩零业务 coverage；可等待响应提交屏障；T06。 |
| C04 生命周期派发与错误事实 | Astra P1-3；Carbon P1-3 | 接受。§7.3/§9：公开委托保留身份，但有等待的操作必须在绑定原 Turn 的真实派发边界增加最小 hook；等待后重查，可信预拒绝与已派发事实分开，关闭前捕获安装身份，复用免预约；T10/T11。 |
| C05 完整 drain/累积清理事实 | Astra P1-4；Carbon P1-1（toolTurn） | 接受。§6.1–6.2/§10.2：累积失败与原执行回调、失败 toolTurn 结算，不以重复 release 成功证明静默；T12。 |
| C06 异常响应、去重和资源回收 | Carbon P1-2；Astra P2（异常重试） | 接受。§6.2.1/§8：成功去重基线后移、有限同输入重试、阻塞与异常关闭闭环；不重放已派发副作用；T04/T06。 |
| C07 管理逐调用证明 | Carbon P2-1 | 接受问题，限定候选方案。§6.3/§11：v9 严格字段无现成透传；受控单飞行租约须证明当次真实回调绑定而非只有实例凭证/同参数匹配，否则协议扩展或禁用自主管理；T15。 |
| C08 配置更新/Compaction 许可 | Carbon P2-2 | 接受。§5/§6.3/§10.1：当前配置版本/实际重试 gate，受控重建，Run 内压缩复用 permit 且不生成业务 coverage；T14。 |
| C09 grant 元数据与撤权并发 | Carbon P2-3 | 接受。§4.1/§10.1：签发时导出明确代际/grant 绑定（可编码在凭证中），不授管理查询权；Adapter 失效后及时发起关闭，与 drain 协同；T07/T13。 |
| C10 Tool 轮次防抖延迟 | Carbon P3-1 | 接受为实现优化。§6.2：可减少 Tool 提交后的防抖空等，不改变 FIFO、许可与待办合并契约。 |

复审重点为 C01–C06 是否形成可判定的运行不变量，C07–C10 的跨层边界是否无遗漏。H03/H04 具体消息/事务/存储与调用证明方案尚未冻结；三篇联合审核时须验证上述交接。H06 阈值与 P01 版本协议仍各自设计。H01/H05 冻结原稿字节不变。当前 HEAD 342953d6，工作区既有 34 个已跟踪变更未触碰。本轮仅修订 H02 和索引，未运行测试、未修改源码或开始实现。
