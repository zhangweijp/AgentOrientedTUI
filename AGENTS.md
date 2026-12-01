# AGENTS.md

本文件是项目的开发准则，按核心概念和模块职责组织，维护当前有效的项目目标、跨模块约束和工作方式。SDK 的当前应用开发合同归 SDK README，Runtime 的当前宿主集成合同归 Runtime README。已归档的 SDK / Runtime 设计可在 Git 的 `47a1c0480` 查看。现行行为以实际入口、包说明和验收为准。

阅读与修改代码时，区分产品要求、当前实现和待讨论方案。发现冲突应明确指出，不能用现状反向改写目标，也不能把建议写成已实现的能力。沟通要有条理、讲清因果，用具体例子深入浅出地解释。

## 产品目标与设计原则

- AOTUI App 的主要使用者是 LLM Agent；SDK 的核心开发者也是 Agent。人类应能够理解、审查和维护。
- 项目面向可被不同 Agent 系统复用的 Infra。价值在于稳定的应用交互语义、可靠的运行行为，以及 Agent 编写正确应用的能力。
- AOTUI 之于 Agent，类似 GUI 之于人类：维护当前工作对象、可见状态和适用操作。具体渲染技术服务这些交互语义，不以模仿 GUI 或 DOM 机制作为目标。
- 内核应简单、强大、稳定。每种状态有一个所有者，每条状态转换有一处权威判断；不以减少表面代码为由转移必要责任，也不为未来可能的需求添加实体和抽象。
- 长期主义：以未来 50 年的发展审视问题与改动；只有问题会损害长期发展，或优化能带来长期收益，才值得推进。重点判断交互语义、公共契约、职责边界和持续维护成本，不把“未来可能需要”本身当作新增概念、实体或兜底机制的理由。
- 优先复用已有机制和成熟第三方实现。采用新依赖、公共 API 或 Breaking Change 时，说明它解决的实际问题、职责归属、影响和验证方式。

## 核心交互模型

### App 与 Desktop

- App 为 Agent 提供页面和操作，可以把已有 CLI、MCP、HTTP 服务或本地文件作为数据源。App 作者负责业务状态与外部系统的接入，Desktop 是 Host 管理 App 实例的工作环境。跨语言工作的首要目标是让 Python 等 Agent Host 能消费这些 App。
- 当前一个 Agent 独占自己启动的 App 实例。同一份 App 代码可以创建多个独立实例，暂不设计多 Agent 共享同一实例。
- Apps Source 启用时，`system-open_app` 与 `system-close_app` 是名称和 Schema 固定的 Desktop 基础工具，即使当前没有可操作的 App 也可见。
- 调用基础工具时，从当前 Desktop 选择 App ID，并校验话题启用范围、App 状态及对应实例。发现应用、启动应用和取得业务工具是不同事实。

### View 与投影

- 一个 View 实例对应 GUI 网站或桌面应用中的一个页面，可展示多个业务对象，也可在自身生命周期内切换内容或当前对象；不强制一个 View 永久对应一个业务对象。View 使用 XML + Markdown 呈现，包装为 Messages 中的 User Message。
- 普通页发布当前 Markdown、Ref 和执行依据。声明 `staticText` 的 ViewType 只提供封存的固定文本，标准 Host 将实际呈现的静态消息追加到稳定前缀，普通页放入动态区。静态消息按当前前缀中的完整消息去重，普通关闭可保留其历史文本，压缩或撤权可重建前缀。
- App 负责开页和关页。每次 Commit 包含全部打开的页面。Host 保存折叠状态与备注，并可按预算省略正文或使用提示。折叠和展开影响下一次采用。只有本轮选中的正文页可获得相应的业务调用与 Ref 资格，关闭资格可独立选择。Host 按 App 实例与页面打开身份保存备注。
- Projection 是应用当前状态的投影。由 AOTUI 产出的 Messages 既表达外部事实，也是 Agent 对这些事实的记忆；Agent 只能通过应用提供的有限操作改变这部分记忆。App 更新业务状态，框架再投影已提交的 View、Ref 和工具能力；不提供对任意对话或其他来源记忆的 CRUD。
- 同一逻辑 View 在当前投影中只保留最新有效快照。用户对话、操作收据和审计历史有各自用途，不因此删除。
- View 元数据与正文分开。呈现边界包装并转义 XML，不可表示的自由文本字符显示为 `\u{001b}` 等可见形式。合法 Markdown 字面量保留，原业务 JSON 直接用于 Ref 与执行。非法路由身份仍须拒绝。作者只发布正文，正文中的 `<view>` 字面量按普通文本呈现。
- 应用只管理自己的投影；不能改写用户指令或其他来源的上下文。

### ViewType、页面实例与 Tool

- `view_type` 仅使用 ASCII 字母、数字和下划线，区分大小写，且至少包含一个 ASCII 字母。SDK 和 Core 按同一规则校验。
- 普通 ViewType 声明 `single` 或 `multiple`。`single` 和 `staticText` 的公开 `view_id` 取声明级 `id` 或类型名，重开沿用该 ID。初始化时一次注册 ViewType，所有固定 ID 一并预留。接收端通过首个健康 Frame 封存声明。
- App 实例内所有新的打开共用一个序号。`multiple` 的公开 ID 为类型名或作者给出的 `idPrefix` 加序号，框架跳过已预留的固定 ID。更新或重排沿用原身份，每次重新打开取得新的 `viewInstanceId`。提交失败保留原打开身份和序号。读取路由 ID 可用本次成功结果的 `viewId(handle)` 或 `app.readViewId(handle)` 查询当前健康提交。
- Tool 定义按 **App + ViewType** 共享；每个 View 实例拥有自己的 `context`、状态和局部行为。同类型的多个页面共享一组 Tool Schema，不共享同一个执行上下文。
- 名称、说明、业务参数 Schema 和实现声明在一处，供类型推导、注册、校验与工具目录复用。当前作者入口为 `defineViewType`，页面提供实例 `context`。模型 Tool 固定采用 `appId-viewType-toolName`，名称及标准 Schema 不随挂载数量或 Ref 值变化。
- 已确认的入口分工是由 Native Tool 与 `run_code` 各自呈现同一份业务契约，Runtime 统一校验本轮目标页、Ref 来源、授权和最终业务参数。入口格式的变化由对应适配器承接。
- 多实例工具由框架向模型 Schema 加入必填的 `view_id`，单实例工具只接收业务参数。Runtime 校验本轮选中的页面，handler 接收业务参数与该页面的上下文。
- 当次 Commit 冻结页面的 Tool 启用结果。没有合格正文页时，对应工具离开新模型请求。旧 Turn 内的新调用仍以原资格为依据，并检查原接收页是否处于同一次打开。
- 工具完整说明和参数 Schema 只进入当轮模型请求的 Tools。Root 可以按 ViewType 简列工具名和必要流程，数据页不重复整份工具定义。
- 不恢复 `Mutating`、`isMutating`、`effects`、`failureEffects` 或同义框架分类。App 自有业务结果和实际失败事实仍须准确表达。
- 工具可发现性、当前可用性、Host 执行授权和 App 业务前置条件分别校验；隐藏工具不能代替执行检查。

### Ref

- Ref 表达当前观察中可选择的只读 JSON 值。数组值可以按整组或元素选择。永久业务身份由 App 管理。
- 对已通过 Ref 呈现的业务对象，模型无需再抄写 `plan_id`、`phase_id`、`task_id` 等内部 ID。ID 可以留在 App 状态或 Ref payload 中，由 handler 使用。
- 页面正文可使用局部标记，例如 `[设计](completed_phases[0])`。调用时提供完整 Ref 地址，带点号的键写成 `["display.name"]`。Native Tool、Console（`run_code`）和 `system-inspect_ref` 统一使用 `"$ref.<app_id>.<view_id>.<ref_id>[...path]"`。`"$HOME"`、`"$100"`、`"$.user.name"`、普通对象 `{"$ref": "#/defs/User"}` 和正文中间的地址按原文接收。完整业务参数或直接数组元素的字面值如果以一个或多个 `$` 紧跟 `ref.` 开头，就在前面再加一个 `$`。字面量 `$ref.x` 发送为 `$$ref.x`，字面量 `$$ref.x` 发送为 `$$$ref.x`。
- 正文用 `[标签](id)` 或 `[标签](id[index])` 表达选择，App 与页面身份取自原 View 元数据。框架以实际选取及原授予决定访问范围，保留作者正文。
- 点号路径使用 ASCII 标识符，中文等其他键用 JSON 方括号表示，例如 `["标题"]`。地址和解码后的键须为良构 Unicode。模型侧以字符串和说明呈现地址，Core 统一解析地址、校验可见范围、名义类型与解析后的业务值。[Ref 地址规范](core/REF-ADDRESS.md)
- 顶层 `view_id` 选择执行页面，Ref 地址选择来源页及其 JSON 路径。`private` 限发布它的 View 实例使用，`protected` 限同一 App 实例使用，`public` 可以跨 App 使用。Runtime 根据本轮来源、声明范围及 Host 对接收挂载的许可判断能否传值。路径选择数据。
- 普通参数接受字面值或获准路径上的兼容 JSON 值。显式 `refParam` 要求真实的已发布整项或通过 `itemType` 声明名义类型的数组元素。Ref 发布必须声明 Schema 并校验值。本轮可见的 Ref 可查看完整声明结构，只有可见的 `public` Ref 可由 Agent 直接读值。
- Core 从 Turn 的原 Snapshot 按冻结 scope 和消费者授权解析 Ref 并校验业务值。源页或源 App 关闭后，原轮仍可检查获准的 Schema、直接读取获准的 public 值，或按原范围传参。执行端检查接收页的原打开身份与原可调用项，App 检查对象、归属、业务状态和当前权限。
- Ref 供 Agent 选择只读值。业务更新与重新发布由 App 负责。Agent 自建变量的能力和协议另行设计。

### Snapshot、Turn、调用与收据

- App 端同步捕获完整 Frame 并原子提交。Context 是复制并深冻结的 JSON，用于同次 `enabled`、`execute` 和 `onClose`。App 通过实例闭包使用活服务，并在执行时复核权限和业务版本。失败提交明确报告投影故障，由下一次完整提交恢复。
- `desktop.beginTurn()` 同步创建一个 Preparing Turn。一次 `turn.observe(apps)` 结算各原实例的观察结果，提供同源的只读正文、Ref 与工具元数据。Runtime 持有原数据和执行依据。`preview()` 为纯预览。
- Host 按最终请求和原实例选择 `viewIds`、`toolIds`、`refs`、`closeViewIds`。标准呈现的选择绑定原 Turn。`turn.adopt` 把同一 Turn 转为 Active，并原子替换上一次 Active。纯选择失败保留原准备和原 Active。`turn.release()` 同步释放逻辑槽位，Runtime 跟随实际结束归还迟到持有。Native、Console 和直接调用共享同一份采用选择。
- Turn 保留当时的实际授权、冻结数据和执行目标。新派发须通过 Host 执行授权、目标 App 当前可执行状态和接收页打开身份检查。`readPublicRefs()` 读取本轮选定且获准直接读取的 public 值，显式空数组选取零项。整批必须符合原选取和大小边界。
- 单 App 实例同时只受理一个实际业务操作，另一 App 可独立工作。同一有效 Turn 重提相同 `invocationId` 与请求时，按读取授权等待或读取原记录。收据按 App 实例与 `invocationId` 查询。正文过期后，原有效 Turn 仍保留防重事实。
- Host 负责一批普通模型 Tool Call 的调度与结果收集：同一原 App 实例按调用顺序串行派发，跨 App 独立操作可并行；统一反馈各调用的真实结果。Runtime 不感知模型批次、不提供隐式队列，保留 `INVOCATION_BUSY`。普通调用共享原 Turn，不因上一调用更新页面自动刷新原 Context、Ref 或资格；等待结束不等于实际执行结束。
- `Receipt` 表示已受理终态，`completed` 记录实际业务返回，`rejected` 确认未进入 handler，`unknown` 表示结果不明。`pending` 表示已受理而等待结束，未受理的拒绝带 `admitted: false`，`unavailable` 表示无法读取结果。已派发调用继续持有原依据与资源，直至实际执行终结或退出。
- Tool 返回操作结果及恢复所需信息，View 呈现业务数据。业务写入成功而投影失败时，保留实际写入结果并报告投影故障。结果不明时，App 或 Host 按业务事实处理恢复。

### 规范性例子：打开并编辑文件

1. 打开 IDE 时，如果没有 FileDetail 页面，就没有针对已打开文件的编辑能力。
2. 打开 `test.txt` 后，正文进入 FileDetail，编辑工具激活；打开操作只返回收据与必要提示。
3. 编辑时用 `view_id` 选中该 FileDetail。编辑操作返回结果，下一次成功观察只呈现它的最新正文。
4. 关闭该页面后，旧页面不能再接收编辑；若另一个 FileDetail 仍打开，共享工具继续存在。
5. 外部修改导致的覆盖、合并或冲突拒绝，由 IDE 或文件适配器负责；Runtime 的来源绑定不等于磁盘永远未变化。

这里描述交互语义，不要求工具保留某个字面名称。文件路径作为业务参数时使用普通路径，不转成内部业务 ID 或强制 Ref。

## 核心模块与职责边界

| 模块 | 应承担的职责 | 边界 |
| --- | --- | --- |
| SDK | 作者声明、View 实例、Ref、Tool、投影准备与应用清理登记 | 服务 App 作者，不要求其理解内部 Worker 协议 |
| Runtime Core | 提交、采样、Turn 采用、来源与实例绑定、调用受理及持有释放 | 语义与渲染、Node 和特定 Agent Driver 解耦 |
| Runtime 托管层与 SPI | App 实例装配、Worker 通信、执行端口、资源生命周期 | Core 定义共有语义，SPI 组合环境合同，不反向制造依赖 |
| 呈现适配器与 Source | 将已提交状态转成 View Messages 和实际工具表，衔接观察采用 | 保持同源，不因格式化重建另一份当前状态或授权体系 |
| Host | Desktop、会话、来源启用、执行策略、模型请求与总上下文预算 | 资源策略归宿主；不以单 App 检查代替整个请求的预算 |
| App 与业务适配器 | 业务状态、对象归属、权限、外部写入、冲突与业务恢复 | 框架不推断业务依赖，不自动补偿或轮询业务数据 |

常见需求可由可选 helper、适配器或例子支持。只有跨应用通用、框架能够独立判断且属于框架所有权的责任，才进入必需内核路径。

`@aotui/core` 是单包三入口。根入口提供共享身份、Schema、AppObservation、Turn 与 Receipt 合同。`/producer` 负责固定行为注册、完整同步提交和原 opening 的执行校验。`/host` 负责同源采样、历史持有、一次性采用、调用受理与收据读取。低级 Host 在一份 Turn 中明确选取正文、工具、Ref 和关闭资格。源 App 关闭后原轮仍能读取获准的 public 数据。调用方等待结束后，实际执行持有持续到确认终结。[可执行 Core 示例](core/examples/public-core.ts)

### SDK：作者合同

- 从纯 TypeScript 的 `@aotui/sdk` 根入口导入 `createApp`、`createView` 和 `defineViewType`。App 声明稳定的 View 句柄，提交由当前业务状态生成的完整 Markdown、Ref 和工具绑定。给工厂传入 `app_name`，与 `package.json` 的 `aotui.app_name` 一致。`generate-aoapp` 从 `aotui` 读取 App 名及可选的 `whatItIs`、`whenToUse`，从包顶层读取标准的 `version`、`description`、`main` 和 `types`。
- 在 `initialize(app)` 中一次调用 `app.defineViewTypes(...)`。无 Ref 的普通页用 `handle.frame({ body, name? })`，静态页用 `handle.frame()`。有 Ref 的普通页用 `handle.frame(({ ref }) => ...)` 同步构建正文，用 `ref(id, value, options)` 登记当帧的 Ref。`link(label)` 表达整项选择，数组的 `link(label, index)` 在同一回调内表达元素选择。普通页按 ViewType 声明提供 `context`。辅助函数可用 `FrameRef` 类型接收作用域内的 `ref`。
- 用 `app.publish(builder)` 同步提交完整页面集合。检查 `PublishResult`，以健康首帧作为初始化成功条件。需要改变导航时，App 根据提交结果安装自己的新导航状态。
- 参数值域使用 JSON。SDK 默认推荐直接声明普通 JSON Schema，其次使用可导出 draft-2020-12 的 Standard JSON Schema v1；现有 TypeBox 作者便利继续支持。新作者示例与 Agent Builder Skill 不新增 TypeBox 专用依赖。Core 按 JSON Schema 2020-12 的受支持子集校验。Tool 参数根是对象，具名业务字段中的 `{}` 或 `Type.Unknown()` 接受有界 JSON。Ref 值 Schema 和 `refParam` 值结构需要有明确的根形状，并校验实际值。Standard JSON Schema 可在完整 Tool 输入根、Ref 值和 `refParam` 值 Schema 处导出。作为普通子属性时先显式导出 JSON Schema。Provider 能否表达这一声明由 Host 选定的模式与适配器决定。Core 执行实际导出的约束，第三方回调中未导出的业务检查由 App 执行。
- 当前公共 Schema 不支持 `pattern` 关键字；声明期给出明确诊断。App 普通业务参数可以名为 `pattern`，业务格式验证仍归 App，不因同名而禁用。
- 需要中途交互或取消的长耗时任务由 App 启动后台工作、提交真实运行状态并尽快返回启动收据，后续更新 View，必要时调用 `requestAttention()`，用普通 Tool 提供取消。不要让整个长任务占据 `execute()` 导致同 App 取消工具 Busy；启动、完成及取消请求、实际终止分别据实表达，后台任务及关闭清理由 App 负责。不设固定 handler 时长，也不新增框架任务系统。
- 公共文档、类型、示例和错误提示构成同一作者合同。评价 SDK 要看 Agent 能否只靠公开入口生成正确 App、修复成本与私有 API 依赖，而非仅看代码行数。

### Runtime：身份、执行与资源生命周期

- Runtime 登记来源、打开实例并按真实所有者派生 `registered`、`starting`、`running`、`closing`。`installationId` 选择登记，`appId` 路由运行中的 App，`instanceId` 标识一次实际执行。Host 按不透明值比较和传递 `instanceId`、`viewInstanceId` 和 stdio 的 `turnId`。
- Host 启动 App 时取得与实际实例绑定的 `RunningApp`。可以在桌面创建时设置默认策略，在打开 App 时为该实例指定策略。TypeScript Host 与本地 stdio 入口共用同一套页面、目录、工具呈现和选页规则。模型给出的顶层 `view_id` 由适配器拆出，业务参数交给 Runtime 校验。
- 删除多余公开标识或作者包装，不等于删除内部执行绑定、发布者所有权、参数校验、授权后复查及跨 Worker 来源校验。
- 真实序列化和初始化边界保留协议识别；公共名称按当前职责表达，不携带无意义的历史代号，也不新增全局版本协商或兼容回退体系。
- 按 App 隔离声明、命名和投影错误，保留健康 App 的工作能力；错误不能被静默丢弃或伪装成成功快照。
- 关闭时停止接纳新工作，给已派发操作和 App 清理有限宽限期。到期后 Runtime 主动请求后端终止，未确认的派发结果记为 `unknown`。调用方的等待超时只结束本次等待。App 报告清理结果，资源所有者根据实际退出确认释放，Desktop 和 Runtime 汇总子级与各自承担的失败。
- 运行实例、Desktop、Runtime 通过各自的 `beginClose()` 关闭。已结算的关闭若仍持有资源，可从原所有者或仍在关闭的上级重试释放，保留首次错误。冷重启由 Host 关闭后再打开，永久删除业务数据由 App 或 Host 单独处理。
- 默认 Node Worker 提供可信 App 的线程和生命周期边界，OS 权限隔离由有相应能力的执行后端承担。固定命令 App 使用 `aotui-app` major 4，Host 桥接使用 `aotui-stdio` major 5。App 提交当前 Frame，Runtime 按需拉取并持有原观察与私有 Context。目录和通知关联原实例。通道结束、实际退出与资源释放各有独立确认条件。 [Runtime README](runtime/README.md)
- `worker.maxWorkers` 限制实际占用的执行槽位，默认 `Number.POSITIVE_INFINITY`。执行槽位和模型请求预算各由自己的资源边界约束。
- Worker 限额的完整策略留待讨论。保留真实计数、退出与清理，不新增配额平台、自动回收、队列或后台重试机制；暂停或切换话题不自动等于销毁 App。

### 持久化：由 App 自管业务状态

- App 自行负责业务数据与会话状态的格式、原子落盘、同路径多实例并发保护、收据确认与迁移；关闭时通过 `registerLifecycle({ close })` 等待已发出写入完成并如实暴露保存失败或未知结果。
- Host 可通过 `launchConfig` 向 App 提供数据目录等 JSON 配置，由 App 打开存储并管理其生命周期。重启时重新打开页面和采样，取得新实例的调用资格。
- 删除内核存储代码不等于删除磁盘上用户已有业务文件；应用升级应保持既有业务库路径兼容（如 `planning-app` 沿用自身 `planning.sqlite`）。

### Host：投影集成与上下文预算

- Host 将选中的页面、历史、指令、其他来源、Tools 和预留输出计入实际模型请求预算。预算检查先于采用最终选取。模型 token 按实际请求计量。JSON 捕获、传输和快照持有各自检查实际资源接纳。
- 页面更新通知供已打开的预览按需刷新。App 在后台任务结束等值得关注的时刻，用零参数 `requestAttention()` 提醒 Host。Host 核对发出提醒的实例和会话启用范围，再决定是否发起模型请求。刷新预览与正式观察独立安排，模型从下一轮正式采用的完整页面读取业务结果。
- Node Worker 与外部 App 共用完整投影的数据合同。Core 校验 JSON 及其业务语义，实际 JSON 捕获、传输、Ref 参数展开及 Runtime 持有资源在各自的分配入口保护。App 根据 `PublishResult` 处理本地失败，Host 按真实观察结果处理后续接纳失败。
- 不用自动隐藏已打开页面来绕过容量约束。分页、正文范围和导航由 App 设计；复杂全局配额、自动摘要和回收策略不因现有限额而获准。
- 系统提示、Ref 地址说明、App 流程说明和真实 Tools 必须一致。应用过滤也应作用于诊断，不能借日志暴露被禁用的应用信息。
- 按实际资源所有权判断能力和释放状态。页面从预览中消失不证明底层进程或在途调用已经释放。

## 开发、清理与验证

### 做减法，保持实际合同

- 使用 [minimalist](.agents/skills/minimalist/SKILL.md)：先判断是否需要，再考虑复用、标准库、平台能力和现有依赖，最后才写必要代码。
- 当前发布前阶段不为旧版本长期保留兼容分支、别名、回退或新旧双轨。无当前独立职责的包装、重复状态和预留抽象默认删除；不要恢复已退役的 Legacy 路径。
- 从受支持入口和真实消费者追踪去留，检查静态／动态导出及初始化副作用。不能仅凭目录名、历史标签或调用次数机械删代码。
- Breaking Change 同步迁移实现、消费者、类型、配置、构建、清单、测试和当前文档；不为删除旧概念再造同义概念。
- 删除只验证退役 API 的测试，保留或迁移仍证明现行合同的测试。不能通过弱化测试掩盖身份、来源、授权、一致性、失败反馈或释放回归。
- 优化先做可比测量。减少分配、代码行数或旧 View，不直接证明 token 成本、任务成功率或端到端性能改善。

### 验证与证据

- 优先覆盖：开页后工具出现、更新只呈现最新 View、对象选择正确、关闭后旧绑定失效、外部变化被识别，以及错误后的恢复。
- Agent 使用 App 和 Agent 开发 App 是两类验证。日常用真实 Runtime 和打包后的 SDK 验证双文件 App 的行为，并在独立作者项目验证 ES2022 类型和实际加载依赖。作者入口或入门说明有重大变化时，再由只读公开 README 与发布类型的 Agent 从零完成同一道题。工程测试、真实模型调用、人工界面验收与跨平台发行结果分别记录。
- 区分 Root 静态工具名目录、Host 预览和当轮实际可调用 Tools。前两者不能证明工具已附带到模型请求。
- 源码、构建产物、实际依赖和消费者应相互对应。公共 API 变更应以实际包消费验证，不用旧 dist、源码路径注入或跳过类型检查冒充干净安装。
- 只运行与改动有关的必要检查，复用有效证据，不重复无关矩阵。未执行、受阻、推断和实际通过明确区分，不把历史通过数套到新版本。
- 面向使用者的错误提供稳定 code、定位与可行动提示。报告保留第一次异常，不用后续成功覆盖失败；不要从界面结果推断未观察到的底层保证。

## 协作与交付

- 在主目录开发，保留共享工作树的现有改动。临时目录用于隔离测试、独立安装和证据，不默认另建等待合入的开发线；不 reset/clean 或整树覆盖他人工作。
- 任务应明确目标、范围、交付物和准出条件，连续完成实现、消费者迁移、必要验证与常规修复，整项交付后集中复核，复用已有有效检查。
- Agent 身份、临时分工、聊天路由和消息授权按当次任务确定，不写入仓库长期规则。
- 不逐文件或逐小点设中途门禁，不轮询执行者聊天或调用聊天等待工具守候进度。真实阻塞、写入冲突或重大范围变化及时报告，只暂停受影响部分。
- 已授权工作持续推进；进度问答不取消原任务。用户明确暂停、取消或缩小范围时按最新指令执行；已完成任务不自动扩展成新的优化批次。
- 有提交合并任务时，按逻辑和依赖拆分清楚的 Commit，正文写明目的、变化、影响与真实验证，保留完整成果和他人修改。是否合并、推送或发布按该任务授权执行。
- 主目录 `./run.sh` 用于本地 Host 启动。验证只操作测试拥有的进程和数据，不擅自结束用户现有会话。

## 文档入口与维护方式

| 读者或内容 | 入口 |
| --- | --- |
| 项目目标、核心概念、模块关系与研发约束 | 本文件 |
| App 作者 | [SDK README](sdk/README.md)、[App Builder 技能](.agents/skills/aotui-app-builder/SKILL.md) |
| Host 集成者与底层适配者 | [Runtime README](runtime/README.md) |
| 历史设计与验收决策 | Git 历史 `47a1c0480` 及对应的任务记录 |

- SDK、Runtime 各只保留一个简短 README，讲关键入口和无法仅由类型表达的合同；其余让代码、类型和可执行例子表达，不恢复模块内 docs 或把旧指南拼成巨大 README。
- 项目总纲和跨模块约束以 AGENTS.md 为准；SDK README 维护当前应用开发合同，Runtime README 维护当前宿主集成合同。主目录 README 保持项目介绍的职责，不承载研发规则和设计讨论记录。
- 本文件与模块 README 按核心概念与模块组织，区分当前合同和待讨论方向。不要把候选方案或本地验证扩写成已实现能力或通用保证。
- 文档使用相对链接指向现有源码、类型和可执行例子，包消费者所需的入口必须随包可用；不依赖本机设计目录、临时证据路径或失效的历史文件。
- 更新本文件时直接修改所属概念或模块的规则。讨论用具体例子比较收益、代价和边界；已确认且适用的跨模块结论进入本文件。已生效的使用合同进入对应模块 README。时间线、验收流水和 Commit 清单不追加到开发准则或模块 README。
