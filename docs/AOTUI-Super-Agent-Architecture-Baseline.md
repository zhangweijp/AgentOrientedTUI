# AOTUI Super Agent — 架构设计基线

> 为 Agent 构建一个持久存在的数字工作世界，而不是构建一组只能被调用的 Agent 工具。

- 日期：2026-12-08；2026-12-09 更新 Watchdog V1 范围（W01）；2026-12-10 同步 Owner 确认的应用层 All in One 方向（AD-010）；同日同步 AD-020–025 已确认产品默认策略
- 状态：架构方向基线，供下一阶段详细设计使用；不是最终技术规范或已实现功能清单。
- 来源：[完整设计讨论纪要](noise/AOTUI-Super-Agent-Design-Notes-2026-12-08.md)（818 行，§1–25），以及随后确认的仓库内开发决策。
- AOTUI 源码阅读基线：commit `342953d6`。已有能力与待开发能力分别标明；本次整理未重新运行测试。
- 阅读规则：**已确认**为作者接受的架构方向；**工程约束**为依据现有契约和可靠性推导出的设计边界；**建议/待定**为后续设计时评审的实现选择。早期与后续决策冲突时以最新决定为准。

本文只保留对后续设计有价值的目标、边界、关键机制和决策理由，不整理 Backlog、不重复课程过程、不提前冻结数据库 Schema、API 签名或目录结构。原始纪要保留，作为设计演进及详细源码依据。

## 1. 产品愿景与设计原则

**已确认：** 每个 Agent 是拥有稳定身份、职责、个人记忆和独立 Desktop 的数字员工。Agent 通过安装 AOTUI Application 获得感知及操作能力，通过共享业务对象与其他 Agent 协作。Super Agent Host 是通用的长期 Agent 运行环境；数字公司是建立在它之上的一种应用形态，而不是写死在平台中的组织模型。

目标是在授权边界内降低人类注意力成本，使 Agent 具备连续性（Continuous）、生产力（Productive）、主动性（Proactive）与持久性（Persistent）。任务不要求人类一直在线；等待外部结果时无需持续推理；进程重启不应使 Agent 失去身份和已提交的工作。

基本原则：

- **语义不确定性交给 LLM，确定性的状态、授权、调度和约束交给 Code。** Router 自主做业务判断，App 验证业务规则，Host 保证运行秩序。
- **Application 是业务边界。** 平台不理解 Chat、Task、Memory 的具体业务语义，不构建全知的中央业务 Engine。
- **身份、认知与业务生命周期解耦。** Agent 的连续性比 Session ID 的连续性重要；Task 不等于 Session，Thread 不等于 LLM 对话历史。
- **优先使用现有 AOTUI 契约。** 仅在真实能力缺口处扩展；不将旧 Host 的单用户、单任务、单 Session 设计视为新架构前提。
- **最小抽象、真实闭环。** 先实现可靠的最小机制，不为未经验证的规模或功能提前建立通用框架。关注任务成果、质量、响应速度、资源消耗、恢复可靠性以及人类介入成本。

## 2. 系统边界与总体架构

```text
Human / Authorized Administrator
             |
      Management Interface
             |
      Super Agent Host  <----- Universal Attention API
      |  Identity             ^   (authorized, durable)
      |  Scheduler            |
      |  Session/Persistence  +--- Application-owned Helpers
      |  Recovery/Watchdog         / external integrations
      |
      +-- Agent A -> Driver + Adapter -> Desktop A -> Installed Apps
      +-- Agent B -> Driver + Adapter -> Desktop B -> Installed Apps
      +-- Agent C -> Driver + Adapter -> Desktop C -> Installed Apps
                                         |
                                  App-owned business services
                                  (shared where authorized)

AOTUI Core / Runtime / SDK: generic application interaction infrastructure
```

| 层次 | 主要责任 |
| --- | --- |
| Super Agent Host（新开发） | Agent 稳定身份与配置、App 安装分配、Session 持久化、可靠 Attention、跨 Agent 调度、休眠/恢复、最小 Watchdog、管理权限 |
| Agent Driver / Adapter（复用、按缺口适配） | 单 Agent 认知循环、模型调用、上下文组装、Tool 执行、Projection、运行中 Attention 的合并与呈现 |
| AOTUI Runtime / Core / SDK（复用） | 多 Desktop、App 执行实例与后端、Frame/View/Snapshot/Ref/Tool、Turn 与交互授权、资源释放 |
| Application / Business Service | 业务状态、领域权限、事务/幂等、通知策略、共享业务数据与独立后台 Helper |
| Human / Router / Execution Agent | 授权和组织目标 / 业务管理与决策 / 专业执行与自我学习 |

**关键边界：** Host 不保存 Chat/Task/Knowledge 等业务对象的副本，不管理外部业务事件、订阅、连接或 Helper 进程；不要求外部服务适配 AOTUI。Runtime 管理应用交互，不等于认知 Scheduler。业务服务可独立替换，Host 应仍可工作。

**仓库决策：** 在现有 AgentOrientedTUI 仓库内开发新 Super Agent Host。建议新增独立 `super-agent-host/` package，保留旧 `host/`；通过明确的包接口复用现有能力，避免把新业务逻辑侵入 Core/SDK/Runtime。目录名与依赖组织方式留到详细工程设计确定。

## 3. 数字组织与 Application 协作

### 3.1 组织结构

**已确认：** 采用 Chief Router → Department Router → Execution Agent 的三层责任结构，沟通与信息访问可以是网状的。组织层级是应用和配置层的选择，不由 Host 硬编码。

- Chief Router 是面向人类的主脑，负责全局目标、战略、优先级、跨部门协调与验收，而非只做消息转发。
- Department Router 负责专业领域的决策、任务拆解、委托、协调、验收与员工指导。
- Execution Agent 独立规划、执行并验证工作，遇到阻塞或超出授权的决策时请求协助。
- Router 应把长期专业工作委托给独立员工，保持自身注意力。分派目标、背景、约束和验收要求，而非微观控制全部执行步骤。
- 职责明确时可直接委托；责任不明确时可先协商。正式任务责任由 Task App 记录。具体直接分派/公开认领产品流程待 App 设计。
- 部门需要增员时向 Chief Router 申请，不自行无限创建 Agent。Chief 的实际管理权限由人类配置。

**信息呈现：** 不同角色关注不同维度，而不是高层简单获得更多文本。Chief 关注目标、风险和关键决策；Department Router 关注部门工作、负载和专业决策；Execution Agent 关注任务细节与证据。权限允许时均可下钻原始事实。展示过滤不等同数据授权。

### 3.2 业务协作

| 业务领域 / 能力 | 核心责任 |
| --- | --- |
| Organization | 员工、角色、职责、部门和汇报关系 |
| Chat | 私聊、群聊、Thread、讨论与通知 |
| Task | 持久化目标、负责人、状态、成果与验收 |
| Memory | 按 Agent 隔离的个人认知与经验 |
| Knowledge | 共享知识、主动贡献、部门审核及指导 |
| Project / Calendar / 专业 App | 按需提供项目、未来工作安排、领域工具；不要求首批独立实现全部 |

**已确认：** Chat 与 Task 第一版解耦，不强制绑定 Thread，不自动把聊天转换为 Task，也不在创建 Task 时强制创建会话。Agent 可在统一协作 App 内独立使用两个领域，通过稳定业务 ID 交叉引用。Chat 表达意图与沟通，Task 记录正式责任；两者都可独立产生 Attention。

**已确认的产品方向（AD-010，Owner 本轮再次确认）：** All in One 不只共享业务数据、身份和服务，还统一协作产品与交互层；不再要求 Organization、Chat、Task 各自安装为独立 AOTUI App。核心协作领域由统一 Office / Business Suite App 承载，减少同轮暴露的 Tool、反复查找、App 间导航及重新观察的成本。Calendar 依 AD-011、Knowledge 随 E1 交付纳入 Office；Memory 按 AD-020 作为独立私有 App，与 Office 并列安装。C0 为 Organization/DM/Task（含 cancel_task，AD-025）；C1/E1 排期仍待确认。领域职责、业务事务、对象 ACL、租户与个人 Memory 隔离仍独立；App 交互边界不等于物理库/服务部署边界，不将业务服务内嵌为 Host 中央 Engine。具体产品范围、角色化 View/Tool、领域及共享可靠性契约以通过审核并合并的 A00–A06 为权威；部署选型仍待实施证明。阶段四按极简且足以支撑真实 Agent 工作的 MVP 审核，先验证工作旅途，再确定最小交互面；不为了数量目标引入万能 Tool。见 [A00](apps/00-business-suite.md)、[决策记录](decisions/application-architecture.md)及[阶段四审核准备通知](noise/A00-A05-Review-Brief.md)。此更新仅替代原多独立协作 App 产品方向，不修改冻结 H/P 契约。

**有价值的业务约束：** 需求改变时更新 Task 并通知相关 Agent；业务版本与权限应在操作和验收时校验，避免旧成果自动覆盖新要求。Task 状态不能由 Final Response 或 Chat 确认替代。Router 依据目标与成果决定验收。普通回执由程序提供；选择性 Attention（如发送者明确请求对方关注）是候选 Chat 设计，不是已定 Tool Schema。

## 4. Agent 身份、执行权与生命周期

| 对象 | 语义 |
| --- | --- |
| Agent Identity / Definition | 长期身份、角色、Instruction、模型及授权配置 |
| Desktop Identity | 与 Agent 稳定关联的工作空间 |
| App Installation | 可持久化的应用安装和可信配置 |
| App Instance | 一次打开的执行实例；重开产生新 instanceId |
| Session | 持久化认知交互历史的组织单元，可归档/续接 |
| Active Mind / Driver | 当前实际执行的认知主体 |
| Turn | 一次 AOTUI 观察、采用、调用与释放的交互周期 |
| Task / Thread / Job | App 管理的业务对象，其生命周期独立于认知运行 |

**已确认：One Agent, One Active Mind。** 同一时刻，一个 Agent 最多有一个代表其身份执行的活跃认知循环；允许不同 Agent 并行、同 Agent 多个待办、历史 Session 和异步 Job。优先组织级并行，其次异步 Job，不在第一版实现同身份并行分身。

原因：同身份多认知主体会引发消息重复消费、责任冲突、事件放大、记忆并发与额外协调。保留多个历史 Session 不意味着多个活跃认知主体。

**已确认：Final Response + Idle Timeout。** LLM 正常返回最终文本且无待执行 Tool 时，本次认知活动可以结束；若持续不活跃达到配置时限，进入冷休眠。不需要显式 Sleep Tool，也不强制休眠前 Reflection。

```text
Dormant -> Restoring -> Running -> Idle -> Suspending -> Dormant
                         ^        |
                         +--------+  new Attention
```

这是候选逻辑状态图。Queued、Paused、恢复失败等状态和执行权的具体建模留待详细设计。Idle 可保留 Driver/Desktop/必要 App 以减少频繁启停；冷休眠可释放实际资源，但保留逻辑身份与业务数据。注意力等待、正常休眠和异步 Job 并不等于故障。

**工程约束：** Driver 的 idle 也会出现在 Tool round 之后及错误清理之后；不能仅凭 idle 或无 Tool Call 判定正常结束。需结合正常 Model Finish、待处理更新、执行/结果交付及持久化 Attention 判断。Final Response 不意味着 Task Completed，也不要求自动给其他 Agent 发送聊天消息。超时与新 Attention 的竞态必须由确定性协调解决。


## 5. Attention 与 Scheduler

### 5.1 Attention：通用唤醒边界

**已确认：** App 决定何时请求 Agent 的注意力，Host 决定如何可靠地调度 Agent。不建立中央外部 Event Manager，不管理第三方订阅和业务连接，不强制 MCP Events，也不要求 SDK 提供后台 Service 生命周期。

区分业务状态变化、业务通知与唤醒请求。普通 View 更新不必触发 LLM。Attention 是认知调度提示，不是业务消息的存储或交付证明。

- 热路径：运行中的 App 保留现有 SDK `requestAttention()`；复用 Driver Adapter 的 Attention 呈现与单飞行调度。
- 冷路径：第三方开发者自行实现和部署 Background Helper，即使对应 App Instance 已关闭，也能通过通用 Host Attention API 请求唤醒。
- Helper 可按外部账号、租户、安全域、连接及容灾需求部署，一个 Helper 可以服务多个 Agent；不按 Agent 或 App Instance 数量强制启动进程。
- Helper 先可靠保存业务数据，再请求注意力；App 恢复时自行读取最新业务状态。Host 不需要接收或理解飞书消息等业务 payload。
- Agent 在空闲时完全休眠，既响应外部事件，也可以通过 Calendar/定时类 App 主动安排未来工作（A+B）。定时业务逻辑属于 App；Host 不周期性唤醒所有 Agent 检查业务。

候选冷唤醒入口：`requestAttention({ agentId, installationId, requestId })`，通过可信本地 IPC/CLI 等暴露。稳定身份用于寻址；调用方身份与目标授权必须独立验证。具体字段与传输未定。

```text
Business event
  -> App-owned durable data + pending notification
  -> Attention API (authenticate / authorize / persist)
  -> ACK: reliably admitted
  -> Scheduler (merge / queue / acquire execution ownership)
  -> Restore Agent + required Apps
  -> Fresh Projection and Attention Notice
  -> Agent reads and handles business data
```

**工程约束：** ACK 表示 Host 可靠受理，不表示 Agent 已读、业务处理成功或任务完成。允许重试与合并认知请求，但不能丢业务待办；应用自身的业务去重、可靠 Outbox、补发与授权仍由应用负责。现有热路径是内存通知，不直接提供跨重启的可靠 ACK，需要在 Host/App 集成时明确可靠性边界。整个 Host 停止时需由外部进程管理器或 socket activation 等机制启动；至少有一个监听方保持可用。

### 5.2 Scheduler 最小职责

**已确认：** Scheduler 只管理认知运行，不做业务任务分派。

| 职责 | 必须解决的问题 |
| --- | --- |
| Attention Admission | 授权、可靠受理、持久化与合并唤醒 |
| Execution Ownership | 同一 Agent 不得有两个活跃认知主体 |
| Ready Queue | 等待运行的 Agent |
| Concurrency Limit | 全局活跃认知配额，与 App Worker 容量区分 |
| Lifecycle Coordination | 恢复、运行、空闲计时、暂停、资源释放 |

运行中的 Attention 优先复用现有 Driver/Adapter：在安全推理边界感知变化，Agent 自己决定继续、切换、重新规划或委托；不自动开启同身份第二个 Loop。权限撤销等硬性系统操作由执行层强制实施。

**必须保证的调度不变量：** 新请求与休眠检查原子协调，关闭期间请求不能丢；旧执行权未安全释放时不启动第二个主体；重启能发现已可靠受理但未得到后续调度的请求。可采用持久 generation、ready 状态或等价机制实现（具体方案未定）。被暂停或隔离的 Agent 不应因普通 Attention 自动绕过限制。

## 6. 上下文与记忆

### 6.1 上下文的三个性质

| 信息区域 | 设计语义 |
| --- | --- |
| Static / Stable Prefix | App Instruction、Resident Memory 等重要且低频变化的信息；已呈现版本以追加方式保留 |
| Session History / Active Tail | 已发生的交互事实、当前推理所需的未决交互；可安全压缩 |
| Dynamic Projection | 当前 App Views、业务状态及有效 Tool/Ref；随新观察重新构建 |

Context Window 是当前认知资源，不是所有业务信息的存储位置。利用 App View 逐级展开、查询、收起，按需感知事实；Tool Result 保留操作结果、必要的执行事实和引用，不默认把完整业务页面复制进长期历史。

现有 Driver ContextRegion 为 static/session/projection，最终输入还有 active tail 的组装语义；上表是设计性质分类，不要求额外创建新的 Context Region。Attention、Crash Note、Governance Note 可使用可信 Host 输入，不需要成为永久记忆类型。

**业务 ID 与 Ref 共存：** App 可在对象 label 中展示语义 + 稳定业务 ID，例如“修复登录问题 · TASK-042”。Ref 用于当前 Turn 的对象选择；业务 ID 可用于跨 Session 查找及持久化引用，具体 Tool 是否支持 ID 由 App Schema 决定。持久 ID 不自动授予权限，不增加框架级跨 App Ref 协议。

### 6.2 Memory By Agent

**已确认：** Memory 是独立私有 AOTUI App（AD-020），按 Tenant × 稳定 Agent Identity 隔离；不由 Host 自动管理记忆，不共享所有 Agent 的个人认知。

- Stored：持久记录，可搜索。
- Recall：临时召回到动态 View，可释放而不删除记录。
- Resident：重要常驻记忆，使用 Versioned Static View 呈现。
- 保留现有 search/read/write/update/pin/unpin/remove/forget 的业务语义；不另造一种 Static Memory 业务类型。
- 增加 `reason` 表达记忆价值或认知依据，不强制 What/Why/How 三段结构；来源与版本仍有价值。新写入 reason、旧数据迁移与 Resident 细节以 A04 为准。
- 第一版由 Agent 自主判断何时记忆、召回、常驻、修订和贡献知识。通过 Instruction 与 App 指南引导；不强制 Reflection Note、自动记忆整理或休眠前额外推理。

不要将 Chat、Task、GitHub 等可查询业务状态大规模复制到 Memory；长期记忆优先保留经验、判断依据、偏好、有效策略以及可追溯业务引用。

**组织知识：** Agent 主动贡献 Knowledge，部门 Router 审核并给出指导意见，Agent 按需要修订。共享 Knowledge 与个人 Memory 分离；审核后的经验也不会自动升级为强制 Policy。审核、权限和发布由业务 App 负责。

### 6.3 Versioned Static View（关键设计方向）

**已确认：** Static View 定义收紧为重要、长期稳定、低频变化的内容。主要用例为 App Instruction 和 Resident Memory。内容变化时版本 +1，追加新版本，不修改已有稳定前缀；LLM 对同一逻辑 View 优先采用最新版本。Compaction 或上下文重建时，仅呈现当前有效最新版本。

建议的协议不变量：

1. 稳定逻辑 View key 跨实例重启，版本单调、可持久化，仅内容或有效性变化才产生新版本；比较范围限于同一来源与 key。
2. 旧版本在正常追加阶段可暂时存在，程序应知道其已被替代；压缩后不保留旧版本为当前知识。移除、unpin、forget、卸载、撤权需有失效机制；敏感信息撤权不能仅靠 LLM 忽略旧正文。
3. 静态呈现以只读文本为主，操作入口与授权来自当前 Turn，不能将历史 Ref/Tool grant 固化在静态前缀。
4. Resident 集合整体版本化或逐条版本化尚未选定。应用记录 revision 和 Static View version 不必等同。

动机：让重要记忆真正常驻认知，同时兼顾内容更新与稳定前缀缓存机会。缓存收益取决于具体 Provider 与输入排列，不作性能保证。

**当前能力缺口：** 现有 SDK 的 `staticText` 为初始化声明文本，Adapter 以内容去重并支持 resetStaticPresentation；尚无运行中更新、稳定 key + version、失效与只重建最新版本的完整协议。现有 Resident 是动态 View。该方向需要后续详细设计，不应被误认为现有能力。

## 7. 持久化、崩溃恢复与清理

### 7.1 Persistence 与 Session

**已确认：** 持久化 Agent 定义、安装配置、Session 与必要执行事实。Session 可在 Compaction 后归档并开启后继 Session，继承必要摘要和未完成工作；不强制每次 Compaction 切换 Session，也不因休眠必然新建 Session。Agent Identity、Desktop、Memory、Task 和业务数据不依附 Session 生命周期。

Host 建议持久化的最小事实：

| 数据 | 用途 |
| --- | --- |
| Agent 定义、稳定 Desktop ID、安装与可信配置引用 | 恢复身份和环境 |
| Session 历史、当前有效恢复点、后继关系 | 恢复认知上下文 |
| 已提交的模型响应、Tool 调用和执行结果 | 还原交互事实、避免未知副作用重复执行 |
| 已受理 Attention、必要调度/限制状态 | 可靠唤醒、重启协调 |
| 已打开 App 清单与必要恢复引用 | 重新 initialize、重建最新 View |

不要求逐字节保存运行时内存或复制 App 的业务数据库。业务持久化由 App 完成，不能只依赖 close 回调。

### 7.2 两级恢复 + Crash Note

**已确认：** 先由 Code 进行系统级自检和恢复，再由 LLM 根据 Crash Note 进行认知级恢复。Scheduler 协调恢复并把相关事实交给 Agent，而不是推断业务结果或代替 Agent 处理业务。

- 系统级：从最近有效 checkpoint 和执行记录恢复身份、历史、所需 App、待调度请求；校验未决调用与实际资源状态，重新采用当前 Turn。
- 认知级：Agent 读取可信 Crash Note 与最新业务 View，核实未知操作，决定继续、补偿或请求协助。Crash Note 应区分已知事实、未知原因、已恢复/未恢复资源及未决调用。
- 只恢复确有中断工作、未决执行或待处理 Attention 的 Agent；正常休眠者不因 Host 重启全部唤醒。

**最重要的执行语义：** Tool 调用未提交、已完成、已受理异步执行、明确失败、结果 unknown 是不同状态。超时、取消、进程退出或 Turn Release 均不证明外部副作用未发生。建议在外部执行前可靠记录调用事实，执行后保存可信 receipt；重启时不能盲目重放 unknown 操作。已有同 Turn invocationId admission 不等于跨进程业务幂等。

**恢复边界：** App 重开产生新 instanceId；重新 Observe/Present/Adopt，不反序列化旧 Turn、Ref grant 或 Tool 路由。Crash Note 必须保留到可靠进入新的认知恢复点；仅 Adopt 或模型请求发送不代表业务问题已解决。

### 7.3 清理是持久化设计的一部分

**已确认：** 历史和运行记录不能无限增长。Persistence 保证恢复，Compaction 控制模型输入，Retention/GC 控制持久化体积，三者分别处理。

建议：先可靠生成并提交新的 checkpoint/后继 Session，包含必要摘要、覆盖范围与未决事实，再清理不再被恢复、审计、重试/去重窗口及保留策略依赖的历史；清理可重试，不破坏最后可恢复点。未决/unknown 执行、未可靠消费的 Attention 和当前恢复点不能仅因 TTL 到期被删除。已删除原始记录的细节不保证能从摘要恢复。App 自己负责业务数据保留；Host 清理历史不等于删除业务对象。具体期限、配额与存储实现待评审。


## 8. Watchdog：V1 确定性异常观察，后续独立建设自动治理

**已确认（2026-12-09 Owner 范围收敛 W01）：** Host 保留 Watchdog，第一版仅检测 Agent 的 ToolCall 异常并提供结构化报告，供授权管理员查看；不自动干预执行。Watchdog 判断可验证的运行异常信号，不判断业务进展、方案质量或任务是否完成。Owner 另行明确：自动治理是未来要建设的能力，只是复杂度较高，不进入 V1；未来须单独设计、评审和启用，不视为永久放弃。

建议 V1 仅一条确定性规则：连续重复、且没有有效结果的 ToolCall 异常模式。复用 H04 Execution Journal 中真实原调用、派发/预拒绝与执行结果事实（按稳定 Agent 身份、可信目标/参数关联、原 operation 身份去重）；区分确证失败/拒绝、accepted/unknown 及实际执行状态。未知副作用的重复调用是风险线索，不是未执行或重复效果的证明。具体匹配/检测阈值、误报、报告去重/保留及安全展示留给 H06 详细设计；检测阈值不是消费额度，不导致拒绝新请求。

工程边界：

- Watchdog V1 只消费已可靠记录的可信 ToolCall 事实并输出有界、可追踪的异常报告；不创建第二执行日志，不额外调用 LLM，不读取全部业务库，不把异常报告当权限或业务结果。先复用可信管理员查询/CLI/API，完整 System Monitor App 延后。
- V1 不引入模型调用频率软/硬阈值、Token/金额/调用额度或计费，不自动发送 Governance Note、自动暂停、隔离或恢复 Agent。频率/消费额度治理、异常升级与自动干预是后续阶段的候选建设方向，不是 V1 实现要求；具体能力和边界另行设计。
- H02/H04 的真实请求/派发与授权 gate、事务 C 记录实际请求关联和发送事实、Run Permit、WorkerCapacity、Context Budget、可靠受理/存储保护、有限技术恢复与未知副作用对账继续有效；这些不是消费额度。管理员暂停、撤权、故障阻塞等真实控制保持独立，不因 Watchdog 收窄而减弱。未来启用治理限制必须仍通过 Scheduler 的真实控制边界，不另建调度/权限引擎。
- Host 内部观察不能可靠处理自身彻底卡死；进程外监督仍属部署问题。

本范围变更与原 H01–H05/联合 R1 审核快照的适用关系、下游验收归属见 [阶段二联合审核交接 §4](noise/H02-H03-H04-Joint-Review-Summary.md)。不回改已审原始正文或历史纪要；以本节最新 Owner 决策限定 H06 的 V1 实施范围。

## 9. 权限与安全边界

**已确认：Agent × Application。** Agent 通过受授权的 App 安装、启用与使用获得能力；同一个 App 可针对不同 Agent 提供不同的业务权限。内部 ACL 在设计各业务 App 时确定。

| 权限层次 | 责任主体 |
| --- | --- |
| 系统管理权限 | 人类授予，可信 Host 在执行入口校验 |
| App 安装/启用权限 | Host 按 Agent 配置并执行 |
| 业务访问/操作权限 | App 或业务服务依据可信身份和当前授权校验 |
| 当前交互授权 | 复用 AOTUI Turn、Snapshot、Tool、Ref grant 等机制 |

Chief Router 的自治程度由人类配置，可选择人工审批或授权范围内自主管理；不固定一种模式。Chief 不是 root，不能自行扩大授权或绕过硬限制。部门 Router 增员仍经 Chief 协调。当前 V1 不引入 Agent 消费额度管理；Architect 为保留 H05 创建安全不变量，暂不开放 Agent 自主创建（人类可信入口仍可创建），未来开放须实现既有创建窗口/目标授权/幂等保护并明确确认。其他自主管理仍以真实逐调用证明和授权政策为启用门槛。详见联合审核交接 §4，不取消 H05/H04 原安全约束。

凭证和身份应通过可信配置或凭证机制提供，不把外部凭证写入 LLM 上下文；模型提供的 agentId、业务 ID 或 Note 内容不能充当身份认证。应用隐藏 View 或 Tool 不替代执行时授权检查。授权撤销由 Code 强制生效，不等待模型识别新 Static View。

**重要现实限制：** App Installation 与 Turn 约束是正常交互边界，不等于 OS 安全沙箱。现有 Node Worker 和本地 Command backend 不保证文件系统、网络、进程或凭证隔离。能执行任意代码的应用必须按真实系统权限治理。第一版不声称可以安全运行任意不可信 App，也不以 Prompt 作为安全边界。

## 10. 现有 AOTUI 能力与复用边界

本节来自原纪要中的源码阅读（commit `342953d6`），不是新一轮测试或完整安全审计。当前包接口以仓库实际代码为准。

| 已有能力 | 对新 Host 的意义 |
| --- | --- |
| Runtime 的 createRuntime / Kernel / 多 Desktop / registerApp / openApp | 多 Agent 可使用独立 Desktop，不需另造 Desktop Runtime |
| Observe → Present → Adopt → Invoke → Release | 复用现有交互流程；当前每 Desktop 最多一个 Preparing 或 Active Turn |
| Frozen Ref、opening 校验、Tool Schema、同 Turn invocation admission | 保留现有精确交互授权；不等于跨 Turn/进程业务幂等 |
| SDK publish 完整 Frame、requestAttention，Desktop.output | 普通 View 更新与 Attention 分离；热路径已有，冷唤醒需新 Host 入口 |
| Driver pending / runInFlight / pause / resume / trigger | 单实例非重入调度和安全边界更新已有；新 Host 解决跨实例执行权、持久调度 |
| Adapter pendingAttention / aotui_attention / Adopt 消费 | 按安装合并通知，未采用的试探呈现不消费；内存消费不等于持久化业务完成 |
| ContextRegion static / session / projection，历史压缩回调 | 复用上下文构建与预算处理；Versioned Static View 是明确缺口 |
| CloseHandle / resourcesReleased / unresolvedInvocations | 安全休眠、关闭与故障恢复必须观察真实关闭报告 |
| Memory App 的 SQLite/FTS5、Search/Recall/Resident、revision | 复用现有渐进式记忆管理；补齐 Agent scope、reason 与版本化静态呈现 |

补充约束：

- Runtime 默认 maxWorkers=16 限制 App 执行实例，不等于 Agent 数量或认知并发配额。
- 当前 Memory 默认按 Desktop 派生 scope；可信 launchConfig 可绑定持久 spaceId/dbPath，一库一个活跃 owner，顺序重开支持；不能将其视为现成的多 Agent 共享 Memory。
- App 关闭后可重新打开同一 installationId 并获得新 instanceId；当前 SDK 无专门 suspend/resume 生命周期。关闭等待 deadline 或 settled 均不保证 resourcesReleased。
- Driver onModelRequest 是只读 observer，onLLMUsage 仅报告成功响应的用量，不能单独作为硬预算/硬调用次数准入；需要在真实执行入口校验。
- Driver 的 onAssistantMessage 当前是 void 回调，onToolResult 支持等待持久化；如要求模型响应与外部调用前的可靠落盘，必须核实并设计正确的持久化屏障，不能假设异步观察回调自动提供事务保证。

关键源码入口（相对仓库根目录）：

- `runtime/src/kernel/index.ts`、`runtime/src/engine/core/desktop.ts`、`runtime/src/engine/app/manager.ts`、`runtime/src/spi/runtime/close.interface.ts`
- `core/src/invocation/request-sources.ts`、`sdk/src/app-factory/createApp.ts`、`sdk/src/app-factory/connect-app.ts`、`sdk/src/tools/view-type-tool.ts`
- `agent-driver/src/core/agent-driver.ts`、`agent-driver/src/core/interfaces.ts`、`agent-driver/src/core/context-regions.ts`
- `agent-driver-adapter/src/semantic-aotui-driven-source.ts`
- `demo-apps/memory-app/README.md`、`demo-apps/memory-app/src/storage/repository.ts`

## 11. 下一阶段详细设计的起点

不再重新讨论已经确认的核心方向。优先把上述设计转换为明确的 Host 契约、状态模型、持久化边界与可执行测试；业务 App 产品设计独立推进。

**建议的工程起步：** 仓库内独立 package、TypeScript/Node.js、模块化单体、单 Host 进程、SQLite 持久化、进程内 Scheduler、通用本地 IPC Attention 入口。除仓库内开发外，具体技术选型和模块边界尚未逐项冻结。

详细设计必须回答的少量核心问题：

1. Agent 定义、Desktop/Session 映射与运行执行权如何持久化及协调？
2. Attention 如何授权、可靠受理、投递到当前 Driver，并在休眠/恢复竞态中不丢失？
3. 模型响应、Tool Invocation、Receipt、Compaction 与清理如何形成可靠恢复点？
4. 如何用现有公开 API 实现冷恢复、最新 Projection、Versioned Static View 及最小 Watchdog？确有能力缺口才修改相关基础包。
5. 如何让两个独立 Agent 借助普通 App 完成一条可恢复、可验证的异步协作链路？

最小验证目标（不是完整实施计划）：两个固定身份 Agent 各有 Desktop，借助普通业务 App 产生并持久化工作；正确的目标 Agent 在 App 已关闭时被唤醒，恢复历史与最新视图，完成操作并自动休眠。验证同 Agent 单活跃认知、重复唤醒合并、休眠竞态、Host 重启、未知操作结果与最小 Watchdog ToolCall 异常报告（不自动干预）。这是局部运行探针；不能替代 A00 的 Chief→Department Router→Executor 三 Agent 真实业务验收。

---

**基线维护规则：** 新的重要设计决策应直接更新本基线的相关章节，保留已确认/建议/待定的区别；原始纪要用于追溯讨论，不再作为相互冲突的实现要求集合。详细工程规范与测试计划在下一阶段编写。

**原纪要溯源：** §1–8（愿景、组织与业务原则）；§16–17（单活跃认知、现有 AOTUI 契约）；§20（通用 Attention 与冷唤醒）；§21（Context/Memory/Session/Knowledge）；§22（Chat/Task 与增员）；§23（生命周期、Scheduler、恢复与清理）；§24（最小 Watchdog）；§25（权限与 All in One）。早期完整分身、中央外部 Event Manager、强制 Task/Thread 绑定、共享个人 Memory 及强制 What/Why/How 均不再作为第一版设计前提。
