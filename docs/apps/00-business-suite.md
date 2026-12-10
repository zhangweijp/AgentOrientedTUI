# A00 · Business Suite 总体产品与共享技术契约

2026-12-10 · 权威合并版 R2（替代原 A00 R1）· 基于已获 Astra / Carbon 双 APPROVE 的固定 R3 + R3.1。已完成设计合并，待 Owner 确认本次合并文本冻结；尚未实现或执行测试。本文是统一 Office 产品交互、领域边界、身份/ACL 和共享可靠性契约的唯一权威；领域规则详见 A01–A06。

上游：[Architecture Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md)、[Index](../index.md)、[H01](../host/01-host-architecture.md)、[H02](../host/02-scheduler-attention-lifecycle.md)、[H03](../host/03-session-context.md)、[H04](../host/04-persistence-recovery.md)、[H05](../host/05-security-permission.md)、[H06](../host/06-watchdog.md)、[P01](../platform/01-versioned-static-view.md)。评审历史：[最终交接](../reviews/office-r3/final-review-handoff.md)；决策：[Decision Log](../decisions/application-architecture.md)。逻辑对象/接口用于实施设计，不是已存在的 SDK API、SQL DDL 或已通过测试的功能。

## 1. 产品定位与责任闭环

Office 是数字员工的工作环境，不是为人类复刻的 GUI 办公套件。Agent 获得自己的认知背景、当前需要关注的工作、必要信息和业务操作，独立判断与协作。Human → Chief Router → Department Router → Executor 各自承担不同层次的责任与验收；允许网状沟通，但日常优先直接主管，公司级重大问题才主动越级求助 Chief。Chief 高透明、快进快出，不默认加载所有一线工作。

| 已确认方向 | 设计落点 |
| --- | --- |
| 四层组合与 Tenant=公司 | 一个业务租户对应一个 Super Agent；每员工拥有稳定 Agent、Desktop 及自己的 App 安装，不共享运行实例。 |
| All in One | Organization、Chat、Task 统一 Office；Calendar 已确定纳入；Knowledge 交付时纳入。Memory 独立私有、与 Office 并列安装（AD-020）。 |
| Markdown 优先 | Department Overview、Employee Profile、Task Brief/Result、Knowledge 为自由 Markdown；只结构化身份、关系、状态、时间、版本及程序校验所需字段。 |
| Agent-first | MyRole + 角色化 Home + search/open_detail + Conversation + 聚合 edit + 少量领域动作；非固定步骤或万能执行器。 |
| App First | App 拥有业务事实、ACL、可靠写入、通知与存储；Host 不判断业务目标或承担业务工作流。 |
| 通用能力演进 | MyRole 采用 P01；Office 聚合 edit 是最低要求；Native Editable Text 进入最高优先级长期 BL-016，不阻塞 Office。view_desc 另审，不修改现有协议。 |

Human 直接与 Chief 协作；正式任务从 Chief 委托到 Department Router，再到 Executor，由执行人提交、Router 验收并形成部门判断、Chief 验收与最终交付。三者各自拥有认知、Desktop 和稳定身份，不要求同时运行或共享 Session；子任务完成不自动完成父任务。每次责任转移后，接手者冷恢复也能找到待办、依据与操作。Chat 与 Task 独立，不自动转任务或建会话。各层必须产生自身判断而非仅转发消息。

### 1.1 产品参照与约束
参考最简飞书的组织、沟通、任务、知识、日历统一体验；参考英伟达的使命驱动、责任清晰、信息透明和低层级干扰理念，而非照搬其实际组织结构、内部权限或完整 GUI。Agent-first、Application First；Planning 暂不纳入；不做中央业务 Engine / Delegation Runtime / Event Manager。

## 2. 领域所有权及安装/部署

| 业务领域 / 设计篇章 | 权威业务事实及写入者 | 其他领域或 App 可如何使用 |
| --- | --- | --- |
| A01 Organization | 员工业务身份、在职状态、部门、职责、汇报与任职关系。A01 拥有租户、成员与可信主体的绑定 | Task 查询可指派人及其职责，Chat 用目录解析收件候选。实际分派、入群分别由目标域判断 |
| A02 Chat | 会话、成员关系、持久消息、收件及已读位置 | 消息中可提及 Task ID。Task 的负责人和验收状态只经 Task 操作变更 |
| A03 Task | 委托目标、要求版本、执行责任、验收责任、成果和决定。任务关系及例外也由 Task 解释 | Router 与员工从同一条任务记录看到各自可处理的部分。Chat 里的同意、Driver 的 Final 均不触发验收 |
| A04 Memory | 稳定 Agent 私有的 Stored 记录、Resident 成员和临时 Recall，由本人管理 | 员工可主动把获准披露的经验重新整理为知识贡献，其他 App 不读取个人库 |
| A05 Knowledge | 投稿、证据、审阅指导、修订、发布版本及其受众 | 授权读者看到已发布版本，审阅人另见待审稿。发布由 Knowledge 决定，成为强制政策需另有授权 |
| A06 Calendar | 未来安排、触发时刻、取消与触发结果，由 Calendar 及其 Helper 维护 | 到期后请求本人关注，Agent 再按当时的权限和事实决定行动。E1 单次提醒 |

### 2.1 统一 Office 安装与独立 Memory

Organization、Chat、Task 作为 C0 同一 Office App；Knowledge、Calendar、频道/Thread 在交付时属于同一 Office，不拆协作 App。每位 Agent 各自拥有安装和导航状态，共享同租户业务服务；不共享运行实例。Memory 按 AD-020 独立私有安装；专业外部能力 App 不被强制合并。领域的权威、访问、事务和部署边界与 App 数量不同。共享服务只提供受权目录解析/安装路由及领域接口，不直接跨域写表。Host 安装权限不能代替域 ACL；需要独立安全 profile 或特权管理 proof 的能力仍在各自受控边界。

~~~mermaid
flowchart LR
    Human["Trusted human ingress / admin"] --> Chat["Chat + human delivery"]
    Human --> Host["Super Agent Host (generic)"]
    Host --> C["Chief Desktop / office"]
    Host --> R["Router Desktop / office"]
    Host --> E["Executor Desktop / office"]
    C --> Service["Trusted Office service"]
    R --> Service
    E --> Service
    Chat --> Service
    Service --> DB["Tenant-scoped domain storage"]
    DB --> Helper["Domain outboxes / Calendar helper"]
    Helper --> Host
    C --> MC["Private Memory C"]
    R --> MR["Private Memory R"]
    E --> ME["Private Memory E"]
~~~

推荐单一受信模块化业务服务 + 关系存储（本地 MVP 可评估 SQLite WAL；不提前冻结数据库/ORM/传输），Organization/Chat/Task/Knowledge/Calendar 各域模块、表/迁移和写入权明确。各 Agent 的 office 安装是独立 SDK App Instance，仅持有授权配置、临时 View/navigation；共享服务持久事实，冷关闭不关闭域 Helper。共享库时在同一短事务校验身份、ACL、版本、领域写入及 Outbox；跨域授权和写入必须可排序。跨域读通过受权领域入口；不直接跨域写表、不做中央业务引擎。真正外部 API 作用单独核查，不承诺分布式原子事务。

本地首验是受控可信 App/服务，不是任意不可信租户同进程安全产品。推荐不同公司独立 Host 数据空间/可信部署，第二租户 fixture 证明所有业务路径隔离；共享 Host 的互不信任租户隔离、Worker 不是 OS 沙箱，另行验证真实 OS/容器/网络边界。Tenant ID 字段或独立 SQLite 文件本身不证明安全。

## 3. 多租户、身份、管理与可见性

### 3.1 业务身份与租户

一个 Tenant 对应一家 Super Agent 公司，不新增 Company 层。Tenant 是业务数据隔离边界，不等于 Host 实例、数据库或数据空间。单人可信入口明确其允许的目标 Tenant 和 Human 作者，不建 Human Membership、User/Owner 实体。员工离任不复用稳定身份或历史绑定；一个 Agent/Desktop 绑定一个 Tenant、employeeId 与稳定 Host 身份分离并一对一映射为本轮采用的最小逻辑设计默认，具体持久键/认证实现仍在 D02 选定（A01）。

每个租户对象、关联、索引、附件、缓存、业务幂等键及 Helper 路由均保持 Tenant 作用域。跨租户委托、引用和读取拒绝；同一名称/ID 不构成授权。第二租户 fixture 是首验要求，不需要同时活跃六个 Agent。

安装进入 Office Service 须经可信配置/凭证绑定 tenantId、Host 身份域、agentId、employeeId、installationId、incarnationId 与当前授权。推荐每个安装代际使用独立、可吊销、限定 Office audience 的 service credential；credential 由可信管理配置签发，模型不可读取、选择或传递。SDK desktopId / launchConfig 只是配置渠道，不构成跨服务身份认证。人类可信入口、业务 service credential、Host 管理 proof、Helper Attention grant 分开，不互换。

Tenant 与 actor 从可信认证主体解析，不能由模型声明。每次读、搜索、计数、分页、预览、Ref 解析、附件访问、写入、Outbox 创建和回执查询均在服务端核对 credential 当前有效性、Tenant、Agent/Employee Binding、安装代际和业务 ACL。业务凭证撤销必须在 Office Service 的事务边界立即生效：撤权事务与并发业务写入确定性排序，撤销提交后旧 credential 不得再读写或创建 Outbox。Host 仍按 H05 执行 installation disable/uninstall/retire，但不能把 Host Worker 关闭宽限期当作业务撤权窗口。

**撤权顺序：** 先在 Office Service 原子吊销该 incarnation 的业务 credential，并停止其 Service subscription / Outbox 投递；再通过可信管理入口调用 Host 的 disable/uninstall/retire；最后核实 Host 资源释放。若 Host 收敛失败，Office Service 仍保持拒绝，报告管理清理未完成并重试，不恢复旧 credential。此顺序不宣称跨系统原子事务，也不修改 H05。

撤权事务还必须使失效 registration、旧发布确认及待投递责任失效；取消清理例外只按 A03 的可信 Human 限定授权，不复活旧凭证。冷休眠不等于离任或撤权。Host 管理 proof、业务 credential 和 Attention grant 三者独立。

### 3.2 执行时授权和引用

| 对象/动作 | 已确认权限默认值 |
| --- | --- |
| Organization | 在职员工可读本 Tenant 普通目录；Human trusted admin / Chief 可维护 Overview/Profile；Department Router 可维护本部门 Executor Profile；Executor 默认不能自改持久 Profile。Router 编辑本部门 Overview 仍须明确授权。见 A01 §3。 |
| Task | 本 Tenant 在职员工默认可读普通正式 Task 正文与状态；写入按合法委托/当前责任关系，取消清理仅限 A03 的独立限定职责。C0 不新增 per-task private flag，保密扩展另按实际需求。 |
| Chat | DM 仅双方成员；Private Channel 仅当前获准成员；Public Channel 仅可信预授权范围可读；Chief/主管身份不覆盖成员 ACL。Thread 继承 Channel 权限。 |
| Calendar | 仅 owner 及来源域明确授权的主体；Task 读取权不授予个人 Reminder 修改权。 |
| Knowledge | 已发布内容按 audience 读取；department 默认，company 需获权审核人明确选择；工作稿仅合法作者与审核者可读。 |
| Memory | 本人稳定 Agent 空间；不因组织角色开放，跨 Tenant/Agent 一律隔离。 |

**外部引用的写时与读时 ACL：** links、source_tasks、linked_entity、origin_message、delivery_for 等引用业务对象的字段，在写入时必须由当前调用者对来源对象具有读取该信息的权限，且来源 Tenant 相同；无权与不存在返回同态错误，防止 Confused Deputy 和存在性探测。后续每位读取者再次按自己的当前 ACL 解析，不能因作者曾有权限而转授读权。mentions 与 assignee 是身份/路由字段，不按内容链接处理，但必须验证主体在同 Tenant、当前 active 且符合提及/指派规则。任何引用都不能把私聊正文复制到 Task/Knowledge，也不能自动赋予来源权限。

普通目录读权不意味着私聊可读；Task 读权不意味着所有链接来源可读。权限/角色 Markdown 不能作为可信系统配置。敏感撤权后已进入 Session、Resident 或其他供给的内容须遵循 H05/H03/H04 的可信 gate 与后继 Session 净化，不能仅关 View。

### 3.3 透明与直接协作

Visibility、Mutation、Projection 与 Attention 分开。Chief 具有获准业务事实下钻能力，默认只关注公司目标、风险、必要验收；Router 关注本部门分工和专业决策，Executor 关注自己要求及证据。日常问题优先主管；确需 Chief 决策的公司级重大问题可直接升级，Chief 主动问询不受此限制。直接通信不变更 Task 责任，不赋 Host 管理权。私聊、Private Channel、来源 ACL、Session 和个人 Memory 仍独立；需要共享的业务结论由获准披露者主动整理。普通更新不唤醒全员。

## 4. 统一交互（Office 的单一入口清单）

### 4.1 Root / MyRole / Home

Root（legacy staticText）：简短应用工作方式说明，英文为默认；不重复框架 Ref/Console 教程。MyRole（P01）：只读、低频身份与业务背景，包含本人 name/role/Profile、公司 Overview、所属部门 Overview 与主管必要信息，Chief 无具体部门。不把业务描述提升为系统指令或授权，不把全部员工、任务或消息常驻。

Home 是每个 Agent 的个人工作台，按业务域显示当前需要关注的会话、任务、日程与知识待审；不另存 Inbox。每个区块显示 visible/total；若有溢出，必须同时显示剩余数量和明确的 actionable 搜索入口。触发可靠 Attention 的事项在对应区块优先呈现；超出预览容量的事项仍必须能通过 scope=actionable 的完整索引发现，不要求模型预先知道隐藏对象 ID。Home 预览不是行动索引的唯一入口。

组织区域按角色提供选择对象所需的有限摘要：Chief 看部门 Overview + 负责人 Ref；Router 看本团队 Profile 摘要及 Ref；Executor 看自己、直属主管与必要部门信息。已知合适员工时直接委托，无须先搜索或打开 Profile。普通业务更新不主动唤醒全员。

~~~xml
<view view_id="home" view_type="Home" view_name="Office · Alex" app_id="office" app_name="office" tools="search,open_detail,create_task,create_reminder,resolve_reminder,submit_knowledge">
# My work · Finance & Ops
## Conversations requiring attention (1/3)
- [David DM](conversations[0]:EntityRef) · 2 unread · needs a decision
2 more · search(scope="actionable", entity_types=["dm"])
## Tasks requiring action (1/1)
- [T20 · Q4 invoices](tasks[0]:EntityRef) · pending_review · req v2/sub v1
## My delegated work (1/4)
- [T21](tasks[1]:EntityRef) · assigned
3 more · search(scope="actionable", entity_types=["task"])
## Calendar (1/1)
- [CAL-1](reminders[0]:EntityRef) · due 14:00 · check T20
## Knowledge requiring review (0/0)
None.
## My team (2/2)
- [David](people[0]:EntityRef) — invoices, ERP reconciliation
- [Nina](people[1]:EntityRef) — contract verification
</view>
~~~

本例是完整 Office。C0 实例只注册已交付功能的 View/Tool 和 EntityType enum。Home 各区默认最多 5 项（按真实预算调整），实际以字节/Token 预算校验；total 来自当前授权的领域查询，不是估算。scope=actionable 搜索可跨所有已启用领域分页，稳定排序、去重，并在当前权限下返回全部可行动对象。若任一已启用且参与 Home 行动索引的必需领域不能完成权威读取，Office 不得发布部分健康 Home，规则见 §5.1。冷唤醒后的 Home 不依赖旧 Session。组织摘要不可变成权限过滤；Chief 的默认摘要小不意味着禁止获准下钻。

取消清理/交付的 Home 待办由 A03 的有效责任派生；不可仅看 Task.status 过滤终态，cleanup_pending 和 Human Delivery pending/unknown 仍须在当前合法责任人的 actionable 中可发现。Human-only 阻塞在可信管理入口可核查，不假装 Agent Tool。Home 各区的真实总数不暴露无权对象。

### 4.2 ViewType

| View / 呈现区 | 模式与 key | 业务职责 |
| --- | --- | --- |
| Root | legacy staticText | App 用途与工作方式，纯只读。 |
| MyRole | P01 sidecar key=my_role | 版本化只读背景，不是可调用 ViewType。 |
| Home | single | 行动聚合、角色化目录摘要、完整 actionable 索引入口、搜索/导航和有限创建。 |
| SearchResults | single, key=queryGeneration | 有界受权搜索/浏览或本人操作回执；同查询追加，新查询使用新 key 替换旧实例。 |
| OrganizationDetail | multiple, kind+id | Employee Profile 或 Department Overview；Employee/Department 详情正文及通用 edit 的宿主。 |
| TaskDetail | multiple, taskId | 当前 Brief、责任、Task revision、提交、反馈、父子任务及证据；ViewContext 固定当前观察版本。 |
| Conversation | multiple, conversationId | DM/Channel/Thread 共享消息操作，近期与历史窗口、连续已读水位，按 kind 保持各自 ACL。 |
| KnowledgeDetail | multiple, knowledgeId | E1：已发布内容、获准修订稿和审核状态；通用 edit 的另一宿主。 |

不设 Document、MessageDetail、ReminderDetail、独立组织/Calendar/Knowledge 列表 View。短提醒直接完整显示于 Home 或搜索结果。OrganizationDetail 是目录业务页，不是把所有业务对象放进一个万能 Detail。详情按需打开；已有对象复用；写成功刷新，不自动关页。使用框架 collapse/expand/close + retained_note；不新建 close_*。SearchResults 新查询替换旧查询，不关闭其他已打开详情。

**ViewContext 约束：** View 只放紧凑、确定性的控制字段：稳定业务 ID / kind、observed revision、连续已读水位、queryGeneration、cursor、hasMore 和少量状态门控。不得放 Markdown 正文、墙钟时间戳、随机值或大型业务对象。ViewContext 是当前 Adopt Turn 的冻结观察证据，不是授权凭证；执行端仍复核当前 ACL 和版本。

### 4.3 完整 View.Tool 契约

输入为逻辑参数，不是已存在 SDK API。所有非天然幂等写操作均显式携带 operation_key（§5.4）；Task / Conversation / Knowledge 的观察版本优先来自当前 ViewContext，不重复要求模型抄写。所有工具均需服务端当前授权；enabled 仅用于渐进式披露，不能代替执行端校验。

| View.Tool | 主要输入 | 明确效果 |
| --- | --- | --- |
| Home.search | query?, entity_types?, scope?, within?, operation_key? | 普通搜索 / actionable 浏览，或仅查询当前主体自己的 operation receipt；两种模式互斥。打开 SearchResults。 |
| Home.open_detail | target: EntityRef | 打开/复用相应业务详情；message 定位所属 Conversation 并加入中心窗口；无业务写入。 |
| Home.create_task | title, assignee, brief, parent_task?, origin_message?, internal_only?, due_at?, operation_key | 创建正式委托；root Task 必须关联 Human 来源或明确 internal_only；reviewer 由当前可信委托人派生。 |
| Home.create_reminder | trigger_at, note, linked_entity?, operation_key | E1，创建本人单次安排；到期再请求 Attention。 |
| Home.resolve_reminder | target, decision: cancel/acknowledge, operation_key | E1，取消未来安排 / 确认到期项；不完成所关联 Task。 |
| Home.submit_knowledge | title, body, source_tasks?, operation_key | E1，一次完整初投直接待审，不建空草稿。 |
| SearchResults.load_more | 无参 | 当前 generation 的查询追加，仍有更多才暴露；旧 generation 拒绝。 |
| OrganizationDetail.open_dm | 无参 | Employee 模式且有权时进入 DM，不发送。 |
| OrganizationDetail.edit | old_text, new_text, operation_key | 与 KnowledgeDetail 共用的唯一逻辑 Edit 契约；编辑目标由当前详情 ViewContext 确定。 |
| TaskDetail.submit_work | result, links?, operation_key | 新成果版本，转待审；仅当前 assignee 且父任务未取消时可提交。 |
| TaskDetail.review_work | decision: accept/revise, feedback?, operation_key | 通过或退回当前成果；版本来自冻结 TaskDetail context；退回反馈必需。 |
| TaskDetail.update_requirements | brief, reason, links?, operation_key | 创建新要求版本，保留旧历史；有未结子责任（含未收敛的取消清理）时暂拒绝修改。 |
| TaskDetail.reassign | assignee, reason, operation_key | 同一任务新执行人，责任 revision 变化，旧写权限收敛；有未结子责任时暂拒绝改派。 |
| TaskDetail.cancel_task | reason, external_effects: none/settled/unknown, partial_result?, links?, operation_key | C0 必须能力。初次取消、报告者清理报告、确认者结算复用同一 Tool；当前角色及 A03 限定替代授权决定合法转移。 |
| Conversation.send_message | content, request_attention, mentions?, links?, delivery_for?, operation_key | DM 发消息 / 频道根帖 / Thread 回复；人机最终交付见 A02 §5。 |
| Conversation.mark_read | 无参（冻结观察水位） | 只推进本轮实际观察到的连续合法消息，不吞并发未读。 |
| Conversation.load_more | anchor, direction: before/after, count? | 围绕当前消息 Ref 双向追加；容量允许时滑窗淘汰已读历史，不覆盖近期和未读。 |
| Conversation.set_subscription | subscribed: boolean | E1，订阅是 desired-state 设置，不授予读权，不自动 Attention。 |
| KnowledgeDetail.edit | old_text, new_text, operation_key | 与 OrganizationDetail.edit 共用同一逻辑契约；目标由 KnowledgeDetail ViewContext 确定。 |
| KnowledgeDetail.review_knowledge | decision: publish/revise, feedback?, audience?, operation_key | E1，当前审核人审定/退回；版本来自冻结 KnowledgeDetail context。 |
| KnowledgeDetail.submit_for_review | operation_key | E1，编辑完成后的明确送审；不自动发布。 |

**计数：** 完整 Office 8 类呈现（2 静态 + 6 动态），21 个 View.Tool 挂载入口、20 个逻辑 Tool 契约（通用 edit 在两个详情 View 复用）；C0 含 cancel_task 为 7 类、14 个挂载入口。数量不是目标上限；同一 Turn 实际暴露的 Schema 随已启用切片、角色、状态和当前打开 View 变化。Home 不枚举 EditableResourceRef；edit 只在正文完整且当前可编辑的详情 View 中启用。Memory 和 Host 系统工具另计。

**Task 版本规则：** TaskDetail 的 ViewContext 固定 taskId、observedTaskRevision、observedReqVersion、observedSubmissionVersion 及必要状态。submit_work / review_work / update_requirements / reassign / cancel_task 均在执行端校验 Task.revision 与当前状态；任何并发状态、提交、责任或要求变化都会拒绝旧 Turn，要求重新观察。模型不传 expectedTaskRevision。

### 4.4 Search / Ref / 导航

- EntityRef 是闭合普通对象 {entity_type,id}，id 为完整稳定业务 ID，不复用；允许类型按当前安装启用的领域裁剪。租户从可信调用绑定解析，不接受模型选择 tenantId。业务定位不等于权限。只将允许披露的定位与标签发布到当前 Ref，私密正文/标题/成员不能夹在冻结 Ref。
- Home.search 支持 employee、department、task、dm、message，以及按 E1 启用的 channel、thread、knowledge、reminder。scope 支持 all/mine/department/actionable/unread；within 可限制合法会话。scope=actionable 不要求模型知道目标 ID，返回当前主体全部可行动对象的受权分页。普通列表预览有上限，但行动索引不可只返回首页前几项。按 ACL 再计数、排序、摘要、分页；无权/不存在返回不可区分的不可用结果。
- Home.search 的 operation_key 模式与普通搜索互斥：传 operation_key 时不得同时传 query/entity_types/scope/within；只返回当前 Tenant + 当前认证主体自己的操作回执和目标定位。普通搜索模式下 query/entity_types/scope/within 按语义组合；空参数默认 scope=actionable。Schema 中相关字段均可选，由 App 对两种模式作确定性互斥校验。
- SearchResults ViewContext 固定 queryGeneration、cursor、hasMore。SearchResults 使用 single ViewType（固定 id=search_results），每次 Home.search 替换查询时 generation 单调推进，并以 frame({ key: String(queryGeneration), ... }) 发布。Core 保持固定 viewId，但 key 变化会创建新的 viewInstanceId；旧查询被替换后，旧 Turn 的 load_more 被 Core 拒绝。load_more 不接受模型提供的 generation/cursor，使用冻结 ViewContext。
- open_detail 路由至对应领域 View；message 以真实来源定位 Conversation，并围绕该消息建立历史窗口；已开复用相同 key。Channel 根消息分别提供 Message EntityRef 与 Thread EntityRef 两个独立 Ref Slot（例如 recent[i] 与 threads[i]），均严格符合闭合 {entity_type,id} Schema；不得把 thread_id 塞进 Message EntityRef 的第三个字段。reminder 在 Home/SearchResults 直接显示完整短记录，不另造详情。导航不自动发送、标已读、入群、创建任务。
- 采用详情页挂载 Edit，不让 Home.edit 接收跨 View EditableResourceRef。通用 edit Tool 直接挂载在 OrganizationDetail / KnowledgeDetail，编辑目标从当前详情 ViewContext 读取；只有正文完整、当前 View body 可见且权限允许时才暴露。这样折叠、hint、omitted 的详情页不会在当前 Turn 暴露 edit Tool，也不依赖 App 无法验证的裸 JSON Ref 来源。

只能使用当前已 Adopt 的可用 Ref/Tool；新 View 在下一次观察后可操作。实体定位可按获准稳定 ID 恢复，权限不来自 ID、冻结 Ref 或旧 Turn。跨 View 消费须有实际 Core consumer grant；在服务执行点重新核对当前 ACL。Ref 不存私密标题/正文；不把链接写入当成对读者授权。SearchResults 同查询 load_more 追加，新查询显式替换，详情可保留；关闭/折叠/预算遗漏不是业务删除。当前 Runtime XML 使用 view_name，view_desc 另行平台审查，不作为现有 API。

### 4.5 通用 Edit

**不使用 Document ViewType，不分别实现 edit_profile、edit_overview、edit_knowledge。** 保留一个通用、统一 Schema 的 App Edit 能力，但不再把它挂在 Home 上。相同的 edit Tool 分别挂载在 OrganizationDetail 与 KnowledgeDetail；当前详情 ViewContext 确定资源类型、ID 和 observedRevision。这样模型只能在承载完整正文的当前详情 View 中看到 edit，不需要 Home 维护第二份 EditableResourceRef，也不依赖 Core 尚未提供的“必须来自 Ref Slot”参数来源证明。

采用详情页而非 Home.edit 的技术依据：当前 Core 的 Tool 参数允许不声明 Ref Slot 时直接传普通 JSON；App execute 只收到解析后的 effectiveArgs，无法可靠证明一个裸 EditableResourceRef 一定来自当前可见详情 Ref。若坚持 Home.edit + target Ref 的全局挂载，必须先由平台提供可强制的 RefSlot-only 参数契约；不假设该能力已存在，也不以随机 opening_token 冒充可见性证明。

~~~xml
<view view_id="org_finance" view_type="OrganizationDetail" view_name="Finance & Ops" app_id="office" app_name="office" tools="edit">
# Finance & Ops · Department
Lead: Alex
## Overview · revision 3 · editable
负责财务对账、合同核验及供应链运营。
</view>
<view view_id="org_nina" view_type="OrganizationDetail" view_name="Nina · Profile" app_id="office" app_name="office" tools="open_dm,edit">
# Nina · Executor
Department: Finance & Ops · Reports to Alex
## Profile · revision 1 · editable
负责供应商合同复核。
</view>
~~~

OrganizationDetail 的 ViewContext 例如：{resourceKind:"department_overview", resourceId:"dept_finance", observedRevision:3}。KnowledgeDetail 使用相同结构，resourceKind 为 knowledge。它只包含稳定 ID、revision 和必要状态，不含正文。edit Tool 的输入统一为：

~~~json
{
  "old_text": "合同核验及供应链运营。",
  "new_text": "合同核验、供应链运营及新合同版本复核。",
  "operation_key": "example_finance_overview_update_01"
}
~~~

**执行规则：**

- Edit 目标只从当前接收 View 的冻结 ViewContext 读取，不接受模型传入任意 entity ID、field path 或资源类型。App 在执行时重新核对当前授权、资源状态与 revision。
- edit 只在完整正文已呈现、正文 UTF-8 长度不超过 8 KiB、当前 Agent 有写权且 View 正常可见时 enabled。详情被折叠、hint、omitted 或超出正文上限时，当前 Turn 不暴露该 Tool；旧 Turn / 旧 ViewInstance 由 Core 拒绝。
- old_text 必须在当前权威正文中精确匹配一次；0 次、多次匹配或 observedRevision 已过期均拒绝并要求重新观察。new_text 为空表示删除；插入/追加使用唯一邻近片段替换；只有当前正文为空才允许空 old_text。编码及换行使用 UTF-8 精确规则，不对渲染转义文本做匹配。
- Overview/Profile 由获准维护者直接提交新 revision；Markdown 不得改变 role、部门关系、Agent Binding 或权限。受影响 MyRole 的 P01 版本与业务提交按 P01 规则同一可靠事务推进。
- 已发布 Knowledge 的首次 edit 创建唯一 WorkingRevision，原 PublishedVersion 继续有效；后续 edit 只修改该工作稿。edit 返回 draft_saved，不等于送审或发布。Knowledge 工作稿进入 pending_review 后不可编辑，须由 reviewer 退回。
- 所有 edit 都携带 operation_key；同 key 同意图返回原回执，同 key 不同内容/目标/revision 拒绝。写入成功但 publish 失败时，回执必须区分业务已提交与 Projection 失败，不重复执行写入。

| 资源 | 编辑提交后的领域效果 |
| --- | --- |
| Department Overview / Employee Profile | 获准维护者直接提交新 revision，刷新业务 View；受影响 MyRole 的版本同事务推进。 |
| 已发布 Knowledge | 首次编辑以当前发布版为基底创建唯一工作稿；旧发布版保持有效。 |
| Knowledge 工作稿 | 作者在 draft / revision_requested 状态更新稿件；明确 submit_for_review 后待审；审核发布独立。 |
| 失权 / 冲突 / 不允许状态 | 无业务写入，返回短错误和受权恢复建议；无权内容不泄漏。 |

不新增 Document、EditableResourceRef 目录或 edit_* 专属 Tool。BL-016 Native Editable Text 未来可以接管文本选择/编辑交互，但业务权威、ACL、revision 和 Knowledge 审核仍由领域负责。

## 5. 共享技术契约（非 Host 业务流程）

### 5.1 完整 Projection 与 Worker 发布顺序

源码核对：SDK 已提供 defineViewTypes、同步完整 Frame 的 app.publish、readViewId、registerLifecycle、signal、requestAttention；Core/Runtime 已有 single/multiple View、ViewContext、RefSlot、当前 Adopt 的可见性校验、完整 Frame 接收和 Worker observe。App 的 defineViewTypes 只在 initialize 阶段调用一次；因此启用能力清单必须在可信启动配置中确定，C0 不注册 E1 的 View/Tool 或 EntityType enum。运行中不能假设可动态追加 Schema；能力变更需要受控重启/重新初始化。feature manifest 不是权限，Service 仍按当前 credential/ACL 校验。

App 源码只依赖 @aotui/sdk。异步服务读写完成后同步生成全 Frame；保留其他仍合法打开的 View。每个 ViewContext 只放稳定业务 ID / kind、observed revision、水位、generation、cursor、布尔门控等紧凑字段；不放 Markdown 正文、墙钟时间戳、随机值或大型对象。Home、SearchResults、OrganizationDetail、TaskDetail、Conversation、KnowledgeDetail 的 ViewContext 均绑定当前完整投影所对应的业务观察版本。

**Office 投影新鲜度栅栏（App 内实现，不增加 Host/SDK 协议）：**

1. **业务水位与 Outbox。** Office Service 在每个影响某 Agent Home / 详情呈现的业务事务中，递增该 Tenant + Employee 的 homeProjectionSeq；只更新真正受影响的 Agent 投影（例如任务 assignee/reviewer、被引用的主管 Profile、相关部门 Overview）。业务事实、必要 Outbox 和各受影响序号在同一事务提交。该序号是 Office 模块化业务库内的新鲜度水位，不是中央 Event Manager。

2. **先登记 opening lease，再读首帧。** initialize 先注册 lifecycle close 与 app.signal abort listener，登记当前有效授权的新 Worker registration，状态 opening、lastPublishedSeq=0（未发布）、有限 TTL；建立订阅后立即对账持久 homeProjectionSeq，再由 Coordinator 读取一致首帧。opening 和 ready 均续租；登记尚无首帧不能走冷请求。登记失效或初始化失败不证明旧实例退出，冷态规则见 §5.2。

3. **单 Worker Publication Coordinator。** 每个 Worker incarnation 只有一个 Publication Coordinator 是 app.publish 的唯一调用者。initialize 首帧、Service refresh、Tool.execute 写后刷新、open_detail 导航、View onClose、projection repair 等所有会改变完整 Frame / View inventory 的路径，都必须向同一个异步串行队列提交工作；任何 handler 不得自行预构建 Frame 后在 await 之后直接 app.publish。队列负责执行 View inventory 变更、读取权威业务快照、构建完整 Frame、同步 app.publish，并在成功后推进 localMaxPublishedSeq。projection_published ACK 在 publish 成功后异步发送/重试，不持有发布互斥队列等待网络；SDK 的 activeBusiness 只串行化 Runtime invoke，不能替代该 App 内部队列。Tool handler 等待本次 publish 结果；若业务事务已提交但 Projection 失败，ToolResult 明确区分 business committed / projection failed，不重放业务写入。
4. **队列内取快照，不发布排队前的旧候选。** 每个队列工作项只携带意图、最小 requiredSeq 和必要的 View inventory mutation，不携带预先读取的业务快照或已组装 Frame。工作项真正执行时，在一致数据库快照中同时读取全部启用 Home 领域与 asOfSeq；requiredSeq 取该工作项要求水位、当前 dirtySeq 与 localMaxPublishedSeq 的最大值。若 asOfSeq 小于 requiredSeq 或 localMaxPublishedSeq，丢弃本次候选并有界退避重读；持续落后时不发布、不 ACK，保留 Outbox pending 并报告 projection lag，不允许无限忙循环。快照读取/Frame 组装可以 await，但只有队列当前工作项能发布；最终水位检查与同步 app.publish 之间不得有 await。每次成功发布后 localMaxPublishedSeq 单调不下降，绝不允许较低 asOfSeq 覆盖较高 Frame。
5. **变更通知与 durable reconciliation。** Service 通知仅是失效提示；回调只推进内存 dirtySeq 并向队列排入刷新。通知丢失由持久 homeProjectionSeq 与 lastPublishedSeq 差值、重连对账及有界 heartbeat reconciliation 修复。若 dirtySeq 在快照构建期间升高且 asOfSeq 未覆盖，丢弃候选并重读。若新事务恰在最终检查后提交，当前同步 publish 可能短暂发布该事务之前的一致快照；但该新事件的 Outbox 必须继续等待其 homeProjectionSeq 被后续 Frame 覆盖，不能提前请求 Attention。此处保证的是发布水位单调和“事件 Attention 不早于包含该事件的 Frame”，不是跨 Office Service 与本地 Producer 的全局线性化事务。

6. **发布后确认与故障定序。** 只有 app.publish().ok===true 才推进 localMaxPublishedSeq，再在发布队列外异步回报 projection_published(incarnation,workerRegistration,asOfSeq)。健康与 fault 还带同登记单调发布尝试序号；Service 在当前有效登记/绑定内以 CAS 保存成功水位及最新健康/故障，迟到旧成功 ACK 不得覆盖已知较新 fault，旧登记 ACK 一律拒绝。ACK 丢失同登记同尝试可幂等重试，不回滚本地 Frame，不阻塞后续 publication；低水位 ACK 不回退成功水位。Helper 只接受当前健康完整发布确认且覆盖事件水位的证据，详见 §5.2。

7. **导航提交与回执。** 所有 open_detail/search/load_more/onClose 等导航变更先作用于候选 inventory/窗口；只有 app.publish().ok===true 才在同一发布边界提交临时导航集合。失败、丢弃候选、超限和 abort 不污染已提交集合。业务已提交但 Projection 失败时不能回滚或重做业务写。排队取消、超时/持续落后与 abort 必须让等待的 Tool Promise 有界结算，区分 business committed/projection failed、未提交和真实 unknown。

8. **关闭与迟到回调。** app.signal abort 同步标记 stopped、拒绝新队列工作、终止/结算未开始的等待者；不等 activeBusiness 完成才执行停止栅栏。lifecycle close unsubscribe、撤销登记并有界清理；在途查询尽力 AbortSignal 中止。enqueue/publish/ACK 前检查 signal.aborted、stopped、incarnation 和有效 registration；迟到回调不能发布或恢复旧登记。TTL 仅回收有效资格，保留未证实关闭证据。

9. **故障必须进入 Projection fault。** 已打开 Worker 的必需领域查询/Frame 组装失败时，Coordinator 通过 app.publish 的同步 builder 失败路径（例如 app.publish(() => { throw error; })）使 SDK Producer 进入 projection_failed；不得只保留旧健康 Frame 或发布部分 Home。initialize 首帧尚未成功时发生故障，则 initialize/open 失败，不发布空 views 伪装健康。失败期间不确认新的健康发布、不放行该事件；恢复后从权威快照重建完整 Frame，再按原请求责任恢复。
10. **完整业务供给与空态。** 当前所有启用且参与 Home 行动索引的必需领域共同组成一个完整业务投影；任一必需领域技术性不可用时 fail closed。被撤权/不存在的单个详情对象可从 Frame 移除或呈现无敏感信息的不可用状态，不影响其他合法对象。正常业务空态必须是实际 Home View，明确显示各区 0/0 或“无待处理事项”；健康的 views=[]、空 body、仅通用 Instruction/wrapper 不构成业务供给。

该机制是 Office Service / Worker 内部逻辑契约，不是 SDK/Host 已有 API；复用现有 app.publish、registerLifecycle close、Runtime observe/view_updated 和冻结 Attention API，不修改平台。

Root staticText 与 MyRole P01 sidecar 分离；Organization 的静态供给详见 A01 §5，Memory 的 Resident 见 A04 §4。

### 5.2 新鲜度证据与冷恢复（仅 Office 内部）

| Office 现有 registration 的可证状态 | 未受理业务 Outbox 的放行 |
| --- | --- |
| current：有效 opening/ready，绑定当前授权和唯一 registration | 等待该登记的健康完整发布，确认水位覆盖此事件后才请求 Attention。 |
| unverified：曾有登记但失租、失联、关闭未证实，或 Service 恢复后生命周期证据缺失 | 保留原业务责任和登记证据；有界退避/告警；禁止以冷路径绕过发布栅栏。 |
| verified-cold：可信事实证明目标未存在可复用旧 Worker，或原执行实例已不可再被采样 | 只读健康预检，复核绑定和登记，使用原请求进入 H02 真正冷准备。 |

这是 Office 内部的放行分类，不是新的 Host lifecycle 枚举。运行包是否 cold 由 Host 实际生命周期决定；Office TTL 只是业务通信/登记有效期，不能证明物理进程终止。Service 持久保留曾登记及失效证据（可压缩为每安装代际最后登记/未证实标记），重启或 TTL 回收不得把 unverified 当从未启动。旧 registration 关闭/失效后永久不得复活；重登记同一 installation/incarnation 时使用新 registration，清空该新登记的发布资格；不复用旧 ACK。

verified-cold 的正向证据只来自可信既有生命周期/授权管理路径：例如管理员通过实际 Host 关闭及当前实例清理证明确认旧实例不再可采样。仅收到 close 回调、管理命令已发出、预检成功、租约过期、PID 猜测均不足。首次配置也必须有可信初始化证据与先登记后读首帧契约；若无法证明从未有可复用 Worker，归 unverified。现有 Helper 不因此获得 Host 管理/查询权限；若当前集成没有可靠生命周期证明入口，保守保持 unverified，使用既有受信人工管理恢复或 Worker 重新登记+发布；不自动扩展 H/P API。

opening 和 ready 都采用有限 TTL + 心跳续租。本地以单调时钟及保守裕量检测续租未确认、连接失效或租约被拒；失租时立即停止正常业务发布/ACK，标记 invalid，尽快经同一 Coordinator 的故障路径使 Producer projection_failed。关闭仍以 app.signal abort 优先。**自熔断是纵深防线，不是 Helper 判断 verified-cold 的依据。** 进程暂停/事件循环阻塞时，不能假定定时器一定先于 Service TTL 执行。

按 §5.1 的 Worker-local Coordinator，成功发布先检查 PublishResult.ok；本地失败（含同 seq 的导航失败）与成功按本地发布尝试序号定序。Service 对同一 registration 保存最后已知健康/故障及其尝试序号、成功水位；迟到较旧成功 ACK 不能覆盖已知较新 fault，旧登记 ACK 一律拒绝。fault 后即便 homeProjectionSeq 不变，也在恢复连接、授权和登记后重建完整 Frame；新健康发布才恢复放行资格。成功发布 ACK 不等于 Host ACK/HandedOff。故障期间若 Service 仍未知本地 fault，Producer 的真实 observe 仍按 H03 失败处理；不得宣称 Service ACK 自身证明后续 wire/交接成功。

Worker 重新连接须核实当前 binding、lease/registration；失租旧登记不可续活，新登记经 opening→一致快照→健康发布→ACK 恢复。过期旧 Worker 不可再发正常 ACK 或处理获准业务写（服务端按 credential、有效 registration、领域权限与 revision 复核；已在失效前提交的事实不回滚，按 operation_key 对账）。同一 Worker 中重登记也不能倒退已经成功发布的本地业务水位；真实重启从权威数据读取。

Helper 只对 verified-cold 执行健康预检，然后在 Office Service 当前登记/授权检查的可靠排序点重新选择在线、未知或真正冷路径。不得长期缓存“无有效 lease”或把过时关闭证据用于新登记。如果冷请求已合法选定，之后才开始的新 Worker 必须先登记、再读已提交的业务事件，不能复用未经验证旧 Frame。检查与 Host admission 非跨系统原子；D02 验证目标实例实际复用/新开及 Note/observe 顺序。若不能证明此边界，保持未放行，不用新增业务 payload 掩盖问题。

已受理原 Pending 继续遵循 H02/H03/H04 的实际 observe/完整 wire/接受响应、omittedCandidates、有界重评；失租不创造新 requestId，不自动清零额度。不得把 Office 的本地发布确认写成 H04 交接成功。重装不重投旧 grant；按原绑定失效规则收敛，新的合法业务依据才可独立产生通知。

verified-cold 的健康预检读取该 Employee 全部已启用 Home 必需领域的一致快照。预检失败保留未受理 Outbox pending、按有界退避，避免空耗 H02 冷准备额度；预检与 initialize 非原子，真实首帧仍须重新读取并 fail closed。已受理后技术重试额度耗尽时，遵循 H04 context_blocked / 授权管理员 recheck；不创建新 requestId 或假称已交接。

**D02 强制衔接 OFF-R3.1-01：** H02 §8.2 自动冷休眠和 §10.2 真正资源释放之间，由可信 Host 组合/管理侧或受信父启动器把真实 CloseReport.resourcesReleased===true（或等效公开释放证据）同步给 Office Service，绑定原 Tenant/Agent、installation/incarnation、实际执行实例及 workerRegistration，条件更新旧登记。迟到/重复释放证据不能使新 Worker 成为冷态；桥接丢失保留 unverified，并走受权恢复。Helper 仍只持 Attention grant。没有该桥接时只可声明手动业务恢复或 HotIdle 在线探针，不能声明全自动冷唤醒通过。此为待实现集成，不增加冻结 H/P 协议。

### 5.3 可靠 Attention、Outbox 与交接

| 业务事件 | 默认行为 |
| --- | --- |
| 新任务、有效改要求、改派、退回、待验收、取消需处理、需完成子责任 | 领域事务提交必要 Outbox；仅真正需要行动的当前合法接收者请求 Attention。 |
| 普通 Task 更新 / 已接受且无后续行动 | 更新可查业务事实并刷新 Home；不默认唤醒。 |
| Human 新目标、明确 DM 求助、合法 @ 且需行动 | Chat 按消息及目标建立可靠通知；普通消息/订阅/已读不自动唤醒。 |
| Calendar 到期 | 当前合法安排产生一次可靠通知给本人；创建/取消不自动执行工作。 |
| Knowledge 待审/退回 | 通知当前合法审核人/作者；普通编辑、发布不广播唤醒。 |

领域事务提交业务变更、HomeProjectionSeq、必要 Outbox。Outbox 最小事实：domain、业务依据/版本、目标 Tenant/Employee/Agent、原目标安装与 incarnationId/grant、稳定 requestId、所需 homeProjectionSeq、首次签发时间/重试状态、可查 ACK/拒绝原因。Helper 真实鉴权，不把领域 payload 送 Host。ACK 只表示 Host 可靠受理，不是读过、实际交接或业务完成。

**已有 Pending 与局部故障：** 若原 requestId 已被 H02 接受但尚未 HandedOff，重试必须复用原目标/incarnation/grant/requestId；不得生成新 ID 绕过 H02/H04 有界额度。普通 view_updated 只是该已有责任的条件变化线索，不直接触发 LLM，也不清零额度；H02/H03/H04 按冻结规则重新评估。当前 Home 的所有启用领域共同组成一个完整业务投影：任一必需领域技术性不可用时，不发布部分健康 Home，避免同一安装多域 Notes 被错误地用另一域的健康帧覆盖。代价是该安装的业务交接暂时整体受阻；通过模块启用裁剪避免未交付 E1 领域成为 C0 的依赖。域恢复后完整 publish，再由原 Pending 的有界重评继续。

Helper 在原授权/请求绑定及 H04 有限受理/重试窗口内重试；过期不以新 ID/新 grant 冒充原请求。撤权/重装不重投旧绑定；仍有业务需要须核实新依据和新目标后独立产生合法通知。普通热提示只用于允许丢失的即时更新，不为同一可靠事件额外热唤醒叠加。

可靠通知与 Home/actionable 的业务依据来自领域持久事实：A03 明确取消/清理报告/确认/最终交付，A02 明确 Human 与消息，A05/A06 按各域规则。受理 ACK、当前投影发布确认、H03 实际 wire/接受响应交接、业务处理与最终人机交付是不同可查事实。缺有效绑定显式阻塞，不猜路由。普通消息或已处理事项不反复唤醒。

### 5.4 业务版本、幂等与 unknown

所有非天然幂等业务写 Tool 都必须在参数 Schema 中显式声明 operation_key，长度 1–128 个 ASCII 字符；App Service 再校验字符集与作用域。当前写 Tool 包括 create_task、edit、create_reminder、resolve_reminder、submit_knowledge、submit_work、review_work、update_requirements、reassign、cancel_task、send_message、review_knowledge、submit_for_review。edit 在两个 ViewType 复用同一参数契约。mark_read 是基于冻结水位的单调推进，set_subscription 是 desired-state 设置；二者天然幂等，不要求 operation_key。search、open_detail、load_more 是读/导航操作，不要求 key。

operation_key 是 App 业务幂等键，不是 Host operation_id、Turn invocationId 或 Attention requestId。Agent 在首次 Tool 调用时生成唯一 key，并随原始 Tool 参数进入 H04 已持久化的 Tool intent。H04 在真实派发前保存原始调用参数；若尚无 durable intent，则不能发生真实派发。崩溃恢复时，原 assistant/tool intent 或 H04 恢复事实应提供原 operation_key；不能让 Agent 猜测或另造 key 重试未知操作。

Office Service 以 (tenantId, authenticatedPrincipalId, operation_key) 建立唯一记录，绑定 action、target、规范化有效参数摘要、观察 revision、结果引用和状态，并与业务变更及必要 Outbox 在同一事务提交。相同 key + 相同意图返回原始结果（仍须当前授权）；相同 key + 不同意图返回 idempotency_conflict。明确的两个独立业务动作即使文本相同也必须使用不同 key。对有外部副作用的领域，业务 key 还必须传递到该外部领域的幂等边界；无法证明时保留 unknown，不盲目重放。

Home.search 支持两种互斥模式：
- 普通搜索：query/entity_types/scope/within 按语义组合；全部省略时默认 scope=actionable。结果是受权分页实体/消息。
- 操作回执核查：只提供 operation_key，不得同时提供 query/entity_types/scope/within。只返回当前 Tenant + 当前认证主体自己的 receipt 摘要及当前仍可见的目标定位。状态为 committed、unknown、not_recorded 或 unavailable；无权与不存在同态。

not_recorded 不等于未执行，尤其不能证明一个外部 Tool 没有发生。只有 H04 证明原 intent 未跨真实派发边界，或领域自身的同 key 事务保证重试不会产生第二次副作用时，才可安全重试。否则先核对原 H04 operation / 业务 receipt；无法核实就保持 unknown，交授权人对账。Home.search 不提供他人操作列表，不新增 get_operation_status 或中央恢复引擎。

回执沿 ToolResult 返回短小事实：业务 ID、revision、状态、必要定位及 projection 故障；不复制整个 View。H04 保存真实 Tool 执行事实/unknown，Crash Note 只提供恢复线索，不使旧工具自动重放。正式父任务验收、Human Delivery、提醒触发、Host ACK、实际交接分别可查询。

## 6. 首批交付边界

| 切片 | 最小交付 |
| --- | --- |
| C0 核心 Office | 一个真实 Tenant + 一个部门 + Chief / Department Router / Executor 三 Agent，可信单人入口；Organization、DM、Task、角色化 Home、全局搜索、消息锚点历史、通用 edit。Task 支持创建、提交、退回、验收、需求变更、改派及 cancel_task；父任务取消后的子责任清理纳入 C0。 |
| C1 个人认知 | Memory 保持独立、Agent 私有的 App，与 Office 并列安装；复用现有 Search/Recall/Resident、私有 Stored + reason；稳定 Agent/Tenant 隔离，P01 角色与常驻记忆联验。Memory 独立安装已确认（AD-020）。 |
| E1 完整 Office 扩展 | Knowledge 投稿/审核/版本维护，Calendar 单次提醒/取消/到期，预置 Public/Private Channel + Thread/订阅。它们属于同一个 Office All-in-One 产品与安装，不拆成多个业务协作 App；按独立短旅途验收。 |
| 延后 | 自助群组创建/成员治理、多用户 Membership、嵌套部门、职级、人事/招聘审批、自主 Agent 创建、Project/Planning、复杂重复日程、长文档编辑、通用文档服务、BL-016 原生 Edit。 |

C0 的三层主旅途不依赖 E1：SOP 可作为 Task 成果交付，但不能称已在 Knowledge 发布。Calendar 已纳入 Office 产品边界，不等于 C0 必须交付日程功能。Memory 是个人认知能力，不与 Office 的组织共享业务数据合并。第一版不承诺完整飞书/Slack。

主验收 C/R/E 三 Agent + 一个部门 + 可信单人入口；两 Agent 只作局部探针，第二 Tenant 用于真实隔离负例，改派增加第二 Executor fixture。C1/E1 的具体实施次序和扩展交付排期由 Owner/D02 确认；E1 已有设计不等于 C0 必须交付。

## 7. H/P 联验与 D01/D02 实施要求

继承冻结 H01–H06、P01、阶段二联合交接和 H06 W01（只读异常检测/报告，无额度与自动干预）。相关权威见 [Index](../index.md)。P01 与新 Super Agent Host 均须实际实现，不能把现有 legacy staticText 或 legacy Host 描述为已具备冻结能力。

**Host Source 事实及 D02 契约：** 当前 legacy host/src/core/session-manager-v3.ts L242 的 source 顺序 systemPrompt→AOTUI→Host→Skill→MCP；AgentDriver.captureContexts L247–267 串行 capture；host/src/adapters/host-driven-source.ts L79–85 调 getMessagesForLLM（message-service.ts L347–359）读取 Session 历史 active window、提供 compaction 工具，不是 H02 Pending Notes capture。AOTUI source 执行 observe。冻结 H03 R3 §3 L78 已建议 Host Source 在 Adapter 前，§4 L108–112、§6.3 L221–229 是新 managed Note capture / coverage。D02 在新 Super Agent Host 实现并注入切点事件核验真实 Note 与 observe、实际 wire/响应关联；仅交换 legacy 数组不算通过。

**其他实施依赖：** 可信 Agent/安装 binding、业务 credential 和真实撤权执行链；敏感内容清除后续 Session 按 H03/H05/H04；H04 保存原始调用与业务键、对账 unknown；P01 持久版本/重建及静态与动态边界；Provider strict Schema、alias、帧容量与 token 预算；D02 生命周期释放证据桥接 OFF-R3.1-01。真实生产租户隔离需独立证明，不能以 Worker 或 tenantId 代替沙箱。

1. **业务探针：** 人类受信预置一 Tenant/三 Agent 与第二租户 fixture，完成 Organization、DM、Task、detail-mounted edit、搜索与 Task revision 事务。手动开关 App 只验证业务恢复，不算自动冷唤醒或 P01 通过。
2. **Service / Worker freshness：** 实现 homeProjectionSeq、可信 Worker registration、Service invalidation subscription、串行完整 Frame refresh、projection_published 和 Outbox gating。注入 HotIdle、忙碌 Worker、Worker 崩溃、ack 丢失、服务不可用和并发更新。

3. **联合可靠性：** 真实 H02–H05 执行/恢复、安全与 Attention；核验 H04 原 intent、业务 operation_key、credential 撤销、完整 Frame、源 ACL、同安装 coverage、H03 R3 空帧判据；注入多发布者乱序、opening lease、close 后迟到回调、预检与 context_blocked/recheck。D02 落实 §5.2 可信释放证据桥接和 H03 managed Note 顺序，不以静态推演宣称通过。

4. **P01 / C1 / E1：** P01 MyRole 正式联验；Memory 稳定 Agent/Tenant scope、reason、Resident；Knowledge 审核与单一 aggregateRevision；Calendar 独立 Helper；Channel/Thread 预置模式各自按 Owner 范围执行短旅途。
5. **真实 Agent 体验：** 不给固定工具步骤，使用合成证据 fixture 验收三层分工；记录导航/Tool Calls、后续观察次数、真实模型输入 Token、Tool Schema/Ref 字节、峰值窗口、普通唤醒次数、失败恢复及成果质量。比较单 Agent 与三 Agent 成本/判断，不预承诺 Token 或速度优势。Provider strict Schema 与 Native alias 长度实际验证，不声称所有 Provider 已兼容。

先收口现有工作区变更，再运行 pnpm check、相关 contract/package tests。H/P 原 T/S/R、JC/K、P01、H06 验收均继承；本篇定义业务预期，D01 将其转成可执行分层测试，D02 明确开发批次和依赖。未执行测试。

## 8. 首轮验收与旅途覆盖（均待实施实测）

### 8.1 原验收 ID B01–B18（继承）

| 用例 | 操作或故障注入 | 可检查的结果 |
| --- | --- | --- |
| B01 独立委托 | 两人使用 Suite 中获授权的 Task 能力（无需使用 Chat），R 委托、E1 提交、R 验收 | 两台 Desktop 用同一业务 ID 查到同一版决定；没有 Chat 记录或 Thread 依赖。反向仅对话时不产生 Task |
| B02 受理与完成 | 事务提交后、Helper 收到 ACK 前断开；用原绑定重试；E1 保持冷休眠直至获准运行 | 一次业务转换，一条可核查的提醒责任；ACK/首次打开时任务仍待处理。E1 恢复后查到当前要求；交接后不行动便休眠，待办仍可查，同一提醒不循环重发 |
| B03 身份与改派 | E1 的提醒已获受理，改派给 E2；另在撤销 E1 业务读权的 fixture 中恢复并尝试旧 ID/Ref | E2 接手；只改派时仍在职的 E1 保有普通 Task 读权但不能旧责任写入。明确撤权后首页、详情、计数、预览均不泄露，旧操作拒绝。新改派有新通知依据；不靠新增 per-task private flag。 |
| B04 版本与并发 | E1 按 v1 准备成果，中途变 v2；随后两个授权操作对同一待验收版本并发 | 不把 v1 成果自动当作 v2 合格；保留反馈和对应版本。同一待验收版本至多有一次有效决定，其余返回原结果或冲突 |
| B05 已提交、不可见回执 | 写业务库成功后模拟 View 发布失败、App 退出或回执丢失，然后重开 | 凭稳定定位在当前授权下确认原结果，员工/Router 仍见正确待办，同一业务意图无重复写入。无证据的外部副作用仍为 unknown |
| B06 摘要与证据的权限 | R 有验收权，成果只引用一个 R 不可读的私密会话；Chief 可读公司正式任务明细，但对该私密会话无权 | R 无法通过链接预览取得私密会话，可以要求补证；Chief 可下钻获准任务和成果，但不见未经授权的私密正文、成员名单或对象数。无权/不存在的查询响应不暴露区别 |
| B07 业务空态与重装 | 注入加载中、读库失败、合法零待办；随后卸载重装同名安装并重发原 Outbox | 不可用/加载不得伪装健康 Home；合法零待办是明确业务正文。旧 grant 不可向新代际投递；当前合法当事人仍可查证业务事实。 |
| B08 认知负担 | 将无须行动的普通更新重复产生 20 次，再指派一个需要行动的任务并提交成果；分别在指派后和提交后比较三个角色首页 | 普通更新不产生可靠唤醒风暴。经授权的员工从短队列一次展开取得要求，Router 从待验收项一次展开取得依据，Chief 的默认视图不加载全部执行明细 |
| B09 私有记忆与静态联验 | E1 写入记忆、常驻、冷重开；E2 猜 ID。后续在 P01 上测 update/unpin/forget、折叠后重建、撤权及 Compaction | E1 个人记录保持，E2 无法读。动态阶段单独出结果；版本化阶段只重建当前有效且授权的常驻内容，操作入口由当前 Turn 提供 |
| B10 管理与人机边界 | 人类在 Chat 表示同意增员，部门 Router 尝试创建 Agent；另测人类亲自执行，Chief 尝试自主创建 | Chat 同意、部门或 Chief 自主创建均不改变系统配置；人类可信执行才可完成创建绑定。模拟创建回执未知，保持待核实，无重复创建或自动扩权 |
| B11 三层责任闭环 | 用户向 C 提出目标；C 委托 R 后休眠；R 创建关联委托给 E1 后休眠；E1 提交，R 验收/修订，再提交部门成果；C 验收并向用户交付 | 各自通过当前授权 View 取到要求与待办；子任务完成不自动完成父任务，不依赖共享 Session/同时运行。用户能查到最终交付，父子责任和验收证据可追溯。Chat 与 Task 独立 |
| B12 高透明、低打扰 | E1 执行期间制造普通进度变化；C 从摘要按需查看子任务、原成果和证据；R 正式提交父任务成果 | 普通进度变化不唤醒 C；C 能直接读取本租户已授权业务明细，不需要逐级索取；在父任务需要其验收时才请求 Attention，不能越权修改 |
| B13 多租户隔离 | Tenant A/B fixture 使用相似成员/业务 ID，尝试跨租户搜索、计数、详情、写入、引用、缓存访问和 Helper 重投/错路由；伪造 tenantId 或安装绑定 | 所有路径拒绝跨租户且不泄露存在性；无跨租户数据或 Attention 副作用；本租户正确访问仍可用。Memory 空间不能由模型参数换租户 |
| B14 Human User 目标与交付 | 用户通过可信入口联系其公司的 Chief；Chief 分派后休眠；重复提交/交付或回执丢失 | 人机身份和目标租户可验证；用户不必接触下级 Agent；最终交付事实可追溯并避免重复副作用，不将 LLM Final 本身视为已经交付 |
| B15 跨层级沟通边界 | E1 遇到普通专业问题、一般阻塞及独立的公司级重大风险（确需 C 决策）；另测 C 主动向 E1 查询证据 | 在无额外异常条件的日常场景，E1 优先通过 R 处理，不将 C 作为默认求助对象，不产生惯常的越级唤醒；在重大风险场景保留直接联系 C 的能力，并按 A02 规则请求其关注；C 可直接核查获准的一线事实；直接联系不改变原任务责任。分别验收 Agent 自主沟通选择与 App/Host 的确定性授权、Attention 约束，不以固定 Tool 调用序列替代策略验收。 |
| B16 Chat 会话权限 | C 尝试查看 R 与 E1 的私聊；非成员及待审批申请者尝试读取群聊；再以已获准成员读取允许范围；通过搜索、Ref、Task 引用、附件及 Attention 尝试旁路 | Chief 职位及同租户身份均不能绕过会话 ACL；入群申请本身无消息读权；已获准成员仅能读取允许范围。非成员不能通过正文、预览、搜索或其他路径获取未授权内容。正式任务可共享业务结论，但其私聊来源仍独立验权。E1 采用可信预置获准历史范围；自助成员治理延后，待审批申请不授读权。 |
| B17 一体化交互 | E1 从直属主管 Profile 打开私聊并发送；R 从任务详情查看 E1 Profile；无权员工尝试同样的导航及私聊读取；冷重开后恢复待办 | 同一 Suite 安装内通过业务 View/Tool 连续操作，不切换 App、不重复查找对象；Profile/会话导航不自动发送、指派或授权；当前已获准的原 View 可保留，未授权消息不可见，关闭后从业务 ID 重建。另验证实际 Context/Tool Schema 规模受控与同安装多域通知不丢业务待办。 |
| B18 日历一体化（A06 交付时适用） | 以当前 Task Ref 调用 Home.create_reminder 显式安排未来跟进，冷关闭 Suite，Helper 到期请求 Attention；另测安排取消、来源权限撤销及重复触发 | 同一 Suite 内完成导航及安排，不需安装独立 Calendar；安排和触发事实持久、按 A06 契约去重；恢复后读取当前授权任务与安排；取消/撤权不会被旧触发绕过，不自动发送消息或完成 Task。此用例不改变当前 V1 的必选交付范围。 |

### 8.2 用户旅途 J01–J08

| 旅途 | 使用入口 | 必须验证的结果 |
| --- | --- | --- |
| J01 三层交付 | Home.create_task / open_detail；TaskDetail.submit_work / review_work；Conversation.send_message | C/R/E 独立判断、可休眠；root/child reviewer 自动派生；子接受不自动父接受；Human-origin root 最终可交付。 |
| J02 跨部门协作/升级 | search / OrganizationDetail.open_dm / send_message / update_requirements | 普通问题先主管、确需 Chief 决策才升级；私聊不越权；正式责任不被沟通改变。 |
| J03 Chief 巡检/历史 | search / open_detail(message/thread) / Conversation.load_more | 近期保留，历史双向定位、合并、去重；不自动已读或唤醒。 |
| J04 改版/改派 | update_requirements / reassign / submit_work | Task 整对象 revision 拒绝旧 Turn；父任务有活动子任务时禁止改要求/改派；新负责人同任务接手。 |
| J05 撤回目标 | cancel_task(partial_result?) / send_message(delivery_for) | cancel_task 属 C0；父取消不递归改写子任务；逐个 child 清理；外部 unknown 不伪报撤销；清理完成后向 Human 交付取消结果。 |
| J06 知识修订/Memory | OrganizationDetail.edit / KnowledgeDetail.edit / submit_for_review / review_knowledge；Memory search/read/write | 已发布版保持有效直到合法批准；Knowledge 单一 aggregateRevision；个人 Memory 不混入公共库。 |
| J07 入职/资料 | 人类可信配置；OrganizationDetail / edit | 不新增自主创建；Profile/Overview 局部编辑，受影响 P01 版本同事务，Markdown 不能改角色或权限。 |
| J08 私密/积压/故障 | search / load_more / mark_read / Home actionable index | 计数/Ref/邻近窗口不泄漏，100+ 积压能滑窗推进，连续已读水位不吞并发消息，多域故障不伪空。 |

### 8.3 联合验收 V01–V11

| 验收 ID | 场景与可检查结果 |
| --- | --- |
| V01（B01/B11/B14） | 真实三 Agent 完成 root → child → Executor 提交 → Router 验收 → Chief 验收 → Human DM 交付；每段允许冷恢复。Chat 不自动建 Task，Task 不依赖 Thread。 |
| V02（Task revision） | Alex 观察 T20 revision 8；David 提交成果使 revision 9；Alex 用旧 Turn 调 reassign/cancel/update_requirements/review_work 必须拒绝并要求重新观察，不得吞掉 subVersion。并发两次 review 仅一个有效。 |
| V03（B06/B13/B16） | 第二租户相似 ID、CEO 猜私聊/私密频道、源 Ref、计数、搜索、预览、链接写入、跨域引用、凭证错路由；写时和读时 ACL 均拒绝越权，无数据或存在性泄漏。 |
| V04（B02/B05/B07） | H04 已持久 Tool intent 后丢回执/进程退出；使用原 operation_key 对账；同 key 同意图不重复写、不同意图冲突；publish 失败只报告投影故障，不重复业务提交；unknown 不盲重放。 |
| V05（View / Edit） | OrganizationDetail / KnowledgeDetail 正文完整时可用统一 edit；详情折叠、hint、omitted 或关闭后当前 Turn 不暴露/不接受 edit；Home 不存在 EditableResourceRef 复制列表；旧 ViewInstance 不能编辑新打开资源。 |
| V06（ORG-02/08、B09） | 修改 Overview/Profile 唯一文本替换、版本冲突、旧角色文本伪造；默认编辑 ACL 生效；P01 多安装受影响版本及静态安全重建；Memory reason/Resident 迁移单独验证，动态 Resident 不重复输出完整正文。 |
| V07（Conversation） | recent 5 + 历史中心前后 2；mark_read 后并发插入消息仍 unread；本人发送消息不能越过未观察缺口；100+ 未读时按剩余容量加载、淘汰已读历史区间但保留 Recent/Unread；新 query 后旧 SearchResults.load_more 被拒；0 回复 Channel 根帖可打开 Thread 并发送首条回复。 |
| V08（Attention freshness / H02-H04） | 同一 Worker 中慢 Tool/open_detail、onClose、后台 refresh、initialize 并发；断言所有 publish 经过同一 Coordinator，asOfSeq 单调不回退。opening lease 必须先于初始快照，启动窗口新事件不得走冷请求；在线事件 Attention 必须晚于覆盖该事件水位的当前健康 publish + ACK；真正冷态须有可信证据。测试通知丢失、ACK 丢失、旧 incarnation、close 后迟到回调、冷预检失败、H02 context_blocked/recheck、必需域故障与恢复。 |
| V09（E1 Knowledge） | 已发布 KN-1 aggregateRevision 5 的两次并发首次 edit 至多一个创建 WorkingRevision revision 6；旧版读者仍见旧版；过期 submit/review 被拒；发布/退回版本单调且唯一。 |
| V10（C0 cancellation / Human delivery） | root 取消后不递归改写 child；root/child 当前合法报告者分别报告停止与 external_effects；合法确认者使用同一 cancel_task 确认结算；unknown 无可信来源回执/授权核查时保持 cleanup_pending，Human Delivery 被拒；迟到回执、重复 operation_key、旧 revision、parent 聚合结算均正确。 |
| V11（P01 / schema slice） | C0 Schema 不含 E1 EntityType/Tool；启用配置来自可信启动清单。P01 MyRole 更新同一完整集合 revision；冷恢复当前合法；Resident 动态管理只显示紧凑摘要。 |

**V08 增量：**

- W 健康@40，保留 Runtime observe、断 Service 续租并暂停本地定时器；TTL 后 E41 到达，Helper 不得走无 ACK 冷路径。
- Service 重启、登记持久证据缺失/未证实、旧 registration ACK 迟到、同 seq fault→repair；均不能把旧 ACK 当健康放行。新登记 publish@41 + 有效 ACK 后原责任恢复。
- opening 中失租、登记与冷请求定序、可信关闭后冷启动、失败预检、初始化失败；首帧真实含当前合法业务，不伪造空态。
- 不通过热 view_updated 或新 requestId 规避原 H/P 规则；对真实 Note 候选、observe、最终输入、接受响应做联验。

V01/B02/B11 + V08：自动休眠真实资源释放→可信桥接→下一事件自动冷唤醒，旧登记释放证据迟到、关闭未释放、失租仍可 observe 或桥接故障均不得误放行。OFF-R3.1-01 是 D02 必须实测项；手动开关不替代。

**V10 增量：**

- Executor 在报告前离任/永久撤权，原凭证和未授权代报拒绝；合法独立替代报告者与 Router 能在证据齐备时推进。
- Router 离任同时影响 Root 报告与 Child 确认：分别指定合法替代，不改原 Task assignee/reviewer，不给其他任务/私聊/来源 App 授权；未结 Child 仍能进入合法取消清理。
- 无独立主体或可信证据时保守 pending；来源 App 迟到终态或可信人工核查后合法推进。不能无证据 unknown→none/settled。
- grant/revoke 与旧 Turn、重复 operation_key、并发 report/confirm、父 revision 更新均验证；同一主体不得兼任同任务报告与确认。
- 无 Child、Child 先 settled、Root report 先到，冷休眠 reviewer 能收到真实必要通知并在 Home 找到下一步；own 确认后无重复唤醒；最终交付去重及权限撤销检查。

### 8.4 ORG 验收
A01 §7 继承 ORG-01–08；具体领域测试归 D01。B01–18、V01–11、ORG-01–08 不重编号。

## 9. 决策与未决工程边界

已确认决策统一记录于 [Decision Log](../decisions/application-architecture.md)。AD-020–025 分别确认 Memory 独立、普通 Task 可见性、Knowledge 默认受众、Organization 编辑 ACL、Home 整体 fail closed、C0 cancel_task。R3/R3.1 已获双 APPROVE；本文和 A01–06 为当前合并权威，旧候选仅用于追溯。尚待实施选定：实际 employeeId/agentId 持久键、数据库/ORM/传输和 credential 签发细节、共享 Host 的生产级隔离证明、C1/E1 排期、E1 自助治理/扩展需求；不得因此恢复已废弃交互或改冻结 H/P。
