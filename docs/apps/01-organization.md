# A01 · Organization · 最小组织与员工目录

2026-12-10 · 权威合并版 R3（替代原 A01 R2）· 基于已获 Astra / Carbon 双 APPROVE 的固定 R3 + R3.1。已完成设计合并，待 Owner 确认本次合并文本冻结；尚未实现或执行测试。Office C0 领域；不单独安装。

上游：[A00](00-business-suite.md)、[H01](../host/01-host-architecture.md)、[H05](../host/05-security-permission.md)、[P01](../platform/01-versioned-static-view.md)。评审历史：[最终交接](../reviews/office-r3/final-review-handoff.md)；决策：[Decision Log](../decisions/application-architecture.md)。逻辑对象/接口用于实施设计，不是已存在的 SDK API、SQL DDL 或已通过测试的功能。

## 1. 目标与范围

让 Agent 知道自己是谁、公司及部门做什么、同事是谁、谁适合协作以及遇到问题应该找谁。首验是一家公司、一个部门、Chief / Department Router / Executor 三个 Agent 和可信人类入口。沿用 A00 的跨层级沟通例外、Chat 会话成员权限及多租户约束。

Organization 拥有业务员工身份、角色、组织关系及 Profile；Task 负责工作责任与验收，Chat 负责会话，Host 负责 Agent 与安装的真实运行和系统权限。不做完整 HR、职级、岗位字典、矩阵组织、自动招聘、通用 IAM/RBAC、任务/运行状态副本或强制 Prompt 同步。

## 2. 领域模型

| 对象 | 必要信息 |
| --- | --- |
| Tenant | id, name, overview Markdown |
| Department | id, tenantId, name, overview Markdown |
| Employee | id, tenantId, name, role(chief/department_router/executor), departmentId(Chief 无), profile Markdown, active, revision |
| Agent Binding | tenantId, employeeId ↔ 可信 Host 身份域 + agentId；有效性与安装绑定/路由另核查，不要求独立表。 |

一个可用 Tenant 一名 Chief；一个可用部门一名 Department Router；Executor 属一个部门；主管由 role+departmentId 派生，不重复 headId/managerId 或成员列表。采用独立 employeeId、单 Agent/单 Tenant 与一对一绑定的逻辑默认（实际持久键在实施时确定），不复用离任身份。人类通过可信配置预置公司与三个 Agent/安装，绑定、授权、关系完整才启用；不设 Human Membership、User/Owner 表或多人认证系统。单用户可信入口确定人类作者及目标 Tenant/Chief。人类管理权限不自动等于 Host 管理权限。

Overview/Profile 为 Markdown，自由描述目标、专业能力和职责，不新增 mission、skills、expertise 或固定章节。Tenant Overview 为可信业务背景；本版没有 Tenant 详情编辑 Tool。关系及角色仅以结构化事实为准；Department/Employee 等可编辑资源需持久 revision，受影响 P01 集合同事务更新。有效性、版本、租户约束与幂等属于必要工程元数据。

### 2.1 单一人类用户（AD-017）

Owner 已确认当前仅一名人类用户，砍掉 Human Membership；不新增 User/Owner 表、ownerId、成员邀请、独立认证或多人角色体系。该用户通过现有可信人类入口使用配置允许的 Tenant，与 Chief 协作，不进入首验 Agent 执行链。入口确定可信作者及目标租户，不凭消息自称身份授权；可用现有受信主体标识记录人类作者，无须独立业务用户实体。保留 Tenant 隔离与 Host 管理授权、会话成员权限。多用户/人机混合组织若未来有真实需求另议，不预建兼容框架。

## 3. 可信配置、编辑权限及离任

首验可信 Human 通过既有受信配置/CLI/API 预置一 Tenant、一 Department、三 Agent及 Office 安装。Host 创建/安装授权按 H01/H05/H04；关系/唯一绑定/当前有效授权成立后才接收正式工作。重复初始化去重；创建或绑定 unknown 先核查可信记录。部门增员通过普通沟通向 Chief 提出，Human 实际执行；Chat 同意不授 Host 权，V1 不开放 Agent 自主创建，不建招聘审批引擎。

**AD-023 已确认：** Human trusted admin / Chief 可维护本 Tenant Department Overview / Employee Profile；Department Router 可维护本部门 Executor Profile，本部门 Overview 只有明确维护授权才可 edit；Executor 默认不能自改持久 Profile。普通组织目录本租户在职获准员工可读；Profile 文本不改变角色、部门归属、Binding 或权限，后者仅由可信管理入口变更。无写权时不暴露 edit，执行端仍实时验权。

离任/转岗保留历史身份、作者与业务责任；撤业务 credential 先于 Host 收敛，按 A00 §3 执行。未结 Task 由 A03 收敛，必要时可信 Human 仅为指定取消任务配置 cleanup-only 替代职责；不自动迁移旧 Task reviewer/assignee、原员工私聊或 Memory。冷休眠不等于离任。

## 4. 各角色视角与操作

Root 介绍应用工作方式；MyRole 供应稳定背景；Home 按 Chief 部门/负责人、Router 团队 Profile 摘要、Executor 自己/主管提供 Ref。目录可按需 search/open_detail；OrganizationDetail 为 multiple key=kind+id，Employee 或 Department 模式。复用同一 View 实例，不要求打开主管 Profile 才能用已知 Ref 委托；从 Task 可反向打开员工资料。

Employee 模式有权时挂载 open_dm（无参），仅进入本人有权的 DM，下一 Turn 才能发送。Department 模式不提供 open_dm。详情完整可写时挂载通用 edit(old_text,new_text,operation_key)，目标从冻结 ViewContext resourceKind/resourceId/observedRevision 获取，不接收任意 ID/path；具体 Schema、唯一匹配、容量和可见性按 A00 §4.3–4.5。写成功后直接新 revision，相关 MyRole 同事务推进。无权打开/预览不给私聊读权，不自动发送、指派或授权。

## 5. MyRole Versioned Static View（P01）

每个 Office 安装按 P01 以单个聚合逻辑 key=my_role 供给低频业务背景：本人 name/role/Profile、Tenant Overview、所属 Department Overview（Chief 无部门）和直属主管必要名称/身份。普通只读 role=user 数据，不作为 system 授权、Ref、Tool 或可关闭动态 View；不重复全目录、Task 或消息，不强制 Host System Prompt 复制角色职责。

Root legacy staticText 与 MyRole P01 sidecar 分开。按 P01 持久每安装代际完整集合 snapshotRevision R 与每条 v；业务变化导致静态规范正文/集合变化时同一可靠事务推进受影响安装的 R，条目进入/修改取 R，未变条目保留 v；删除从完整集合移除。共同 Company/Department Overview 或主管变化影响多个员工，不能只增本对象 revision 或使用内存计数/时间戳。冷恢复生成最新合法完整 sidecar；未变化不推进，重建只输出当前合法版本；静态无 Ref/Tool，普通变化不触发认知。P01 冻结版的 D01/D02 条件全部继承，当前 SDK staticText 不是 Versioned Static 的实现。

动态探针不等于 P01 通过；正式 C0 MyRole 需真实 P01 及 D01/D02 联验。静态副本不可当当前权限，失权、净化、重建按冻结 P01/H03/H05。

## 6. 安全与恢复

可信主体、Tenant、installation/incarnation、业务 credential、登记、实际 ACL 与 revision 按 A00 §3/5。Binding 不等于 Host 管理 proof；Markdown 不授角色。具体存储键、签发、共享 Host 安全隔离在 D02，当前不宣称已实现。P01 版本受影响范围须覆盖共享 Overview/主管变动导致的全部合法安装，不使用内存时间戳计数。

## 7. 最小验收（设计，未运行）

| ID | 验收 |
| --- | --- |
| ORG-01 | 预置 C/R/E 和一个部门；三个 Desktop 从各自视角读取同一组织事实与当前 Profile，冷重开不重复创建员工。 |
| ORG-02 | 自由修改 Department Overview / Employee Profile，不新增业务字段、不改变角色及权限；Agent 能据此选择合适部门或员工。 |
| ORG-03 | 从主管 Profile 进入获准会话，从 Task 进入获准员工资料；无需切换 App 或重复找人，未授权会话仍不可见。Home.open_detail → OrganizationDetail.open_dm → 下一 Turn Conversation.send_message；Task 内的员工 Ref 可直接 open_detail。 |
| ORG-04 | 重复/并发绑定、无效主管、第二个 Chief、旧角色或跨租户身份不能产生非法组织或授权操作。正常冷恢复保留身份；离任不抹除历史。 |
| ORG-05 | 普通员工问题优先由主管解决，重大公司级且确需 Chief 行动时保留直接升级能力；不自动改变 Task 责任。 |
| ORG-06 | 人类可信入口完成创建及授权，不借业务批准执行 Agent 自主创建；未知结果先核实。 |
| ORG-07 | 单人可信入口无需 Membership；目标 Tenant 路由明确，Agent 伪造其他 Tenant 身份或访问无权对象均被拒绝。 |
| ORG-08 | 按 P01 测角色静态供给：修改 Profile、Overview、部门/主管关系，覆盖受影响安装版本；冷重开/安全重建取得最新合法正文，旧授权不复活，普通修改不自动唤醒；Static 无 Tool/Ref。动态探针不代替本项。 |
