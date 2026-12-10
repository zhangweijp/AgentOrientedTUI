# IM09 · Office E1：三个独立扩展任务书

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)。A02（E1）、A05、A06、A00 权威。IM06 已稳定后可按域先做开发，正式产品发布以 IM07 C0 合格为基础；实际交付次序由 Owner 确认。未开始。三个子包可分别评审/启用，不把任何一个未启用域作为 C0 依赖。

## 1. IM09-A · Channel / Thread（A02）

| 子项 | 任务与验收 |
| --- | --- |
| A1 持久模型 | E1 可信预置 Public/Private Channel 及获准成员/历史范围；Thread 继承源 ACL，订阅与读权独立；无新自助群治理/邀请/审批引擎。每条 Channel 根消息同事务唯一 Thread 头（即使0回复），迁移/惰性补建唯一 rootMessageId。 |
| A2 交互 | 复用 Conversation key=conversationId，独立 Message/Thread EntityRef（闭合对象、两槽），搜索命中定位原会话及历史窗口；根帖固定与最近5回复，40窗口/实际预算，复用 mark_read/load_more/send_message；新增 set_subscription desired-state。 |
| A3 通知/权限 | 仅合法显式 @ + request_attention 且需行动时通知，普通消息/订阅不广播。非成员/待审批/Chief 无越权；公开预授权未订阅可读，Private/Thread 当前合法权限、计数/Ref/预览/链接同态错误。 |
| A4 验收 | B16/V03/V07/J03/J08：0 回复 Thread 首条回复、并发根帖唯一、旧 ACL/跨 tenant、并发读水位和历史搜索、无自动唤醒。C0 feature manifest 未启用不注册 enum/Tool，现有 DM 回归。 |

## 2. IM09-B · Knowledge（A05）

| 子项 | 任务与验收 |
| --- | --- |
| B1 领域模型 | Knowledge aggregateRevision 唯一并发锁、不可变 PublishedVersion、唯一 WorkingRevision（唯一约束）；初次完整 submit_knowledge 直接 pending_review；旧发布版一直有效，首次 edit 创建工作稿、后续编辑只改稿，待审不开放 edit。 |
| B2 交互 | Home.submit_knowledge / search / open_detail；KnowledgeDetail multiple key=knowledgeId，新增通用 edit、submit_for_review、review_knowledge（publish/revise，退回反馈）；统一 edit schema/detail 可见性与冻结 observedAggregateRevision，执行端实时 ACL/revision。 |
| B3 权限 | 合法作者/Reviewer 才读工作稿，department 默认，company 由获权 reviewer 明确选（AD-022）；来源 links/source_tasks 写时与读时授权，私有 Memory 不自动同步；知识不自动改 Policy/Task 或全员唤醒。 |
| B4 事务与通知 | 业务事实、受影响投影 seq、必要 Outbox、operation_key 同事务。并发首 edit 只一个稿，旧观察拒绝，送审通知当前 Reviewer、退回通知作者，普通发布/编辑不广播。 |
| B5 验收 | V09/V05/V06/V03/J06：两次并发首 edit、旧 published 保持、退回/修订/再次送审、发布 audience、失权与对账。C0 无 KnowledgeDetail/Tool/enum；不新增 Document View。 |

## 3. IM09-C · Calendar（A06）

| 子项 | 任务与验收 |
| --- | --- |
| C1 模型/事务 | Reminder owner/UTC triggerAt/note/linkedEntity/status/revision/occurrenceId；scheduled→due→acknowledged 或 scheduled→cancelled；owner 自己单次安排，Task dueAt 不自动触发提醒。 |
| C2 独立 Helper | Office App Instance 冷关闭仍运行，可信服务时钟/事务在到期时检查当前 owner/source ACL/有效性，唯一 occurrence+Outbox+seq；取消/到期确定排序；已触发 Host ACK 不可撤回。 |
| C3 交互 | Home.create_reminder / resolve_reminder(cancel/acknowledge)；短完整 reminder 于 Home/SearchResults，无 ReminderDetail；合法来源 Ref；ACK 只移个人提醒，不完成 Task 或发送消息。失权/来源取消不泄漏正文，未触发且无合法依据明确失效。 |
| C4 可靠性 | 继承 Office current/unverified/verified-cold、健康预检、可信释放桥接及原 grant/requestId；Helper 不是 Host 管理者，失租不误放行。重复 cancel/ack/occurrence/key/重启对账；不新增 Host Cron/重复日程。 |
| C5 验收 | B18/V08：真实冷关闭/到期唤醒，取消与到期并发、source ACL 变化、已 ACK、重装/重复触发；无自动执行外部 Tool。未接桥接不能声称自动唤醒。 |

## 4. 各扩展独立启用与总量
可信启动 manifest 在 initialize 前决定注册的 Tool/View/EntityType（不动态追加）。仅启用实际交付域且权限合法；每次新增域都补全 Home/actionable/Outbox/完整 Frame 与 domain failure fail closed；未启用域不阻塞。完整 Office 8 呈现、6 动态、21 挂载/20 逻辑契约；C0 7/14 不变，完整 E1 合计 +7 mounts（Channel subscription 1、Knowledge Home+Detail 4、Calendar Home 2）。分别完成域单测、SDK/Service、真实 Host 以及合成 Agent 短旅途，执行 D02 G7，回归 C0。E1 三域可分次交付，各自明确启用/测试/未实施状态，不提前承诺排期。
