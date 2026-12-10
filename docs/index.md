# AOTUI Super Agent — 设计文档索引

- 更新：2026-12-10
- 状态：阶段一至四设计均已冻结；阶段五 · 实施准备（D01/D02），尚未开始实施验收。
- 当前阶段：阶段五 · 实施准备（Owner 于 2026-12-10 确认 A00–A06 及阶段四冻结，进入 D01/D02）。
- 原则：**按职责与契约拆分，不按课程章节或代码文件拆分。** 文档边界不等于进程、服务、数据库或 package 边界；第一版仍遵循最小抽象与尽量复用 AOTUI。

## 0. 从这里开始

| 文档 | 状态 | 用途 |
| --- | --- | --- |
| [index.md](index.md) | 已建立 | 唯一文档导航、职责归属、评审顺序与拆分规划 |
| [Architecture Baseline](AOTUI-Super-Agent-Architecture-Baseline.md) | 已整理 | 全项目共同设计原则、已确认架构方向、工程约束及尚待决定的选择 |
| [原始讨论纪要](noise/AOTUI-Super-Agent-Design-Notes-2026-12-08.md) | 历史资料 | 追溯设计动机与源码阅读依据，不直接作为实现规格 |
| [Backlog](noise/AOTUI-Super-Agent-Backlog.md) | 独立维护 | 延后能力和优化议题；不在本次详细设计拆分中展开 |
| [Application Architecture Decisions](decisions/application-architecture.md) | 持续维护 | 已确认 AD/AC 与待决议题；不替代 A00/A01 的权威业务契约 |
| [Office R3.1 最终审核交接](reviews/office-r3/final-review-handoff.md) | Astra / Carbon 均 APPROVE | 0 P0/P1；R3 + R3.1 固定审核版本；OFF-R3.1-01 为 D02 实施门槛 |
| [Office 权威合并记录](reviews/office-r3/authority-merge-record.md) | 已合并 | A00–A06、OD/AD 与验收继承的对应关系；历史候选仅供追溯 |
| [阶段四冻结记录](reviews/office-r3/phase4-freeze.md) | Owner 已冻结（2026-12-10） | 七篇权威正文哈希、批准范围、D01/D02 条件 |
| [用户旅途探索材料](noise/user-journeys.md) | 历史/探索 | 原始场景和 Reviewer 推演，作为设计依据，不作为当前 View/Tool/API 规范 |
| [H01 R2 复审交接](noise/H01-R2-Review-Summary.md) | Reviewer APPROVE | 已通过的送审快照、问题关闭与下游必须继承的约束 |
| [H05 R2 复审交接](noise/H05-R2-Review-Summary.md) | Reviewer APPROVE | 安全评审结论、阶段二及后续必须继承的约束 |
| [H02 R2 复审交接](noise/H02-R2-Review-Summary.md) | Owner 已冻结 | 合并审核项关闭与 H03/H04 联合设计约束 |
| [H03 R3 复审交接](noise/H03-R3-Review-Summary.md) | Owner 已冻结 | C01–C11 关闭、H04/P01/联合审核约束；P01 R2 已由 Owner 冻结 |
| [H04 R2 复审交接](noise/H04-R2-Review-Summary.md) | Owner 已冻结 | C01–C10 关闭、两项专项时序验收及阶段二联合审核约束 |
| [H02/H03/H04 联合审核 R1](noise/H02-H03-H04-Joint-Review-R1.md) | 双 Reviewer 已审、Owner 已冻结阶段二 | 原送审快照：统一时序、权威、JC01–JC06；交接摘要已归档 |
| [阶段二联合审核交接](noise/H02-H03-H04-Joint-Review-Summary.md) | Owner 已确认整体冻结 | JC01–JC06、K01–K06、W01 范围变更及下游约束 |
| [P01 R2 — Versioned Static View](platform/01-versioned-static-view.md) | Owner 已确认冻结（2026-12-09） | Versioned Static 来源/版本/失效/重建；Projection unchanged/updated 分区（不以 KV Cache 为目标） |
| [P01 R2 复审交接摘要](noise/P01-R2-Review-Summary.md) | Owner 已确认冻结 | Carbon APPROVE；Astra APPROVE WITH CONDITIONS；C01–C08 全部 RESOLVED；两项 D01/D02 实施门槛 |
| [H06 R2 — Watchdog](host/06-watchdog.md) | Owner 已冻结（2026-12-09） | W01：连续重复且无有效结果的 ToolCall 异常观察、结构化报告、授权管理员只读查看；不做额度或自动干预 |
| [H06 R1 独立复审任务书](noise/H06-R1-Review-Dispatch.md) | 两份 R1 审核已收到 | 原送审任务书；合并处置见 H06 R2 §11 |
| [H06 R2 复审交接摘要](noise/H06-R2-Review-Summary.md) | Astra / Carbon 均 APPROVE；Owner 已冻结 | C01–C08 全部 RESOLVED；无新增 P0/P1；D01/D02 实施门槛（含跨 floor 迟到事实去重） |
| [A00–A05 审核准备通知](noise/A00-A05-Review-Brief.md) | 阶段四准备 | 极简且可工作的 Agent-first MVP；应用层 All in One；独立 review 分工与标准 |

阅读顺序：先读 Architecture Baseline，再读 index 中与当前任务相关的详细设计。详细设计引用基线，不重复书写完整愿景。遇到不一致时，回到已确认决策核实；不能把课程建议直接提升为强制规范。

## 1. 推荐目录结构

```text
docs/
├── index.md                                  # 当前文档
├── AOTUI-Super-Agent-Architecture-Baseline.md # 全局架构基线
│
├── host/                                    # 通用 Agent 运行平台
│   ├── 01-host-architecture.md
│   ├── 02-scheduler-attention-lifecycle.md
│   ├── 03-session-context.md
│   ├── 04-persistence-recovery.md
│   ├── 05-security-permission.md
│   └── 06-watchdog.md
│
├── platform/                                # AOTUI 基础能力的增量设计
│   └── 01-versioned-static-view.md
│
├── apps/                                    # 数字公司应用产品与业务服务（权威设计）
│   ├── 00-business-suite.md
│   ├── 01-organization.md
│   ├── 02-chat.md
│   ├── 03-task.md
│   ├── 04-memory.md
│   ├── 05-knowledge.md
│   └── 06-calendar.md                       # E1，设计已合并，交付顺序待定
│
├── decisions/                               # 已确认的架构/产品决策
│   └── application-architecture.md
│
├── reviews/                                 # 历史候选、独立审核与合并交接
│   ├── office-r1/
│   ├── office-r2/
│   └── office-r3/
│       ├── product-technical-design.md
│       ├── r3.1-amendment.md
│       ├── final-review-handoff.md
│       └── authority-merge-record.md
│
├── delivery/                                # MVP 实施与验证
│   ├── 01-integration-acceptance.md
│   ├── 02-implementation-plan.md
│   ├── 03-acceptance-catalog.md
│   └── batches/                          # IM00–IM09 独立实施任务书
│
└── noise/                                   # 历史讨论、探索草案与延后事项（非权威）
    ├── AOTUI-Super-Agent-Design-Notes-2026-12-08.md
    ├── AOTUI-Super-Agent-Backlog.md
    ├── user-journeys.md
    ├── user-journeys-R0.3-review.md
    ├── user-journeys-R0.3-review-walkthrough.md
    └── user-journeys-review-coverage.md
```

**目录治理约定：** apps 只放权威业务设计；decisions 保存已确认决策；reviews 保存送审候选、审核任务和独立报告，只有经 Owner 确认并合并后才成为权威；noise 保存历史讨论、探索性旅途和已被替代的工作稿。不要把审核候选或历史旅途当成当前业务契约。

H01 R2 与 H05 R2 均已获独立 Reviewer **APPROVE**，两篇各自的 8 项 R1 问题全部关闭，无须 R3。Project Owner 已明确要求进入 H02，阶段一据此冻结。H02 R2 已获独立 Reviewer APPROVE（C01–C10 全部 RESOLVED），Project Owner 已明确确认冻结；H03 R3 已获 Astra 定向复核 APPROVE，R2 唯一阻塞 C04 RESOLVED，合并 C01–C11 全部关闭；Carbon R2 APPROVE，Project Owner 要求开始 H04，据此确认 H03 冻结。H04 R2 已获独立 Reviewer APPROVE（C01–C10 全部 RESOLVED），Project Owner 已确认单篇冻结并开始阶段二联合审核；[联合审核 R1](noise/H02-H03-H04-Joint-Review-R1.md) 获 Astra APPROVE WITH CONDITIONS、Carbon APPROVE（无 BLOCKING）；六项联合澄清与三项 P2 已合并归档于[联合审核交接](noise/H02-H03-H04-Joint-Review-Summary.md)，Owner 已确认阶段二整体冻结。Owner 已确认 W01：H06 V1 仅 ToolCall 异常检测与报告，不引入消费额度/自动干预。A00–A06 已冻结；D01/D02 R1 实施计划已形成，待独立评审与 Owner 批准。五篇已审文件保留送审时原始字节及页首历史状态，当前评审状态以本索引和 [H01](noise/H01-R2-Review-Summary.md)、[H05](noise/H05-R2-Review-Summary.md)、[H02](noise/H02-R2-Review-Summary.md)、[H03](noise/H03-R3-Review-Summary.md)、[H04](noise/H04-R2-Review-Summary.md) 复审交接记录为准。目录和编号用于导航，不代表开发顺序、模块数量或必须一次完成的范围。

## 2. Host：通用运行平台设计

Host 只管理 Agent 如何运行，不管理 Agent 正在做什么业务。建议以下六篇分别评审；它们可以对应同一个模块化单体中的多个逻辑职责，不需要独立服务。

| ID / 文件 | 范围与主要交付物 | 上游输入 |
| --- | --- | --- |
| H01 [Host Architecture（R2 已冻结）](host/01-host-architecture.md) | 总体工程边界、包依赖、公共 Host API、Agent Registry、持久身份、Desktop/Session/Installation 映射、模型配置、运行实例组装与资源所有权；列出现有 Driver/Adapter/Runtime 可复用契约与真实缺口。 | 基线 §1–4、§10 |
| H02 [Scheduler / Attention / Lifecycle（R2 已冻结）](host/02-scheduler-attention-lifecycle.md) | Attention API 与可靠受理/ACK、稳定路由键、合并与排队、单活跃执行权、并发配额、热/冷休眠、Final Response + Idle Timeout、Driver 接入、冷唤醒与 Lost Wake-up 竞态；给出状态机和关键时序。 | H01、H05 的准入约束；与 H04 联合确认事务边界 |
| H03 [Session / Context（R3 已冻结）](host/03-session-context.md) | Session/Turn 区别、历史与稳定前缀、动态 Projection、当前交互尾部、Host Notes 输入、预算、Compaction、可选后继 Session、当前授权重新采用；给出上下文组装与重建契约。 | H01；与 H02/H04/P01 协同 |
| H04 [Persistence / Recovery（R2 已冻结）](host/04-persistence-recovery.md) | 持久化事实与存储 Schema、Execution Journal、写入顺序和提交屏障、Checkpoint、两级恢复与 Crash Note、unknown/pending、重启协调、Retention/GC；明确恢复和删除的安全边界。 | H01；H02/H03 的状态及契约；H05 的数据访问边界 |
| H05 [Security & Permission（R2 已冻结）](host/05-security-permission.md) | 可信身份、Agent × Application、安装授权、外部 Attention 鉴权、管理 API 权限、人类可配置 Chief 自治模式、凭证与实际执行隔离边界；定义默认拒绝、撤权与跨 Agent 管理约束。 | H01、基线 §9 |
| H06 [Watchdog（R2 已冻结）](host/06-watchdog.md) | W01：V1 只消费 H04 可信 ToolCall 事实并生成异常报告；不做额度或自动干预。Owner 已确认自动治理属于未来阶段，另行设计，不是永久放弃。 | H02、H03、H04、H05；联合交接 §4 |

### Host 文档的边界规则

- H01 是组合与所有权的唯一设计来源；其余篇章不重新定义 Agent ID、Desktop ID 或 App Installation。
- H02 定义执行权、休眠和唤醒的**运行语义**；H04 定义这些事实的**持久化、原子提交与重启恢复语义**。两篇必须联合评审，不分别设计相互矛盾的状态机。
- H03 定义模型输入、Compaction 及 Session 切换语义；H04 负责检查点可靠提交和清理，不重复设计上下文压缩算法。
- H05 提供通用身份和授权约束；各 App 的业务 ACL 留给 App 文档。H06 V1 为只读异常观察/报告，不执行业务准入或自动干预；未来如启用治理限制须使用 H02/H05 的真实准入接口，不自行持有第二套执行权或权限引擎。

## 3. Platform：只为必要的基础能力缺口设计

| ID / 文件 | 范围与主要交付物 | 上游输入 |
| --- | --- | --- |
| P01 [Versioned Static View（R2 已冻结）](platform/01-versioned-static-view.md) | Static 来源身份、logical key、单调版本、完整快照、失效/重建；SDK/Core/Runtime/Adapter 最小契约；Projection unchanged/updated 分区（不以 KV Cache 为目标）。 | 基线 §6、H03 R3、H04 R2；阶段二联合交接 |

单独拆分 P01 的原因：它是跨 SDK/Core/Runtime/Driver Adapter 的潜在通用协议变化，而不是仅服务于 Super Agent Host 或 Memory App 的私有业务逻辑。H03 定义 Host 如何消费静态版本，P01 定义版本化呈现契约，Memory App 文档定义哪些业务操作改变 Resident 内容。

其余现有 AOTUI API 直接在相关设计中引用；若后续确实发现新的通用能力缺口，再按需要增加 platform 文档。不提前开展 Runtime 重构，不在这里展开性能优化 Backlog。


## 4. Applications：数字公司的业务产品设计

**已通过设计审核并合并：** [固定 R3 + R3.1 最终交接](reviews/office-r3/final-review-handoff.md) 获 Astra/Carbon 双 APPROVE，0 P0/P1；Carbon 唯一 P2 OFF-R3.1-01 作为 D02 生命周期桥接验收。Owner 同意进行权威合并；当前应用规范以 A00–A06 为准，原候选与 Review 仅供追溯。Owner 已于 2026-12-10 确认合并结果及阶段四冻结；正文页首历史状态以冻结记录与本索引为准。合并不等于代码或端到端测试通过。

All in One Office 统一 Organization/Chat/Task；Calendar、Knowledge、预置 Channel/Thread 随 E1 纳入同一 Office。Memory 独立私有（AD-020）。A00–A06 是领域/契约编号，不是安装、package、数据库或进程数。C0 真实三 Agent 主闭环含 cancel_task；C1/E1 排期另定。六动态 ViewType、两静态区域、21 挂载/20 逻辑 Tool、C0 14；遵守 App First、域 ACL、冻结 H/P，不引入中央业务 Engine。

| ID / 文件 | 权威职责 | 交付范围 |
| --- | --- | --- |
| [A00](apps/00-business-suite.md) | 产品、共同 View/Tool/Ref、身份、ACL、Projection、Attention/幂等、验收 | 共享契约 / C0、C1、E1 |
| [A01](apps/01-organization.md) | 组织、绑定、Profile/Overview、MyRole P01 | C0 |
| [A02](apps/02-chat.md) | DM/Channel/Thread、成员 ACL、消息窗口/已读、Human Delivery | C0 DM；E1 频道/Thread |
| [A03](apps/03-task.md) | 两级委托、版本、验收、改派、取消清理及有限替代职责 | C0 |
| [A04](apps/04-memory.md) | 独立私有 Stored/Recall/Resident、reason、P01 | C1 |
| [A05](apps/05-knowledge.md) | 投稿、修订、审核与发布、受众 | E1 |
| [A06](apps/06-calendar.md) | 单次安排/取消/到期、独立 Helper | E1 |

共享契约仅由 A00 定义，领域文档引用；Decision Log 登记 AD-020–025。B01–B18、ORG-01–08、V01–V11、R3.1 V08/V10 增量和 OFF-R3.1-01 由 D01/D02 实施验证。

## 5. Delivery：把设计变为可验证的交付

D01/D02 R1 已按 Owner 要求拆分。当前仅为实施计划待审，未改源码/未执行测试。

| 文档 | 作用 |
| --- | --- |
| [D01 集成验收](delivery/01-integration-acceptance.md) | L0–L5、实际 A–J 故障切点、两 Agent Probe / 三 Agent C0 / P01 /取消与冷恢复剧本、证据与 profile 门 |
| [D02 实施总计划](delivery/02-implementation-plan.md) | IM00–IM09 拆分、依赖与并行路径、接口交接、包边界、构建命令、G0–G7 门禁 |
| [验收用例索引](delivery/03-acceptance-catalog.md) | 188 条追踪项（142 原编号及全部补充/专项），明确归属及启用范围 |
| [实施计划审核任务书](reviews/delivery-r1/review-request.md) | Astra / Carbon 独立 Review，待 Owner 批准后开始 IM00 |

实施任务书见 D02 中逐项链接。不得以计划通过替代实际 D01 测试；C1/E1 排期、部署选型与未验证 profile 仍按 D02 规则处理。

## 6. 详细设计与评审顺序

推荐按契约依赖推进，而不是机械按目录编号顺序写完所有文档。

```mermaid
flowchart TD
  B[Architecture Baseline] --> H01[H01 Host 总体架构]
  H01 --> H05[H05 安全与权限]
  H01 --> H02[H02 调度 / Attention / 生命周期]
  H01 --> H03[H03 Session / Context]
  H05 --> H02
  H02 --> H04[H04 持久化 / 恢复]
  H03 --> H04
  H05 --> H04
  H03 --> P01[P01 Versioned Static View]
  H04 --> P01
  H04 --> H06[H06 最小 Watchdog]
  H05 --> H06
  H02 --> A00[A00 业务套件总设计]
  H05 --> A00
  A00 --> A01[A01 Organization]
  A01 --> A02[A02 Chat]
  A01 --> A03[A03 Task]
  A01 --> A05[A05 Knowledge]
  A00 --> A04[A04 Memory]
  P01 --> A04
  A00 -. 按需 .-> A06[A06 Calendar]
  H06 --> D01[D01 集成与验收]
  P01 --> D01
  A02 --> D01
  A03 --> D01
  A04 --> D01
  A05 -. 按交付范围 .-> D01
  A06 -. 按交付范围 .-> D01
  D01 --> D02[D02 实施计划]
```

图中箭头表示主要上游契约，不表示必须串行施工。H02/H03 与 H04 需要联合评审；H03 与 P01 对齐版本化静态呈现的消费契约后共同定稿，避免把跨层问题简单做成单向依赖。

| 阶段 | 优先设计 | 阶段结束条件 |
| --- | --- | --- |
| 1. 基础边界 | H01、H05 | 新 Host 的职责、对象身份、公共 API 边界与授权原则明确 |
| 2. 运行核心 | H02、H03、H04 | 生命周期、Attention、Session、持久化和恢复形成一致的端到端时序；原子性、未知结果、关闭/恢复竞态有明确处理 |
| 3. 必要通用能力（已冻结） | P01、H06 | Versioned Static 契约与最小 ToolCall 异常观察可实现、可测试，修改基础包的范围明确（H06 按 W01） |
| 4. 业务应用（已冻结） | A00–A06 | 确定首批业务范围，各 App 的身份、权限、交互与共享服务契约明确；可以使用最小应用探针先验证 Host，不必等待完整产品套件 |
| 5. 实施准备 | D01、D02 | 明确 MVP 验收门槛、增量开发批次与依赖，不将规划功能当成已实现能力 |

阶段 4 的业务需求和交互设计可在阶段 2 的通用契约草案形成后并行展开。P01 与 A04 联合验证真实 Resident 用例。先完成 H01，再评审后续篇章；不要一次性生成所有技术规范。

## 7. 文档维护规则

每篇详细设计使用相同的轻量骨架：

1. 目标、范围与非目标（包括本篇不负责的职责）。
2. 已确认的上游约束与相关源码证据（注明实际代码版本，区分已有能力与新需求）。
3. 核心对象/状态与接口契约，明确唯一事实来源。
4. 关键正常时序、异常路径、权限与并发/持久化边界（按本篇需要，不强制套模板）。
5. 可执行验收用例及尚待决定的问题。

状态使用：拟建 → 草案 → 已评审 → 已实现 / 已验证。设计通过评审不等于实现或测试通过。已确认的方向如需改变，必须明确记录变更理由、更新 Architecture Baseline 与受影响详细设计，不能静默覆盖。每个契约只设一个权威设计文档；其他篇章通过相对链接与章节引用。保留必要的决策理由，不将整个讨论纪要复制进新文档。

索引随详细设计进度更新。已创建的文档使用可打开的相对链接；未创建的文档保持规划路径。原有基线、Backlog、历史记录和源码不因建立索引而修改。

**当前阶段：阶段五 · 实施准备。** 阶段二（H02 + H03 + H04）已获双 Reviewer 联合审核：Astra APPROVE WITH CONDITIONS、Carbon APPROVE，0 BLOCKING；六项联合澄清与三项 P2 精确化已归档于[联合审核交接](noise/H02-H03-H04-Joint-Review-Summary.md)。Project Owner 已于 2026-12-09 确认阶段二整体冻结；H01–H05 冻结正文及其 SHA-256 不变。Owner 已确认 W01：H06 V1 仅做 ToolCall 异常检测与结构化报告，不做频率/Token/费用额度或自动干预。[P01 R2](platform/01-versioned-static-view.md) 已完成双 Reviewer 复审：Carbon APPROVE、Astra APPROVE WITH CONDITIONS，C01–C08 全部 RESOLVED、0 P0/P1 阻塞；[复审交接摘要](noise/P01-R2-Review-Summary.md) 已归档。Project Owner 已于 2026-12-09 确认 P01 R2 冻结；无须 R3。Astra 的两项 Conditions 作为 D01/D02 实施门槛继承。H06 R1 已获 Astra REJECT（3 P1、2 P2）、Carbon APPROVE WITH CONDITIONS（3 P1、3 P2、1 P3），均无 P0。[H06 R2](host/06-watchdog.md) 已完成双 Reviewer 独立复审：Astra / Carbon 均 APPROVE，C01–C08 全部 RESOLVED，0 新增 P0/P1，无需 R3；[复审交接摘要](noise/H06-R2-Review-Summary.md) 已归档，26 组验收及下游实施门槛仍待实测。Project Owner 已于 2026-12-09 确认 H06 R2 正式冻结及阶段三（P01 + H06）整体收官，H06 送审正文 SHA-256 保持不变；严格按 W01 只做 ToolCall 异常检测与报告，自动治理未来单独建设。Office R3 + R3.1 已获 Astra/Carbon 双 APPROVE、0 P0/P1，Owner 已同意合并，A00–A06 权威文档及 AD-020–025 已合并登记；Owner 于 2026-12-10 正式确认阶段四冻结。Carbon OFF-R3.1-01 可信生命周期释放证据桥接属于 D02 强制验收；D01/D02 R1 与十份任务书已写入，待独立评审及 Owner 批准，未修改实现源码或运行测试。阶段二原 T/S/R 与 K01–K06 故障验收仍待 D01 实测，设计冻结不代表实现通过。
