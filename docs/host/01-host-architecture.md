# H01 — Super Agent Host 总体工程架构

- 状态：R2 复审候选稿；R1 获 Reviewer **APPROVE WITH CONDITIONS**，本稿回应其 4 项 P1、3 项 P2、1 项 P3，仍待独立复审和 Project Owner 最终确认。不是已实现规范。
- 上游：[Architecture Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md) §1–4、§9–10；[设计索引](../index.md)。
- 源码依据：HEAD `342953d6`，结合实际工作区定向核实公开入口、包依赖、Driver、防抖、Kernel、AppManager、CloseHandle、Command backend 和 Adapter；工作区有其他未提交变更，不能视为完整的纯 commit 快照。
- 本篇只定义 Host 的组成、对象身份、公共能力与资源所有权。H02–H06/P01 负责具体状态机、持久化、权限与基础协议；本篇不提前冻结这些设计。

## 1. 目标与非目标

**已确认的方向：** 在现有 AOTUI 仓库内开发新的 Super Agent Host。Agent 是长期存在的身份与工作环境，不等于某个 Driver 实例；每个 Agent 拥有稳定关联的 Desktop，同一时刻最多一个活跃认知主体。Host 管理 Agent 的运行，而不是它所执行的业务。

本篇要解决：
- 多 Agent 如何由同一个 Host 组织和管理？
- 每个 Agent 的持久身份、App 安装、Session 和临时执行对象分别由谁拥有？
- 新 Host 如何使用现有 AOTUI 公开接口，并识别确有必要的能力缺口？

非目标：中央 Task/Chat/Memory Engine、组织业务数据库、第三方 Helper 管理、分布式调度、同身份并行分身、重写 AOTUI Runtime 或 Driver。组织结构由业务 App 与配置表达，不成为 Host 的内置角色类型。

## 2. 工程边界与部署

**建议待确认：** 新增独立顶层 package `super-agent-host/`，TypeScript/Node.js，第一版模块化单体。保留旧 `host/`，不将其单用户/单任务/单 Session 结构或内部模块作为新 Host 的基础。使用仓库现行包构建及依赖管理方式，不为新 package 擅自改造整个仓库。

```mermaid
flowchart TD
  Human[Human / Authorized Administrator] --> API[Host management boundary]
  Helper[App-owned Helper] --> API
  API --> Host[Super Agent Host]
  Host --> Registry[Agent Registry / trusted configuration]
  Host --> Scheduler[Scheduler]
  Host --> Persistence[Persistence / Recovery]
  Host --> Watchdog[Watchdog]
  Host --> Runtime[One AOTUI Runtime Kernel]
  Scheduler --> A[Agent A execution bundle]
  Scheduler --> B[Agent B execution bundle]
  Runtime --> DA[Desktop A]
  Runtime --> DB[Desktop B]
  A --> DA
  B --> DB
  DA --> Apps[Ordinary AOTUI Apps]
  DB --> Apps
  Apps --> Business[App-owned business services]
```

图中的模块是逻辑职责，并不要求各自独立进程、数据库或服务。第一版建议一个 Host 进程拥有一个共享 Runtime Kernel；每个 Agent 在需要时创建/恢复自己的 Desktop 和 Driver/Adapter，而不是每 Agent 启动一个 Runtime Kernel。Kernel 的 WorkerCapacity 约束 App 执行实例，认知并发由 Scheduler 独立计量；两种配额的语义不同，但必须协调，不是彼此无感知的两个限流器。Host 在创建 Kernel 时显式提供有限的 `worker.maxWorkers` 配置；不得隐式依赖默认 16，也不把该值等同于 Agent 数量。Runtime 仍是实际 Worker 槽位的权威。Scheduler 对启动、活跃、热空闲及尚未释放的资源统一协调：热 Idle 仍占用 App 容量；激活前判断恢复所需容量，若不足且可安全回收，则先驱逐热空闲 Desktop 并确认实际释放；无可安全回收资源时保留已受理工作、等待容量或明确报告容量阻塞，不重复启动、不挤占正在执行的 Agent。运行中 `system-open_app` 也会争用容量，不能假定 Host 安装管理 API 是唯一启动入口；H02 必须覆盖动态 open 的准入/容量失败与唤醒等待者（必要时有限通用扩展），Runtime 最终 reserve 仍负责强制上限。第一版可采用简单的按需回收和保守容量规划，不承诺任意数量 App 必然打开，不新增复杂全局资源调度平台。具体计量、驱逐策略与安全水位由 H02 确定。

一个持久化 Host 数据空间在 V1 只允许一个活动 Host 所有者。另一个 Host 实例不得同时接管同一批 Agent；不能只凭历史 Running 状态或时间超时判断旧所有者已退出。跨进程锁与恢复校验由 H04 确定。数据空间锁仅保证 Host 协调者独占，不证明旧外部执行器已经停止。当前 localCommandBackend 使用普通 spawn，Host 异常退出可能遗留子进程；stdin EOF 或只记录 PID 均不是可靠退出/身份验证证明。建议 V1 自动崩溃恢复的首个验收 profile 使用同 Host 进程的 nodeWorkerBackend 和无独立未受管子进程的 App（配合 Native Tool profile）；即便 Worker 随进程消亡，已发出的外部副作用仍需对账。command/custom backend 或自行创建持久子进程的 App，只有明确且验证的退出确认或等效资源/写入隔离契约后才纳入自动恢复范围。不能确认时阻止受影响 Agent/安装的自动重开，保留未决事实和请求，报告需核查的资源；不通过盲目 kill PID 或接管共享存储解决。H04/H05 负责具体证明、记录及授权处置，不将第三方独立 Helper 纳入 Host 进程管理。

### 2.1 依赖方向

| 包 | 当前版本 | 角色 |
| --- | --- | --- |
| `@aotui/core` | 0.2.0-rc.1 | 交互协议、ID/Ref/Tool/Turn 等通用契约 |
| `@aotui/runtime` | 9.0.0-rc.1 | Kernel、Desktop、App 注册/执行、Turn 与关闭报告 |
| `@aotui/agent-driver` | 0.3.2 | 通用模型驱动、ContextDrivenSource、认知循环和工具路由 |
| `@aotui/agent-driver-adapter` | 0.6.0-rc.1 | SemanticAOTUIDrivenSource，桥接 Driver 与 Desktop |
| `@aotui/sdk` | 0.11.0-rc.1 | App 开发者 API；不要求 Host 直接依赖 SDK 实现 |
| `super-agent-host/`（建议） | 待定 | 组合 Runtime、Driver、Adapter 与持久化/调度 |

Host 通过公开入口消费基础包；直接使用 Core 类型时声明明确依赖，不通过深层私有路径偷用实现。Driver 与 Runtime 之间继续由 Adapter 桥接；基础包不反向依赖 Host 或业务 App。App 依赖 SDK，通过通用 Attention 和可信管理边界与 Host 集成。

当前仓库无根 pnpm-workspace.yaml；现有包使用独立 package.json/lockfile 和 pnpm overrides。新 Host 以独立 consumer package 构建，参照 scripts/release-local.mjs 的 host consumer profile，而不是复制旧 host 的全部 Electron/业务依赖：显式满足 Adapter 对 Runtime/Driver 的 peer 版本；按实际使用声明直接依赖，统一解析兼容的本地基础包、AI SDK 6.0.326、Core 所用 typebox 1.4.3 及 Provider 锁定版本；在新包的 pnpm 配置应用 `@ai-sdk/provider-utils@4.0.65` 补丁（当前本地路径 `../agent-driver/patches/provider-utils-4.0.65.patch`），验证实际消费图中的补丁生效、关键依赖解析与类型兼容，而不是要求所有 Provider 强行共用不兼容的版本。具体 lockfile/Node 版本在建包时依据实际基线核实。

`check-repo-contracts.mjs` 的基础层清单目前不含新 Host。新包须增加适合 Host consumer 的契约扫描或等效门禁（严格 TS、禁止机器绝对路径/内部私有导入及反向依赖、明确依赖允许范围），不把允许 Node 的 Host 错当 core/sdk 的零 Node 层。保留基础五包发布清单，V1 新 Host 作为应用宿主包独立 build/test；其最终发布与分发另行决定。遵守 AGENTS.md 规定的构建顺序、`pnpm check`、`pnpm test:contracts` 和受影响包测试。当前尚未创建 package 或执行这些门禁。

## 3. 核心对象与身份

**Agent Identity 是唯一的长期主键。** 不为 Identity 与 Definition 再造两个平行主实体。AgentDefinition 表示该身份的可信配置；Agent 当前是否在内存运行属于另一层事实。

| 对象 | 身份与归属 | 生命周期 / 唯一事实来源 |
| --- | --- | --- |
| AgentDefinition | agentId（稳定、不复用） | Registry 持久记录；创建、更新、禁用、退役 |
| Desktop binding | 每 Agent 一个稳定 desktopId，唯一绑定 | Registry 持久映射；实际 IDesktop 由 Kernel 创建/释放 |
| Model Profile | modelProfileId | Host 可信模型/Provider 配置，多个 Agent 可引用 |
| App Definition | App 目录中受信任的应用来源/版本与运行描述 | Host 管理安装来源；不拥有应用业务数据 |
| App Installation | agentId + installationId | Registry 持久分配与授权配置；安装、启用、卸载 |
| Workspace Open State | agentId；按稳定 installationId 记录打开偏好/恢复清单 | Scheduler / Lifecycle 拥有语义，Persistence 可靠保存；不是 Runtime 当前 Run 列表 |
| Operational Control | agentId；管理员暂停、Watchdog 限制及必要的未释放/恢复阻塞 | Scheduler 是运行准入的唯一权威，Watchdog 提供治理决策，Persistence 保存控制原因；独立于 Registry.enabled 和临时 Execution |
| Host Attention | 可信调用方与请求身份、目标 Agent/安装 | Scheduler 持有可靠受理/待调度事实；Session / Context 负责呈现；Persistence 可靠保存；不保存业务消息 |
| Session | sessionId + owner agentId | Session 模块；可有多条历史记录，同一 Agent 只有一个当前认知 Session |
| Active Execution | Agent 本次实际运行的临时资源包 | Scheduler 独占执行权与运行登记；启动/休眠/恢复 |
| App Run / Turn | Runtime 的 appId、instanceId、Turn 等当前对象标识 | Runtime；不能当作持久业务寻址或授权 |
| Task / Chat / Knowledge / Memory record | 各业务域的稳定业务 ID | 对应 App 服务；不写入 Host 的 AgentDefinition |

建议使用不包含角色、部门或名称的 opaque ID；Agent 重命名或调整职责不更换身份。DesktopID 可使用 Runtime 的生成入口并持久化；不要求与 agentId 字符串相同。installationId 只需在所属 Desktop 内唯一，跨 Agent 路由必须附带 agentId，不能用显示名称定位。建议 Host 对 installationId 采用受控 ASCII 标识符（如 `[A-Za-z0-9_-]+`，长度等约束与实际公开契约对齐），防止 Runtime registerApp 接受的值在 XML 目录投影时被拒绝；这不是声称 Runtime 现有注册契约已如此限制。卸载后重新安装不得使旧授权/未决 Attention 被错误转投，H02/H05 确定稳定寻址与安装代际语义。

### 3.1 最小持久定义（示意，不是数据库 Schema）

```typescript
type AgentDefinition = {
  id: AgentId;
  name: string;
  instructions: string;
  modelProfileId: ModelProfileId;
  desktopId: DesktopID;
  enabled: boolean; // 管理员期望的可用性，不代表正在运行
};

type AppInstallation = {
  agentId: AgentId;
  installationId: string;
  appDefinitionId: AppDefinitionId;
  enabled: boolean;
  configRef?: string; // 可信配置/凭证引用，不是模型可写字段
};
```

AgentDefinition 不包含当前 Task、部门员工列表、聊天状态、记忆正文、运行中 Tool、Driver/Runtime 对象或进程状态。Session 当前指针由 Session 模块作为唯一事实来源维护（不在 AgentDefinition 复制两套）；安装及打开清单分开：安装是持久能力分配，打开是可恢复的工作环境偏好。

Workspace 由 Lifecycle 统一拥有。实际运行状态由 Runtime 提供；Host 必须将成功的用户/Agent 显式 open/close 操作（包括模型直接调用系统工具）可靠同步为 Workspace 打开偏好，不能只监听自己的管理 API。可利用 `Desktop.output`、`listApps()` 和操作结果进行协调，但 `app_closed` 也可能源自故障或资源释放，不能单凭信号删除偏好；冷休眠、驱逐、异常退出导致的资源关闭不应清空恢复清单。初始化默认打开策略与持久化用户偏好、唤醒所需临时 App 的合并由 H02 设计；H04 定义持久化屏障与崩溃对账，不能把内存信号作为可靠写入确认。卸载/撤权时清理或屏蔽已失效目标。恢复只使用仍有授权的安装。

Operational Control 记录独立的管理员暂停、Watchdog 限制及故障阻塞原因。正常准入须同时满足 Agent 未退役且 enabled、无相应 admin pause/watchdog restriction、无旧资源未释放或恢复阻塞，并通过当前授权及资源准入；解除一种限制不自动解除其他限制。Scheduler 持有控制状态的唯一写入/协调入口；Watchdog 不另存一套互相覆盖的权威状态。持久控制事实不代表当前真实进程状态。

App Definition 是可信应用来源与启动描述的逻辑概念，V1 建议从人类可控的可信配置/登记表加载 Model Profile 与 App Definition，提供授权查询/选择，不要求首版有模型可写的来源注册 API 或完整 App Store。Host 解析允许的模块路径、backend 或 command、版本和可信 launch config，再交给 Runtime registerApp；不能允许模型随意提供路径/command 即获得系统执行能力。安装 enabled 与 toolsEnabled 的具体权限映射由 H05 定义。

Model Profile 复用现有 Driver LLMConfig 能力（Provider、model、inputBudget 等）；持久化非敏感配置与凭证引用，实际 LLMConfig 在可信执行环境中解析，不向模型披露 API key。模型配置变更在受控执行边界生效，不修改已采用的当前请求。

退役 Agent 是显式受权操作，不等于休眠或禁用；停止新执行、收敛当前资源、保持身份不可复用，不默认连带删除 App 中的业务成果。物理删除是独立的数据生命周期操作，不承诺 V1 提供自动级联删除；具体退役状态、数据保留与权限由 H04/H05 决定。

## 4. Host 的逻辑模块

| 模块 | 职责 | 不负责 |
| --- | --- | --- |
| Host Composition | 组装依赖、启动/关闭全局资源、暴露公共入口 | 业务路由与任务判断 |
| Agent Registry | 管理持久 Agent 定义、Desktop binding、安装分配及配置引用 | 认知循环、实际运行状态推断 |
| Scheduler / Lifecycle | 单活跃执行权、Ready Queue、可靠 Attention、Operational Control、Workspace 恢复偏好、认知与 App 容量协调 | 业务任务调度、重复 Driver 内部调度 |
| Session / Context | 当前 Session、历史、可信 Host Notes（含可靠 Attention 呈现）、Compaction 与输入重建 | App 业务状态、数据库物理清理、第二套 Attention 调度队列 |
| Persistence / Recovery | 持久化契约、检查点、执行事实、重启协调、清理 | 业务结果推断 |
| Permission | 可信调用身份与通用授权校验 | App 业务 ACL |
| Watchdog | V1 单一运行规则与干预判断；通过 Scheduler 的控制入口执行限制 | 业务进度、方案质量、独立执行权或重复控制状态 |

建议由 Host composition root 直接组装这些职责，按实际实现选择文件数量。Registry 是 Agent 定义的访问入口，不等同另建一个中央业务 Engine；不必为每个表建立 Repository/Service/Manager 三层，不引入 DI 框架或全局 Event Bus。

跨模块协调的核心：Scheduler 持有认知执行权；Permission 和 Watchdog 提供执行准入约束；Persistence 提供可靠事实；Recovery 协调系统自检并生成事实 Note；Driver 决定单 Agent 内部的模型/Tool 交互，Agent 决定业务行动。


## 5. 运行资源所有权与组装

```text
SuperAgentHost                     (whole process)
├── trusted configuration + persistent store
├── Kernel                          (shared Runtime)
├── Scheduler                       (execution ownership)
└── active executions keyed by AgentId
    └── Agent execution bundle
        ├── IDesktop                (created/owned by Kernel)
        ├── SemanticAOTUIDrivenSource
        ├── session/history Host source
        └── AgentDriver
```

Agent execution bundle 是内存中的资源集合，不是新的持久化 Agent 身份。它只在恢复、运行、热空闲或释放过程中存在；是否保留其中部分资源由 H02 的生命周期决定。

### 5.1 Host 启动与 Agent 激活

1. Host 取得数据空间独占权，打开持久化存储并加载可信配置、Agent Registry、Workspace、Operational Control 与已受理 Attention。
2. 按显式 App 容量配置创建一个 Kernel，执行确定性重启协调（包括旧执行资源的可恢复前提），建立 Scheduler 与公共入口。加载 Agent 定义不自动创建全部 Desktop/App/Driver，也不调用所有 Agent 的 LLM。
3. 已受理 Attention 或需要恢复的 Agent 进入 Scheduler；检查控制状态与旧资源阻塞，协调 App 容量，取得该 Agent 独占执行权与所需认知配额后才激活。容量不够时回收可安全驱逐的热 Idle 资源，或保持等待，不丢弃待处理请求。
4. 按持久 desktopId 创建 Desktop（已有且有效时可复用）；注册当前获授权的安装，根据 Workspace 与本次唤醒需要打开应用。目标 App 未打开、启动失败或撤权时必须有明确状态与处理路径，不能静默消费可靠请求。
5. 恢复当前 Session 与必要执行事实，组装 AOTUI Adapter 和 Host 历史/Note ContextDrivenSource，再创建 Driver。可靠 Attention 以 Host 自有 Source 呈现可信 Note（见 §9.2），不要求事先存在 App 的 appId。Agent 级身份/职责 Instruction 由可信 Host Source 提供，通用桌面交互指令由 Adapter 提供；H03 确定消息角色与组装顺序（可复用现有 static system 置顶语义）。在所需资源、可信上下文与执行权均准备好后允许推理。
6. 恢复完成后复用已有 Driver 的 Source 更新与内部单飞行机制；若保留热 Idle Driver，必须由 Scheduler 持有或重新获取认知配额后才允许后续实际请求。

**重要源码约束：** 当前 AgentDriver 构造函数会订阅 Source 并 start()，不是静默构造后等待 Host 显式启动。必须在构造前获得执行权并准备好必要上下文；不能先批量构造所有 Driver，再依赖 Scheduler 限制调用。热空闲保留 Driver 时亦不能允许 Source 更新绕过全局配额。现有 Driver 的 Source 更新先进入 debounce（默认 300ms），期间 `getState() === 'idle'` 且 `hasPendingUpdate()` 可能为 false；paused 状态下 pending 会被保留，但没有公开的待调度唤醒通知，单靠 onStateChange 不会重新申请配额。因此 H02 必须解决防抖期间的更新可见性、热 Idle 配额与重新准入；选择保留配额或采用最小通用 run gate / 唤醒通知等方案，不能用延时猜测或单纯 pause/resume 假装解决。

### 5.2 资源释放

正常休眠或 Host shutdown 不依赖 LLM 额外判断。Host 先停止该范围的新执行，协调 Driver 的未决交互与结果交付，保存恢复所需事实，再释放 Adapter 持有的 Context/Console 等资源并关闭 Desktop/App；最后才能释放对应运行所有权。关闭过程仍须保留未消费 Attention。

**已核实的 Driver 缺口：** stop() 发送取消请求并清除 pending/debounce，closeToolTurn() 只等待已发布的 toolTurn（thinking 阶段可能立即返回；即使工具结果已交付，finally 中 releaseContexts 仍可能执行），dispose() 为同步入口，runInFlight 为私有字段；现有公开 API 没有完整等待 run 与上下文释放的契约。H02 必须设计最小通用 drain/静默等待扩展、处理尚未转为 pending 的防抖更新与停止/暂停边界上的唤醒责任，明确停止新执行后旧 run 如何安全收敛。不得用固定延迟、私有字段访问或单次 idle 回调代替证明。

**已核实的 Runtime 关闭边界：** Adapter dispose() 返回 Promise。Runtime beginClose() 返回 CloseHandle；等待 deadline 不代表已关闭，completion 甚至可 settle 且 resourcesReleased=false（Worker close grace 到期后请求 terminate 并结束本轮报告）；createCloseHandle 在 settle 时冻结该 handle 的 inspect 快照，不能无限轮询旧快照等待变成 true。保存该报告及 unresolvedInvocations；若未确认实际释放，持有 Agent/资源所有权栅栏，阻止重建同 desktopId 或重开独占存储的 App。可在受控退避/重新检查时对旧 Desktop 再调用公开 beginClose() 取得新一轮报告（源码支持失败后的重试），或按真实缺口增加公开释放确认能力。不得因旧报告 settled、超时、发送终止命令或释放认知配额就视为旧资源释放。Kernel 实际删除 Desktop 映射才允许同 ID 重建；不能通过盲目重建试错。长期失败进入受限等待/报告状态，而不是死循环；H02/H04 确定重试、核查、升级及保留事实的协议。

**区分执行权与认知配额：** 旧执行资源尚未释放时必须保留独占所有权及重建栅栏。如果能够确定旧 Driver 已无实际认知执行，可以在不允许旧 Driver 自行继续的前提下归还认知并发配额，避免一个关闭卡住的 App 永久吞占所有模型额度；App Worker 槽位仍由 Runtime 的真实释放决定。所有未决外部副作用继续按 H04 对账。具体释放时序、关闭失败与配额规则由 H02/H04 联合设计。暂停、禁用、退役不得仅靠丢弃内存对象实现。

Host 关闭还需协调公共请求入口：停止可靠接收新工作或返回可重试的拒绝，完成已受理请求的持久化和执行收敛，再关闭 Kernel/存储并释放数据空间所有权。不能 ACK 未可靠受理的请求。

## 6. 公共能力边界（逻辑 API 草案）

Host 提供一组小而明确的通用能力；不要求下表每项立即映射为一个 REST 路由、Tool 或独立 Service。

| 能力组 | 候选操作 | 关键约束 |
| --- | --- | --- |
| Agent 管理 | listAgents / getAgent / createAgent / updateAgent / setAgentEnabled / retireAgent | 可信调用者、配置校验、稳定身份、授权变更；退役不自动删除业务数据 |
| 可信配置查询 | list/get Model Profile 与 App Definition | V1 建议通过可信配置加载来源，受权查询/选择；不泄露密钥，不允许任意路径或命令注册 |
| App 安装分配 | listInstallations / installApp / setInstallationEnabled / uninstallApp | 从可信应用来源配置；与 Runtime 打开/关闭区分 |
| Attention | requestAttention | 授权 agentId + installationId（外部 App 路径），可靠受理、可重试、可合并；不传业务 payload |
| 运行管理 | getAgentStatus / pauseAgent / resumeAgent | 状态来自真实运行协调；授权解除限制，不绕过硬规则 |
| Host 生命周期 | start / shutdown | 组装与释放全局资源，重启协调 |

第一版管理入口建议从程序 API 和本地管理工具起步；传输（IPC/CLI/HTTP）、请求/响应结构、审批状态、错误码由 H02/H05 确认。不给模型直接开放裸 Kernel、Driver、数据库或任意命令执行入口。业务 App 如需管理 Agent，应通过相同可信授权边界，不允许以组织中的职级文本直接获得管理权限。

状态查询可组合 Registry 的管理员启用意图（enabled/退役）、Scheduler 持久化 Operational Control（管理员暂停、治理限制、资源阻塞）和当前执行状态；不得把历史状态当作实际进程状态，也不允许多个模块分别持久化并声明自己是“当前运行状态”的权威。H02/H04 确定状态模型与恢复协调协议。

## 7. 公开接口复用与真实能力缺口

| 能力 | 当前源码证据 | Host 对接 / 后续设计 |
| --- | --- | --- |
| 多 Desktop | runtime/src/index.ts、kernel/index.ts、spi/runtime/kernel.interface.ts：createRuntime/createDesktop/getDesktop | 共享 Kernel、持久化 ID 映射；不重新实现 Desktop |
| App 管理 | IDesktop.registerApp/openApp/listApps/unregisterApp/beginCloseApp | 安装授权与持久定义由 Host 提供，运行对象由 Runtime 管理 |
| Driver 组装 | agent-driver/src/index.ts、core/interfaces.ts、core/agent-driver.ts：AgentDriver(config)、ContextDrivenSource | 现有模型与工具循环可复用；Host 提供 Session/Note source、可信模型配置与生命周期控制 |
| 热 Attention | SemanticAOTUIDrivenSource.onUpdate、pendingAttention、Adopt 消费；Driver pending/runInFlight | 复用现有非重入机制，热信号只限运行中的 App；不承诺跨崩溃 ACK |
| 可靠 Attention 呈现 | Adapter 只消费运行实例的内存 attention_requested；无公开注入未打开安装的能力 | Host Scheduler 可靠受理，Host ContextDrivenSource 单一归口呈现 Note；不复制为第二个 Adapter Attention，不以 Adopt 作为业务完成或可靠消费依据 |
| Driver 生命周期缺口（已确认） | agent-driver/src/core/agent-driver.ts、utils/debounce.ts：无完整 drain、debounce pending 盲区、pause 无公开唤醒通知 | H02 设计最小通用生命周期/准入扩展，保留现有热路径；不访问私有 runInFlight |
| Runtime 关闭边界（已确认） | worker-host.ts、close-handle.ts、desktop.ts、kernel/index.ts：超时可 settle 未释放，原 handle 报告冻结，支持失败后重新 beginClose | H02/H04 保留实例栅栏、按新关闭报告/明确释放证据推进，不轮询冻结快照或盲目重建 |
| App 容量协调 | worker-capacity.ts、manager.ts、standard-invocation.ts：共享 reserve，动态 openApp 会竞争容量 | H02 协调显式上限、热 Idle 回收、容量阻塞与动态 open；Runtime 仍权威 |
| 跨进程执行恢复 | local-command-backend.ts 使用 spawn；Node Worker 随宿主进程退出 | H04/H05 限定自动恢复 profile；未知旧外部执行器不得自动重开，独立 Helper 不归 Host 管理 |
| 历史持久化 | Driver onAssistantMessage 为 void；onToolResult 支持等待 Promise | H04 确认外部副作用前可靠落盘屏障，不把观察回调当作事务 |
| 上下文 | Driver static/session/projection；Adapter resetStaticPresentation | H03 复用；运行中版本化静态呈现协议由 P01 设计 |
| 治理准入 | Driver onModelRequest 为只读观察器，已有 pause/resume/stop | H06 确认硬限制所需的实际模型请求准入，不用 observer 抛错伪装强制限制 |

已核实缺口的解决方案由专题设计评审并验证，不是立即重构底层的任务。禁止通过深层 import、访问 Driver 私有字段、复制现有 Runtime/Adapter 源码来绕开公共契约。

## 8. 本篇验收与评审项

后续实现应至少可以验证：

- 创建两个不同 Agent，稳定 ID 和 Desktop 映射可独立查询；Host 重启后仍对应原身份，冷休眠者不自动推理。
- 两个 Agent 各自安装不同应用或同一应用的不同授权配置，实际 Runtime 视图与配置隔离；一个 Agent 关闭不关闭共享 Kernel 或另一个 Agent 的 Desktop。
- 同一 Agent 的并发激活请求不能创建两个活跃 Driver；Driver 内部更新也不能绕过 Host 的执行权/并发配额。
- 在不安装 Chat/Task/Knowledge 等数字公司业务应用的情况下，Host 仍可通过普通 AOTUI 探针 App 完成运行闭环。
- Host 关闭、Desktop 关闭失败和重开具有明确的资源所有权、未决事实与恢复处理，不误报已释放。
- 通过系统 open/close 工具改变 Workspace 后可恢复正确打开偏好；生命周期自动关闭不清空偏好；暂停/治理限制跨休眠和重启不会被新 Attention 绕过；卸载或未授权目标不误投。
- 模拟热 Idle 占满 Worker 槽位，新激活或动态 open 受容量约束；只回收安全空闲资源，不丢待办、不产生重复执行；无容量时明确等待/失败。
- 在 debounce 未到期、paused pending、thinking 尚未创建 toolTurn、工具结果已交付但仍 releaseContexts 等边界注入更新/关闭；验证可靠静默、再准入及不丢已可靠受理的 Attention。
- 模拟 CloseHandle settle 未释放、延迟退出与旧报告冻结，使用真实新关闭/释放证据；跨崩溃 command/custom backend 无可靠退出证明时不自动重开。D01 另覆盖多 Worker 独立 SQLite 与 Host 主线程并发事务、关闭/强制退出的稳定性；先前静态阅读不足以证明该组合已验证。

**需要本轮确认的三个架构选择：**

1. V1 采用单 Host 进程、单共享 Runtime Kernel，暂不支持多个 Host 并行接管同一数据空间。
2. AgentDefinition 保留稳定身份、Instruction、模型引用、Desktop 绑定与管理员 enabled 状态；安装、Session 和实际执行分别管理，不复制业务数据。
3. 新 package `super-agent-host/` 只通过基础包公开契约组合能力；先从程序 API + 本地管理入口起步，必要的 Driver/Adapter 契约缺口由后续设计单独确认。

Reviewer 已认可以上三个方向；R2 补充的所有权和运行约束待独立复审，随后由 Owner 确认，再进入 H05 安全与权限。SQLite/锁实现、Attention 传输、详细状态枚举、API 类型与目录内文件划分暂不冻结。本文为设计草案，未修改源码、未构建新 package、未运行测试。

## 9. 跨层契约的补充设计立场

源于 Reviewer 第一阶段的认知报告与 R1 正式审核。保留已认可的复用优先、可靠 Attention 与 Native/PTC 分级方向；具体实施方案仍待专题评审。

### 9.1 基础包扩展原则：复用优先，不强求零修改

允许为真实能力缺口进行小而明确的通用契约扩展，但必须先证明现有公开 API 不足或复用会引入更高的正确性风险。新增能力应独立于 Super Agent Host 的业务，不增加基础包对 Host 的反向依赖，不破坏现有 consumer 的兼容性，确有不兼容变更时单独说明。相关基础包契约、构建、发布与测试门禁必须覆盖修改。禁止用深层私有 import、猴子补丁、访问私有状态或复制 Driver/Runtime 实现绕开问题。

- H02：§5 已核实 Driver 构造即启动、热 Idle 的 Source 更新、debounce/pending、pause 唤醒及完整静默等待缺口。应补齐必要的最小通用公开契约；全局认知配额必须覆盖实际模型/Tool 执行。可以选择空闲期保留配额或增加最小准入/唤醒机制，由 H02 结合容量和公平性决定，不为未来需求预造通用调度框架。
- H04：onAssistantMessage 是 void，同步调用但不等待 Promise；onToolResult 支持等待。若同步存储能提供可靠的落盘屏障，可直接复用；若不能，则设计显式 awaitable 提交/dispatch 屏障。持久化失败不能继续派发有副作用的操作。必须验证实际调用路径，而非以 observer 代替事务。
- H06：onModelRequest 是 Adopt 后的只读观察回调，异常被捕获，不能用抛错阻断模型请求。硬准入须进入实际模型调用路径，覆盖 Provider 重试及可能的多次请求；若公开模型层包装足够则复用，否则提出通用最小 hook。具体改动由相应专题设计说明，不在 H01 冻结。

### 9.2 热 Attention 与可靠 Attention

保留现有 SDK requestAttention() -> Desktop.output -> Adapter/Driver 热路径。它是进程内提示，不能单独承诺跨崩溃持久化或 ACK。独立 Helper 使用通用 Host Attention API，即使 App 正在运行也可使用此可靠入口；可靠性要求不由 App 是否打开决定。

对于不可丢失的业务工作，应用负责业务记录与通知责任的可靠持久化、重试/补偿；可选用统一可靠 Attention 入口，或由应用保证内存提示丢失后仍能补偿触发。Host 负责已可靠受理请求的恢复与调度，不代替 App 扫描外部业务数据或承担未受理的通知责任。运行中的可靠请求应进入同一 Agent 的调度/Driver 感知链路，而不是创建第二个 Driver。**可靠 Attention 的呈现唯一归口为 Host 自有 ContextDrivenSource**，由 Session / Context 根据 Scheduler 的可靠受理记录生成可信 Attention Note（包含稳定安装标识及实际可用性/启动失败信息）；不要求目标 App 已有运行期 appId，不通过访问 Adapter 私有 Map 或伪造 Desktop.output 信号来完成。App 的原生热 Attention 仍由 Adapter 呈现，可靠请求不再额外生成一份伪造的 Adapter Attention。两路通知可触发同一主体，H02/H03/H04 联合定义请求关联、可靠认知交接确认、失败重试与重复提示处理；若两路独立提示无法按业务身份关联，不声称全局恰好一次。仅 Adopt、发出请求或生成 Note 都不等于可靠认知交接或业务完成；目标不可用或恢复失败应保留未解决责任或明确终结原因。H05 负责 caller/target 授权及卸载/撤权处理。现有 SDK 内存 signal 不直接提供持久化 ACK；不强制改变 SDK 的既有语义。

### 9.3 PTC / Native 工具入口的执行语义

源码核实：SemanticAOTUIDrivenSourceOptions.toolEntrances 可显式选择工具入口；当前默认 ['native', 'ptc']，PTC run_code 通过 ScopedConsoleExecutor 运行并派发多个子调用，Adapter 使用 deriveInvocationId 标识子调用。默认 Node Console 有 macOS Seatbelt / Node 24 等运行环境要求（见 agent-driver-adapter/src/console/node-process.ts）；不能据此声称任意平台都支持 PTC，或 App/Host 已具备通用 OS 安全沙箱。

建议采用显式可信工具入口配置。首个 Host 的基础运行/崩溃恢复验收使用 Native-only profile，以减少验证变量；不修改 Adapter 现有默认配置，不在 H01 决定生产 PTC 默认策略或取消 PTC 能力。启用 PTC 的 Host profile 必须满足 H04/H05 的执行恢复与隔离契约，不能将外层 run_code 结果当作所有子调用的可靠执行回执。H04 应考虑逐个有副作用的子调用的意图、结果、稳定关联与 unknown 核对（或提出等价可靠机制），并明确 Provider 内部执行工具等 Host 不可直接观察的边界；H05 评审实际 Console 执行环境、工具权限、凭证隔离及可支持的平台。未满足约束的 profile 不作为已验证的可靠执行配置。是否将 PTC 纳入首批正式交付范围留给 Owner 与后续专题评审。

## 10. R2 审核意见处置与复审门槛

R1 正式审核结论：APPROVE WITH CONDITIONS；无 P0，4 项 P1、3 项 P2、1 项 P3。Architect 接受全部问题的核心约束，以下是 R2 的修改追踪。R1 已被审阅稿的 SHA-256 为 `b80a50904268d2974037b74cabaaf7c59d6244c3327d747df289b82bc7b6531e`。

| 审核项 | Architect 裁定 | R2 修订位置与剩余设计 |
| --- | --- | --- |
| P1-1 Workspace/控制状态归属 | 接受 | §3/§3.1/§4/§5/§6：Lifecycle 的 Workspace，Scheduler 的独立持久控制；Runtime 实际运行与偏好分离，显式操作可靠记录。H02/H04 设计具体写入与恢复时序。 |
| P1-2 共享 Worker 容量协调 | 接受原则、简化实现 | §2/§5/§7/§8：显式有限容量、热空闲按需回收与动态 open；不能回收则等待或明确失败，不承诺自动驱逐所有活跃资源。H02 决定计量、必要准入及策略。 |
| P1-3 Driver 生命周期 | 接受 | §5.1/§5.2/§7/§9.1：已确认的 drain、防抖盲区、暂停唤醒缺口。H02 必须提供最小通用可靠契约并验证。 |
| P1-4 关闭冻结与孤儿进程 | 接受，收敛恢复范围 | §2/§5.2/§7/§8：新关闭报告或可靠释放证据、实例所有权栅栏；首个可靠恢复 profile 限定受控 Node Worker，其他后端须有可验证契约，否则受限。认知配额可在证明静默后与实例栅栏分离。H02/H04/H05 细化。 |
| P2-1 package 依赖与门禁 | 接受 | §2.1：对齐 peer、补丁、consumer 依赖及 Host 专属门禁；不把 Host 混入基础包规则和发布清单。 |
| P2-2 公共对象与操作 | 接受 | §3/§6：installationId 保守约束、退役候选操作、可信 Profile/Definition 加载/查询；不引入 App Store 或物理级联删除。 |
| P2-3 可靠 Attention 呈现 | 接受 | §5.1/§7/§9.2：Host Source 作为唯一可靠 Note 呈现入口，Adapter 保留热路径，确认协议归 H02/H03/H04。 |
| P3-1 Instruction 分层 | 接受方向 | §5.1：Host Agent 指令与 Adapter 通用交互指令分别归属，H03 明确角色、排列与约束。 |

复审应检查四项 P1 是否已经成为清晰的架构约束，而非仅添加 TODO；P2/P3 是否正确归口。后续专题不要求本篇冻结具体方法签名、数据库 Schema 或驱逐算法。未经 Reviewer 复审与 Owner 确认，本篇不得标记定稿。

工作区说明：本次核查 HEAD 为 342953d6，已有其他未提交源码/测试变更（包含 desktop-presentation 的 retained_note 及 Memory App 变更）；未改动、提交、清理这些文件。现有 docs 为 Git 忽略路径，文档状态与版本需按实际文件内容追踪，是否纳入版本控制由 Owner 决定。P01/A04 设计前重新确认实际源码及相关改动归属；D01 应验证多 Worker/SQLite 与 Host 主线程事务并发，不将既有静态阅读或此前不同范围的资源实验当成稳定性证明。

此次只修订 H01 与索引，未实现任何新契约或运行测试。
