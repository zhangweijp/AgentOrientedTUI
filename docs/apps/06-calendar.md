# A06 · Calendar · 未来工作与独立提醒 Helper

2026-12-10 · 权威合并版 R1（首份领域规范）· 基于已获 Astra / Carbon 双 APPROVE 的固定 R3 + R3.1。已完成设计合并，待 Owner 确认本次合并文本冻结；尚未实现或执行测试。Office E1 领域；产品安装边界已确认，不承诺 C0 交付。

上游：[A00](00-business-suite.md)、[H02](../host/02-scheduler-attention-lifecycle.md)、[H04](../host/04-persistence-recovery.md)。评审历史：[最终交接](../reviews/office-r3/final-review-handoff.md)；决策：[Decision Log](../decisions/application-architecture.md)。逻辑对象/接口用于实施设计，不是已存在的 SDK API、SQL DDL 或已通过测试的功能。

## 1. 产品责任
Agent 显式为自己安排未来关注；Task dueAt 是要求，不自动等于 Reminder。Calendar 自有事实、时钟、取消和到期，Host 只负责通用 Attention，不引入业务 Cron。

## 2. 模型、状态与可靠触发

Reminder：id、owner、triggerAt(UTC)、note Markdown、linkedEntity?、status、revision、occurrenceId。本人单次安排；Task dueAt 是交付要求，不等于自动提醒。scheduled→due→acknowledged，scheduled→cancelled。Helper 独立于 App Instance，以可信服务时钟在事务内核对安排、当前 owner/来源授权及有效性，创建一次到期事实和 Outbox；取消与到期确定顺序。已触发不能撤回 Host ACK；恢复后查实际状态，acknowledge 仅移出提醒待办，不完成 Task。已取消重复返回既有状态；已到期取消可明确返回已触发并给确认入口。来源取消/失权时不泄漏正文，未触发的已无合法依据的安排明确失效（内部原因，授权读者只见合法最小状态）。不自动改派个人提醒，不自动调用外部 Tool，不在 Host 加业务 Cron，不做重复日程。

## 3. 交互、权限及恢复

Home 显示当前合法到期安排/短记录；以当前合法 Task/Conversation 等 Ref 调 Home.create_reminder(trigger_at,note,linked_entity?,operation_key)；Home.resolve_reminder(target,decision cancel/acknowledge,operation_key) 明确取消或确认。搜索 reminder 返回短完整记录，open_detail 可刷新相应 SearchResults，无 ReminderDetail。只有 owner 可改自己的安排；来源对象读权不授个人提醒改权，写入及触发均核对当前来源权限/owner。可靠到期 Outbox 绑定原安装/授权/requestId 和业务水位，Helper 独立运行；冷唤醒及失租证据、取消/触发并发、重装去重、unknown 均继承 A00 §5。不把取消旧 ACK 当成可撤回 Host 交接；收到已触发提醒时读取真实当前合法状态。没有合法来源不披露正文。

## 4. 验收

B18/V08：从当前 Task Ref 安排跟进，真实冷关闭 Office 后独立 Helper 到期，合法唤醒获取当前安排与来源；取消与到期并发只形成合法结果、重复 occurrence/operation_key 去重、来源撤权不泄漏、已触发 ACK 不伪称撤销。无自动执行 Task/Chat，无重复日程。未执行测试。
