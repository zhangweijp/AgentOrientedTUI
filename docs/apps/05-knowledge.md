# A05 · Knowledge · 共享知识、修订与审核

2026-12-10 · 权威合并版 R1（首份领域规范）· 基于已获 Astra / Carbon 双 APPROVE 的固定 R3 + R3.1。已完成设计合并，待 Owner 确认本次合并文本冻结；尚未实现或执行测试。Office E1 领域；不阻塞 C0 三 Agent Task/Chat 主闭环。

上游：[A00](00-business-suite.md)、[A01](01-organization.md)、[A04](04-memory.md)。评审历史：[最终交接](../reviews/office-r3/final-review-handoff.md)；决策：[Decision Log](../decisions/application-architecture.md)。逻辑对象/接口用于实施设计，不是已存在的 SDK API、SQL DDL 或已通过测试的功能。

## 1. 产品目标
个人经验可由 Agent 主动整理为合法共享知识；部门 Router 审核/指导。已发布内容是当前共享业务材料，不自动升级为系统政策；不复制其他员工私有 Memory/私聊。发布受众与任务可见性独立。

## 2. 模型、版本与状态

Knowledge：id/title/author/departmentId/audience/publishedVersion?/aggregateRevision；PublishedVersion：不可变 body Markdown、来源、审核者、时间及单调 publishedVersion；WorkingRevision：basePublishedVersion?、body、author、state(draft/pending_review/revision_requested)、feedback/evidence。每项最多一个活跃工作稿。**aggregateRevision 是唯一并发控制版本**，覆盖首次工作稿创建、工作稿编辑、送审、退回、发布；PublishedVersion 只表示已发布内容的历史序号，不作为第二把并发锁。

初次 submit_knowledge 完整投稿直接待审。已授权作者对发布版的第一次 edit，在同一事务内校验 Knowledge.aggregateRevision、创建唯一工作稿并递增 aggregateRevision；唯一部分索引保证同一 Knowledge 最多一个活跃工作稿。并发首次编辑只有一个成功，另一个收到 revision conflict。后续 edit 只修改工作稿；旧发布版始终保持当前有效。作者完成后 submit_for_review；部门合法 Router 核实 aggregateRevision、来源、受众，review_knowledge 通过原子推进 publishedVersion 并关闭工作稿，或退回并保存指导/通知作者。所有操作使用 KnowledgeDetail 冻结 ViewContext 中的 observedAggregateRevision；服务端再次校验并递增。草稿/待审仅合法作者与审核人可读，其他读者只获准当前发布版。AD-022 确认 department 为默认受众、company 由获权审核人明确选择。引用其他域不自动获得源读权。知识发布不自动赋予系统政策、修改任务、同步私人 Memory 或唤醒全员。

## 3. 交互、权限与通知

Home.submit_knowledge(title,body,source_tasks?,operation_key) 完整初投直接待审；Home.search/open_detail 打开当前合法 KnowledgeDetail multiple key=knowledgeId。已发布读者只看到当前合法发布版；作者/审核者获准查看工作稿和反馈。detail-mounted edit、submit_for_review、review_knowledge 的 Schema 见 A00 §4.3–4.5；当前 aggregateRevision 绑定冻结 ViewContext。首 edit 创建唯一工作稿，已发布版继续有效；pending_review 不开放 edit，退回后作者修订；发布与退回各自版本校验，反馈必需。来源引用按 A00 写时/读时 ACL。待审核通知 reviewer、退回通知作者；普通编辑/发布不广播唤醒。Home 显示获准待审/待修订事实与 overflow/actionable；E1 域失败按 A00 整份 fail closed。

## 4. 验收

V09/V06/V03/J06：并发首 edit 唯一工作稿，旧 aggregateRevision 提交/审批拒绝，当前发布版不被草稿覆盖；合法审核发布新版本或退回，department 默认/company 显式选择，私有 Memory 不泄漏，来源无权同态不可用。未执行测试。
