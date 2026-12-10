# A03 · Task · 委托、验收、改派与取消

2026-12-10 · 权威合并版 R1（首份领域规范）· 基于已获 Astra / Carbon 双 APPROVE 的固定 R3 + R3.1。已完成设计合并，待 Owner 确认本次合并文本冻结；尚未实现或执行测试。Office C0 领域；独立 Task 业务事实，不强制 Chat。

上游：[A00](00-business-suite.md)、[A01](01-organization.md)、[A02](02-chat.md)。评审历史：[最终交接](../reviews/office-r3/final-review-handoff.md)；决策：[Decision Log](../decisions/application-architecture.md)。逻辑对象/接口用于实施设计，不是已存在的 SDK API、SQL DDL 或已通过测试的功能。

## 1. 产品责任与读取权限

正式委托有独立 ID、要求、责任和验收，不依赖 Chat 的同意或 Driver Final。Chief/Router/Executor 各层承担专业判断。AD-021：普通正式 Task 同 Tenant 在职员工默认可读；写入按当前合法责任，C0 不加 per-task private flag；改派只收敛旧责任写权，若同时离任/撤权则按 ACL 拒绝读取。私聊/来源读权仍单独核查，验收证据应可核查；无权私聊不能作为唯一证据。

## 2. 模型与状态

| 对象 | 必要信息 |
| --- | --- |
| Task | id, title, parentId?, assigneeId, reviewerId, status, currentReqVersion, latestSubmissionId?, revision, dueAt?, originMessageRef?, internalOnly?, cancellationCleanupStatus?(cleanup_pending/settled) |
| Requirement | taskId, reqVersion, brief Markdown, reason?, author/time, links?；不可变版本 |
| Submission | taskId, subVersion, reqVersion, submitterId, result Markdown, evidence/links, time；不可变 |
| CancellationRecord | taskId, cancelledBy, reason, entries[]；entries 为追加式记录，包含 phase(cancel_request/assignee_report/reviewer_confirmation/grant/revoke)、真实 actor/actorRole、reason、externalEffects（报告/确认）、partialResult?、links?、operationKey、time、适用的授权/报告定位；限定职责授予/撤销字段见 §4；不覆盖历史。 |
| Review / change record | 当前 req/sub 版本、reviewer、accept/revise、feedback；改派/取消的原新责任、原因、版本与时间 |

C0 一个直接执行人、一个验收人，两级父子任务。职责关系固定为：Chief 创建 root Task，assignee 是同 Tenant 合法 Department Router，reviewerId 自动设为 Chief；Department Router 只能在自己负责的 root Task 下创建 child Task，assignee 是同部门合法 Executor，reviewerId 自动设为该 Router；Executor 不创建正式子任务。创建 child 时 parent 必须是 root（parent.parentId 为空）、parent.assigneeId 必须等于 caller，且 parent 为可委托的非终态。由此锁死最多两级父子树，不接受模型自报 reviewerId 或跨 Tenant 指派。root Task 必须且只能选择 origin_message 或 internal_only=true；child Task 不携带这两个字段。

正式委托资格从当前关系校验，网络协作不自动获得指派权。Task 与其父子同租户无环；不做工作流依赖图、多人共同负责、任意状态编辑。Brief 合并要求与验收标准为 Markdown，确保可读、可验证；成果必须带获准、可重读的材料或版本化证据。验收人无权读的私聊不能作为唯一可核查依据。

~~~mermaid
stateDiagram-v2
    [*] --> assigned: create
    assigned --> pending_review: submit
    pending_review --> accepted: accept
    pending_review --> revision_requested: revise
    revision_requested --> pending_review: resubmit
    pending_review --> assigned: update / reassign
    revision_requested --> assigned: update / reassign
    assigned --> cancelled: cancel
    pending_review --> cancelled: cancel
    revision_requested --> cancelled: cancel
~~~

assigned 包含可执行/实际工作中；不加 start_work Tool 或根据 Host Running 生成任务状态。Task.revision 是整对象乐观锁，每次需求、成果、状态、责任或取消清理状态变化都单调递增。TaskDetail ViewContext 固定 observedTaskRevision、observedReqVersion、observedSubmissionVersion。任何写操作都必须核对 Task.revision 与当前状态；旧 Turn 不得覆盖新成果或状态。模型不传 revision 参数。父任务有未结子责任（含取消清理未收敛）时暂拒绝 update_requirements / reassign，避免子任务继续按旧目标执行；先完成子任务或收敛其取消清理，再修改父任务。

| 动作 | 前置条件与结果 |
| --- | --- |
| create_task | Chief 创建 root、Router 创建 child；reviewerId 由 caller 派生；root 的 Human 来源与 internal_only 互斥且必填；parent 只能是 caller 当前负责的可委托非终态 root。创建 assigned、req v1，通知 assignee。 |
| submit_work | 当前 assignee、assigned/revision_requested、Task revision 与当前 req 匹配、父任务未取消；保存完整成果新版本，转 pending_review，通知 reviewer。父任务取消后禁止正常提交。 |
| review_work | 当前 reviewer、pending_review、Task revision 与当前 req/sub 版本匹配；接受→accepted，默认不唤醒已无行动的员工；退回→revision_requested，feedback 必需，通知执行者。父任务取消后禁止 accept/revise，须走取消清理。 |
| update_requirements | 当前合法 reviewer、Task 非终态、整对象 revision 匹配、没有未结子责任（含取消清理未收敛）；新 req + revision，回 assigned，旧提交保留但不当当前结果；通知执行人。 |
| reassign | 当前合法 reviewer、Task 非终态、整对象 revision 匹配、没有未结子责任（含取消清理未收敛）；child Task 只能改派给同部门 Executor，root Task 只能改派给同 Tenant 的其他合格 Department Router；同一 ID 责任变更，revision 增加，历史保留，旧写权收敛，通知新负责人。C0 的主要改派场景是同部门 Executor 之间改派。 |
| cancel_task | C0 必须能力；reason、external_effects（必填 none/settled/unknown）、partial_result?、links?、operation_key。正常 reviewer 发起取消；父已取消时当前合法报告者/确认者可按清理授权发起 Child 取消。已 cancelled 的后续报告/确认仍用同一 Tool。所有动作校验 Task revision，保留历史。 |
| parent cancellation | root 取消不递归改写 child；禁止新建 child、正常 submit_work 与 review accept/revise。root 与未结 child 的当前合法报告者收到停止/清理责任。父取消前 accepted 的 child 保留；其余 child 必须 cancelled+settled。 |
| cleanup settlement | 每个 Task own cleanup 先有合法停止/外部效果报告、再由不同合法主体确认；自身确认并不等于父聚合 settled。root 自身已结算且所有 child 已 accepted（父取消前）或 cancelled+settled 时才可 settled。unknown 仍 pending；不得伪报外部操作已撤销。 |

## 3. 交互与版本

Home.create_task 选择当前合法员工 Ref，显式 parent_task 或 root 人类来源 origin_message/internal_only 二选一；参数与统一入口见 A00 §4.3。创建不自动打开 TaskDetail。TaskDetail multiple key=taskId，显示完整 Brief/当前要求、责任、当前成果及反馈、父子及证据 Ref；ViewContext 固定 taskId、observedTaskRevision、observedReqVersion、observedSubmissionVersion 与必要状态。所有非幂等写带 operation_key，执行端当前 ACL+整 Task.revision+父状态，不让模型重复填写版本；返回当前结果/冲突，旧成果历史不当当前。Home/actionable 从持久真实责任产生，不能按终态 status 简单过滤清理/交付。

## 4. C0 取消清理：同一 cancel_task 与有限替代职责

external_effects 每次调用必填：none=有依据确认未启动外部副作用；settled=有依据确认所有已启动外部效果均已终结（不等于撤销）；unknown=至少一项无法确认。无默认 settled；它是结构化报告，不是机器证明。partial_result 只是工作说明。Task.status=cancelled 不代表 cleanupStatus=settled。

| Case | 当前角色及前置条件 | 动作与结果 |
| --- | --- | --- |
| ① 发起取消 | 当前合法 reviewer + 非终态；可信 Human 对已不可用根 reviewer 的特殊撤回见下文 | 写 cancel_request、cancelled+cleanup_pending、reason，通知当前 report actor。发起人的 external_effects 只是记录，不跳过停止报告/独立确认。 |
| ② Child 取消 | parent 已 cancelled + 未结 Child，当前合法 report actor，或清理性 confirm actor | report actor 可取消并同时追加 assignee_report；confirm actor 发起则仍待报告。不能正常提交/验收。 |
| ③ 停止报告 | cancelled+cleanup_pending，当前合法 report actor，own 最新报告尚未有效确认 none/settled | 追加 assignee_report（停止结论、partial_result、external_effects、真实 actor）；不自行结算，通知当前 confirm actor。 |
| ④ 核查确认 | cancelled+cleanup_pending，有当前可用报告且尚未有效确认 none/settled，当前合法 confirm actor | 追加 reviewer_confirmation，绑定当前报告及观察 revision；有证据方可确认 none/settled，否则 unknown 保留 pending。已确认 own 不因父聚合等待重复开放。 |

每阶段新业务键，Task.revision 单调，重复原键返回原结果（仍需当前授权）。enabled 按表减少暴露，不代替 execute。普通 submit_work 仅 assignee+assigned/revision_requested+父未取消；review_work 仅 reviewer+pending_review+父未取消；update_requirements/reassign 仅合法 reviewer+非终态+无未结子责任，reassign 还须有合法同层候选。旧版本、旧责任、撤权拒绝。终态不重开、不重写旧成果。

### 4.1 可信 Human 的限定 cleanup-only 授权

原 assignee/reviewer 有合法授权且可履职时按本节正常清理规则。若任一责任人离任、业务安装撤权或有可信管理证据确实无法履职，原身份/旧凭证不能继续操作；**可信 Human Office 管理入口**可按单个 Task 指定 cleanup-only 替代责任人。仅限已取消待清理 Task，或已合法取消的父任务下需要停止的未结 Child；若根 reviewer 已不可用且 Human 明确撤回该根目标，可信 Human 可通过同一取消领域校验发起取消后进行上述授权，不恢复普通执行权限。

在 CancellationRecord 追加 grant/revoke 记录：taskId、原责任主体、替代主体、职责(report 或 confirm)、授权人、原因/可核查失能依据、授予时 revision、grantId、当前有效性。每个职责最多一个当前有效替代主体；原有职责有效则无须授权。被替代的清理职责不与原主体并行有效；撤销或替换必须推进 Task.revision，原主体恢复时由可信管理入口显式重新指定，不自动恢复旧授权。grantId 是业务审计定位，不是模型参数或新 Host grant。

替代者为当前同 Tenant 合格在职员工且有有效业务安装授权，或由可信 Human 入口实际承担该次核查职责。仅授指定 Task 的取消清理操作及完成它所需、原本合法的 Task 读取，不授来源 App、私聊、Host 管理、普通 reassign/submit/review 或全租户接管权。保留原 assigneeId/reviewerId；普通组织换帅不自动迁移所有任务。**同一 Task 的报告者与确认者必须是不同可信主体**（不能同一人换角色代签）；Human 作为实际承担者同样受限。若暂时无合格独立承担者，留下明确管理阻塞并可重新授权，不伪造已清理。

### 4.2 同一个 cancel_task，仍是原四种动作

对 Case ②/③ 中“当前 assignee”及 Case ④ 中“当前 reviewer”的清理动作，解释为服务端根据 Task/当前有效 cleanup-only 记录解析的 report actor / confirm actor。Case ① 的正常取消权限不扩大；替代 confirm actor 仅在已取消父任务下允许对未取消 Child 发起清理性取消。可信 Human 管理入口可以代为提交其本人获准的清理动作，直接使用同一 Task 领域服务、状态/ACL/revision/幂等校验；不另造 LLM Tool，不允许伪造原 Agent 的签名。

取消报告记录真实 actor、有效职责及 grantId（如有）、停止结论和 external_effects。替代报告者不是原执行人，不能把自己的未知当成原执行人从未启动外部动作；必须核实或明确 unknown。确认绑定当前有效报告记录及观察 Task revision；授权变化使旧 Turn/待确认依据重新核验，不能由已撤权主体的旧报告自动推进。已合法结算的历史不因离任而重新取消。重试沿原 operation_key；新的报告、确认、授权操作使用新业务键。替代授权不修改已经接受的历史成果。

**证据是独立前提。** none 必须有依据证明未启动外部效果；settled 必须有可信依据确认已启动效果均已终结（不等于撤销）；不确定就是 unknown。对原报告 unknown 或替代清理，结算依据必须是来源 App 可核查且与具体 Task/外部操作对应的回执，或可信 Human 管理入口持久记录的授权人工核查结论；普通 links 只作定位，写时/读时 ACL 和来源核查都要成立，不是自动认可。C0 没有可核查外部回执集成时使用上述真实人工核查路径，不假设 Office 自动遍历所有外部 Tool。Reviewer 对据实核查负业务责任，Office 不读 H04 私有 Journal、不用模型自述、无记录、partial_result 自动清除 unknown。没有可信依据时不得提交 none/settled 确认；维持可恢复 pending。人类核查记录不是自动替代另一角色确认，也不把外部 unknown 改写为 Host 已知。

### 4.3 持久责任、通知与父聚合

取消的 own cleanup 确认与子任务聚合继续分开。child 在父取消前 accepted 的历史保持；已 cancelled 但未 settled 的 child 仍是未结清理责任，不得因其 status 是终态而漏掉。下面的变化与业务写、受影响 homeProjectionSeq、必要 Outbox 同一事务完成。

| 变化 | 当前需要行动的对象 |
| --- | --- |
| 初次取消 / 合法替代授权生效 | 当前 report actor 的停止/核查责任进入 Home/actionable 并按新的真实责任通知；已存在待确认报告时，当前 confirm actor 也可发现。失效主体不再获得新通知。 |
| Case ② 或 Case ③ 保存新的有效报告 | 当前 confirm actor 在 Home 中看到待确认，建立可靠 Outbox；Root 无 Child 也成立，不依赖末个 Child 的结算事件。 |
| 确认 unknown / 等外部核查 | 保留未决任务与阻塞原因，显示下一责任人/可信管理核查入口；相同未决事实不循环唤醒。只有有效的新证据、报告进展或替代授权等实际责任变化才建立新通知。 |
| own 已确认、仍有未结 Child | 不重复开放已完成 own report/confirm；显示父聚合等待。每个未结 Child 按自己的有效清理责任呈现。 |
| 最后一项 own/Child 责任收敛 | 同事务重新计算父 cleanupStatus，推进受影响父 revision；若 Human-origin root 进入 settled 且尚需交付，为合法 Chief 建立 Human Delivery 待办及可靠 Outbox。 |

Home 的 Tasks requiring action / scope=actionable 来自上述当前持久责任；权限和启用切片实时过滤，visible/total 与 overflow 保持准确。Human-only 管理阻塞在现有可信管理入口可查，不假装是 Agent Tool。Outbox 以 Task、当前责任主体、阶段及实际业务依据版本幂等；不以每个心跳/重复相同报告制造新的业务事件。Child 先结算、Root report 先到、无 Child 均能推进；可合并通知，但不能漏掉实际待确认或最终交付。

## 5. Human Delivery 和外部效果边界

**最终取消交付前置：** 根 own 清理已确认且全部子责任收敛（父取消前 accepted 或 cancelled+settled）；未核实不得宣称最终清理完成，允许普通合法进度 DM。具体原渠道、送达与换帅限制由 A02 §5 权威管理。

Chat 的原始来源与 HumanDeliveryReceipt 由 A02 §5 权威管理；Task 仅提供根来源、当前终态版本及 cleanupStatus 的合法事实。取消不杀 Host 或外部进程，不自动撤销付款/消息等外部操作；只在可核查事实足够时结清，必要时人类对账。子任务验收不自动提交或验收父任务。来源链接写时和读时 ACL、业务 Outbox、幂等/unknown 按 A00。

## 6. 验收

继承 B01–B08、B11–B15、B17、V01–V05、V10（A00 §8）；重点：过期 req/sub/Task revision、并发 review、改派权限、父取消后禁止正常 child 提交/验收、部分成果、清理两阶段及来源证据、失活责任替代、Root/Child 任意完成顺序、冷休眠 reviewer 通知、最终交付。V10 增量详见 A00 §8.3；未执行测试。
