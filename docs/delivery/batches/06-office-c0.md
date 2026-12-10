# IM06 · Office C0：Organization + DM + Task 及统一工作台

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G4。A00–A03 权威。纯领域 Service 可在 IM00 后先做隔离测试；正式 Worker/可靠 Attention/静态 MyRole 依 IM03/04。未开始。

## 1. 交付形态与边界

建议新增 demo-apps/office-app/（名称待实施确定）。每个 Agent 的 Office 是独立 SDK App Instance；独立可信 Office Service 承载同 Tenant 的权威领域模块（推荐关系库，SQLite WAL 组合待证明）与 App-owned Outbox/Helper；不把业务表放 host.sqlite。App 作者模块仅导入 @aotui/sdk；受信 Node Service/Helper 及本地 IPC 独立运行，具体传输认证在 X07/X08 review 确定，测试 harness 可用 Runtime。Memory 独立，C0 不注册 E1 Tool/EntityType/KnowledgeDetail。普通 read 不要求权限逐级批准；单人入口、两级 Task、C0 cancel_task 不能削减。

## 2. 子任务包（可在独立模块并行，公共接口先审）

| ID | 模块/候选目录 | 交付物 |
| --- | --- | --- |
| IM06-A | service/{storage,identity,organization} | Tenant/Employee/Department/Binding、可信配置凭证、ACL、MyRole 业务版本 |
| IM06-B | service/chat | DM、Message/seq、读水位、来源 ACL、Human 入口/交付 |
| IM06-C | service/task | 两级委托/版本/验收/改派、cancel/cleanup-only、责任/通知 |
| IM06-D | app/{presentation,views,schemas} | 5 动态 ViewType、2 静态呈现、14 mounts、Ref/通用 edit、导航 |
| IM06-E | service/{projection,outbox} + app Coordinator | 受影响 Employee 水位、登记/健康/发布 ACK、可信释放桥接及可靠 Helper |
| IM06-F | test / integration | Service/SDK 与真实 Host 联验、C0 feature manifest 负例 |

目录是候选逻辑分组，不按表造独立服务；跨领域读经受权 API，写入只由事实所有域进行，跨域授权变化与写操作有确定事务顺序。

### IM06-A1 · 业务身份、存储与最小组织
受信配置解析 tenantId、Host 身份域、agentId、employeeId、installation/incarnation 与当前 service credential；每安装代际独立可吊销业务凭证，模型不可选择 actor/tenant。实际 DDL 唯一约束：可用 Tenant 一 Chief、部门一 Router、Executor 一部门；role+department 派生主管、不复制 managerId。单 Agent×Tenant 绑定、非复用业务 ID；一个人类用户无 Membership/User/Owner 表。可信预置一公司三 Agent 及第二 tenant fixture。撤权先业务 credential/registration/投递失效，再 H05 Host 收敛；离任历史保留。每次查询/计数/预览/引用/回执/写入重新授权；源引用写时和读时 ACL 同态错误，身份 mentions/assignee 单独校验。实际共享 Host 不可信租户不承诺。
Organization 编辑按 AD-023；Profile/Overview Markdown 不改角色/Binding；Tenant Overview 可信配置，当前不加 Tenant edit。业务事务推进可编辑 revision 及所有受影响安装 MyRole 的 P01 R/v（key=my_role，完整集合）。普通变化不唤醒；当前合法 Home 按角色选择有限组织摘要和 Ref。

### IM06-B1 · DM 与阅读
DM 唯一合法双方；可信 Human 作者和 Chief 会话，不自报身份；Message server seq/稳定 id/Markdown、links/mentions、ReadState；普通新消息不默认唤醒，显式 request_attention 且合法目标需行动才 Outbox。Message + 所需通知同事务；Chat 不自动建 Task。Conversation 默认最近5条（read/unread/sent），历史命中前后2且保留近期；before/after 默认5、1–20，最多40展开/实际预算，合并去重/显式缺口、安全滑窗只淘汰已读非近期/锚点历史。mark_read 用冻结 observedContiguousSeq，不能跨未观察缺口/并发新消息；soft deletion tombstone，自己发送只桥接连续水位。搜索与 anchor 周围内容仍验读权。测试 100+ unread、旧查询、并发 send/read、权限变化。

### IM06-B2 · Human Delivery
可信 Human 目标进入 Chief DM 并产生必要通知；root Task 强制 origin_message 或 internal_only=true 互斥（原 Human 消息当前合法核实）。只由合法 Chief 对根终态版本通过原 DM 显式 delivery_for；HumanDeliveryReceipt 以 Tenant/rootTask/terminalRevision/humanTarget 唯一，pending/delivered/unknown；真正 Human 可见/外部回执才 delivered。原渠道失权保留待核查并通过可信管理入口处理，不由 cleanup-only grant 获私聊。普通进度消息不能当最终交付；不以 Final 文本、Host ACK 或 Task accepted 自动宣称送达。

### IM06-C1 · 正常 Task
Chief→Router root，Router→同部门 Executor child，reviewer 可信委托者派生，最多两级，无环/跨租户；根须人类来源或内部；禁止 Executor 正式再分派。Task revision 覆盖状态/责任/req/sub/cleanup，Requirement/Submission 不可变历史；assigned/pending_review/revision_requested/accepted/cancelled，submit/review/update/reassign 按 A03 状态/角色表。冻结 TaskDetail context 作为当前观察证据；execute 每次验活 ACL/整对象 revision/父状态。未结子责任阻止父改需求/改派；旧成果保留而非当前版本。只改派旧员工仍合法在职可读普通 Task，旧写权失效；明确撤权才拒绝读。C0 cancel_task 必须实现。

### IM06-C2 · 取消和清理
初次取消记 cancelled+cleanup_pending；父不递归改子，禁新 child/正常 submit/review；各合法 report actor 停止与 external_effects 报告（none/settled/unknown 必填、partial_result 仅说明），合法不同 confirm actor 独立核实；同 cancel_task Case ①–④，取消终态不重开。外部 unknown 不因无记录/自然语言自述清除；来源 App 可核查具体回执或可信 Human 核查结论，Office 不读 Host 私有 Journal。
离任/撤权/可信失能时 Human 可信管理入口仅指定 Task cleanup-only report/confirm（每职责最多一有效授权、不可双签、不更改历史 assignee/reviewer），grant/revoke 递增 revision，原凭证/旧 Turn 拒绝；独立证据与授权同时成立。Root own 与所有 child 聚合分离，父取消前 accepted 保留，其余 child cancelled+settled 才能最终 settled。Case ②/③ 报告后 reviewer actionable+可靠通知；零 child、Child 先结算、Root 先报告均闭环。unknown 可管理阻塞，不无限唤醒；最后实际责任收敛才给合法 Chief 交付待办。按 A03 §4–5 完整写测试，不将取消简化为 status 更新。

### IM06-D1 · SDK 交互和 Schema
按 A00 §4.3 原表一次定义 14 C0 挂载（Home 3；SearchResults 1；OrganizationDetail 2；TaskDetail 5；Conversation 3）；Root legacy staticText + MyRole P01 + 5 动态。feature manifest 可信 initialize 一次 defineViewTypes；C0 不暴露 E1 tool/enum，变更受控重启。Home 角色化 action summary，visible/total/overflow、优先 Attention 对象；scope=actionable 完整受权分页，不要求隐藏 ID。SearchResults single key=queryGeneration，换查询使旧 ViewInstance 失效，分页用冻结 cursor/generation；详情 multiple 稳定 key，Home.open_detail 路由，不自动发送/已读/创建任务。EntityRef 闭合 {entity_type,id}、完整稳定 ID，当前 Adopt consumer grant，下一 Turn 使用。Schema closed additionalProperties false，用现有支持子集；operation_key 对所有非天然幂等写显式必填，互斥 receipt search 在 App 确定性校验。真实 Provider strict schema/alias 另测，不用 any action/payload。

### IM06-D2 · 通用 Edit 与视图状态
OrganizationDetail 在完整正文（候选 <=8 KiB）且当前可写时提供同逻辑 edit(old_text,new_text,operation_key)，目标/revision 从冻结 ViewContext，不传裸资源 ID；精确唯一 old_text 替换、空值规则与冲突、权限按 A00。Home 无 EditableResourceRef 副本，不加 Document。正文折叠/hint/omitted/关闭不暴露 edit，旧 Turn 拒绝。Framework collapse/expand/close + retained_note，不造 close_*；写成功刷新不自动关 View，导航失败保留其他合法详情。XML Markdown view_name 按当前 Runtime，Root 英文简明域说明、ToolResult 只短回执，不重复教程或整 View。

### IM06-E1 · 业务事务、幂等和投影
Service 写按当前 credential/registration/ACL/revision 原子提交业务事实、受影响 Tenant+Employee homeProjectionSeq、必要 Outbox 与业务 operation receipt；(tenant,principal,key) 同意图返回原记录（仍验权），不同摘要冲突。H04 intent 原 key 对账；not_recorded 非未执行证明；未知不盲重放；projection 失败与业务提交分开。单 Worker Publication Coordinator 全部 initialize/Tool/导航/onClose/refresh/repair 串行，候选 inventory 只在 publish.ok 成功提交。入队不带旧 Frame，队列内一致快照 asOfSeq，requiredSeq/dirtySeq/localMax 检查，最终检查→同步 publish 无 await；有界超时/abort 结算等待。故障 builder 真实 projection_failed，不保留伪健康空帧；任一启用必需域故障整份 fail closed（AD-024）。健康零待办是真实 Home。

### IM06-E2 · 租约与可靠 Helper
initialize 先注册 opening lease/续租、订阅/持久水位对账，再读首帧。当前有效登记持久，健康/故障发布尝试号与 seq 单调 CAS；ACK 锁外发送，迟到旧 ACK 不覆盖 fault/新登记，同 seq repair 重建。失租本地尽力熔断+禁止旧登记写/ACK；Service 持久曾登记证据；current 等健康完整覆盖事件 publish+ACK，unverified 保留原责任有界阻塞，verified-cold 只来自可信未运行/真实不可再采样证据；不能凭 TTL/close callback。冷请求前所有启用域只读预检并可靠复核登记；真正冷首帧读最新状态。OFF-R3.1-01 接 IM03 可信释放桥接，绑定实际原 instance/incarnation/workerRegistration 条件更新，迟到旧释放/桥接故障不误放行。Helper 只持 Attention grant；A/H03/H04 既有 pending 有界重评，不伪造新 ID、不把 local ack 当交接。不将 Service invalidation/view_updated 当普通 LLM 唤醒。

## 3. 实施顺序与出口
A 的身份/存储最先；B/C 先纯业务 fixture 并行，交付/取消/源 ACL 与公共版本联审；D 用真实 SDK Runtime probe 构建交互并测试预算与旧 Turn；E 与 IM03/04 接入最终 Host/Static。F 完整执行 B01–B08/B10–B17/ORG-01–08/V01–08/V10/V11 的 C0 适用断言，E1/C1 专项延后而不标 PASS。G4 要有持久业务事务+真实 SDK View/Tool+真实 Host 新鲜度桥接、功能关闭测试，且不得以 SDK 探针代替 G5 真实三 Agent。输出当前 package build/test、可靠故障证据、已冻结 C0 7 类呈现/14 挂载，不扩产品接口。
