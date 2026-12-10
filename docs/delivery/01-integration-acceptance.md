# D01 · 集成验收与证据规范（R1）

2026-12-10 · 阶段五实施准备，基于已冻结 H01–H06、P01、A00–A06。**计划待独立评审，所有实施测试默认 NOT_RUN。** 本篇定义“如何证明成立”，不再定义业务或 Host 协议；[D02](02-implementation-plan.md) 分配实现批次；[验收用例索引](03-acceptance-catalog.md) 保留每个冻结用例的原 ID、预期和测试归属（188 条追踪项，全部待执行）。当前权威：[Index](../index.md)、[阶段四冻结](../reviews/office-r3/phase4-freeze.md)、[合并交接](../reviews/office-r3/final-review-handoff.md)。

## 1. 验收目标与范围

- 基础工程：现有 consumer 默认兼容；新 managed profile 逐项证明运行、安全、可靠持久化、真实派发及恢复，不能只验证 fake scheduler。
- Host 通用闭环：不用 Office/Memory，两个独立 Agent + 普通探针 App，可靠 Attention 后从冷态恢复，完成可核实 Tool，自动休眠，注入强退与失权。
- C0 业务闭环：三个真实稳定 Agent（Chief、Department Router、Executor），可信单人入口，一个部门及第二租户 fixture。使用 Office C0 的 DM、Organization、Task、Home/actionable、MyRole P01 与通用 edit，真实父子委托、修订、改派、取消清理、最终 Human DM 交付；验证冷唤醒与无权路径。
- C1 Memory 和 E1 知识/日历/频道是独立交付门，不算作 C0 必选；C0 验收启用清单不含这些 Schema。C1/E1 先后待 Owner 决定。
- W01 只读异常报告属于 Host V1，不做消费额度或自动治理。自主 createAgent 禁用；其它自治管理、PTC、Provider 内部执行、command/custom backend 仅在相应 profile 独立证明后启用。

## 2. 测试分层

| 层次 | 测试环境 / 对象 | 可证明 | 不能证明 |
| --- | --- | --- | --- |
| L0 工程 | 固定 Node ABI、lockfile、tsc、依赖/consumer 检查 | 可构建与层次边界 | 真实运行可靠性 |
| L1 纯契约 | Vitest、可控时钟、fake provider/source、数据库状态转换 | 确定性规则、序号、ACL、幂等、队列 | 真实 IPC、SQLite 锁或退出 |
| L2 真实本地集成 | 真实 SQLite 文件/两个 OS 进程、真实 Runtime nodeWorkerBackend、SDK 探针、Driver/Adapter | 真正 Worker/Turn、真实 DB、派发/关闭及故障结果 | Provider 实际外部编码/模型能力 |
| L3 故障注入 | 可信父启动器、可控 barrier、强制退出、进程重建、网络/DB 故障 | crash windows、实际资源归属、授权与恢复 | 未测试部署/后端的普适保证 |
| L4 Provider | 真实选定 profile，受控 transport capture、严格 Schema、合成历史 | 实际序列化、重试、消息配对、预算、最终 wire | 未启用 profile 自动兼容 |
| L5 产品 E2E | 真实 Host+SDK+业务库+三 Agent + 可信人机入口，固定合成证据 | Agent 自主工作质量、C0 业务责任闭环 | 所有未来业务或生产安全 |

每条用例先在最小可确定层证明，然后按冻结契约要求升级到 L2/L3/L4/L5；测试通过不得用较低层替代较高层。测试所有外部副作用采用合成记录或受控测试账号，不使用真实生产付款、发信、业务密钥。

## 3. 统一验收夹具与实现纪律

建议新增 super-agent-host/test 下的 harness（具体命名由 IM00/IM01 实施确认）；共享可控 fake clock、deferred barrier、fault controller、scripted provider、真实 Runtime 探针 App、子进程 launcher、evidence recorder。业务域纯测试使用独立 Office/Memory 临时库，不借 Host 主库。根 tests/agent-driver-adapter 继续覆盖旧 consumer；新集成测试不要引用包私有 dist 或测试生产文件。

| Fixture | 建立方式与重要断言 |
| --- | --- |
| F01 两 Agent | 可信配置 A/B，各独立 desktopId、各安装不同配置的普通 Probe App；共用一个 Kernel；maxConcurrentRuns=1/2 两组，worker.maxWorkers 用小容量强制冲突。 |
| F02 三 Agent Office | 合成 Tenant A、C Maya、R Alex、E David；E2 Nina 只作改派；另设 Tenant B 同形 ID。实际 Workspace/安装/grant 由可信配置建立。 |
| F03 真实崩溃 | 每次子进程新测试数据根、持久业务账本和故障切点；父启动器获真实 exit 证明后才允许继任。kill -9 非正常 close；前后证据保存于测试根以外。 |
| F04 真实存储 | 文件身份、两道锁、WAL/FULL、外部 Worker 独立 SQLite；双进程抢占、替换/别名、半初始化、IOERR/FULL/commit unknown；不使用内存 DB 代替文件锁。 |
| F05 Provider | Fake 以固定 event stream/finishReason 模拟空/截断/歧义，实际启用 Provider 分别捕获最终编码结构（仅合成数据，剥离凭证）。实际请求/重试分别验证；预算测量不发请求。 |
| F06 P01 | 两 App/两 key、相同正文不同来源，空 sidecar、跳 revision、删除重加、合并通知、故障后修复、collapsed preview 和撤权；业务库持久 R/v。 |
| F07 取消与外部效果 | 根/Child、操作回执已知/unknown/迟到，原 Executor 或 Router 失权，替代 report 与 confirm 不同主体，人工对账使用受信测试入口。 |
| F08 W01 | 持久原 D/E/F seq，真实 route/context/参数不同，A/B 双规则、历史切点、未知/迟到/重复、跨 floor、存储局部/真实失败。 |

所有并发测试用确定性同步屏障（例如 await controlled deferred 到达指定 hook、随后释放）；禁止仅靠 sleep 推断顺序。真进程/IPC 可以使用有上限的等待，但以真实事件、事务、CloseReport、exit 证据作为断言。每条负例同时检查**没有**真实派发、重复业务副作用、泄漏或错误状态推进，并检查合法对照仍可用。测试临时数据必须隔离、可清理且无生产目录覆盖。

## 4. 可靠链的故障注入矩阵

H04 A–J 是原权威事务名；按真实实现 hook 注入，不新增另一份状态机。

| 切点 | 必须采集与断言 |
| --- | --- |
| provision/双锁/B | 原文件配对、真实锁和 hostEpoch、资源意图先于启动；无真实退出证据不得接管。 |
| A commit 前/后、ACK/通知丢失 | 未提交无 ACK；提交后原请求同绑定可重试，持久 Pending 可发现，重启/同进程对账不依赖新消息。 |
| 首票/C 前后 | 原恢复机会计数先提交、实际 permit 生效；未发送/可能发送/真实发送区分，Provider retry 逐次 gate；非真实测量不计。 |
| hello 后 initialize write 前 | 注入 revoke/epoch/DB FULL；真实 initialize 写出次数=0（明确未送达时），backend.start 事实仍保留。已写出不伪报未派发。 |
| D 前后 | 确切实际请求、正常/异常响应、真实 coverage、全部 Client intents 原子提交；失败零新增派发；不同请求不合并 coverage。 |
| E arm 前/后、真实 dispatch 前/后 | Worker 与 Native local 路径均记录；预拒绝、armed/可能发送、已执行区分；arm 写盘失败不能真实 dispatch。 |
| F-execution / F-delivery / G | 单项真实事实先提交再下一实际派发；结果保真、完整历史组、跨请求 ID 正确配对；中间强退不重跑 Tool。 |
| G→H 前、H 后许可归还 | 完整本地 cleanup/静默 + 可失败 H 提交是再准入边界；G 通知丢失可恢复；H 未提交不可启动下一 C。 |
| I 与实际撤权/发送/迟到管理请求 | 先 durable gate，当前授权排序；旧 receipt 可保留真实事实但不复活权限；自主管理 proof 未证则禁用。 |
| J checkpoint/净化 前后 | 旧资源静默与释放前不得切换敏感后继；只有完整可靠 J 指针，未消费成员/必要依据保留；失败不继续不安全采样。 |
| close / shutdown / DB FULL | CloseHandle settled 不代表释放；真实 phase E 后才作者 stop/close；存储失效 terminate-only/隔离，有证才释放 ownership。 |

## 5. 关键联合测试剧本

### E2E-HOST-01：通用 Host 冷闭环（L2–L3）
1. Provision F01，B Dormant；A probe 持久提交事件 Outbox，原 binding 受理 A 事务；故意丢 ACK 与内存唤醒，原 ID 重试。
2. B 首票真实装配目标 App；Host Note 先采样、实际 observe/Adopt 后验证 wire、响应 D；执行一次 Native Tool，真实 E/F/G/H 记录。
3. 新事件在 Final/idle cutoff/Closing 各切点到达；旧包释放后重新认领，原安装 incarnation 不变。记录完整真实 CloseReport。
4. B 崩溃点分别取 D/E/F/G/H；恢复不重放 unknown，合法 continuation/剩余 Pending 有界续跑。两个 Agent 的资源和 grant 不串。
5. 只通过 Probe App 即可验证，不依赖 Office。覆盖 T/S/R/K；必须实际检查单执行、FIFO、真实关闭与持久资格。

### E2E-OFFICE-01：三层自然工作（L5；C0 正式门）
1. F02，用户通过可信入口向 Maya 发合成业务目标（8 张高额发票复核并交付 SOP）。fixture 含 6 张一致、INV04 差额 9000、INV07 差额 5200，运费 680 单列；明确来源与权限，不让模型预先知道答案。
2. Maya 创建 Human-origin root 给 Alex 并可冷休眠；Alex 创建 child 给 David；David 从当前 TaskDetail 找要求与证据，自主选择沟通、搜索或提交。不要给固定 Tool 序列。
3. Alex 退回不充分结果/更新要求，David 根据最新 req 与 Task revision 提交，Alex 验收并形成独立部门结论，再提交 root；Maya 验收，沿原合法 DM 显式 delivery_for 交付。验收应有两处差额合计 14200，运费单列及核查证据，SOP 是 Task 成果，不称已发布 Knowledge。
4. 注入两次冷休眠与自动冷唤醒（必须见 OFF-R3.1-01）、同一任务重复提交、回执丢失、一次旧 Turn 改派/验收、E2 重新接手。普通更新无全员唤醒；每层待办可重建，子验收不自动父验收。
5. 真实人类可见最终 Message / HumanDeliveryReceipt 唯一，不能只记录 Final 文本；逐个核对源 ACL、版本、D/F/G/H 与 Office 业务回执独立。

### E2E-OFFICE-02：撤回目标与替代清理（L3/L5；C0 正式门）
先建 root/child 并产生一个已知外部效果及一个 unknown；Chief 取消 root，不递归改写 child；每个有效报告人获得停止责任；报告后合法独立确认人获得 Home/可靠 Outbox（包括零 Child、Child 先结束与 Root 先报告）。模拟 Executor/Router 离任，可信管理入口授予单 Task cleanup-only，禁止原凭证/旧 Turn/同主体双签及私聊越权。unknown 没证据不能 settled；通过来源可核查回执或可信人工核查后推进。全部子责任与根 own 收敛才允许最终取消 delivery_for。保留历史与部分成果，不声称撤销外部操作。V10 全量负例必测。

### E2E-OFFICE-03：新鲜度和自动冷释放桥接（L2/L3）
W 健康@40 停续租并暂停本地计时器但保留 Runtime 实例；业务 E41 提交，Service 标 unverified，禁止无 ACK 冷路径。恢复新 registration 健康 publish@41+ACK 后才发该未受理事件；慢 Tool/后台 refresh、同 seq fault/repair、迟到 ACK、close 后迟到回调逐一注入。自动 Host 冷休眠后，可信管理侧确认真实 resourcesReleased，绑定原实际实例/incarnation/registration 同步；下一 Outbox 自动冷唤醒。未释放、桥接丢失、旧实例迟到释放不能让新 Worker verified-cold。旧 Pending 沿 H02/H03/H04 原责任重评，不新造 ID。覆盖 V01/V08/OFF-R3.1-01。

### E2E-P01-01：静态与预算（L2/L4）
分别在最小化仍授权 App、动态关闭、同安装重开、重启、卸载重装、权限净化等条件下读取完整 sidecar；源身份和 R/v、动态 unchanged/updated 与完整当前 Tool/Ref、真实 wire 及 D 接受确认；不得从 Adopt 或失败响应推进基线。制造 Static 前缀累积和未消费 6 KiB ToolResult，先安全释放旧 Context、走同 Session presentation rebuild（无摘要 LLM/无伪 J），再按真实情况决定 compaction/阻塞；实际 Provider 预算、转义和兼容能力协商均取证。对应 P01 两项 Conditions、K02/S11–17。

## 6. Profile 启用矩阵与非功能门

| Profile | 首验安排 | 阻塞 / 退出条件 |
| --- | --- | --- |
| Node worker + Native Tool + 可信本地部署 | 必选；真实 Probe/C0 | 真实 arm/F、关闭/退出、权限、恢复测试通过 |
| 目标 LLM Provider | 至少一个经 Owner/实施选定的实际 profile；fake 不能替代 | 实际 wire、Schema、tool/response 配对、取消/重试、预算/历史重放通过；未知能力禁用 |
| PTC / Provider server-side tools / 自动注入 | 默认关闭 | 真实逐调用/历史重放/净化及相应恢复通过后另审启用 |
| command/custom backend / 持久外部子进程 | 未证明退出/隔离不自动恢复 | 可信退出证据、安全 profile 单独测试 |
| Agent 自主管理及创建 | 默认禁用；可信 Human 管理入口必选 | JC03/R15/R16 等未来启用门；创建仍需 Owner 明确开放 |
| 共享 Host 不可信多租户 | 不承诺；首验独立 Host 数据空间 | OS/容器/网络和实际数据/凭证隔离证明、专项评审 |

容量/性能实测而非预设提升：maxConcurrentRuns 与 worker.maxWorkers 独立；P01 32 KiB/128 keys、emitted log 256 KiB，H04 W=7 天、各类恢复次数与保留容量，H06 3 次/15min、2 重叠、30min quiet、30d 保留、128成员/16样本等均按冻结候选值实测并记录最终配置。所有参数变更不得弱化安全不变量，不得变成消费额度。记录真实 Schema/Ref/wire bytes、模型输入 Token、请求/Tool/唤醒次数、峰值 Worker/Run、SQLite 锁/WAL/IO、H06 最坏微批/IPC 延迟、恢复耗时和结果质量。对比单 Agent/三 Agent，记录数据与条件，不承诺任何性能或 Token 优势。

## 7. 门禁、证据与完成定义

- 每个 IM 任务书必须绑定验收 ID；[索引](03-acceptance-catalog.md) 的原始预期以冻结原文为准。测试名与 evidence manifest 对应 ID，一个测试可覆盖多个断言但不能漏项。H01/H05 无编号原用例使用 D01-H01/SEC 局部索引；H04 两项专项、K01–K06、P01 两个 Conditions、H06 补充、V08/V10 增量不能被总数掩盖。
- 每次执行记录 git HEAD/worktree diff hash、Node/pnpm、ABI/SQLite、OS/FS、package lock/profiles、运行命令及退出码、case ID、fixture/fault cut、前后状态、真实派发计数与日志定位。使用脱敏测试证据目录，禁止完整生产 Prompt、凭证、真实私聊入仓。
- Case 状态 NOT_RUN / PASS / FAIL / BLOCKED / DISABLED_PROFILE；DISABLED_PROFILE 必须实际证明禁用边界，并保留未来完整启用测试，不能计为该能力 PASS。E1/C1 未选为 C0 不算 C0 失败，但不能标为已交付。
- 每个批次通过 D02 门禁后才能合并或依赖；失败有明确 owner、复现脚本和最小修复。P0/P1/冻结不变量失败不得进入正式 release。未执行、证据不足或偶发并发红测均不是通过。
- 最终 C0 release 必须 L0–L5 中适用的全部必选验收真实通过（含 P01 MyRole、H06、OFF-R3.1-01、三 Agent），保留人工安全检查及已禁用能力清单。D01/D02 计划本身需 Review 后确认，不在本次运行代码。
