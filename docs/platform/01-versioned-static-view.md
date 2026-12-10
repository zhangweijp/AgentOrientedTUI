# P01 — Versioned Static View（R2）

- **状态：** **R2 已冻结（Project Owner 于 2026-12-09 确认）**；Carbon APPROVE、Astra APPROVE WITH CONDITIONS；C01–C08 全部 RESOLVED，0 P0/P1 阻塞。双 Reviewer 复审交接见 [P01-R2-Review-Summary](../noise/P01-R2-Review-Summary.md)。
- **路径：** docs/platform/01-versioned-static-view.md
- **源码基线：** HEAD main @ 342953d6cc2bc2af409852355e27395e985501e4。
- **上游冻结：** H01 R2、H02 R2、H03 R3、H04 R2、H05 R2；阶段二联合审核交接见 docs/noise/H02-H03-H04-Joint-Review-Summary.md。
- **核验方式：** 静态阅读 SDK、Core、Runtime、Adapter、Driver、Memory App 与冻结文档；R2 定向核实 AppProducer 锁存/采样合并、Snapshot canonical/retained/accept、Driver fit/Adopt/send 及 H03 安全压缩边界。工作区既有 34 个已跟踪文件变更（+247/-119）；本轮未修改源码、未运行测试。本文是待评审设计，不代表协议已实现。

---

## 1. 目标、范围与非目标

P01 定义 AOTUI App 如何向当前 Agent 提供**有稳定来源、逻辑 key、单调版本和失效语义的长期只读文本**，使 App Instruction、Resident Memory 等低频变化内容能够进入 H03 的 Static ContextRegion，并在普通更新、App 重启、Compaction、冷恢复、最小化及撤权后保持可验证的一致性。

同时记录 Owner 已提出的相邻 Projection 调整：一条动态 Projection 消息内部区分 unchanged 与 updated View。该分区是 Adapter 的变化表达，不是 Versioned Static 的身份/版本协议；两者可在 Adapter 同一轮改造，但必须保持独立语义。

**本篇负责：**

1. Static 来源身份、逻辑 key、版本、完整快照、追加、失效与冲突处理。
2. SDK 发布、Core 数据契约、Runtime 接收/保存/只读预览、Adapter 呈现与重建的最小跨包契约。
3. 与 legacy staticText 兼容、当前授权、安装 incarnation、App 生命周期、Compaction 和 H03 上下文语义对齐。
4. Projection unchanged/updated 分区的定义与验收边界。

**非目标：**

- 不创建新的 Static Memory 业务类型；Resident 仍是 Memory App 已有的业务概念。
- 不把 Memory、Knowledge 或其他业务数据库复制进 Host；App 仍是业务数据和版本的权威来源。
- 不将 Static 文本变成 System Instruction、Tool、Ref、权限授予或可执行代码。
- 不重写 Context Engine、Session 历史、Scheduler、Runtime WorkerCapacity 或 H04 Execution Journal。
- 不承诺 Provider KV Cache 命中、Prompt Cache 命中、token 节省或特定延迟收益。
- 不为了重建 Static 自动打开所有已关闭 App；不在本篇规定 Memory 的业务 Schema、Resident 选择规则或 ACL。
- 不把普通内容更新、unpin 或业务 forget 自动等同于 H05 的敏感上下文净化。

## 2. 已确认的上游约束

### 2.1 Architecture Baseline §6.1–6.3

- Static / Stable Prefix 用于重要、长期稳定、低频变化的信息，典型用例是 App Instruction 和 Resident Memory。
- 同一逻辑 View 的内容变化时版本递增并追加新版本，不原地改写已发布的稳定前缀；模型应以同一逻辑 View 的最新版本为准。
- Compaction 或上下文重建只呈现当前有效的最新版本。
- Resident Memory 沿用 Memory App 的 pin/unpin/update/forget 业务语义，不增加另一种 Memory 类型。
- Static 以只读文本为主，操作授权始终来自当前 Turn；历史 Static 不携带或恢复 Ref / Tool grant。
- Resident 集合整体版本化还是逐条版本化，基线未替 P01/A04 决定；平台协议应支持稳定逻辑 key，不把某一种 Memory 粒度写死。

### 2.2 H03 R3

- Static 内容进入 role=user、region=static；不与动态 Projection 或 Session 历史混为一类。
- 普通版本更新采用追加语义；Compaction / 重建只呈现当前仍获授权的最新有效版本，不将旧版本重新复制为当前知识。
- Adapter 私有 staticMessages / stableOrder 不是持久权威；不能仅凭旧 appId、相同正文或旧缓存恢复来源授权。
- resetStaticPresentation 后，仍授权且 running 的最小化 App 也必须能够重新取得最新有效 Static；动态窗口仍保持折叠，不恢复业务 Tool/Ref。
- 关闭但仍授权的 App，其 Adapter 缓存可能丢失。V1 不为重建而打开全部未运行 App；必要 Resident 由合法 Workspace 或目标准备流程负责。
- Static 供给不足、来源不明、版本冲突或授权失效时，不能静默采用旧内容。
- H03 R3 §6.3 的 Attention coverage 判据不因 P01 改变：有效 Static 可以成为目标业务供给的一部分，但必须确实来自当前授权目标、完整可验证且进入最终实际输入；通用 Instruction、旧缓存、其他 App 同文内容不能替代目标业务供给。

### 2.3 H01 / H04 / H05

- Host 以稳定 Agent 身份和当前 App Installation / incarnation 作为授权边界；同一安装的冷休眠和 Host 重启不改变 incarnation，卸载重装产生新 incarnation。
- AppDefinition 来源不可就地切换；新来源通过卸载/安装建立新身份。App 私有 Memory 仍按稳定 Agent 身份隔离，不随 Session 或临时 Runtime instanceId 重置。
- 撤权先建立准入 gate，再失效 Adapter / Turn 路由并收敛旧实例。旧 incarnation 的迟到 Static 发布不能复活新安装或已撤销的内容。
- 敏感上下文净化须切换干净后继 Session，并检查 Memory Resident、Knowledge、PTC 等其他输入源；不能只删除 Static cache 就宣称机密已净化。
- H04 保存执行事实和必要恢复引用，不保存完整 Prompt 或替代 App 业务数据库。P01 不要求 Host 持久复制 Static 正文。

## 3. 当前源码能力与缺口

| 层 | 当前事实 | P01 缺口 |
| --- | --- | --- |
| SDK | defineViewTypes 的 staticText 是初始化时固定声明；静态 View frame 不接收动态内容参数。AppAuthorContext.publish 目前发布完整动态 ViewFrame 数组。 | 没有运行中更新、稳定 logical key + version、失效和完整 Static 快照发布接口。 |
| Core | MinimalViewType 的 Static 分支只有 name/id/staticText；快照校验要求静态 View 正文等于 sealed declaration，且无 Tool/Ref。 | 没有独立 Versioned Static sidecar、版本冲突和当前有效集合语义。 |
| Runtime | Receiver 根据 sealed staticText 合成静态 ViewSnapshot；AppExecutionProjection/StoredSnapshot 目前承载 views、refs、tools。RunningApp.preview() 真实 observe 后返回完整只读 View 正文与身份，仅剥离 toolIds/canClose。 | 增加同一完整快照的 vstatic sidecar、可信采样关联与可选取消；legacy Static 正文无需新 wire 协议。 |
| Adapter | staticMessages 按正文 content 去重；成功 Adopt 后保存当前呈现缓存；resetStaticPresentation 清空缓存；setAppEnabled(false) 清理安装关联 Static。appCollapsed 时当前 getContext 会跳过该 App 的 observe。 | 内容相同不能作为来源身份；需要按 installation/incarnation/key/version 去重；重建时要能从仍运行的最小化 App 重新取 Static。 |
| Memory App | ResidentMemories 当前是普通动态 View；pin/unpin/update/forget 更新业务库和内存状态。 | 需将获准的 Resident 集合发布为版本化 Static；版本来源及集合/逐条粒度由 A04 决定。 |

源码定位（HEAD 342953d6）：

- SDK：sdk/src/tools/view-type-tool.ts（StaticViewTypeDeclaration 与 staticText 校验）；sdk/src/app-factory/createApp.ts（静态 View frame 及 publish）；sdk/src/app-factory/connect-app.ts（APP_PROTOCOL v9 capabilities 协商与 AppProducer 生命周期）。
- Core：core/src/snapshot/types.ts（MinimalViewType / ViewSnapshot / PreparedAppSnapshotDraft）；core/src/snapshot/validate-snapshot.ts（Static sealed declaration 校验）；core/src/projection/coordinator.ts（完整 Frame commit）。
- Runtime：runtime/src/transport/snapshot/receiver.ts（由 staticText 生成 Static View）；runtime/src/spi/runtime/execution-backend.ts（AppExecutionProjection）；runtime/src/spi/runtime/kernel.interface.ts（RunningApp.preview）；core/src/invocation/snapshot-sampling.ts（preview 完整只读正文及身份，剥离 toolIds/canClose）；core/src/snapshot/store.ts、validate-snapshot.ts、app-wire-profile.ts（完整快照接受、canonical equality、容量）。
- Adapter：agent-driver-adapter/src/semantic-aotui-driven-source.ts（staticMessages、presentation cache、appCollapsed 跳过 observe、resetStaticPresentation、setAppEnabled 清理、普通 update 过滤）。
- Driver：agent-driver/src/core/agent-driver.ts（prepareConverged 中 fit 后预算达标即返回、beforeRequest Adopt、stableOrder）、llm-client.ts（admit 后仍可取消、真实 send）；context-regions.ts（static + 已结算历史稳定单元）。
- Memory：demo-apps/memory-app/src/service/memory-service.ts、storage/repository.ts、storage/schema.ts（Resident membership 与 pin/unpin/update/forget）。

## 4. Versioned Static 的身份与版本语义

### 4.1 来源身份

Host 为每条 Static 记录绑定可信来源：

**(agentId, appDefinitionId, installationId, incarnationId, namespace, logicalViewKey)**

- 前四项来自当前可信 Registry/安装绑定，不由 App payload 或模型自报。基础包只需 App 当前执行身份及平台中立 logical key；不引入 Host Agent/授权/数据库依赖。
- namespace 区分 legacy sealed staticText 与 versioned static（vstatic）；同一 App 可并存。logicalViewKey 由 App 在自身业务域内定义，V1 候选词法为 ASCII 字母/数字/下划线/连字符/点，1–128 UTF-8 bytes，单集合唯一；按元组/无歧义规范化结构编码，不用字符串拼接碰撞、正文 hash、临时 appId/viewInstanceId 作持久身份。
- 相同正文的其他安装/Agent/key 不合并。冷休眠、同安装重开/Host 重启保持 incarnation，卸载重装新 incarnation；旧授权/迟到旧 Runtime instance 不复活。
- registrationId、appId、instanceId、采样来源/版本及当前 grant/control_revision 是当次可信采样/准入证据，不是长期 logical key。Host 通过实际当前绑定提供这些事实。

### 4.2 一个持久集合 revision，条目版本由其派生（R2）

保留每 App 的完整 Static 快照 sidecar，不建增量事件日志或永久已删 key 墓碑表。候选数据形状：

| 字段 | 语义 |
| --- | --- |
| snapshotRevision (R) | 同一安装 incarnation 内 App 持久单调递增的正安全整数；Static 集合的增加、删除、重新加入、内容改变在其业务事务内推进 R。 |
| entries | 完整当前 active 集合，允许空；按 logical key 唯一且确定性排序；不存在于此集合的 key 当前无效。 |
| logicalViewKey | 稳定 key，见 §4.1。 |
| version (v) | 该条目最近一次进入集合或其呈现内容改变时的集合 revision，满足 1 <= v <= R。未变化且持续在场的条目保留原 v。 |
| content | 规范确定的有界 UTF-8 只读文本，无 Tool/Ref/可执行声明/授权元数据。 |

**App 生成规则：** 初次有效集合（包括空集合）持久分配 R >= 1；一次事务改变集合时递增 R，新增、重新加入、修改的条目取本次 R 作为 v，未变且持续在场条目保留原 v；删除直接从集合移除，R 推进，不分配独立“删除 key version”。若无语义变化可复用原完整快照；一次未观察的增删改可能导致后来内容相同但版本更新，不能按正文相同退回旧版本。持久保存当前 active 条目的版本与集合 R；不要求保存所有已删 key 或正文，不使用记录 revision、内存计数、墙钟或 Runtime sourceEpoch 代替。删除后重加取新 R，天然大于删除事务 R。版本达到安全整数上限时明确拒绝/受权迁移，不回绕。

**完整快照校验：** 对同一可信来源的最近已接受完整集合 (R0, M0)，使用同一平台中立纯转换/校验规则，比较新 (R1, M1)：

| 条件 | 处理 |
| --- | --- |
| 来自非当前旧实例、已确认较旧的传输 sourceEpoch | 丢弃 stale；不更新当前集合、健康或呈现基线，遵循现有 Runtime 传输归属及陈旧包规则。 |
| 当前最新合法采样 R1 < R0 | 协议冲突，当前 Static 供给不可证明，不用旧缓存冒充 current。 |
| R1 = R0 | 仅规范化完整集合（含每 key/v/content）完全相等才是幂等；否则冲突。 |
| R1 > R0，key 在 M0、M1 中均存在，v 不变 | 正文必须相同；否则冲突。 |
| R1 > R0，key 在 M0、M1 中均存在，v 改变 | 必须 R0 < v <= R1；回退或在已观察的 R0 以前“更改”均冲突。即使正文相同，也可是真实中间更新/重入。 |
| R1 > R0，key 不在 M0、但在 M1 | 必须 R0 < v <= R1；完整 M0 已证明 R0 时不在场，不能用旧 v 重新加入。对从未见过的 key 同样成立。 |
| key 在 M0、但不在 M1 | 当前失效；用 R1 作为“已观察到其不存在”的失效证据，不假称知道中间未观察的实际删除时刻。无需独立 key tombstone/version。 |

例如已知 R=7 时 K(v7) 存在，R=8 为空；重开后 R=9、K(v9) 合法，K(v7/v8) 均冲突。若 Runtime 直接从 R=7 跳采到 R=10，K(v9) 也合法；若中间删除未观察到，只需要呈现最新当前 K(v9)，不伪造曾采到的失效事件。已观察到 R=10 的空集合后才看见 K(v9) 则不合法。**仅最近完整集合和 R0 已足以验证上述转换，无需累积每个已删 key 的永久高水位。** 同 revision 内容相同但 JSON 属性/集合输入排列不同，采用同一 canonical equality；不把乱序字段误报冲突。R 跳跃不要求逐次补传。

Producer 在本地成功 commit 前按最近成功完整集合校验；Runtime/Core Store 在真实接受新帧前重复验证（包括独立非 SDK producer），同实例的 snapshot sourceEpoch 与 static R 分开。Adapter 在 Host 已绑定来源内再次按最近实际验证的完整集合对账，覆盖同 incarnation 的新 Runtime 实例、reset/Compaction 后重采样。保留这份必要校验证据（R、active keys/v/digest、当前供给需要的正文）至该来源代际不再需比较或整个执行包销毁；呈现 reset 不清除它。失败候选不推进校验基线。正文在安全重建后可仅保留可信 canonical digest/每 key 的 v 与正文 digest 等价证据（固定规范化/哈希、完整集合 R/身份绑定，不能只比字符串）。正常同代际关闭重开应对比旧证据；新 incarnation 独立。已有已验证 vstatic 来源在同 incarnation 重开却不再提供 sidecar/能力时，不解释为合法空集合或未启用的旧 App：供给不可证明，须当前完整合法版本或明确受权迁移/净化，不静默降级以复用旧呈现。若已丢全部本地证据（冷启动/Host 重启），只接受可信 App 从自身可靠业务库恢复的完整当前版本；V1 **不提供独立抵抗人为回滚 App 业务库或可信 App 恶意复用版本的保证**，首次低版本/同版异文未必可检测。不得将这一部署假设表述为已证明跨所有重启的 Host 高水位；需要该额外保证时另审最小持久 revision/digest，不复制业务正文。

当前实例协议冲突/采样失败时保留旧证据用于校验和对账，但标记当前供给不可证明，阻止旧内容/旧授权进入有效当前请求；恢复须来自当前身份合法且满足最近可信版本约束的健康完整帧。不能借普通 reset、内容相同或重开把已知高水位清零。新 incarnation 仅按 H01/H05 可信安装变更建立，不为修复版本错误自动换代。

### 4.3 更新、失效与历史语义

- App 先可靠提交业务数据、membership 与 Static 版本，再提交完整帧。当前有效供给由实际受权采样证明；Adapter 只管理其呈现。
- 日常更新在当前呈现代的静态前缀追加新版本块；旧版本是曾呈现文本，不是当前业务事实。已观察到 key 从完整集合删除时，为曾呈现且仍留在当前前缀中的 key 追加确定性不含旧正文的 invalidation（绑定来源/key/observed revision），后续正常轮次持续重放它。新有效版本可以再次 supersede；不原地改写旧版本/失效块。
- 同 Session 内关闭再重开，以最新完整集合与关闭前最近有效集合做差集，补上缺失 key 的失效标记及更新块。若前缀已安全重建而不含旧 key，则不需要再发送历史墓碑。
- Compaction/当前合法静态前缀重建/冷恢复只输出最新已验证 active 版本；不复制旧 Static 到 Session 摘要，不要求持久 Adapter 私有缓存。
- 关闭但仍授权时可暂留当前呈现代最后已验证文本，明确其为 last-known、非当前运行样本（当前 Projection/可信来源状态说明，不改旧 prefix 字节）；不参与 Attention 业务覆盖。外部业务变化不可凭缓存推知。重建不为保留缓存而自动开启所有已关闭 App；必要内容走 H02 Workspace/目标准备。
- 普通 unpin/forget/invalidation 不等于删除历史或敏感净化。若要求旧内容不再进入未来请求，按 H05/H03/H04 核验全部污染源并切干净后继。授权 disable/revoke/uninstall 立即整来源失效，删除其**所有**仍拟发送的版本/失效块及动态供给，不能只追加“忽略旧内容”。权限优先于前缀稳定性。

## 5. SDK / Core / Runtime 发布契约

### 5.1 最小 API 与自包含帧

保留现有 AppProducer、完整 Frame commit、SnapshotStore 和 observe/preview；R2 固定使用完整 App Projection 内的独立只读 Static sidecar，不扩展现有 sealed staticText ViewType，不建立第二种 Turn/Region/独立 Static 通道。

**缺省继承只存在于作者输入层。** 现有数组 publish(builder) 保持动态完整 View 数组语义；扩展输入可携带本次完整 static snapshot（具体 overload 留 D02）。同一 App 实例一旦启用/发布 Versioned Static，AppProducer 必须在最近成功的不可变完整 PreparedAppSnapshotDraft 内锁存完整集合；之后作者省略 sidecar，Producer 在构造候选时继承最近成功提交的完整 Static，而非由 Receiver 用自己最后收到的 Static 补齐。显式 {snapshotRevision:R, entries:[]} 是有效清空；不能用省略、undefined、null 或只给部分 key 清空或修改集合。

- 第一次启用必须显式发布完整集合（包括空）；声明 required capability 的 App 应在首个健康帧包含它。旧/尚未启用的实例允许没有 sidecar。一旦启用，后续**每一份实际 full draft、wire frame、StoredSnapshot**均携带完整当前 sidecar（含空集合）；已启用后缺失是非法帧，不是继承指令。现有 conditional observe 的 unchanged(sourceEpoch) 回复不是 full frame，可在原实例、Receiver 已知健康完整 epoch 严格匹配时复用整份已接受快照；未知/失配按原协议拒绝或重采样，不能从旧字段拼新帧。
- AppProducer.prepare/commit 在既有同步候选/accept 边界同时捕获动态 View、Ref、Tool、Static，校验结构、单调转换、现有 wire/分配限制及新增 Static 限制；只有全部成功才替换最近成功 prepared。失败候选不污染锁存、版本基线或动态映射；沿现有 fault/health 语义报告失败，不能把保留的旧 prepared 当当前健康帧。后续修复必须从真实已持久 App 状态重新提供必要 sidecar；尤其业务事务已改变 Static 但对应 publish 失败，不能仅省略字段就宣称恢复当前真实业务供给。
- SDK copy/validate 纯数据，Core 平台中立校验；均保持零 Node 内置依赖。Runtime 的 wire sidecar 位于 frame 内，与 sourceEpoch/views/refs 同级；不放顶层 ExecutionReply envelope（现有 envelope 有独立 544 KiB 约束）。appWireFrame/strict packet capture/Receiver/Core seal/StoredSnapshot 构建均覆盖字段。Static 内容、R/v、有效空集合及启用状态纳入 snapshot canonical equality（当前 prepareSnapshotContent 只序列化 views/refs/tools）、retained bytes/holds 预算与原子 acceptWatermarks；只有 Static 更新也必须能产生实质新 snapshot，不能判 unchanged。真实接收失败不出现半新半旧健康状态。
- R2 选择小容量：候选硬限制每安装完整 Versioned Static sidecar canonical UTF-8 JSON <=32 KiB（含 key/version/结构，远小于现有 10 MiB frame 上限）、最多 128 active keys；XML 转义和封装后的实际模型字节另测，Legacy 仍遵守原 wire/声明上限，不偷换为无限。Producer 与 Receiver 独立校验，超限整候选拒绝，不自动裁掉 Static 条目或接受部分集合；数值待 Reviewer/D01 实测，具体配置不得突破受支持 wire/profile 限制。Adapter 历史呈现的有界保留见 §6.3，不是消费额度管理。
- 优先正式扩展 APP_PROTOCOL v9 hello capabilities/requires（候选 versioned-static-view）。当前仅 attention 且 exact 校验严格，不能直接给旧 packet 加字段。新 SDK/Runtime 双方明确协商，未协商不得发送新字段；若 App 必需该能力则在启动/首次发布明确失败，或由 App 明确提供已验证的旧行为降级（不能假称已版本化）。普通旧 App/旧 consumer 的默认行为保留；D02 负责具体签名、capability、是否升 major、兼容组合。

### 5.2 实际发布、拉取和恢复

1. App 从可靠业务库读取当前完整 Static 及持久 R/v，initialize/open 完成首个健康帧；Static-only 当前帧与健康但无业务观察的空帧须按 H03 分别判断。
2. pin/unpin/update/forget 等先在业务事务中可靠保存数据与版本，随后当前完整动态帧 + Static sidecar 一次 Producer commit。publish 成功只说明本地已提交，**不是 Runtime 已观察/接受，更不是模型已看到**。App 已提交业务而 publish 失败要如实保留执行结果/发布故障，修复从业务权威重发，不伪造业务回滚或已完成认知交接。
3. 当前代码 AppProducer.nextPublication 只返回最后的 prepared，scheduleNotice 与 SDK monitor 的 16ms timer 合并通知；Runtime 通过 open 首帧/合法 observe/preview 请求拉取。若 D1/S1 已被观察，D2/S2 本地成功、D3 作者省略 sidecar，实际观察只收到 D3，则 full D3 必须包含 S2；S2 为空亦同。若其间某次候选失败，不能污染 S2 锁存（若业务又提交变化则按第2步修复）。无需每次 publish ACK、增量日志或 push 正文。
4. **普通 view_updated/projection_recovered 等仍不是可靠 Attention 或新认知需求。** Static 发布不直接调用 Adapter.onUpdate/this.update()/invalidateContexts()，不为无合法需求的 HotIdle/Dormant 启动 LLM，不因每次普通变化释放在途 Turn。当前已受理 Pending 可依 H02 有界条件变化重查；实际供给采样在合法 Run/受控 preview 中完成。当前 gate/授权失效、Projection fault 与真实 snapshot 可用性仍走既有安全失效/恢复机制，不扩大普通信号语义。即使持有 permit 也必须有合法工作需求。见 H02 §4.2–4.3、Adapter 现有 attention_requested 过滤。
5. 同 incarnation 重开重新提供完整当前快照，校验相同来源已有证据；旧实例迟到数据拒绝。Host/执行包冷重建不反序列化 Adapter 私有缓存，由 App 当前可信业务状态恢复版本并建立新证据，边界见 §4.2。
6. Compaction/前缀重建后从仍授权运行实例重采样，包含最小化 App；仅按合法 Workspace/目标准备打开必要 App，不在 getContext/fit 中打开全部。每个等待后复核实际原实例、registration、当前安装/授权/epoch；实际输入与接受证据见 §6、§7。

### 5.3 Legacy 兼容

现有 staticText 仍是初始化 sealed 文本，原始声明、frame()、空正文、无 Tool/Ref/close 与 legacy consumer 默认行为不变；不修改其为动态 API。同一 App 可同时拥有 legacy 与 versioned sidecar，两个 namespace 不碰撞。在可靠 managed P01 模式中，两类内容均以可信来源归属而非全局 content 去重，均受当前授权、最小化重建和失效规则约束。Legacy 没有 App 持久版本协议；按当前健康完整样本的固定 declaration/id 与实际正文验证，不能借相同正文/旧 opening 推断新安装权限。重开或当前完整采样发现 legacy 已不存在/内容不符时，不继续把旧版本当 current；必要时在安全切点重建该来源的合法 Static 前缀（不假造 vstatic 版本）。旧 App 不需要额外协议支持即能通过原 preview 重建 legacy。

## 6. Adapter 呈现、授权与预算重建

### 6.1 两种内存职责，不是两套事实权威

在现有 staticMessages/presentations 渲染逻辑中区分两个有界结构（名称为候选）：

| 结构 | 职责 |
| --- | --- |
| activeStaticBySource | 最近实际验证的完整源集合：R、active key→v/digest/content、原采样/实例与当前/last-known/unavailable 状态；是 §4.2 的对账/校验证据，不是另一份 App 业务权威。 |
| emittedStaticLog | 当前执行包/Session 的当前静态呈现代已确认供给的版本块/失效块及其稳定呈现身份和顺序。自最近一次安全前缀重建起，普通正常请求重放全部仍合法的块；追加版本/失效，不把当前有效表的覆盖更新误用于删除旧前缀。 |

- 实际健康、原绑定有效的采样可更新校验证据；不等于认知呈现。候选 capture/render/fit 从可信当前集合与已确认 log 纯构造拟追加版本/失效块，不在每次试算中修改 log。复用 H03/H04 的真实正常请求关联/最终输入及 D 可靠接受确认本次实际呈现的追加块（不靠最新实时状态补齐原请求）；未接受的候选不成为已确认呈现。Adapter 的采用/交互 grant、现有布局/成本 timestamp cache 与 log 确认分开。既有 Driver stableOrder 应与被确认的实际呈现序列一致；失败请求的 tentative order 不成为下一次已确认前缀。该确认/缓存丢失不改变可靠响应提交或交接；恢复从最新合法完整供给重建，不持久化私有呈现表。
- 当前有效表对同一来源重开做完整差集。实际候选的新增/更新/删除必须以**当前已验证完整集合与 confirmed log 所表达的最近有效集合**对账，而不只与上一次采样的 active 表对比：即使 A→空已观察且 active 表已更新、但拟追加失效块的请求尚未 D 接受，下一次相同空集合仍必须提供该失效标记。若 key 已重新加入且新版本足以覆盖 log 的旧版本，只需实际最新版本，不补造未呈现过的中间失效。只有 confirmed log 中仍有旧有效 key 且当前集合缺失时追加对应 observed-revision 标记。失效确认后重复采样幂等，当前呈现代后续请求保留该失效块；若其旧正文未在 log 出现，无需单独追加历史标记。reset 时清 log 并重建，只发当前有效版本，不清 §4.2 的 R/active 元数据；关闭来源重建时不重放其正文，可仅保留必要的版本比较元数据至执行包销毁。不得因关闭/重开或窗口折叠复用旧内容当当前版本证明。
- 对版本块用稳定来源/namespace/key/version + 内容 digest 检查，失效用来源/key/观察 R；digest 是校验，不是身份，不以同 version 不同 digest 生成两个有效版本。新块时间戳/稳定次序沿用 H03 Driver static+settled history 稳定排序；同代正常追加不改已确认块字节或顺序。授权失效/不可证明来源的全部旧块从后续实际供给排除，即使打破前缀；保留合法历史的边界由 H05/H03 决定。
- 输出 role=user、region=static；可信 wrapper 明确来源/key/version/active 更新或 invalidatedAtObservedRevision，旧版已由新版本/失效覆盖；应用 content 用现有 escapeXmlText，所有属性用 escapeXmlAttribute（包括 Host 来源名），统一确定性编码，防止正文伪造 </view>、host_notes 等边界。文本不是 system 指令/授权；Static 不生成 Tool/Ref、close/expand 路由。UI/模型可见标签与可信 out-of-band evidence 分开。
- Static 正常更新不自动触发 LLM。管理-only 候选不确认其未实际供给的 log，也不复活旧缓存；实际请求借用任何静态贡献仍须 H03 全输入源 gate。

### 6.2 最小化 App 两类 Static 的重采样

当前 RunningApp.preview() 已先真实 request('observe')，再由 Core previewCommittedApp 返回原 ViewSnapshot 的完整正文/body、static、type/id/name/viewInstanceId（仅剥离 toolIds 与 canClose）；不是仅摘要或只读 Adapter 缓存。Versioned Static 新增的是同一已接受 snapshot 的 sidecar 和必要采样关联证据，不另建 legacy 协议。

- 正常展开 App 复用当前 Turn.observe/Present/Adopt；同一 App snapshot 的 staticText 和 vstatic 均进入只读供给。动态窗口可按预算处理，但有效供给和交接仍按 H03。
- appCollapsed 且仍授权运行：在合法捕获（包括 reset 后的重建）用原 RunningApp.preview 或等效只读受控采样；从完整只读结果仅提取合法 legacy static View 正文及 vstatic sidecar，不展开、不添加该 App 动态正文、不生成该 App 业务 Tool/Ref/close grant。不得读取/输出其动态正文作为 Static 伪装。缓存不替代当前重采样；允许同一采样中合并读取。
- 公共 preview 补可选 CancellationSignal/WaitOptions（默认保持兼容），传入 WorkerHost.request('observe', signal)，复用现有 observe 放弃/超时/实际 pending 处理。取消只证明不再等待，不证明原传输结束或立即释放 maxOutstandingObserves 槽；有界采样，累计未完成/cleanup 依 H02 收敛，不能为重建制造额外无界 observe 或在旧采样未静默时放行下一 Run。
- 可信只读结果绑定当前安装/incarnation/registrationId/原 appId/instanceId、实际受理 snapshot identity/revision/sourceEpoch（可通过最小通用关联提供），进入 H03 capture/adopt 和每次真实 guard(send) 的全输入源证据，即使该 App 未进 TurnSelection。跨 await/采用/实际发送/重试复核当前授权、控制、generation 及可知的当前样本有效性；旧实例/撤权、已确认更高当前版本、已知投影故障不得让旧值进入新请求。普通变化信号可令原采样需重查，但不直接触发 LLM 或无条件中断在途 Turn；有界重采样/阻塞按 H02。证明是对应真实健康采样及实际输入，非声称可线性化观察任意尚未到达 Host 的远端业务写入。接受响应仍校验 H03/H04 原请求/当前授权，不把后到的新采样替代原证据。
- **Attention coverage：** appCollapsed preview/关闭 last-known cache 都不能计为该目标业务交接供给。若目标确需业务交接，依 H02 获许可后做合法有界展开/正常 observe，按 H03 完整当前业务帧及最终 wire 验证；合法 Static-only 业务观察可满足完整供给（不强求 Tool），仅通用 Instruction 或空诊断不满足。不得把最小化静态保留与完整业务交接混同。
- preview 失败/版本冲突/未授权时明确不可证明，不回退旧 Static 冒充 current；缺失必要供给按 H03/H02 原阻塞/遗漏规则处理，不能仅因其它 App 有效就丢必要 Static 或宣称全量覆盖。健康且独立的合法目标可按已有契约继续。

### 6.3 预算收敛：不能让 managementOnly 掩盖 Static 累积

当前 Driver prepareConverged 在 Step 3 fitContexts 后，若 measurement <= inputLimit 便返回，Step 4 onCompactHistory 不执行；Adapter managementOnly 会省略 staticMessages 与 instruction。于是多版 Static 前缀过大，即使没有动态窗口，managementOnly 可能假 fit，后续再次恢复正常仍超限。这不是正常业务成功或可重复的修复策略。

R2 候选最小修复：复用 H03 已要求的 managed budget/cleanup/compaction 边界，在 fit 的返回中保留**真实 normal 候选不足**及“可通过丢弃已失效旧 Static 呈现代/压缩旧历史改善”的可信原因/测量（通用 opaque recovery hint，Driver 不解析安装/业务）。不能把 managementOnly 的小 measurement 当正常供给已收敛。最小实现可用现有 fit/managed 收敛结果的 generic recovery disposition（例如 presentation_rebuild / history_compaction / no_progress），先走同一 release 后安全重建点；不要更改既有 onCompactHistory boolean 的含义。旧 consumer 保持原流程。正常候选测量、窗口 hints、managementOnly 各自真实字节一致；不跳过 JC02 对未消费 ToolResult 的保护。

顺序（仅当前合法 Run，同一 permit）：

1. 按阶段二 JC02 优先保留未消费必要结果，先合法省略旧已结算历史 payload，再做现有窗口 fit。若不含可折叠动态正文的正常候选仍超限，检查当前合法旧 Static 版本/失效块是否可去除、旧历史是否可合法压缩；在可能有实际恢复进展时**先尝试有界正常重建，再选择 managementOnly**。不因低字节 managementOnly 提前返回而绕过 H03 安全 hook。
2. 先完整释放旧 Context/Turn 与所有 preview/feedback/清理证据，失败则按 H02 阻塞，不 recapture，不重入另一个 Driver/permit。若只是 Static 历史呈现累积、无需改变 Session 历史，选一次安全的**呈现前缀重建**：复用 resetStaticPresentation 和 Driver stableOrder 安全重建点（同 Session、历史指针不变，不声称 onCompactHistory=true，不写虚假 J/checkpoint、不请求摘要模型）。这属于 H03 §3.1 当前合法 Static 重建，而不是 H03 §8 的历史压缩成功。若需历史压缩，按 H03 §8 两个入口统一先释放，再受控 J 可靠提交后重建 Static；同 Run 至多一个有效 J/一个独立摘要逻辑请求，保留必要历史结果及恢复引用。两条路径在同一 managed 收敛循环协调，不能叠加两套反复重试引擎。
3. reset 使原呈现候选 generation/staticRevision 失效，清 log 而保留源校验证据；重新采样最新合法 running/最小化 Static，关闭 App 不自动全开。新候选用实际 wire 重新测量，成功才按正常请求/C 发送。不得仅凭 log 变小、旧缓存或丢弃必要 Static 声称有合法进展。若需要额外历史压缩仍受本 Run H03 总上限；同一 Run Static-only 重建至多一次（可与有效 J 的重建合并），跨 pre-send/overflow 共享机会及 H02 原持久恢复责任，失败签名/普通 Final 不刷新。
4. 最新有效 Static + 必要历史/实际业务供给仍超限、资源/权限不满足或无进展时，依 H03/H02 合法降级 managementOnly（只有确有可执行窗口/恢复工作才可送，零业务 coverage），否则 context_blocked/明确诊断。不得静默省略仍必要最新 Static 或让管理-only Final 清续跑/Attention，不连续重复相同无进展恢复。

Adapter log 包括旧版本/失效块，需有界（候选每执行包版本化 log 高水位 256 KiB 渲染字节，按实际 profile 预算可更小；总分配/源数/单候选受现有资源与输入限制，Legacy 也参与实际预算）。达到/将超过高水位先进入同一安全前缀重建；绝不直接删最旧块或只保留半个失效对而发送。若仅当前合法最新集合本身超过可用内存/模型预算，按上述阻塞而非无限增大；候选数值待验收。呈现 log 不是持久业务日志，校验证据只保存最近完整集合，不因保留已失效 key 的永久墓碑而增长。每次真实采样/新版本/候选与缓存失效保持原 H02/H03 许可、控制及有界恢复。

标准撤权按 H05 gate 清除该来源所有当前和历史静态呈现、动态路由；失权候选不得发送。敏感净化在旧 Driver/资源安全收敛、J 干净后继及全部污染供给核查后才能解除栅栏，P01 不单独声称 purge。安全前缀重建失败保留已提交历史指针/原责任及限制，不回退失效供给。此处不改变 H01–H05 的冻结不变量。

## 7. 动态 Projection 的 unchanged / updated 分区

这是 Owner 在 H03 R2 复审期间提出的独立 Adapter 呈现调整。**明确不以 KV Cache 命中为目标，也不要求 Provider 对两段内容做缓存优化。**

### 7.1 分区语义与确认边界（R2）

仍为一条 role=user、region=projection 的当前完整动态 Projection 消息。unchanged 表示相对于**同一当前 Session/执行包最近一次具有最终真实输入证明且可靠接受 normal 业务响应 D 的请求**，该 View 实际呈现 block 未变化；updated 表示新出现、重新打开、正文/工具或 Ref 的实际展示/呈现模式变化，或无可证明基线。它是变化提示，不证明模型理解正文、不承诺 KV Cache 或 Token 节省。

- 比较 key 绑定可信 (agentId, installationId, incarnationId, appId, instanceId, viewInstanceId)，必要 registration/当前授权作为证据；新 opening 或来源不能继承旧比较状态。比较实际最终拟发送的 rendered View block（含 body/hint/collapsed 及展示入口、确定性转义），不以原始数据结构或 schema/隐藏字段的变化猜测模型能看到什么。
- 复用 Adapter 的 digest/timestamp 计算与稳定分区内排序，不将布局/cost cache 或 Adopt 时间戳当认知基线。每次 capture/fit 创建 tentative 分类/摘要（含实际来源与 mode）；final wire sidecar 按 H03 验证实际选中/编码的 block，再关联本次 requestCorrelation/attempt。**仅 D 成功可靠提交对应 normal 业务可接受响应后**，才确认该请求实际呈现的 View 集合/digest；通过现有接受屏障的可信交付传给 Adapter（opaque evidence，不让 Driver 理解 AOTUI 安装）。原请求被验证的实际内容是唯一输入，不能取“此刻最新 Runtime View”替代，不能用 Q2 的接受确认 Q1 的内容。
- getContext、measurement、fit、feedback capture、成功 Adopt、C gate 拒绝/未发送、发送失败/Provider 400 overflow/429/503、空/截断/未接受响应、managementOnly、独立 compaction 都不推进基线。真实 normal 请求若呈现 hint 而获可靠接受，hint digest 可以成为比较基线，但仍不满足 H03 完整业务 coverage。后续完整正文属于 updated。对本次确认集合未出现的 View 不保留“上一轮已呈现”标记；其再次出现归 updated。不会因隐藏/省略将旧 View 假装当前。实际发送后仍无 D 的请求可能被 Provider 处理，但保守地不标记认知已确认。
- D 提交后确认缓存丢失、执行包重建、当前 Session 切换/净化、相关来源撤权时清除/失效基线；首轮全 updated，无需恢复缓存或持久化全量 Projection。确认通知失败不能撤销已提交 D 或继续用错误基线，保守重置。原已接受请求的迟到确认不得覆盖新 generation/Session 或后续已确认请求。普通安全 Static 重建同 Session 不必清动态基线，若无证明可保守清空。
- 只分类当前最终拟呈现的动态 blocks，unchanged **仍包含完整当前 block**，不是 delta；window hint 的完整 block 不等于完整业务 View。已删除 View 不作为当前 View 出现，独立诊断可按真实事实说明，不造新 Note/唤醒机制。
- 固定 XML 编码：沿现有 metadataBlocks 的相对顺序，desktop → console_bindings → aotui_diagnostic → aotui_attention（各实际存在才输出、同类依现有确定性排序），再输出 unchanged_views、updated_views。若至少有一个动态 block，固定输出两个分区标签（空区也输出固定空标签形态）；若零动态 block 且有 metadata，固定省略两区；原无任何 block 的无 Projection 情形保留。分区内部复用原按内容变化 timestamp、稳定 index 排序，分区之间允许重排；不声称全局原顺序不变。XML 属性/正文及 metadata 按现有 escape helper，预算测量与实际编码使用同一 renderer/序列化；标签开销纳入实际预算。
- 变化提示不能无谓制造第二次业务需求或使成功输入去重/无进展签名变化被误当业务进展：保持 H02/H03 原合法需求、真实输入签名及有界重试规则，不将从 updated→unchanged 的标签变化当独立唤醒/额度刷新条件。

候选输出（metadata 依上面固定顺序在两个区之前）：

    <aotui_projection>
      <desktop>...</desktop>
      <unchanged_views>
        <view ...>完整当前未变 block</view>
      </unchanged_views>
      <updated_views>
        <view ...>完整当前变化 block</view>
      </updated_views>
    </aotui_projection>

### 7.2 不变量

1. 两区互斥并覆盖本次所有应输出的动态 blocks，一次且完整；不复活已经移除/未合法呈现的 View。
2. 改变分区及跨区排序，不改变各 block 的正文/交互路由与实际 Turn grant。预算包括新包装实际字节，若导致选择变化仍严格执行 H03 omittedCandidates/coverage；不能保证字节不变。
3. unchanged/hint/omitted 不扩大业务覆盖；当前完整业务帧与实际提供的 Static、目标授权、最终 wire 证据及 D 是原交接必要条件。managementOnly 零覆盖，不把空首帧诊断当业务空态。
4. 不从全文子串/同文其它来源证明 block；Provider 合并/拆分/重写后按 H03 实际来源证明校验 expectedProjectionText 与实际编码，比较基线关联该真实请求证据。失败不确认基线或错误交接。
5. 两区皆为普通 App 数据、不是信任或授权等级。无新 Region、无新增持久 Projection 日志、无独立变化唤醒。

## 8. Memory Resident 的应用边界（交由 A04 定稿）

P01 提供平台协议，A04 决定业务映射。继续复用已有 Memory App/稳定 Agent 私有空间、Resident membership、Recalled 与 Search，不新增 Static Memory 业务类型。

- 现有 memories.revision 仅覆盖记录编辑，pin/unpin 改 resident_memories，forget 删除记录；不能直接用 record revision 表示版本化 Resident。A04 在同一业务 SQLite 事务内保存数据/membership、持久 static_revision 与当前 active 条目的最近变更版本，遵循 §4.2。现有 MemoryService.execute 先业务事务后 publish 可复用；发布失败不得报告已提交效果回滚。旧缓存不能代替当前业务库。
- A04 定义稳定的 Static 正文规范化（排序、正文/必要 reason/metadata 等），避免内存 read(detail=full/content) disclosure 切换或临时渲染字段改变正文却不改版本。若确实让影响 Static 的字段改变，应可靠版本化；不把每次动态 UI 状态当 Static 更新。
- pin、update、unpin、forget 只按实际业务状态改变集合/内容及对应版本。聚合 resident-set：移除一条通常更新集合 key；逐条映射：移除对应 key；两者重新加入取新 R。业务空态可明确呈现或完整空集合，区别见 H03；unpin 可按原业务规则移回 Recall；forget 不自动清除历史/其它副本。
- **只读常驻正文与当前可执行管理入口分开。** 当前 ResidentMemories 动态 View 用 Frozen residentMemo Ref/CollectionEvidence 提供 read/update/unpin/forget；read 已 resident 时不会自动移至 Recall。A04 必须在合法展开 Memory App 时保留轻量动态管理 View（例如稳定 ID/简短摘要、当前 Frozen Ref/Tool）或等效当前受权路由，不把历史 Static ID 当 Ref，不让操作消失；避免每轮在 Static 与 Projection 重复完整常驻正文。必要详细 disclosure 仍可通过当前合法动态 Tool 获取。最小化/关闭只保留允许的静态呈现，不授予管理能力。
- R2 推荐 A04 先评估一个 resident-set 聚合 key（现有最多 10 条、常规 4 KiB/full 8 KiB 有界），逐条 key 仍为可选；平台不固定粒度或 SQLite schema。Agent 私有 data/configRef 由 H01/H05 可信绑定，重装不复制其他 Agent 数据。

## 9. 安全与故障处理

| 场景 | 必须行为 |
| --- | --- |
| 已知旧 instance/旧 sourceEpoch | 陈旧传输丢弃，不改变当前可信状态；已撤权/重装的旧来源无法复活 |
| 当前活跃实例最新采样 R/v 回退、已知重入版本不合法（含同 incarnation 重开） | 协议冲突/供给不可证明；保留校验证据但不向模型冒充 current，按实际合法修复/阻塞 |
| 相同 R 不同集合、同 key/v 异文 | 冲突，不以最后到达者覆盖 |
| 新 full frame 缺失已启用 sidecar，或超 wire/Static/retained budget | 整候选拒绝，旧基线不推进；真实 fault 不降级成健康旧帧 |
| 成功业务事务后 publish 失败 | 保留真实业务结果、明确呈现失败；从业务权威修复发布，不能凭省略 sidecar 报当前供给成功 |
| Host/执行包冷恢复 | 可信 App 持久版本恢复；无旧证据时不承诺独立检测 App DB 人为回滚，不反序列化旧权限 |
| 最小化 preview 取消/旧实例迟到/故障 | 真实原观察与释放证据、当前授权核验；无旧 grant、无当前供给伪造 |
| 关闭仍授权 | 暂存最后已见历史呈现，不当最新或 coverage；同代际重开做完整差集 |
| Static 多版累积超限 | 有界真实正常重建/必要 J 优先，不让 managementOnly 隐藏问题造成无限续跑 |
| unpin/forget/revoke/uninstall | 普通业务失效可追加标记；授权撤销清全部源呈现，敏感净化另按 H05/H03/H04；不得复活旧版本 |

## 10. 验收矩阵（P01-01–P01-21）

保留 R1 的 18 组验收并增强断言，新增 3 组组合场景；全部尚未运行。D01 可复用既有 Core/SDK/Runtime/Adapter/Driver fixture 与阶段二故障注入，不另建测试框架。

| ID | 场景 | 通过条件 |
| --- | --- | --- |
| P01-01 | legacy staticText 旧/新 SDK、Runtime、consumer 组合；同一 App 同时 legacy/vstatic | 原 sealed 声明/空字符串/无 grant 行为保持；未协商新字段不发送，required 失败明确；独立 namespace/来源，不按同文合并 |
| P01-02 | 新 App 首个 Static-only/动态+Static/显式空集合帧 | 已启用实际完整帧自足、同 sourceEpoch 原子接受，当前来源可信绑定；空集合区别从未启用 |
| P01-03 | 同 key v1→v2；静态内容不变但发生中间重入 | 正常确认后的新版本追加，不改原块；更高合法版本可 supersede 同文，当前权威最新 |
| P01-04 | 同 R 同 key/v/content 重复、不同 JSON 字段/输入 entries 顺序、conditional observe unchanged | canonical 幂等，无重复确认块；只对精确当前已知健康完整 epoch 复用整快照 |
| P01-05 | 同 R 不同集合、同 key/v 异文；失败修复 | 明确冲突，旧证据保留用于校验但不可供给 current；仅合法健康修复恢复 |
| P01-06 | 旧 instance/旧 sourceEpoch 迟到与当前新 sourceEpoch 的 R/v 回退；同 incarnation 重开回退/sidecar 消失 | 旧传输丢弃不污染当前健康；当前协议冲突不可冒充旧 current，不以重开/省略降级逃逸 |
| P01-07 | R7 K(v7)→R8 空→reset/Compaction→R9 K(v9)；重加 v7/v8、跳采 R7→R10 K(v9)、未知新 key 的旧 v | 用 R0+完整上一集合校验，缺失 key 新 v>R0，改变 key 新 v>R0；无需永久 tombstone；reset 保留校验证据，只重建最新 |
| P01-08 | 两 Agent/两安装/两个 key 同文、legacy 与 vstatic 同名同文 | 各可信来源/namespace 独立，撤销一方清其全部块，不错误计另一方 coverage |
| P01-09 | 同安装冷休眠、App restart、Host restart；可信 App DB 持久版本 | incarnation 稳定，完整最新集合重发；现有比较证据仍存时检测回退，证据全丢后不宣称独立防人为 DB 回滚；不恢复旧实例授权 |
| P01-10 | uninstall + reinstall 同名 App、旧实例迟到 frame/preview | 新 incarnation 独立，旧代际不复活；同文不恢复旧 grant |
| P01-11 | D1/S1 已观察，D2/S2（含显式清空）成功但未观察，随后 D3/D4 省略 sidecar，中间夹失败候选；只拉最后一帧 | Producer 从最近成功提交锁存，full draft/wire/StoredSnapshot 自足 S2，失败候选不污染；业务已提交而 publish 失败显式故障，修复从真实业务库；同次原子、已启用 full frame 缺失拒绝 |
| P01-12 | appCollapsed + reset/Compaction；legacy 与 vstatic 分别/同时存在；preview 取消/迟到 | 公开只读 preview 真实采样恢复最新合法两类 Static，动态仍折叠、无业务 Tool/Ref；原绑定/取消/实际未完成 observe/cleanup 核查，gate 不复活旧实例 |
| P01-13 | 关闭仍授权、业务库变化后同 Session 重开，删除 key；重建时 App 仍关闭 | last-known 非当前/coverage；重开完整差集补失效，空集合也有效；重建不自动全开或复用旧正文 |
| P01-14 | 撤权/禁用/重装与 preview/Static 更新、Adopt、真实 send/SDK retry 并发；已确认新版 | 当前全输入源 gate 拒绝过期/失权，清该源全部历史/当前静态呈现及旧路由；普通更新不直接释放在途 Turn |
| P01-15 | A04 pin→unpin→pin、update/forget、read disclosure 切换、聚合/逐条映射、业务提交后 publish 失败 | 业务数据+R/v 同事务，稳定正文同版同文，无永久已删业务墓碑；保留当前动态管理 Ref/Tool，不重复完整常驻正文，forget 不冒充净化 |
| P01-16 | Projection 新/不变/更新/重开/移除/再显示、hint→body、预算包装变化、空区 | 以最近接受 normal D 的实际呈现分类；每个当前 block 完整且一次，固定空区/metadata 顺序与转义；预算按真实编码，无 KV Cache 断言 |
| P01-17 | Q1 capture/measurement/fit/feedback/Adopt 后取消、C 拒绝、HTTP 400 overflow、429/503、空/截断响应；Q2 成功 D；乱序确认/冷重建 | 失败 Q1 不推进基线；Q2 按自身实际 block 确认，真实 hint 不冒充完整供给；后到旧确认不覆盖新基线；冷重建首轮 updated |
| P01-18 | 正常展开 Static-only 真实业务供给、仅 Instruction、明确业务空态、健康空诊断、collapsed preview、关闭缓存、hint/omitted、managementOnly | 仅当前正常采样完整业务供给与实际 wire/可靠响应可交接；preview/cache 不交接该目标；X omitted 保留、Y 独立；分区不扩大 coverage |
| P01-19 | 多版 Static/失效块累积，即使无动态正文仍超预算；managementOnly 测量可 fit；只需前缀重建/需历史 J 两种；cleanup 失败、重建后仍超限 | 有真实进展机会先安全 release 后有界重建再降级；Static-only 不伪造 J/摘要，历史压缩按 H03 上限；校验证据不清；无进展阻塞，不能 managementOnly 无限循环 |
| P01-20 | key/entries/UTF-8/JSON/wire/retained/log 容量、恶意闭合标签、同 sourceEpoch 异文/只 Static 变化 | Producer/Receiver 各自纯校验，全部成功才接受；Static 纳入 canonical、hold/内存和 wire；无越界、半集合、伪造标签或漏判 unchanged；高水位安全重建而非静默淘汰 |
| P01-21 | key 删除已观察但拟失效块的请求失败；后续同空集合，或者重新加入；再测试普通 view_updated 在 HotIdle 无待办/有原 Pending | 以 confirmed log 与当前集合持续对账，直到真实确认失效或更新覆盖，不能漏失效；无待办不触发 LLM，有原 Pending 只按 H02 有界重查，未变化不制造新机会 |

D01 对每个实际启用 Provider profile 验证 Static / Projection 最终真实编码的角色、顺序、具体来源、内容和全部可信输入贡献（含 preview），以及合并/拆分/重写后 expectedProjectionText 的可靠证明；不用 assembled 位置或全文子串冒充。现有 v9 协商、实际 wire、D 后确认 hook、preview cancellation/清理及 managed budget 的实现均待实测。P01-16/17 不验缓存命中。

## 11. R2 尚待复审 / A04 / D02 决定

1. **API 精确签名：** app.publish 可选完整 Static 的作者输入形态、AppProducer latch、公共 preview/observe sidecar 与取消/关联，统一在现有完整快照边界；D02 细化，不再把 Producer 完整锁存作为待选项。
2. **Resident 粒度：** A04 选择聚合 resident-set 或逐条 key、版本字段、稳定正文和轻量动态管理入口，必须同业务事务保存版本；P01 不等 A04 实现才冻结平台。
3. **静态变化不唤醒：** 已按冻结 H02 §4.2–4.3 明确，仅既有普通更新/受控采样、已有 Pending 的有界条件核查；不再把直接唤醒 HotIdle 作为开放选项。真实授权/故障的安全 gate 仍独立。
4. **协议与确认：** 优先正式 v9 capability 扩展，D02 验证 exact 字段兼容及实际 Producer/Receiver 路径、D 的 opaque 证据交付、stableOrder、managed fit/重建 disposition；最终名称、API 和 profile 启用按实际验证。不引入独立通道/引擎。
5. **容量/编码：** §4.1、§5.1、§6.3 给出保守候选上限（实际测量/Reviewer 确认），确定性 XML 与 Provider wire 验证留 D01/D02；不把任意 Static 更新当资源消费限额或频率治理。
6. **版本权威边界：** 本地可信 App 持久 R/v 为冷恢复依据；执行包内保留必要校验证据，reset 不清。若以后需要独立抵抗 App DB 人为回滚或跨执行包持久保存 Static 正文，另审必要证据/保留与数据所有权，不在本版增加 Host 业务镜像或永久墓碑。

## 12. 下游职责与冻结条件

| 下游 | 必须继承 |
| --- | --- |
| A04 Memory App | 稳定 Agent scope、业务记录/membership/Static R/v 同事务、规范正文、聚合或逐条 key、当前动态管理授权、发布失败的真实业务事实、forget 与净化区分。 |
| H03 | Static 当前有效表与确认呈现序列分离；正常追加、合法失效、同 Session 安全重建/历史 Compaction 的区别；Projection D 确认、最终 wire 来源/必要 continuation 保护；不变 Region/coverage。 |
| H04 | App 保有业务持久版本权威，Host 不镜像正文；原 C/D 请求与必要证据/未决保护仍适用。呈现-only reset 不伪造 J，不改变业务历史/提交事实。 |
| H02 | 普通更新不直接唤醒 LLM；合法许可与需求独立，preview/Context 实际清理、有限重建、遗漏与条件重查服从冻结 Scheduler。 |
| H05 | 可信来源/代际/实际绑定与授权，全部输入源真实 gate；Static 无 Tool/Ref；旧来源全部失效，敏感净化核查完整污染面。 |
| H06 | W01 最小 ToolCall 异常观察不变，不承担 Static 版本/容量/更新治理。 |
| D01/D02 | 合并现有 Producer/Core Snapshot/Runtime 公开观察、Adapter/Driver managed hooks；保持 Core/SDK 零 Node 内置模块、SDK 仅依赖 Core、Runtime 不反向依赖 SDK/Driver/Adapter、Driver 零 @aotui/* 依赖；legacy 默认兼容。原 58 组 T/S/R、K01–K06、P01-01–21 及上游交接验收保留，按实际启用 profile 验证。 |

**P01 冻结裁定：** Carbon 已给出 APPROVE，Astra 已给出 APPROVE WITH CONDITIONS；C01–C08 全部 RESOLVED，未发现新增 P0/P1 阻塞或与 H01–H05/阶段二联合契约的实质冲突。Project Owner 已于 **2026-12-09 确认冻结 P01 R2**。完整自足帧、无永久墓碑版本证明、普通更新不唤醒、两类 Static 最小化恢复、失效与确认 log、预算重建不掩盖必要供给、真实 D 后分区确认及 A04 授权分工，均已成为冻结设计契约。具体 API、DDL、capability、Provider 支持矩阵及实际测试仍属后续交付；冻结不代表协议已实现或测试通过。

## 13. R1 双 Reviewer 审核处置

R1 313 个逻辑行，SHA-256 `e1eab019a2a77d284daef4965425482e41bddb85b8dd76b3ae6ca84885a192f3`。Astra REQUEST CHANGES（1 P1、3 P2），Carbon APPROVE WITH CONDITIONS（4 P1、3 P2、1 P3），均无 P0。两者均认可完整 sidecar、现有 Snapshot/Observe/Region 复用与完整 Projection 分区。Architect 合并处置如下；尚非独立复审通过。

| 合并项 | 来源 | Architect R2 修订 / 归属 |
| --- | --- | --- |
| C01 Producer 完整锁存（P1） | Astra P01-R1-01、Carbon P1-1（完整帧） | 接受。§5.1–5.2：仅作者输入省略，成功 Producer commit 锁存，实际 full frame/Store 自足，canonical/容量/conditional observe；P01-02/04/11/20 |
| C02 版本与失效（P1） | Astra P01-R1-03、Carbon P1-2 | 接受问题，简化为 R 与最近完整集合：条目 v=最后入集合/修改 R；新/改变条目 v>R0，观察到缺失的 R 是失效证据，无永久已删 key 墓碑。旧传输与当前回退分别处理；reset 保留校验元数据，冷恢复明确可信 App 假设。§4/§9，P01-05–07/09/13 |
| C03 Static log 与预算（P1） | Carbon P1-3 | 接受。§6.1/§6.3：active 与 confirmed log 分离、重复候选与同代重开差集；管理-only 不遮蔽 normal 真实失败。仅 Static 累积时安全 presentation reset，不伪造 J/摘要；确需历史压缩按 H03 J，统一有界机会，P01-13/19/21 |
| C04 Projection 确认基线（P1） | Astra P01-R1-02、Carbon P1-4 | 接受。§7：对应实际 normal 请求 D 可靠接受后确认真实 block/集合，失败/Adopt/measurement/overflow 不提前推进，不取新实时内容；P01-16/17 |
| C05 preview 与授权（P2） | Astra P01-R1-04、Carbon P2-2（preview/coverage） | 接受。§3/§6.2：preview 当前已返回完整只读 body；legacy/vstatic 同路径，新增必要 sidecar/采样关联及取消；全输入 gate，collapsed/closed 不计目标 coverage，P01-12/14/18 |
| C06 A04 动态入口（P2） | Carbon P2-1、Astra 下游 A04 | 接受。§8/§12：事务版本及稳定正文、保留当前轻量动态管理 Ref/Tool、聚合/逐条粒度留 A04，P01-15 |
| C07 普通更新非唤醒（P1） | Astra 上游一致性补充、Carbon P1-1（唤醒） | 接受。§5.2/§6/§11：publish 本地成功不等同于 Runtime 已采样；普通信号不调用 Driver update/invalidateContexts，不直接新建需求，仅原 Pending 有界核查，P01-21 |
| C08 词法/容量/编码兼容（P2） | Carbon P2-2（wire）、P2-3、P3-1；Astra 兼容/验收 | 接受。§4.1/§5/§6/§7：frame 内 sidecar、容量与 canonical、受限 key、转义、固定空区/metadata 及 legacy namespace，旧协议未协商不传字段，P01-01/08/16/20 |

R2 不回改 H01–H05、阶段二联合 R1 或联合交接摘要，不扩大 W01。新增/细化只在 P01 及索引；设计选择（R 派生版本、D 后确认、Static-only 安全前缀重建、候选容量）均待本轮复审。源码 HEAD 342953d6、原 tracked diff 保持不变；未修改源码、未安装依赖、未运行测试。D01/D02 继续验证真实协议与调用路径。

## 14. R2 独立复审与 Owner 冻结确认

- **Carbon：** APPROVE；C01–C08 全部 RESOLVED，未发现新增阻塞。
- **Astra：** APPROVE WITH CONDITIONS；C01–C08 全部 RESOLVED，0 P0 / 0 P1。其两个 Conditions 是 D01/D02 必须继承的实现验收门槛，不构成设计冻结阻塞：
  1. Static-only presentation rebuild 必须走独立、安全的 managed Driver 收敛路径；不得伪造历史 Compaction 成功或 H04 Transaction J，不改变 `onCompactHistory` boolean 语义。
  2. Projection 呈现基线必须绑定对应 normal 请求的最终真实输入证明及 H04 Transaction D 可靠接受；不得以 Adopt、HTTP 返回或普通回调替代。
- **Project Owner：** 已于 **2026-12-09 明确确认冻结 P01 R2**。
- **最终状态：** **FROZEN**。C01–C08 全部关闭；无需 R3，不回改 H01–H05 或阶段二联合冻结契约。
- **实现边界：** A04 负责 Resident 业务粒度、版本事务、稳定正文及动态管理入口；D01/D02 负责协议实现、Provider profile 验证与 P01-01–P01-21 验收。未通过实测的协议组合/profile 保持禁用。
