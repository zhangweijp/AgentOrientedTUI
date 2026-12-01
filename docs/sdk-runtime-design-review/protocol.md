# 协议、Producer 与 Runtime 边界

按评审优先级排列。本文记录已确认目标设计；并非当前实现说明。

<a id="topic-01"></a>

## #01 · P0 · 历史观察、Context 与 ViewType 行为所有权

**状态：已确认（2026-11-30）；未实施、未验证。**
**决定：方案 C + 保留 Pull；附四项强制边界。**
**基线：`main@5a15b383c`。**

### 问题与根因

现行 SDK 以 ViewType 声明共享行为，但 Core Producer 的 Frame 仍携带 `AppFrameBinding.execute`、`enabled` 与页关闭回调。Runtime 保存历史 View、Ref 与 Tool 观察，Producer 则保存同次执行表和冻结 Context。跨进程通过 `observe(retain: true)`、`invoke(sampleId)`、`releaseSample` 关联和释放双侧持有。

证据：[View-owned Tools](../../core/src/tool/view-owned-tools.ts)、[投影提交](../../core/src/projection/coordinator.ts)、[SDK createApp](../../sdk/src/app-factory/createApp.ts)、[Worker 采样](../../runtime/src/worker-runtime/index.ts)、[AppKernel](../../runtime/src/worker-runtime/app-kernel/AppKernel.ts)、[WorkerHost](../../runtime/src/engine/app/worker-host.ts)、[外部 App v3 协议](../../runtime/examples/app-protocol-v3.md)、[Python 参考 App](../../runtime/examples/python-files.py)、[Core 公开示例](../../core/examples/public-core.ts)。

问题不在于需要历史观察，而在于行为所有权不统一，且一次历史观察的执行依据由两个所有者共同持有。非 TS Producer 需要实现历史绑定表、迟到样本与释放协议；内部执行表演进增加跨语言兼容成本。SDK 已经共享 handler，因此不能据此声称现有 SDK App 已出现错绑。

长期影响：每一种语言的 Producer 都需要承担不必要的历史观察生命周期；跨进程样本超时、迟到与释放竞态长期增加维护与接入成本。协议容量核算的独立问题属于 #02，不在本议题提前决定。

### 备选方案

| 方案 | 核心设计 | 收益与代价 | 结论 |
| --- | --- | --- | --- |
| A 保持现状 | Runtime 持有数据，Producer 持有原执行表 | 保留既有保证和进程内 Context 隔离；仍需双侧持有及释放协议 | 不选 |
| B 固定行为，Producer 保留 Context | ViewType 一次注册 handler，Producer 仍留历史 Context | 收敛行为所有权，保留 Context 不出进程的特性；历史样本协议仍存在 | 不选；若将来出现必须不出 App 信任域的真实需求，再评审 |
| C Runtime 统一持有观察 | 固定行为 + Frame 携带私有 JSON Context + Runtime 保存原观察并在调用时回传 | 消除 Producer 历史样本表及相关协议；Context 跨信任边界与传输、持有成本需验证 | 已确认 |
| D 仅使用当前状态 | App 接收 Tool 和当前 View，直接使用最新 Context | 表面简单，但可能将基于旧观察的操作作用于新业务对象 | 拒绝，破坏核心语义 |

传输模式与历史所有权正交。Push 每次传完整帧会为高频 App 带来额外序列化、IPC 与背压风险；选择保留本地同步 Commit、轻量变更通知与按需 Pull。无需保留 Push / Pull 双轨，不新增调度器。

### 已确认目标合同

#### 1. 所有权与提交

- App 拥有真实业务状态、当前页面打开身份、当前完整 Frame、固定 ViewType 行为及实际业务服务。ViewType 在每个 App 实例初始化时一次注册完整行为（Tool 名称、说明、Schema、enabled、execute，以及可选 onClose）；实例存活期间不允许重新绑定或替换这些行为。业务服务继续通过 App 实例闭包访问当前真实状态。
- 普通 Frame 只表达当前数据：页面身份、正文、Ref、私有 Context 和当次 Tool / close 启用资格。彻底移除逐 Frame 提供 execute、enabled 或 onClose handler 的能力。同步原子 Commit 先复制并冻结 JSON Context，再计算原启用资格，并提交同源完整数据。失败不能推进原打开身份或伪装为健康提交。
- Runtime 是历史观察的唯一框架所有者。正式观察将同次完整 Frame（含私有 Context）冻结并绑定至 Snapshot；Turn 保持 Host 实际选中的正文、Tool、Ref 和独立关闭资格。保留现有原观察、Ref 来源、授权、防重、真实 Receipt 与资源释放合同。
- Producer 不感知 Agent 的 Turn、历史观察数、选页或样本释放。保留按需读取当前健康 Frame；App 协议移除历史 `retain` 参数、`releaseSample` 请求与 invoke 的 `sampleId` 依赖。请求/回复的关联 ID 仍保留。Runtime 内部 Snapshot / Turn 的必要持有与释放仍保留；Host 侧逐样本所有权由 [#04](runtime.md#topic-04) 确认收归 Turn。

#### 2. Context：轻量私有执行依据（补充约束一）

- Context 是 App 对观察时刻业务目标、版本及必要前置状态的只读 JSON 对象，例如 `{ path, version, writable }`。不是第二份正文、业务数据库或长期记忆。作者不得把大量正文、完整大业务对象、凭据、密钥或活资源塞入 Context；秘密及活服务保留在 App 闭包或其自身服务。确有必要的有界执行依据可以表达，不能把这条原则扩展成 Runtime 猜测业务数据用途的启发式检查。
- 有 Context 的 ViewType，其普通 Frame 必须提供 JSON 对象（可为空对象 `{}`）；无 Context 的 ViewType 不提供此字段。缺席与空对象在 Producer、Wire、Snapshot、Invocation、SDK handler 全链路严格区分，不能归一化或互相补值。无 Context 的工具接收 `execute({ input })`，有 Context 的工具接收 `execute({ input, context })`；onClose 采用相应原签名。普通 ViewType 一次性固定协议声明包含 `contextual: boolean`（[#05](sdk.md#topic-05) 已确认）。true 要求 Frame 和 Invocation（含 closeView）提供 JSON 对象，false 要求字段缺席；静态页无 Context。不得新增 Context Schema 合同。
- Context 允许跨 App 与可信 Runtime 的执行边界传输，但不是面向模型的公开数据；不进入 View Messages、Tool 参数 Schema、Ref 地址、普通 AppSnapshot / 预览、普通日志或公开观察面。不得提供让模型或普通 Host 自行指定、覆盖原 Context 的派发入口。Runtime 内部持有和回传的数据来自真实原观察。
- Context 实际编码、解析及持有成本必须受边界保护。按 [#02](#topic-02) 只保留真实技术与资源保护，不设公共逻辑业务配额；不在此增加独立 Context 配额、隐式裁剪或兜底。

#### 3. 执行入口与原资格（补充约束二）

Runtime 从当前采用的 Turn 确认原接收页、原 Tool 或 close 资格、Ref 来源及 Host 执行授权；解析并验证最终业务参数，按原 App 实例装配原观察中的接收页身份与私有 Context。执行端按以下语义顺序进入固定 handler：

1. 确认请求来自原 Runtime 控制通道、目标 App 实例正确、仍接纳新业务；保留实际单在途规则（[#03](core-semantics.md#topic-03) 已确认保持现状）。
2. 校验结构和已注册的 ViewType / Tool 或 onClose 声明、Context 有无和有界 JSON、最终业务参数等必要入口合同。拒绝无效或错误来源请求。
3. 在 handler 入口前最后检查接收页仍是同一次打开（匹配原 `viewId`、`viewInstanceId` 和 ViewType）；已关闭或重开必须拒绝，禁止重新绑定到同名新页。校验与进入 handler 之间不得因异步工作失去该检查。
4. 直接将 Runtime 回传的原冻结 Context（若存在）和已解析 input 交给固定 handler。App handler 负责复核当前真实业务对象、版本、权限及冲突，按业务事实报告结果。

**负向约束：** 执行入口禁止使用最新 Frame 的 Context 替换原 Context，禁止重跑 `enabled(currentContext)`、重新查询最新 Tool / close 资格或用最新资格否定仍然有效的原 Turn。普通后台更新、标题或内容变化不隐式撤销原资格。真实 Host 撤权、Turn 退休、App 停止、接收页关闭/重开，以及 App 业务前置条件失败，仍按各自合同处理。不能以原 enabled 代替真实业务权限检查。

#### 4. 后端同构（补充约束三）

- Node Worker、外部 stdio Command App 和其他合规后端使用同一套逻辑 Frame、原观察数据、Invocation 和终态语义。统一移除 Producer 历史执行表、Sample 注册与释放、逐帧 handler 绑定能力；包括本地 Producer 装配和 Node Worker，不得为节省复制保留隐藏的第二套旧样本机制。
- Worker postMessage / structured clone 与 JSON Lines 只属于传输实现差异；共享同一有界纯 JSON 数据域、同一身份与状态规则及相同的业务调用合同，不能让 structured clone 独有类型成为合法业务数据。
- 具体编码、拷贝次数、消息字段和资源保护可按实际边界实现；[#10](#topic-10) 已确认 App major 4 与 Host major 5 单次干净切换。不要求不同物理传输字节完全相同。拒绝新旧语义双轨、兼容兜底或按后端选择不同执行模型。

#### 5. Snapshot 等价性与 closeView（补充约束四）

- 相同公开正文、Ref、Tools，私有 Context 不同（包括缺席与空对象不同）的观察，绝不得复用错误的原执行依据。若去重，所有与实际调用语义相关的冻结数据必须相等，或保留独立绑定；不同正式采样仍有独立不透明采样身份。可共享相等的数据存储，不以模型可见内容相同证明执行依据相同。
- `closeView` 与业务 Tool 共享相同的原观察绑定。Runtime 必须回传该页在原观察中的冻结 Context（如有），由固定 onClose 消费；同样执行原资格、当前打开身份、授权和实际业务检查。不能使用最新 Context、另设历史表，或将关闭当作绕过校验的特例。关闭 App 的资源生命周期保持独立，不等于逐一执行 View.onClose。
- 已实际进入的操作持有必要的输入与执行资源，直至真实终结或确认退出；Turn 替换、等待超时、通道中断或 Snapshot 释放不能假装工作已结束。移除远端样本持有不等于提前释放实际在途执行。

### 理想态与技术示意（字段未冻结）

App：一次注册共享行为 → 根据当前业务状态同步原子 Commit → 发轻量变更通知 → 响应 Pull 返回当前健康完整 Frame。Runtime：同源读取并冻结（含 Context）→ Host 按实际请求采用 Turn → 验证原资格与参数 → 下发原执行依据 → 记录实际 Receipt → 在不再持有时释放历史观察。App 不需保存历史 Sample。

示例：同一个打开中的 FileDetail 曾发布 `{ path: "test.txt", version: "v1" }`，之后当前页更新到 v2；旧 Turn 合法调用时，Runtime 仍下发 v1，App 根据真实磁盘版本决定是否拒绝或执行。即使正文没有变化也不能用 v2 替代 v1。若 FileDetail 关掉后以相同公开 ID 重开，原打开身份必须拒绝。关闭页面也传回 v1 Context。

候选 invoke 语义：App 实例身份 + 原 viewId / viewInstanceId / ViewType + 固定 Tool（或 closeView）+ 原 Context（有则传）+ 已解析业务 input（仅 Tool）。这是可信执行通道，不是模型可构造的工具参数。具体 wire 字段名及序列化布局在实施时按合同确定；目标协议 major 按 [#10](#topic-10)，此示意不是现行 API。

**明确删除：** Producer 历史执行表、`retainedSamples`、历史表引用计数及 retain/releaseSample 跨执行端生命周期、逐 Frame handler 注入。
**明确保留：** 固定 ViewType 行为、完整原子 Commit、轻量通知、Pull、Runtime Snapshot / Turn、独立采样身份、Ref 与权限来源、Invocation / Receipt、防重、真正的业务在途与关闭语义。

### 风险、边界与待评审事项

- 可信 Runtime 的信任范围包含 Context；禁止隐式扩大公开访问。App 私有凭据不进入 Context。若将来出现必须保持 Context 进程内的真实需求，重新评审，不提前增加双模式。
- Producer 本地 Commit 成功与 Runtime 接收成功是不同事实。接收失败不得变成健康观察、不得伪造回滚或业务失败；下一次健康提交可恢复。容量定义和核算归 #02，不引入每次 Commit 等待远端 ACK 的新机制。
- Context 传输与历史保留的实际成本需要实测，不能用减少代码行数推出性能提升。现有 Python 示例行数与 TS 示例并非严格同条件 Benchmark。
- 仅确认 #01；并发粒度、Host 作用域 API、Ref 寻址、Context Schema、XML、命名或其他议题不随之获准。
- 此次目标设计是 Breaking Change。跨语言协议、公开 Core Producer、SDK 内部与 Runtime 后端需同步迁移；不长期维护双轨。现行代码与使用文档暂不改变。

### 验收条件（尚未执行）

| 场景 | 必须满足 |
| --- | --- |
| 同 ViewType 多实例 | 共享唯一固定 handler，分别使用各自原 Context |
| 普通 Frame 更换行为 | API/协议不再表达；不得以历史表兜底 |
| Context v1 → v2，页面未关 | 原 Turn 调用传 v1；业务版本/权限按 App 复核 |
| 正文/Ref/Tools 相同，Context 不同 | 不错误去重或重新绑定，独立正式采样身份保留 |
| 无 Context 与空对象 | 全链路保持字段缺席 vs {}，SDK 调用签名准确；不得偷偷补默认值 |
| 当前 enabled/close 变化 | 普通更新不撤销原资格，不重跑最新 enabled；Host 撤权与 App 真实权限仍有效 |
| closeView | 原资格与原打开检查，固定 onClose 得到原 Context |
| 同名关页重开 | 旧调用不能进入新打开实例；已进入的调用按真实事实结算 |
| Ref 来源 App 关闭 | 原有效 Turn 的获准原数据仍能按合同读取/传值 |
| 非法 Frame / 接收失败 | 新观察明确失败；健康 Frame 可恢复；不掩盖已发生业务写入 |
| 迟到观察、未采用、采用失败、Turn 替换 | 正确释放 Runtime 持有；没有 Producer Sample 表或远端 release 协议 |
| 等待超时、断流、关闭 | 不重复派发、不假定未执行，真实在途执行资源保留至终结或退出 |
| 私有 Context | 不出现在公开观察、模型请求及普通诊断；调用者无法注入或替换 |
| Node Worker / Command / 本地 Core Producer | 运行同一套语义向量，原 Context、拒绝、收据与释放行为一致，不存在旧历史表 |
| Python 参考 App | 无需实现历史 Sample 生命周期，使用标准库可验证协议及真实文件操作 |
| 高频更新及资源 | 只按需传输完整 Frame；实测 IPC、内存、端到端延迟及跨语言接入复杂度，对照现状；不得削弱语义换取局部性能 |

设计已经确认，验收、实现与性能收益尚未证明。具体容量归 [#02](#topic-02) 已确认的方案 E：取消框架级人为业务配额，保留真实资源保护。

<a id="topic-02"></a>

## #02 · P0 · 跨语言容量核算与内部数据结构泄漏

**状态：已确认；未实施、未验证。**
**决定：废弃方案 C（统一公共逻辑 JSON 容量核算），采用方案 E（取消框架级人为业务容量配额，保留真实技术与资源保护），含七项去留和三项强制边界。**
**基线：`main@5a15b383c`；依赖 #01 的固定行为、Runtime 持有历史 Context 与 Pull 模式。**

### 问题与根因

当前框架以 8 MiB 的内部逻辑 Snapshot、100,000 个 JSON 节点、48 层深度等限制校验 App 完整投影；Producer 与 Runtime 的容量口径包含内部展开后的 Tool、Ref 索引、静态正文和首帧声明，Context 另有补充核算。Python 参考 App 的 `logical_frame_issue()` 被迫复刻内部 `schemaVersion: 10`、派生 Tool ID、Ref Key、target 包装和节点补偿。内部表示重构可能改变外部 App 的合法性。现有 16 MiB 传输、128 KiB 原始参数、4 MiB 解析后参数与 32 MiB 默认历史持有预算另行存在。

证据：[公共容量常量](../../core/src/snapshot/snapshot-support.ts)、[JSON Walker](../../core/src/snapshot/json.ts)、[Snapshot 校验](../../core/src/snapshot/validate-snapshot.ts)、[Snapshot Store](../../core/src/snapshot/store.ts)、[Python 参考 App](../../runtime/examples/python-files.py)、[执行消息边界](../../runtime/src/adapters/worker-message-capture.ts)、[Command 传输](../../runtime/src/adapters/local-command-backend.ts)、[Node Worker 传输](../../runtime/src/adapters/node-worker-transport.ts)、[Ref 参数解析](../../core/src/tool/snapshot-value-arguments.ts)。

更深的根因不是计算公式不准确，而是把物理与技术限制、部署资源策略、框架人为业务配额混为一谈。固定逻辑字节不等于实际内存，更不等于模型 Token。没有证据表明一个合法 App 的业务投影天然必须小于 8 MiB。跨语言精确模拟内部结构（或另创通用 JSON 权重公式）只会固化未经证明的前提。此前 Python / JavaScript 序列化浮点数的实际输出差异也说明公共精确编码核算具有额外跨语言成本。

长期损害：限制应用表达与设备、模型的演进；每个外部 Producer 都承担内部核算；内部存储布局无法独立演进。真正必要的资源保护不能因删除人为配额而消失。

### 备选方案

| 方案 | 设计 | 收益与代价 | 结论 |
| --- | --- | --- | --- |
| A 保持现状 | 按内部 Snapshot 核算逻辑容量 | 迁移成本低；跨语言复刻、内部耦合仍在 | 不选 |
| B 只限制传输 | 一切容量只由单消息 wire 上限保护 | 易理解；不能单靠传输覆盖本地对象、Ref 放大、历史持有和解析安全 | 不选，吸收真实传输独立保护 |
| C 公共数据核算 | 统一 ViewType + Frame 的公共逻辑计量，双方校验 | 消除内部布局泄漏；仍固化人为业务配额并维护跨语言计量规则 | 废弃 |
| D 动态容量协商 | 按 App/运行负载协商逻辑上限 | 灵活，但增加协议、配置与状态；无真实需求 | 不选 |
| E 取消人为配额 | 保留 JSON/身份/Schema 语义；各真实资源所有者保护自身资源 | 不需要统一逻辑字节/节点权重，业务表达不被经验值锁死；实际资源接纳与传输失败仍须明确处理 | 已确认 |

### 已确认目标合同

#### 1. 四层职责与七项限制的逐项处置

- SDK / Producer：同步捕获并原子提交有效的当前 Frame；校验 JSON、身份、引用、Schema、固定行为和启用资格。不以逻辑业务字节数或固定节点配额判定 Frame 合法；不需要了解 Runtime 内部布局或历史持有。具体算法必须防止不可安全处理的数据耗尽真实资源。
- Transport：各后端保护实际消息、缓冲、编码/解码与解析资源，不能要求 App 复刻 Snapshot 或其他后端的编码。已知传输上限可由本地发送端检查；接收方独立保护自身边界。
- Runtime：统一保存原观察、私有 Context 与有效 Turn，负责实际持有、展开、派发与释放；在新持有或派发前检查实际资源接纳。资源不足是运行环境拒绝，不是 App 发布数据在业务语义上非法。
- Host：决定真实模型请求预算与部署资源策略。Runtime 不根据模型 Token 猜测 App 应发布多少业务数据；App 可自行设计分页、行范围等导航，不由框架自动裁剪。

| 现有机制 | 目标处置 | 归属 / 理由 |
| --- | --- | --- |
| 8 MiB 逻辑 Frame 配额 | 彻底删除 | 非核心语义；不再有首帧/后续帧、静态正文展开、Context 补偿等特殊容量公式 |
| 100,000 JSON 节点数 | 删除固定公共配额 | 不把节点数定义为协议合法性；实际解析/对象分配保护由资源所有者承担，不能仅凭 wire 大小断言内存安全 |
| JSON 深度 48 | 删除固定业务深度，降级为实际解析/遍历保护 | Parser / Validator；可复用迭代遍历或保留有证据的技术保护，不固化深度 48 为公共数据约束 |
| IPC 单消息 16 MiB | 保留真实传输保护；stdio 单行实际字节上限由 Transport 可配置 | 16 MiB 可作现有默认基线，最终数值依据实际测量；不强制其他后端使用同一数字，不新增协商协议 |
| 原始 Tool 参数 128 KiB | 删除固定业务配额 | 模型输出预算归 Host；直接调用、stdio 等不受模型输出约束的入口仍须独立保护真实解析与接纳资源 |
| Ref 展开后参数 4 MiB | 删除固定业务配额，保留实际放大保护 | Runtime / Transport；覆盖全部有效输入、原 Context 与完整派发请求，不截断数据 |
| 历史 Snapshot 默认 32 MiB | 保留实际持有保护，作为 Host 可选资源策略 | Runtime / Host；不固化 32 MiB 为 App 协议，实际资源计量及默认值需实测；Host 未配置不代表可忽略平台安全边界 |

删除固定配额不等于无条件设为 Infinity。真实技术限制应有明确保护对象、拒绝时机和证据；能被现有真实边界充分覆盖的重复限制应删除。其他现有限额（如 Schema 编译保护、收据、Host stdio 消息）在迁移时按同一原则核对，不在本议题无证据地全删或新增通用配额系统。

#### 2. Ref 展开放大保护（强制边界一）

小请求可重复引用较大的同一 Ref，导致最终执行载荷放大。例如 500 KiB 的值被引用 200 次，仅值的重复逻辑体积即约 98 MiB。共享对象引用不代表复制、JSON 序列化或后端传输成本也会共享。

Runtime 解析原 Turn 已获准的 Ref 后，必须在大规模深复制、展开、Schema 检查的昂贵遍历或完整序列化之前，按实际后端/执行资源边界进行有界接纳检查。检查完整最终请求（resolved input、原冻结 Context、接收身份及必要协议字段；closeView 也包含原 Context），每个实际传输/展开位置的成本都要覆盖。复用现有有界遍历或传输能力即可；不新建 Ref Expansion Manager 或独立 Context Quota。不得先完整构造巨型字符串/副本再判断是否超限，不得仅检查原始调用体积。

可在受理前确认无法安全派发的请求，返回明确的未受理 rejected，保证 handler 未进入；已受理但确认未进入则按既有 Receipt 合同报告 rejected。若已经派发而结果不明，不能谎称未执行。错误说明应能指引调用方缩小选择或调整实际运行环境。禁止隐式截断、摘要、自动拆调用或换用最新数据。

#### 3. 本地 Commit 与远端 Observe 失败解耦（强制边界二）

本地同步 Commit 成功，只证明 App 已按作者语义安装有效当前 Frame，不保证实际后端可以传输、Runtime 此刻有足够资源或模型能够容纳。因真实传输或接纳边界失败是正常的、明确可报告的观察失败，不是 App 业务数据非法。

- Producer 可在 Pull 回复前按已知实际传输上限检查并报告有界、可关联的失败（例如 TRANSPORT_MESSAGE_TOO_LARGE，名称在实施时确定），不发送必然超限的大包。接收端仍独立拒绝超限或不可安全处理的实际消息。保持原业务写入及本地 Commit 事实。
- 失败的新观察/新采用不替换原健康 Turn、不将旧 Snapshot 冒充当前状态；不因普通容量拒绝隐式撤销原资格。在执行后端仍存活且原资格未被撤回时，原 Turn 按既有合同有效；若实际通道故障导致 App 停止/退出，接收页执行资格仍按真实生命周期失效，不能假装旧调用仍可执行。获准原 Ref 数据的保留按 #01。
- 释放不再需要的历史资源、调整实际传输配置或 App 提交更小的有效投影后，可正常再次观察；如果只是临时资源不足，不强制 App 伪造新业务提交或递增 epoch。无自动重试/回收机制。
- 禁止远端 Commit ACK、每次 publish 等待 Runtime 接收、临时导航事务、自动回滚或降级为截断 Frame。错误归实际失败边界，不伪造业务结果。

#### 4. Node Worker 与 Command 的语义同构而非物理同口径（强制边界三）

继承 #01 的统一逻辑 Frame、Invocation、原观察、私有 Context 与纯 JSON 数据合同。Node Worker 的 postMessage / structured clone 与 Command 的 JSON Lines 可具有不同真实传输/分配边界。

- Command 独立保护实际 UTF-8 单行字节、接收缓冲及解析；配置属于 Transport，不是 App Frame 的公共逻辑字节预算。
- Node Worker 不为模仿 JSON Lines 而强制 JSON.stringify 或重建内部 Snapshot 计算字节数。按实际 structured clone、对象分配、接收端内存与必要的数据有效性保护执行；不能因没有 16 MiB 物理截断而不保护主 Runtime。具体技术措施需以有界分配/压力测试证明，不能用仅限 Worker heap 的配置冒充主进程安全。
- 不同后端允许因实际资源边界拒绝不同大小的合法数据；数据域、身份、原观察/执行资格、失败事实与生命周期必须一致。禁止恢复历史 Sample 表、后端语义双轨或统一虚构逻辑字节口径。

#### 5. Runtime 历史持有与真实资源

Runtime 作为历史观察唯一框架所有者，按实际拥有的当前与历史数据、独立样本/持有记录及在途调用检查新增接纳。即使多个持有共享同一 Snapshot 内容，句柄及调用记录仍有成本。Host 可选资源策略不能改变公共 JSON 的合法性，也不得让 App 计算 Host 剩余容量。

资源不足时拒绝无法安全新增的观察/持有/派发，保留已采用的有效 Turn 及真实在途执行所需资源；释放后允许正常再观察。不静默驱逐有效原资格、不自动关闭 App、不自动裁剪，不新增全局配额平台、动态协商、自动 GC、队列或回退机制。计量只能保护实际资源，不能把估算字节当作精确物理内存上限。Host 样本所有权按 [#04](runtime.md#topic-04) 的统一 Turn 生命周期收敛；释放 Preparing 槽位不等于释放实际在途资源。

### 理想态

App 只维护有效当前数据并同步 Commit → 通知变化 → Runtime 按需 Pull → 实际 Transport 安全传输 → Runtime 独立验证语义和资源接纳，冻结原观察 → Host 按实际模型预算采用 Turn → Runtime 解析原 Ref、装配原 Context、保护实际执行载荷 → 固定 App handler 执行并产生真实 Receipt。App 不需要知道 Runtime 内部 schemaVersion、Tool ID/Ref Map Key、存储布局、历史持有量或跨语言计量公式。

**删除：** 统一逻辑 Frame 配额及内部展开核算、首帧特殊计量、Producer Context 容量补偿、Python logical_frame_issue 对内部结构的模拟、固定原始/展开业务参数配额。#01 删除的 Producer 历史表预算不再需要。
**保留：** 同步原子 Commit、纯 JSON 与 Schema/身份/来源合同、真实传输/解析/执行与持有资源保护、原 Turn 及真实 Receipt。
**不引入：** 公共 JSON 权重算法/规范化字节计量、ACK、容量协商、全局 Quota Manager、自动裁剪、自动回收或双轨。

### 验收条件（尚未执行）

| 场景 | 必须证明 |
| --- | --- |
| 七项旧限制逐项迁移 | 不再存在 8 MiB/100,000/48/128 KiB/4 MiB 作为公共业务合法性配额；真实技术与资源边界仍有效；16/32 MiB 不固化为公共 App 数据上限 |
| 公共 Frame 超过旧 8 MiB | 在真实环境可安全接纳且语义合法时可提交、观察和使用；不因旧逻辑公式拒绝 |
| 跨语言独立 App | 不复刻内部 Snapshot、派生 Key、schemaVersion 或统一逻辑容量计量；Node/Python 合法 JSON 语义一致 |
| 内部存储布局/静态正文/共享 Schema 重构 | 不改变公共 App 数据合法性；实际资源成本归拥有者 |
| Parser/Validator 深层或大量 JSON | 明确拒绝无法安全处理的数据或安全处理；不因递归崩溃，不将固定 48/100,000 变成业务规范 |
| 真实 stdio 超长单行（含无换行） | 在接收缓冲失控前拒绝；发送端已知超限报告关联失败；配置边界有效 |
| Node Worker / 本地 Core | 不为虚构 stdio 字节口径强制 JSON.stringify；实际 clone、解析与主进程分配保护经测试；共享纯 JSON 及执行语义 |
| Ref 重复展开 | 小调用引用大值多次，在大规模复制/序列化和 handler 进入前受控拒绝；正常大小完整传输；Context 和 closeView 一并计入实际载荷 |
| 本地 Commit 成功、Observe 超限 | 保留真实本地/业务事实，明确诊断，不新增 ACK 或回滚；新观察失败不替换原 Turn |
| 观察超限伴随真实通道退出 | 不伪造可执行旧目标，原获准数据和在途结果依 #01 处理 |
| Host 持有耗尽及同 Snapshot 多句柄 | 新接纳受控，旧有效观察和真实在途不被静默驱逐；释放后恢复，不需要 App 新 Commit |
| 直接 Host 调用无模型 Token 上限 | 真实入参/展开资源仍受保护，不依赖模型最大输出代替安全边界 |
| 峰值内存与端到端成本 | 实测 Ref 放大、反复 observe/release、极端 JSON 和高频 Pull；对照现状，不以删代码行数证明性能或内存安全 |

已确认的是方案 E 的职责、七项去留和三项强制边界；实际后端的配置数值、安全算法、错误码命名、迁移测试尚待实施验证。不宣称必然改善性能，不把未经验证的技术手段或 100% 收益承诺写成事实。[#03](core-semantics.md#topic-03) 保留单 App 串行与 Host 批次调度；资源保护随 [实施计划](IMPLEMENTATION.md) 验收。

---

<a id="topic-10"></a>

## #10 · P2 · 非 TypeScript Host 接入与 Node 依赖边界

**状态：已确认；保持现有参考 Runtime 技术路线，跨语言目标合同及升版尚未实施、未完成回归。**
**决定：方案 D（Node.js Runtime + 平台无关 Core + 独立语言无关 App/Host 协议），附一次性干净升版与设计基线 Git 追踪两项约束。**
**基线：`main@5a15b383c`。依赖 [#01/#02](#topic-01)、[#04](runtime.md#topic-04)、[#06/#07/#08](sdk.md)、[#09](presentation.md#topic-09)。**

### 问题、根因与证据

当前 SDK/Core 生产源码没有直接 node:* 导入，Core 为 ES2022 实现，依赖 TypeBox；Runtime 使用 Node Worker、child_process、fs/path/url、crypto、性能时钟等实际执行与平台能力。Core 可移植不等于已验证所有浏览器/Edge/其他 JS 环境。当前 Runtime 的 aotui-app major 3 外部 Command App 与 aotui-stdio major 4 Host 均使用 UTF-8 JSON Lines。现有 AppExecutionBackend 能表达自定义执行后端。Node Worker 提供可信 App 的执行线程与生命周期边界，并非 OS 安全沙箱。

已使用现有构建产物（Node v23.11.0、Python 3.14.0）执行两项实测：Python 标准库 Host → Node stdio Runtime → 编译后 TS Files App，真实打开、编辑、Ref、Receipt 与关闭断言通过；Python 标准库 Host → 同一 Runtime → Python 标准库 Command App，实际原 Ref 传值、文件修改、收据与释放断言通过。这些是现行合同的基线证据，不是新架构验收或全平台测试。

证据：[Core 入口与说明](../../core/README.md)、[Core 编译目标](../../core/tsconfig.json)、[Runtime 包入口](../../runtime/src/index.ts)、[Runtime 执行后端](../../runtime/src/spi/runtime/execution-backend.ts)、[Node Worker](../../runtime/src/adapters/node-worker-transport.ts)、[Command Backend](../../runtime/src/adapters/local-command-backend.ts)、[Host stdio](../../runtime/src/stdio.ts)、[现行 Runtime README](../../runtime/README.md)、[现行 App 协议](../../runtime/examples/app-protocol-v3.md)、[Python App](../../runtime/examples/python-files.py)、[Python Host](../../runtime/examples/python-host.py)、[Python App 集成测试](../../runtime/src/e2e-test/neutral-python.e2e.test.ts)、[stdio 集成测试](../../tests/agent-driver-adapter/b4-public-stdio.integration.test.ts)。

真正长期风险是公共协议泄漏语言内部实现、非 TS Host 重写核心语义、平台专属依赖扩散到通用 Core。#01/#02/#04/#06/#08/#09 已分别消除大量耦合的前提。任何语言可接入 AOTUI，不等于 Runtime 必须原生运行于任何语言。Node 的部署成本仍存在，不能宣称已经移除。

### 备选方案

| 方案 | 设计 | 结论 |
| --- | --- | --- |
| A | 原样保留实现且不约束语言边界 | 不选；可能继续泄漏实现细节 |
| B | 立即用 Rust/Go 重写 Runtime | 不选；无实际需求证据，需重新实现/验证复杂核心语义 |
| C | 提前维护多个语言 Runtime | 不选；长期一致性与发布负担 |
| D | 一个稳定参考 Runtime、平台无关 Core、语言无关协议 | 已确认；复用当前能力与合同向量 |
| E | 预建 HTTP/gRPC、服务化平台或多语言 SDK | 不选；没有已证共同需求 |

### 已确认目标合同

- 保留 TypeScript/Node.js 参考 Runtime，不重写内核、不维护其他语言 Runtime。Core 继续表达通用数据、身份、观察、授权、Ref、Invocation/Receipt 合同，不新增 Node 专属文件系统、Worker、子进程、Buffer 等依赖；Runtime 使用实际成熟平台能力，不为假想可移植性增加 PlatformManager 或新 Backend SPI。
- 保留两条角色独立的协议：Host 懂 Turn、实际选择、模型请求预算、调用与收据；App 只提供一次性固定声明、当前健康 Frame、原执行依据上的实际业务行为、通知与关闭，不感知 Turn 或历史样本。保留 UTF-8 JSON Lines、请求关联、真实版本识别、必要通知与现有能力的明确边界；不把两条协议合并成泛化 RPC，不扩展新的动态协商/回退平台。TypeScript 直接入口与 stdio 共享必要核心语义，不要求将任意 JS Policy/Backend 回调序列化到 Wire。
- **补充一：单次干净升版。** 议题 #01/#02 的 App Wire Breaking Change 固定目标为 `aotui-app` major 4（从 major 3 一次切换）；#04 的 Host Wire Breaking Change 固定目标为 `aotui-stdio` major 5（从 major 4 一次切换）。实施波次 1 和 2 分别完成各自整条协议的生产者、消费者、识别/握手、实际文档、样例、发布资产与测试迁移。只支持目标 major，旧 major 明确拒绝，不保留新旧兼容分支、字段别名、自动探测或回退；内部作者协议及包版本标记按实际破坏性迁移同步调整，不额外冻结无意义版本号。具体字段/序列化布局仍按已确认语义实施，不把候选示意当最终 API。
- 两份 Python 标准库参考实现 python-files.py（App v4）与 python-host.py（Host v5）、外部 App 协议说明和 wire 向量、stdio 向量/夹具/测试必须同步迁移；当前 v3/v4 历史资料以 Git 记录为准，删除或重命名旧的公开交付入口，不同时维护两套现行说明/向量。Node Worker、Command、本地 Core Producer、直接 TS Host 和 Python stdio Host 遵循相同逻辑语义；传输物理容量可不同，不要求复刻 JS 内部计量、Schema 元数据或历史所有权。
- 优先完善现有 Python 示例和可直接实现的协议规范，不提前新增 Python/Go/Rust SDK、代码生成、多语言内核、RPC 服务、守护进程或容器平台。示例简洁是目标，不把 100 行之类代码规模当硬指标；必须保留真实请求关联、错误/取消/在途/资源清理。真实部署障碍出现时优先评审发行安装体验与现有后端能力，必要时再评审实现语言。
- **补充二：设计基线纳入 Git。** 十项设计决策全部确认后，仅放行 docs/sdk-runtime-design-review/，保留其他 docs 的忽略规则，在第一行源码改造前独立提交全部设计记录及实施验收计划。该目录是本次重构目标合同的权威来源；现行代码/README 尚未迁移时不把目标 API 当作现行。后续遇到与目标冲突的真实反例先回到评审并更新决策记录，不通过隐式兼容、未记录的变更或聊天记忆绕过基线。实施依据 [三波次计划](IMPLEMENTATION.md)。

### 理想态

任何 Host 可通过直接 API 或 aotui-stdio v5 管理同一 Turn 生命周期；Runtime 统一原观察、授权、执行及实际资源；任何合规 App 通过本地 TS/Worker 或 aotui-app v4 Command 提供固定声明及当前 Frame、消费原 Context 和已解析业务 input。协议无 JS 内部结构泄漏、无逐样本外部所有权；实现细节留在实际平台。先做稳一个参考 Runtime，再凭真实需求演进发行形态。

### 验收条件（目标合同尚未执行）

| 场景 | 必须满足 |
| --- | --- |
| TS Host → Python App | App v4 使用原 Context/身份/资格及真实收据；无历史 retain/releaseSample |
| Python Host → TS App | Host v5 以单 Turn 所有权构建请求、采用、调用和释放，不编写 JS 业务适配 |
| Python Host → Python App | 同一 Runtime；两端可用语言标准库完成真实交互 |
| 版本与资产 | 仅 App major 4 / Host major 5；旧 major 拒绝；代码、说明、参考实现、向量、打包产物一致，无兼容双轨 |
| #01/#02/#04/#06/#08 | 无历史样本表、内部容量公式、逐样本 Host 所有权或作者库内部元数据进入 Wire；Schema/Ref 合同一致 |
| 异常与资源 | 断流、超时、迟到、真实退出和权限失败按原合同，不伪造收据/释放 |
| 依赖边界 | Core/SDK 不新增 Node 专属运行依赖；实际隔离由后端负责 |
| 现有交付消费者 | 使用新构建及实际安装包验证，不能以旧 dist 或版本字符串代替验证 |
| 权威基线 | 全部十项设计及实施计划受 Git 追踪，其他本地资料保持忽略；实施前独立基线提交 |

本轮确认技术路线和两项收尾约束，不授权立即修改协议实现或源码。当前版本仍为 App v3 / Host v4；v4 / v5 是已确认目标。九项前置设计及本项均在 Index 登记，下一阶段以 IMPLEMENTATION.md 的依赖、阶段门禁及验收矩阵执行。
