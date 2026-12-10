# AOTUI Super Agent — Application Architecture Decision Log

- 创建：2026-12-09；更新：2026-12-10（R3 + R3.1 审核通过及权威合并）
- 维护者：Application Architect；重大业务决策由 Project Owner 确认。
- 范围：A00–A06 的跨应用产品方向、重要取舍、未决问题及 Host / Platform 联审事项。
- 来源：Owner 与 Application Architect 的本轮讨论、[A00 §9](../apps/00-business-suite.md)、[Architecture Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md)、[设计索引](../index.md)。
- 定位：本日志是决策索引与理由记录，不是新的业务契约或 API 规范。跨 App 业务契约以 A00 为权威；各域详细契约以 A01–A06 为权威；运行与通用平台契约仍以对应 H/P 文档及正式评审交接为准。设计决策确认不等于文档整体冻结、功能实现或测试通过。

## 1. Owner 已确认：本轮应用架构决策

AD-001–019 保留 2026-12-09 历史决策语境；AD-020–025 登记 Owner 之后明确接受的产品默认策略与 C0 取消要求。历史条目中的“待确认”由后续 AD 与 §3 当前 AO 处置收敛。编号稳定，后续决策不重排；变更时保留旧记录并标明替代关系。

| ID | 决策 | 理由 / 影响 | 权威落点 |
| --- | --- | --- | --- |
| AD-001 | 四层产品组合：AOTUI Application → Desktop → Agent → Super Agent；Human User 直接与公司的 Chief Router 协作。Super Agent 是数字公司，不等于 Host。 | 明确单个 App、个人工作环境、独立员工与组织产品的区别；Host 仅提供运行能力。 | [A00](../apps/00-business-suite.md) §1 |
| AD-002 | 组织管理参考英伟达，业务应用体系参考最简飞书，交互基于 AOTUI 做 Agent-first 设计。 | 借鉴扁平组织、使命驱动、信息赋能及成熟 All in One 产品经验，而非照搬 GUI 或企业内部权限。三层是本项目简化模型，不是对英伟达实际层级数量的断言。 | A00 §1、§1.1、§3.3 |
| AD-003 | 三层责任结构：一个 Chief Router × 多个 Department Router × 各部门的一线 Executor。各层承担不同粒度的判断、委托、指导及验收。 | 保持责任清晰，减少逐级转述；专业复杂性由部门消化，Chief 聚焦全局。 | A00 §1、§3.3；A01/A03 |
| AD-004 | 业务架构从 V1 支持多租户；采用方案 A：Tenant = Super Agent 公司，一家公司一个 Tenant。用户拥有多家公司对应多个 Tenant，不再额外建立 Company 层。 | 以公司为业务身份和隔离边界，减少双层空间模型。租户与 Host 实例、数据库不是同一概念；部署隔离仍待联审。 | A00 §3.1、§9；A01；B13 |
| AD-005 | 公司业务高度透明，但 CEO 应快进快出：快速判断、分发、必要时下钻、最终交付，不默认深入执行细节。 | 可见性不等于默认 Projection，不等于操作权，也不等于需要 Attention。减少 Chief 的上下文负担和无意义推理。 | A00 §3.3、§4；B08/B12 |
| AD-006 | 允许跨部门、跨层级的直接协作能力；日常工作遵循责任路径。Executor 优先联系 Department Router；只有发现影响整个公司且确需 Chief 关注或决策的重大问题时，才主动越级联系 Chief。 | 组织不阻断重大一线信号，也不将 Chief 变成所有员工的默认求助对象。Chief 可在获准范围内主动查阅或询问一线，沟通不自动改变任务责任。 | A00 §3.3、§9；A01/A02/A03；B15 |
| AD-007 | Chat 保留传统会话成员权限。私聊只对获准参与者开放；未获准加入的群聊及待审批申请不授予消息读取权。Chief 或主管职务不是例外。 | 组织透明不等于私人通信公开。需要共享的正式业务事实由获准披露者主动沉淀到业务对象。跨 App 引用、搜索、Ref、预览和 Attention 不绕过源会话 ACL；群聊具体开放范围及历史规则留 A02。 | A00 §3.3、§9；A02；B06/B16 |
| AD-008 | V1 主验收必须跑通 Chief → Department Router → Executor 三 Agent 一条完整组织链，从 Human User 目标到最终交付。 | 两 Agent 只能验证局部委托，不能替代三层组织验证。各层独立执行、成果逐级验收，允许休眠与恢复。Task 父子关系等具体建模仍待 A03。 | A00 §1、§6；B11/B14 |
| AD-009 | Planning App 暂不纳入本轮设计。保留 Organization、Chat、Task、Memory、Knowledge、Calendar 的业务规划，不要求全部首版实现。 | 先验证数字公司而非个人计划工具；避免扩大 V1 范围。Knowledge 是否纳入首版仍待决定，Calendar 按需。 | A00 §1、§2、§6 |
| AD-010 | All in One 必须覆盖产品及交互层，不仅共享数据；不再强制 Organization、Chat、Task 分别作为独立 AOTUI App 安装，Profile 到 Chat 等操作须保持业务连续性。 | Owner 以查看主管 Profile 后直接发消息为例修订原 App 边界。领域独立不等于 App 独立；推荐统一 Business Suite App，具体范围及安全粒度仍见 AO-010。保留 A01–A06 领域文档，不增加中央 Engine。 | A00 §1、§2.1、§4、§9；B17 |
| AD-011 | Calendar 也纳入 Business Suite App，不再作为独立安装的协作 App。 | 保持任务、沟通、未来安排之间的交互连续性；A06 独立拥有业务状态与 Helper。合入产品边界不等于提前承诺 V1 交付。 | A00 §2.1、§6、§9；A06；B18（A06 交付时） |
| AD-012 | 一切从简，以当前 MVP 需求为限；Department 用 Overview、Employee 用 Profile 表达灵活描述，不提前拆 mission / responsibilities / expertise 等描述性字段。 | 充分利用 LLM 自然语言理解；只对程序必须确定性校验的身份、关系、权限与业务状态结构化，具体最小字段仍在 A01 评审。 | A00 §3.1；[A01](../apps/01-organization.md) §2 |
| AD-013 | Employee Profile 应成为业务对象间的连接点；具体交互形态暂不下结论。 | 保留统一 Suite 内的连续操作价值，不提前冻结页面、ViewType、Tool 或导航路径。 | A01 §4；继承 AD-010 |
| AD-014 | 不同角色的 Organization 以各自视角构建。 | Chief、Department Router、Executor 使用相同组织事实，按职责呈现不同粒度，不复制数据或将展示过滤当权限。 | A01 §4 |
| AD-015 | 公司建立和员工入职采用尽可能简单的 MVP，认可人类可信预置三 Agent 的方案。 | 不做额外入职/招聘审批引擎，保持现有 Host 可信创建与业务绑定边界。 | A01 §3；继承 AC-006 |
| AD-016 | Department Overview、Employee Profile 使用 Markdown，自由表达业务描述。 | 落实 AD-012，不规定固定章节或拆分描述性字段。 | A01 §2 |
| AD-017 | 当前仅一个人类用户，V1 砍掉 Human Membership 与人类账户/Owner 业务实体及多人权限模型。 | 复用受信人机入口及其配置允许的 Tenant；保留业务多租户、身份及对象授权，不提前设计多人管理。 | A00 §3；A01 §2.1 |
| AD-018 | 以真实用户旅途推导统一 Suite 的 View/Tool，并串起跨领域交互；不先冻结各域完整接口清单。 | Agent 是产品用户；场景先行，保留自主判断，不将旅途硬编码成工作流。 | A00 §4；[用户旅途](../noise/user-journeys.md) |
| AD-019 | 采用 Versioned Static View 呈现低频业务角色、Profile 等认知背景，不强制 Host System Prompt 重复配置业务角色。 | 复用冻结 P01 R2；静态正文为普通只读业务数据，动态 View 提供当前事实与操作。具体内容和持久版本方案待评审；不取消 Host 配置/授权。 | A01 §5；P01；ORG-08 |

| AD-020 | Memory 独立私有 App，与 Office 并列安装，Tenant×稳定 Agent 隔离。 | OD-1；个人认知不合并组织共享业务。Office Knowledge/Calendar/Channel 交付时属 E1，同一 Office。 | A00 §2/6；A04 |
| AD-021 | 普通正式 Task 同 Tenant 在职员工默认可读；C0 不新增 per-task private flag。 | OD-2；写权仍按合法责任，Chat/源 ACL 不扩大。 | A00 §3；A03 §1 |
| AD-022 | Knowledge 默认 department；company 由有权 reviewer 明确选择。 | OD-3；作者/审核者的未发布稿仍私有于获准主体。 | A05 §2–3 |
| AD-023 | Human/Chief 可维护本 Tenant Department Overview/Employee Profile，Router 可维护本部门 Executor Profile；Executor 默认不可自改持久 Profile。 | OD-4；Router 编辑部门 Overview 需明确授权，角色与 Binding 不走 Markdown edit。 | A01 §3–4 |
| AD-024 | 任一已启用 Home 必需领域技术故障时整份 Office Projection fail closed。 | OD-5；接受同安装暂时阻塞的可用性代价，不允许健康域掩盖故障域；未启用 E1 不挡 C0。 | A00 §4–5、V08 |
| AD-025 | cancel_task 必须纳入 C0，不延后到扩展批次。 | Owner 明确要求；R3+R3.1 通过的部分成果、两阶段清理、外部 unknown、替代清理职责和父聚合/交付继承。 | A03 §4–6；A00 V10 |

### 1.1 决策演进中已经关闭的选项

- 租户：AD-004 选定方案 A；不再讨论一个 Tenant 内再引入多个 Company 的 V1 方案，除非出现明确新需求。
- 权限：此前“内部工作私聊默认全员可审阅”的提案被 AD-007 收敛；不能再以业务透明为由默认开放私聊。
- 协作：AD-006 收敛“允许直接联系”为必要时的例外能力；不把日常 Executor → Chief 越级汇报当作默认工作流。
- 首验：AD-008 替代“两 Agent 即完整产品 MVP”的想法；两 Agent 仍可用于局部工程探针。
- 单用户：AD-017 关闭独立 Human Membership 和单 Owner 业务实体提案；不取消租户隔离与可信人机入口。
- 角色供给：AD-019 确认 Versioned Static 方向，替代必须手工配置业务角色 Prompt 的假设；AO-011 具体供给已收敛至 A01 §5；P01 实现联验仍待完成。
- App 边界：AD-010 替代早期必须按 Organization/Chat/Task 等领域分别安装 App 的产品划分。保留领域、数据、权限与部署边界的独立判断；完整 App 组成已由 AD-020 与通过审核的 A00 收敛；Baseline §3.2 / Index §4 已同步。

## 2. 继承的已确认基线 / 工程约束

这些是已有全局基线或正式平台设计的继承项，并非本轮重新由 Owner 决定。具体语义不在本日志重复定义。

| ID | 继承约束 | 权威来源 |
| --- | --- | --- |
| AC-001 | Application First：业务规则与权威数据归 App；App 交互、领域、访问与部署边界独立。无中央业务 Engine、Agent Delegation Runtime 或外部 Event Manager。 | [Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md) §1–3 |
| AC-002 | Chat 与 Task 解耦：不强制 Thread、自动转 Task 或建任务自动建群；允许稳定业务 ID 关联。 | Baseline §3.2；A00 §2、§4 |
| AC-003 | Memory 按 Agent 隔离，保留 Stored / Recall / Resident；增加 reason，不强制 What / Why / How 或自动反思。Knowledge 由 Agent 主动贡献、部门 Router 审核指导。 | Baseline §6；A00 §2；A04/A05 |
| AC-004 | App 自有可靠业务状态、通知和 Helper；Host Attention 仅负责认知调度，ACK 不等于读过或业务完成。冷休眠不丢业务数据。 | Baseline §5、§7；[H02](../host/02-scheduler-attention-lifecycle.md)、[H04](../host/04-persistence-recovery.md)；A00 §5 |
| AC-005 | Host 可信身份与 Agent × Application 安装授权，App 自己执行业务 ACL；不信任模型自报身份、历史 Ref 或 Prompt 权限。业务读取、写入及跨域引用均须验权。 | Baseline §9；[H01](../host/01-host-architecture.md)、[H05](../host/05-security-permission.md)；A00 §3.2、§4 |
| AC-006 | V1 当前不开放 Agent 自主创建；人类可信入口可创建；部门增员仍经 Chief 协调。其他自主管理须满足真实逐调用证明与授权门槛。H06 W01 仅 ToolCall 异常检测/报告，不判断业务进度。 | Baseline §8–9；[阶段二联合交接](../noise/H02-H03-H04-Joint-Review-Summary.md) §4 |
| AC-007 | 稳定业务 ID 与当前 Turn Ref 分离；业务幂等、版本、持久化、unknown 对账归领域 App，历史授权不可恢复成当前权限。 | Baseline §6–7；H04；A00 §4–5 |

## 3. Architect 提案 / 待决议题

未决事项不视为已确认。优先通过具体业务场景收敛，避免提前冻结未验证的实现细节。

| ID | 当前提案 / 待决定 | 负责文档 / 条件 |
| --- | --- | --- |
| AO-001 | 设计已收敛为单 Tenant × 稳定 Agent/Desktop、独立 employeeId 与可信 Host 身份一对一映射；实际持久键、单人入口接入与绑定实现仍由 D02 确定。 | A00 §3、A01 §2–3；AD-017 |
| AO-002 | 已关闭默认读权待决：AD-021 普通 Task 同 Tenant 在职可读，AD-022 Knowledge 默认部门；私聊及源 ACL 不扩大。复杂保密例外另按需求。 | A00 §3、A03、A05；AD-007/021/022 |
| AO-003 | C0 DM、E1 可信预置 Public/Private Channel/Thread/合法历史范围、选择性 Attention 已收敛；自助加入/退出/治理、转发保留等扩展延后。 | A02；AD-006/007 |
| AO-004 | 已通过设计审核：两级 Task、单 assignee/reviewer、整对象 revision、改派、C0 cancel_task 与清理结算；Human 来源与最终交付按 A02/A03。 | A02 §5、A03；AD-008/025 |
| AO-005 | 推荐模块化 Office Service + 关系存储；业务事务、ACL、凭证/registration、Outbox/水位已明确；数据库/ORM/传输、实际 credential 签发和租户路由落点由 D02 选定。 | A00 §2–5；D02 |
| AO-006 | 生产共享 Host 与不可信租户隔离仍待专项证明；首验推荐独立 Host 数据空间/受控部署。Worker 不是 OS 沙箱。 | A00 §2–3/7；Host Architect、D02 |
| AO-007 | A04 已确定 reason、独立空间、Resident 聚合 key/P01 版本及紧凑动态管理；迁移、真实 P01 与 Provider/安全联验仍待实施。 | A04；P01；AD-020 |
| AO-008 | C0/C1/E1 边界已明确；C1/E1 具体先后和交付排期尚未确认，A05/A06/频道不强制进入 C0。 | A00 §6；D02/Owner |
| AO-009 | R3 + R3.1 已获双 APPROVE、A00–A06 已合并；Owner 于 2026-12-10 已确认合并正文冻结，D01/D02 实施验收独立。 | Index；最终复核交接 |
| AO-010 | 统一 Office（Organization/Chat/Task；Knowledge/Calendar/Channel 随 E1），Memory 独立（AD-020）。同安装供给、可靠通知及失租栅栏已明确；D02 真实释放桥接 OFF-R3.1-01 待实施。 | A00 §2/5/6；AD-010/011/020/024 |
| AO-011 | MyRole 单 key=my_role，受影响安装版本同事务，静态无 Tool/Ref；P01 真实持久供给/重建与权限联验待实施。 | A01 §5、ORG-08；P01 |
| AO-012 | J01–J08 已归纳并通过审核；6 动态 ViewType、21 挂载/20 逻辑 Tool（C0 14）、详情通用 Edit、actionable 搜索、历史窗口；具体预算/Provider 与真实 Agent 验收待 D01/D02。 | A00 §4/8；A01–A06 |

## 4. 平台及应用设计快照（2026-12-10）

以当前 [Index](../index.md) 最新状态行、正式文档及评审交接为准；下面只是本次整理的快照，不建立第二份评审权威。

- H01 R2、H02 R2、H03 R3、H04 R2、H05 R2 及阶段二联合设计均已由 Owner 冻结。
- P01 R2 已由 Owner 冻结；A04 须继承 Resident 版本化业务责任和相应实现门槛。P01 冻结不代表已实现。
- H06 R2 已获双 APPROVE、Owner 已冻结；W01 只读异常检测范围不变（见 Index 最新状态）。
- Office 固定 R3 + R3.1 已获 Astra/Carbon APPROVE（0 P0/P1）；2026-12-10 按 Owner 同意合并 A00–A06。Owner 已确认当前权威文本冻结（2026-12-10）；B01–B18、ORG-01–08、V01–V11 及 D02 OFF-R3.1-01 均未执行。[合并记录](../reviews/office-r3/authority-merge-record.md)。

## 5. 持续维护方式

后续每次形成重要共识：先判断它是已确认的决策、继承约束、局部可逆默认值，还是待讨论提案；再更新对应权威文档，并同步此日志的编号、日期、状态、理由和影响范围。未决项获得确认时转入确认区，保留原 AO 编号关联。重大变更以新决策明确替代旧决策，保留被替代记录、原因和影响，不静默覆盖，也不复活历史放弃方案。

每次阶段评审前：重新读取仓库中的最新 Index 与相关 H/P 交接；检查 A00–A06 是否继承已确认约束，核对仍未解决的跨层契约；明确设计、审核、实现、验收四类状态。涉及 Index、Architecture Baseline 或 Host/Platform 文档时，先与 Owner 和相关负责人确认。
