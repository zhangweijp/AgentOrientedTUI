# AOTUI Super Agent Backlog

更新：2026-12-09（保留 W01 Watchdog V1 范围决策；新增 Owner 确认的最高优先级长期通用能力 BL-016）。以下为后续优化或待验证的议题，不代表第一版必须实现。设计历史见 [Super Agent 设计讨论纪要](AOTUI-Super-Agent-Design-Notes-2026-12-08.md)。

| ID | 主题 | 状态 | 验证 / 完成条件 |
| --- | --- | --- | --- |
| BL-001 | 大规模 App 实例容量与资源治理 | 延后（作者确认） | 测量不同 Agent/App 数量下 CPU、内存、冷启动、执行配额；评估 Runtime maxWorkers、共享服务与按需打开；有真实瓶颈后优化。 |
| BL-002 | Memory By Agent 隔离 | 后续明确方向（作者确认） | 使用稳定 Agent Identity 作为个人记忆作用域；跨 Session/Desktop 恢复、隔离及授权可验证；不依赖临时 instanceId。现有 Memory App 默认 Desktop scope、同库单活跃 owner，需明确迁移或兼容方案。 |
| BL-003 | 受限分身 / Cognitive Job | 延后 | 仅在组织级并行与异步 Job 不足时评估；主脑委托、双向通信、资源上限、独立执行范围、不自动继承对外身份。 |
| BL-004 | App 冷休眠与通用 Attention API | 架构方向已确认，待实现验证 | Host 提供授权、可靠受理、合并唤醒及恢复；第三方自行运行 Helper，允许多个 Agent 共享。目标 App 关闭后验证可靠唤醒，复用 initialize/close；热休眠保留为策略。 |
| BL-005 | 动态 Memory Diff 与共享知识同步 | 探索 | 在明确作用域、版本、订阅、来源和权限后实现；个人记忆与组织共享知识分离，避免将模型假设当作全局事实。 |
| BL-006 | 中央 Event Manager 与强制 MCP Events Adapter | 已放弃（第 20 节） | Host 不管理外部业务事件、订阅或 Helper；MCP Events 仅为第三方可选接入方式。可靠 Attention 调度归 BL-004；不把业务事件协议加入 Core/SDK/Runtime。 |
| BL-007 | Versioned Static View（Resident Memory 静态呈现） | **高优先级（作者确认）**，协议待设计 | Resident Memory 直接采用版本化静态呈现，不增设 Static Memory 类型；稳定逻辑 key、单调版本、更新追加、失效、Compaction 后只重建最新有效版本；验证 App 重启、pin/unpin/update/forget、卸载/撤权、版本冲突与 Prompt Cache，保留当前 Turn 操作授权。 |
| BL-008 | Memory Reason 与业务 ID 展示 | 作者提出，应用层优化 | Memory reason 替代强制 What/Why/How；App label 呈现语义+业务 ID，系统提示词区分持久 ID 和当前 Turn Ref，按业务 Schema 支持 ID 查询/操作。 |
| BL-009 | Watchdog V1：ToolCall 异常观察 | **V1 优先（Owner 确认 W01）** | 仅检测连续重复且无有效结果的真实调用模式；消费 Execution Journal 可信事实，形成有界结构化报告供授权管理员查看；V1 不自动 Note/暂停、不做频率/Token/费用额度。具体规则、阈值与误报验证归 H06；为后续自动治理积累可信证据，但不预建自动控制。 |
| BL-010 | 模型与 Tool 执行超时治理 | **高优先级，V1 后** | 补齐精确执行开始/结束与 deadline、取消、结果 unknown 对账；复用现有 Driver/Runtime 超时和关闭接口。 |
| BL-011 | 扩展异常模式与 Attention 循环检测 | **V1 后** | 最小重复 ToolCall 异常已并入 BL-009；多模式关联、唤醒风暴/自动干预延后，合并与限频不丢业务待办。 |
| BL-012 | 模型频率 / Token / 费用等消费额度治理 | **未来候选能力，V1 延后（W01）** | 模型频率软/硬限制及消费额度策略、计量/未知用量、授权恢复均非 V1；Owner 已确认自动治理未来会建设，具体是否及如何纳入额度治理另行设计。未来若启用，真实 C 仍是准入边界；H02/H04 并发、容量、技术恢复及安全 gate 不延后。 |
| BL-013 | 自动治理：治理事件、分级升级与恢复 | **未来明确建设，V1 后单独设计** | 在 V1 可信观察基础上设计 Warning 复查、Restriction、Isolation 的持久事件与局部限制；授权解除、Router/人类告警与证据、有限恢复预算、避免反复 Note/自动解封。必须通过 H02/H04/H05 权威边界，不由 Watchdog 自行执法。 |
| BL-014 | 生命周期故障与强制隔离 | **高优先级，V1 后** | 连续恢复失败、资源未释放、App/Agent 局部关闭与后端 terminate、CloseReport 验证、未决执行保留；Host 进程外 supervisor，不能假设共享执行器可独立强杀。 |
| BL-015 | System Monitor App | **高优先级，V1 后** | 受授权的运行状态、用量、治理事件、关闭结果与管理入口；Watchdog 执行治理，App 仅展示和授权操作，不引入业务进展判断。 |
| BL-016 | AOTUI Native Editable Text（系统聚合 Edit） | **最高优先级（Owner 已确认），长期通用能力；不阻塞当前 Office MVP** | SDK 声明可编辑文本及所属 App 处理逻辑，Context 可信标记与统一编辑说明，系统 Edit 聚合当前获准资源并路由；App 负责实时验权、版本冲突、持久化、业务效果及 View 刷新。验证 Office Profile/Overview、Knowledge 待审修订与 IDE 文件编辑；保持现有 Ref/Turn、撤权、unknown 对账、容量及旧 App 兼容边界。由 Platform Architect 单独设计与评审，不提前冻结 SDK/协议。Office 最低交付为应用内统一 Edit 聚合 Tool（枚举/选择获准可编辑资源），无需等 BL-016 落地。参见 [Reviewer 交互方案 §0.2](user-journeys-R0.3-review-walkthrough.md)。 |

第一版优先：固定身份、多 Desktop、单活跃认知循环、共享 Chat/Task、持久待办、App attention 与 Host 调度、可靠恢复；Watchdog 先实现 BL-009 单一 ToolCall 异常观察规则与报告；BL-010～015 的扩展治理能力延后（已审 H02/H04 的恢复熔断、真实关闭/安全隔离仍是运行正确性必选）。未来自主创建保护保留为启用条件，当前不开放无配套保护的自主创建。未来 Host/Driver 集成代码在相关入口使用 TODO(BL-xxx) 关联本清单，不创建空壳模块或假实现。

## BL-001 初步实测（2026-12-08）

基线 commit 342953d6，Apple M2 Pro / 16 GiB / arm64 / Node v23.11.0。通过已构建的 Runtime 独立启动 8 个 Desktop，各打开一个 App；最小 App 为单 View + ping Tool，Memory App 为真实 demo、独立临时空 SQLite 存储。两个独立 Node 进程分别测量；RSS 为整个进程（含 Worker Threads）短时采样中位数，CPU 为约 1.2 秒窗口内单核占比。未调用 LLM。

| App | 8 个空 Desktop 基线 RSS | 1 App | 4 App | 8 App | 8 App 平均增量 | 启动耗时范围 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 最小 App | 58.16 MiB | 79.59 | 132.27 | 202.98 | 18.10 MiB | 65–141 ms |
| Memory App | 59.05 MiB | 94.31 | 181.31 | 278.69 | 27.46 MiB | 104–183 ms |

8 个空 Desktop 本身的 RSS 增量约 0.24–0.25 MiB（仅单次测量）。App 空闲时整个测试进程 CPU 约 0.14–0.18% 单核。两个 Runtime 均确认关闭并释放资源；关闭后 RSS 分别为 80.30 / 109.08 MiB，不能将 RSS 未完全回落直接解释为内存泄漏。临时测试脚本和数据库已清理，未修改源码。

初步结论：小规模优先热休眠，LLM Loop 不运行，需监听事件的 App 保活；冷休眠继续保留为后续优化。默认 maxWorkers=16 是 App 执行实例并发上限，不是 Agent 上限；超出前须配置并实测。飞书 CLI 子进程、真实业务数据、活跃事件、长时间运行和大规模场景尚未测量；不能用空闲基线代替生产资源指标。
### BL-001 补充：共享 Isolate 执行模型实验（2026-12-08）

同一 commit 342953d6 / M2 Pro / Node 23.11.0。独立 Node 进程，短时 RSS 中位数。原始 Worker 实验：8 个空 Worker 的 RSS 从 57.891 增至 124.500 MiB（8.326 MiB/个）；16 个增至 187.688 MiB（8.112 MiB/个）。仅 import SDK 的 Worker：8 个从 57.563 增至 203.031 MiB（18.184 MiB/个），16 个增至 344.734 MiB（17.948 MiB/个）。说明主要成本来自每实例的 Worker/V8/Node 与重复 SDK/Core 模块加载，而非最小 App 业务逻辑。

利用公开 executionBackends 配置与内部 externalAppProtocol 编写临时同 Isolate 实验后端，复用真实 SDK factory.connect、结构化复制和异步消息派发，未修改框架源码。最小 App：100 空 Desktop 基线 58.094 MiB；1/8/32/100 个打开的 App 分别 58.438/59.359/65.578/75.016 MiB；100 个的平均边际增量 0.16922 MiB（173 KiB），对比之前独立 Worker 最小 App 18.10 MiB 约 107 倍下降。第 100 个 App 的真实 Observe/Adopt/Invoke ping 成功；关闭报告 ok/resourcesReleased=true。此为边际成本，不是整个进程或任意 App 的 107 倍压缩。

真实 Memory App（每实例独立临时 SQLite 数据库，空业务数据）：32 空 Desktop 基线 63.063 MiB；1/8/32 实例分别 79.828/107.906/147.656 MiB。8 实例平均增量 5.61 MiB，相对之前 8 独立 Worker 的 27.46 MiB 约 4.9 倍；32 实例平均 2.64 MiB（与 8 实例独立 Worker 的比较只是跨规模参考）。第 32 个 Observe/Adopt 成功，未执行写入测试；关闭报告正常。临时脚本与数据库已清理。

候选优化：保留默认隔离 Worker Backend，增加可选 Trusted Shared Backend 或按信任域划分的 Pooled Worker Backend；AppInstance 保持独立逻辑身份、factory connection、Frame、Turn 和权限边界，不等于每实例一个 Isolate。共享方案降低故障/CPU/全局状态隔离，无法可靠强制终止单个阻塞或不合作 App；Worker 也不是 OS 安全沙箱。不得直接视实验为生产后端。待验证：多实例状态泄漏、事件/attention、单实例关闭、资源计数、协议异常、死循环/内存爆炸、活跃业务负载、长期运行。先保留为 backlog，按实际需要再设计，不在当前阶段修改 Runtime/SDK/Core。

### BL-001 补充：其他资源优化切入点（2026-12-08）

在同一 M2 Pro / Node 23.11.0 / commit 342953d6 上，使用临时 Go 1.26.2 和 Python 标准库最小 App（AOTUI App Protocol v9、一个 View + ping Tool），通过现有 Command backend 各启动 8 个独立 OS 进程；实际 Observe/Adopt/Invoke ping 成功，两组关闭报告均 ok/resourcesReleased。Go 组 Host 基线 57.609 MiB，8 App 时 Host 58.969 + 子进程 RSS 求和 35.422 = 94.391 MiB，平均增量 4.60 MiB/App；Python 组基线 57.594 MiB，8 App 时 Host 58.938 + 子进程 RSS 求和 120.797 = 179.735 MiB，平均增量 15.27 MiB/App。子进程 RSS 求和可能重复统计共享页面，不能视作精确物理内存；Go 对照此前 Node Worker 最小 App 18.10 MiB 的边际增量，约 3.9 倍下降。Go 首次启动 1685ms（原因未测），后续 3.4–5.9ms；Python 18.8–50.9ms。仅 happy-path 协议探针，无完整 SDK、attention 或对抗性校验，不是可发布实现。临时代码/二进制已清理，未修改源码。

候选切入点：1) Lite/Native Producer：协议与语言解耦，探索共享校验器、轻量 SDK 或原生 App；不要为了省内存削弱两端验证。2) App Service 多租户：按 App 类型共享模块、CLI listener、连接池和数据库服务；每个 Agent 保留独立身份/授权/导航状态，Memory By Agent 不要求每个 Agent 独立 DB 进程或连接（现有独占 SQLite 需单独迁移设计）。3) Immutable Schema/Declaration intern：当前 core/src/tool/tool-parameters.ts 通过 WeakMap 及 previous 复用合同，view-owned-tools.ts 仍随实例调用 compileToolParameters；可探索按规范化 schema 内容与契约版本的有界共享缓存。4) Projection：现有 sourceEpoch unchanged、快照持有/释放已存在；探索数据/静态声明去重、仅在需要时生成视图、休眠时释放非必要派生缓存，保留冻结 Ref / opening / Turn 语义。5) 将逻辑安装/实例与执行器、业务服务生命周期解耦；仅激活需要执行的部分，外部通知仍由常驻共享服务或现有热 App 保证。均为候选优化，未决定实施或给出未经实测的倍数。
