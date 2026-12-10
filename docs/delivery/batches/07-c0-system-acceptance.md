# IM07 · 真实三 Agent C0 联合验收与交付门

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G5。前置 G2、G3 P01/W01、G4 Office C0。未开始。

## 1. 目标
正式验证“数字公司”而非两个 Agent 的探针。当前交付范围 C0，MyRole P01 是必选，H06 W01 只读报告已验证；Memory C1、Knowledge/Calendar/Channel E1 未启用时不作为 C0 的失败项，不假称已交付。

## 2. 顺序

| ID | 具体测试活动 | 必须拿到的真实证据 |
| --- | --- | --- |
| IM07-01 | 准备受控可信 Host 根、真实三 Agent（C/R/E）、一个 Tenant/部门、Office C0 manifest、另一 Tenant 与 E2 fixture；运行选定实际 Provider 之前检查 secret/endpoint/ABI。 | 当前实际 Agent/desktop/install/incarnation、权限、Node/SQLite、Provider/Schema/版本、独立业务库；无跨租户或生产数据。 |
| IM07-02 | 先跑确定性 scripted Provider 的真实 Host+Runtime+Office 全路径，逐步注入 A/B/C/D/E/F/G/H/I/J、进程强退/关不掉/通知丢失/DB failure；再实际 Provider。 | D01 E2E-HOST-01、实际 wire/接受响应、H04 原事实与业务回执可关联；无复活旧 grant、无重放 unknown；真实资源释放、FIFO/permit 与 Worker 容量。 |
| IM07-03 | D01 E2E-OFFICE-01 八张发票真实工作旅途。给目标和合成来源，不教固定 Tool 序列，允许模型选择合理沟通/搜索/退回。 | C/R/E 各自有实际独立判断，父子 Task 及 req/sub/revision、两项差额共14200/运费680另列、来源证据、SOP 作为 Task 成果、真实 Human Delivery Receipt。 |
| IM07-04 | 需求 v1→v2、旧 Turn submit/review/reassign 并发、E1→E2 改派与单独撤权；Task 全员读不破私聊/来源 ACL；第二 Tenant 同 ID 全负例。 | 同对象 revision 不吞新成果，旧责任写权拒绝、明确失权时所有查询/计数/Ref/链接拒绝；合法对照可用。 |
| IM07-05 | E2E-OFFICE-02 根取消/子责任、外部 unknown、失活替代清理及人工对账。 | Case ②/③→reviewer 的可靠通知，独立双主体/证据；无证据保持 pending；原历史不改，最终 root settled 才允许 delivery_for。 |
| IM07-06 | E2E-OFFICE-03 自动休眠与冷唤醒、W@40失租暂停、E41、Service 重启、迟到 ACK/释放证据、故障恢复。 | 真实 resourcesReleased→可信桥接→verified-cold→自动冷激活；未证退出保持 unverified，不用手工打开替代。各业务事件与发布/ACK/实际交接区分。 |
| IM07-07 | MyRole/P01 冷重建/更新/撤权、Profile Edit 唯一替换/旧 Turn、100+ 消息滑窗、strict Schema、H06 实际异常对照。 | P01 全条件、无重复常驻/普通更新不唤醒、可见 Tool/Ref、报告只读且不干预；实际输入/Token/窗口/预算与测量一致。 |
| IM07-08 | 全量适用测试和独立代码/证据 Review；运行真实合成任务对比单 Agent 与三 Agent。 | 逐 ID 结论（PASS/FAIL/BLOCKED/禁用 profile 证明）；量化 Tool/导航/observe、Token/真实调用、唤醒/资源峰值/恢复耗时/结果质量，不预设收益。 |

## 3. 退出标准
D01 适用必选用例全部实际 PASS，P0/P1 和未解释 flaky 红测为阻塞。目标 Provider 真实 profile 验证，不把 fake 或单一 happy path 当完整；实际 Human 能见结果，Host Final 非证据。OFF-R3.1-01 是强制门，手动恢复只能诊断。C0 不依赖 Memory/Calendar/Knowledge，C1/E1 留未实施或独立验收；禁用自主管理/创建、PTC、未证后端/Provider/生产共享 Host 必须有真实 fail-closed 负例。pnpm check/contracts/受影响 build/test/consumer integration 完整执行，报告最终 commit/lockfiles 与回退/已知限制，Owner 验收之后才标 C0 实现通过。
