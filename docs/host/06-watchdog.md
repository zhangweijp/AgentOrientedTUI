# H06 — Watchdog（R2）

- **状态：** R2 复审候选稿；Astra R1 REJECT（3 P1、2 P2），Carbon R1 APPROVE WITH CONDITIONS（3 P1、3 P2、1 P3），均无 P0；合并修订 C01–C08 见 §11。待独立复审及 Owner 确认；严格遵循 W01。
- **路径：** docs/host/06-watchdog.md
- **源码基线：** HEAD main @ 342953d6cc2bc2af409852355e27395e985501e4。
- **上游冻结：** H01 R2、H02 R2、H03 R3、H04 R2、H05 R2；阶段二联合审核交接见 docs/noise/H02-H03-H04-Joint-Review-Summary.md §4。
- **范围依据：** Architecture Baseline §8 与 W01；Owner 于 2026-12-09 明确确认 V1 仅做 ToolCall 异常检测、结构化报告及授权管理员查看，不做额度管理或自动干预。
- **核验边界：** 本稿依据冻结文档与现有 Driver/Core/Runtime/Adapter 类型及执行路径；R2 定向核实实际路由/receiver、原 View Context、Ref 展开/校验、公开名分配、IDE Workspace 多实例、Native 系统路由及 H04 事实/GC。既有 34 个跟踪文件变更（+247/-119）保持不动；未修改源码、安装依赖或运行测试。新增观察器、H04 字段与报告能力均为待实现设计。

---

## 1. 目标、范围与非目标

### 1.1 V1 唯一目标

H06 定义一个运行在 Super Agent Host 内部的**确定性 ToolCall 异常观察器**：

1. 消费 H04 Execution Journal 已可靠提交的真实 ToolCall 意图、派发阶段和执行结果事实。
2. 识别一种固定异常模式：**同一 Agent 在相同可信目标与相同规范化参数上，连续重复调用，期间没有得到可信成功结果；或在先前调用仍为 accepted/unknown 时再次发起相同调用。**
3. 生成有界、结构化、可追溯的异常报告。
4. 仅允许 Human Administrator 通过可信管理入口查看报告。

Watchdog 只判断可验证的运行异常信号，不判断业务进度、任务是否完成、方案质量或 Agent 是否“做得正确”。相同调用模式只构成风险线索，不证明业务副作用重复，也不证明 App 不具备幂等性。

### 1.2 V1 明确不做

- 不统计或限制模型请求频率、Token、费用、金额、ToolCall 总量或 Agent 消费额度。
- 不因检测规则、报告容量或观察器局部故障拒绝、等待报告或取消合法 ToolCall；检测阈值不是执行配额。可信摘要捕获与主线程维护仍有实际成本，须严格有界并实测，不承诺零 CPU/延迟；真实 H04 存储故障仍遵循原准入规则。
- 不自动重试、重放、补偿、终止或修改 Tool 参数。
- 不自动 pause、restrict、isolate、resume Agent，不设置或清除 watchdogRestricted。
- 不自动生成 Governance Note，不把报告注入 Agent Context，不向模型提示“应当重试/停止”。
- 不调用 LLM，不读取 App 业务数据库，不分析 Prompt、自然语言或业务对象状态。
- 不建立第二套 Execution Journal、业务事件总线、通用规则引擎或完整 System Monitor App。

H02 的 Run Permit、WorkerCapacity、Context Budget、有限技术恢复/退避/熔断仍按原契约运行；它们是执行正确性与安全机制，不是 H06 的消费额度。H05 的真实管理员控制、撤权和恢复 blocker 继续独立生效。H06 V1 不创建这些限制，也不解除已有控制。

### 1.3 后续自动治理路线（明确不属于 V1）

**Owner 补充确认：自动治理是未来明确要建设的能力，不是永久放弃。** V1 先把可信异常观察、报告、证据关联和运行边界做可靠；自动治理因涉及策略判定、风险升级、授权、持久控制状态、Scheduler 干预及恢复闭环，留到后续单独阶段设计和评审。未来能力的具体范围、分级和启用条件尚未冻结。

本篇不为未来治理预建空壳规则引擎、自动控制 API 或隐式限制状态。未来若启用自动治理，必须由独立设计明确治理事件/策略与证据、管理员授权和撤销、H04 原子持久化与恢复、H02 Scheduler 的唯一执行准入/暂停/恢复边界，以及必要的 H03 Note 交接；不得由 Watchdog 直接绕过这些权威。V1 报告是未来治理可使用的证据来源之一，但不是自动干预授权。

---

## 2. 已冻结的上游约束

| 上游 | H06 必须继承的约束 |
| --- | --- |
| Architecture Baseline §8 / W01 | 只检测连续重复且没有有效结果的 ToolCall 模式；结构化报告；管理员查看；不自动干预、不判断业务进展。 |
| H02 R2 | Scheduler 独占运行准入、ownership 与 Run Permit。H06 不创建调度需求、不改变 Ready Queue、不影响下一张 Permit。 |
| H03 R3 | ToolCall、ToolResult、Session 和 Projection 的语义由 H03/Driver 定义。H06 不解析 Prompt/History，不把文本相似当成同一调用。 |
| H04 R2 | operations / operation_facts 是 ToolCall 与执行结果的唯一可信事实来源；D/E/F 的意图、逐次派发与结果事实优先于 Driver 日志或回调。迟到回执追加原 operation，unknown 不自动重放。 |
| H05 R2 | Watchdog 是可信 Host 内部主体；报告仅供 Human Administrator 通过可信入口查看。Agent、App、Helper 和模型不能查询或控制 Watchdog。 |
| 阶段二联合交接 | Watchdog 只能消费 H04 已提交事实；报告消费有界、非阻塞、可在重启后对账；观察器故障不能破坏真实派发、可靠提交或资源清理。 |

**唯一事实来源：** H04 的 operations 与 operation_facts。H06 报告是有限覆盖范围内可重建的派生观察，不是执行结果、权限状态、业务状态或第二份操作日志；超出有界保留/缺失证据的报告不保证无损重建。

---

## 3. 观察范围与真实调用身份（R2）

### 3.1 哪些事实可以观察

首验仅覆盖 H04 已验证的 Native-only profile：模型 D 接受的 App Worker Tool、Native local Tool 及系统 Tool，关联稳定 Agent、原 Session/epoch、requestCorrelation、call_ordinal、operationId、原 toolCallId/publicToolName、可信原路由、真实 E/F 及后续结算。自动 lifecycle、内部清理/恢复等没有模型 D intent 的操作不作为样本；嵌套资源 phase 不另计一次模型调用。PTC/run_code 子调用暂不启用，不从外层 result 文本推断子调用；未来启用须继承 H04 实际逐子调用事实及身份验收，另审观察范围。

D 仅证明接受意图；E Arm 仅证明允许可能执行；F/迟到可靠结算证明对应真实结果或未决。Driver outcomeStatus 可选且有 error→failed 的 fallback（agent-driver.ts）；不可直接把任意 ToolResult 回调/日志当 H04 可信事实。意图未执行、Arm 无回执尚未可靠分类、已知预拒绝、本地完成与外部未决必须区分。没有实际尝试的整批取消/恢复合成 not-dispatched 不算连续失败样本，仍保留真实执行记录。H06 不从缺回执推断 unknown。

### 3.2 可信匹配身份：路由、接收目标与有效输入均必要

候选 key 是固定版本的无歧义元组（整体使用 §3.4 摘要）：

    (agentId, targetInstallationIdentity, stableToolIdentity,
     receiverScope, inputMode, canonicalInputAndContextDigest)

| 材料 | 规则 |
| --- | --- |
| agentId / 安装身份 | 稳定 Agent + Host 可信 appDefinitionId/installationId/incarnationId；新代际不继承。 |
| stableToolIdentity | 由实际绑定 route/ToolDescriptor 取 viewType 与局部 toolName（或固定系统操作种类）；非模型自报，必要时绑定可信 contract/profile 版本，不能解析 publicToolName 猜测。 |
| receiverScope | 绑定实际接收 View/Ref/系统目标，及决定执行的原 Context；没有可证明跨 opening 的稳定目标时使用实际 instanceId+viewInstanceId（或更窄的原 Turn/Ref 归属）。 |
| inputMode + digest | effective 或 raw_rejected，两种隔离；完整规范化原 Context 与该模式参数均参与摘要，不忽略可能影响业务的字段。 |
| operationId | 一次模型调用唯一身份，事实更新与重复投递不增加次数。 |
| requestCorrelation/call_ordinal/toolCallId | 原请求/响应定位；toolCallId 可跨请求重复，不能作为全局去重键。 |
| publicToolName、sessionId、executionEpoch | 追溯、展示；不作为稳定匹配名称或默认跨 epoch 分界。 |

实际源码：runtime/src/adapters/public-tool-name.ts 用 appId/viewType/tool.name 组合公开名；runtime/src/engine/app/manager.ts nextAppId 按在运行名称冲突分配 name/name_1。native-invocation.ts 将 view_id 作为接收 View，业务 args/refSlots 独立。core/src/invocation/app-interaction.ts captureOperation 后取 source.receiver、originalViewContext，checkOperation 将 input/context 共同纳入执行容量及 checkDispatch。core/src/tool/view-owned-tools.ts 的 execute 同时取得业务 input/context。IDE WorkspaceCreateType multiplicity=multiple 的 create_file_if_absent 参数只有 relativePath/content，而 Workspace 根 path/identity 在 Context（ide-tool-contracts.ts、ScopedIDEApp.ts）；Terminal 等实体 View 同理。相同 args、不同 Context/接收 View 绝非同一调用；B 目标成功不得打断 A 的失败序列。

**R2 采用保守目标范围：** 不新增业务目标推断或通用 App 幂等声明。没有现有可信稳定接收目标证明时，View Tool（含 singleton、multiple、closeView）默认按实际挂载实例 + viewInstanceId 与完整原 Context 匹配；重新挂载可能有相同名称/Context 但不同业务目标，不能仅以同文 Context 宣称跨重开稳定。对可由现有 Host 安装/系统路由证明的稳定目标，允许跨 Session/epoch/opening 比较；业务 View 若未来确有可信稳定接收身份，需验证后才能放宽范围。运行期公开名前缀漂移本身不是稳定身份变化，但较窄接收范围可能合法地使新 opening 不合并。该保守漏检边界应在管理员覆盖说明中明确。Scope 是相关性证据，不是 Ref/Tool 授权，也不证明业务幂等或同一外部副作用。

Native 系统 Tool（public-tool-name.ts、standard-invocation.ts、Adapter 本地实际执行）按可信原 BoundPresentation/实际路由分类：

- open_app 绑定原注册 installationId/incarnation，使用稳定安装目标；close_app、collapse_app、expand_app 绑定原实际安装及相应生命周期/窗口目标，当前 opening 相关操作不能把旧实例当新实例，保留必要真实实例范围。
- collapse_view、expand_view、close_view 绑定同一安装代际与实际 receiver/mount；实际 Adapter windowTransition/retained_note 等业务参数不省略。
- inspect_ref 绑定实际原获准 Ref 来源、安装代际、接收 View/Ref 身份、所选路径与 mode；需要比较实际值/快照归属时按可信原解析值和 scope 摘要，不能仅按重复字符串地址跨 Turn 匹配。无法证明跨 Turn 同一目标则收窄到原 Turn/Ref，或排除。
- read_window_budget 使用可信稳定 Desktop/Agent scope，必要当前报告绑定/参数，不能把别的 Desktop/过期 report 当同一目标。
- 仅能在实际原路由成功证明临时 app_id/view_id 是选择器时，才用上述可信目标元组取代对应临时字段；所有其它影响操作的输入保留。目标未解析、无路由/无授权证明的预拒绝不能以静态 unresolved_target 桶混合多个未知目标；排除并标记覆盖不足。

### 3.3 参数模式与真实捕获边界

- **effective：** 在原实际采样/路由绑定下，Ref 已完整合法解析（无 Ref 则为确定的原业务 args），与完整可信 receiver/原 Context 关联。复用 Core prepareViewTypeParameters 的 admit(effective)/checkOperation(source,input,context) 及既有真实 E/F 路由 hook；当前代码在 validateResolvedInput 前已有该调用点，验证成功的 result.value 才是最终实际执行参数。D02 必须验证规范化输入与最终执行值一致；若存在转换差异，以最终实际有效值为准，不能混用验证前后摘要。Schema 拒绝但已完整捕获同一语义输入时，也可记录 effective 模式的可信预拒绝；后续是否通过门禁不改变已确定的输入材料。
- **raw_rejected：** 实际预拒绝且未取得可信完整 effective 时，若原 Tool/receiver/目标范围可证明且原调用输入可完整、有界捕获，允许在 F 记录独立 raw_rejected 摘要（保留原结构与 Ref 声明，带明确的模式与受限原采样/接收证据）。仅用于分支 A 的同模式、同 scope 重复预拒绝。含未解析 Ref 时不得把同字符串地址跨不同原 Turn 视为同一业务输入；至少限于原确定范围。原目标无法证明、输入畸形/超限导致不完整捕获时仍排除。raw_rejected 永不与 effective 混算，也不用于未决副作用匹配 B。
- Core 在 recheck/busy/unavailable/Turn gate 等处可能早于 captureOperation/参数解析返回，Ref/schema 拒绝可能只有 issue；不能强行在拒绝后解析 Ref、重开旧 Turn、绕过鉴权、假造执行参数或修改正常校验顺序，只为 H06 获得摘要。原 D/Adapter 已有完整可信路由与无 Ref 参数、原 Context 证据且能证明等价时可直接提供 effective；否则按上述 raw_rejected 或 insufficient_evidence。三次可识别的 TOOL_INVALID_ARGS 可形成 A；INVOCATION_BUSY 等缺必要证据时允许有明确覆盖缺口的漏检。W01-10 不要求把不可比较的早期拒绝与实际执行强行合并。
- 原 D intent 仅可绑定**当时已经确定**的匹配材料（例如已可信捕获原目标与确定输入），否则稍后 E/F 绑定。对同一 operation 的匹配身份只按真实原关联建立一次；不根据迟到最新 Runtime/Ref 重算。若 D 的已证明身份与后续实际材料冲突，按 H04 保留冲突并降低覆盖，不能把原 key 悄悄改成另一个有效 key。只在其可信证据生效之后才按该 key 判断；不能用 E 后首次得知的有效参数反推 D 时点已有匹配证明（§5.1 B）。

### 3.4 有界、密钥化摘要

接受 Carbon 的隐私建议，但不要求全量 48 MiB 参数哈希。候选在 Host 可信边界使用版本化、domain-separated HMAC-SHA256（按 data space 私有随机密钥与 keyId；密钥在 H05 可信部署秘密配置/受保护存储，不入普通主库明文、不传给 App/模型）。只保存完整匹配元组的内部摘要、模式/必要可信范围及 key/encoding version；不输出 digest/密钥/原 Context、参数。密钥丢失/轮换或规范版本变化后不混算旧摘要，记录匹配覆盖边界；不得为重算摘要恢复旧 Ref 或读取已清理的业务 payload。

使用同一确定性、有界 JSON 规范（排序对象键、数组顺序保留、类型/结构无歧义、合法有限 JSON 数值含 -0 规范化；不做语义归一化）。仅对已有真实捕获的不可变材料遍历；严格限制字节、节点、深度和单个字符串/键排序成本，采用流式/有界 chunk 摘要，不构造整个 48 MiB canonicalJson 字符串。候选首验每次至多 64 KiB 规范化材料、4096 节点、深度 32；超限、异常、密钥不可用即无摘要，不能 hash 截断前缀后假称相等。D02 实测限制及最坏主线程耗时。Core/SDK/Driver 不引入 Host 密钥、Node crypto 或业务依赖；复用可信通用捕获 hook，摘要在 Host 组合层完成，已有 H04 原子 D/E/F 事务附最小可选观察元数据。捕获/摘要的局部失败返回 unavailable 分类，不抛入执行路径、不改变 H04 正常参数、真实 arm 或拒绝结果。真正主库故障仍按 H04。

---

## 4. 可信结果分类与有效结果

| H04 可信事实 | 分类 | 观察语义 |
| --- | --- | --- |
| 合法 succeeded | valid_success | 终态成功，包括空集合/没有记录；不判断业务价值。 |
| 真实 rejected + 确证未派发 | terminal_rejected_not_dispatched | 实际尝试被拒绝；未发包，不是外部执行失败。 |
| 真实 rejected + admitted 或派发未确认 | terminal_rejected_after_admission_or_uncertain | 保留阶段；不推断零副作用。 |
| failed | terminal_failed | 可信失败，不证明没有部分外部效果。 |
| accepted/pending | unresolved_accepted | 当前受理/在途，不是失败或最终成功。 |
| unknown | unresolved_unknown | 结果未确认、可能执行，不是未执行。 |
| 仅 intent/arm、恢复合成未尝试结算 | intent_or_unobserved_attempt | 不冒充实际失败/未决结果；分别保留真实阶段。 |
| 授权人工关闭未知风险 | closed_uncertain | 退出对应 H04 active recovery 责任（仅有权处置成立时）；仍非 succeeded，也不转为 failed 样本。 |
| 缺失/冲突/无法归属证据 | insufficient_evidence | 不推测结果或匹配，记录实际覆盖不足。 |

只有 H04 可信 succeeded 是本规则的有效成功，失败/拒绝必须是实际可信结果，不把 ToolResult.data 的业务字段或 error 字符串作为判断。dispatch phase 与 outcome 分开。accepted→unknown 仍属未决，迟到真实回执/授权核查只改变**原 operation**的当前分类与未决事实；不核销其它同签名调用，不抹掉历史风险。H04 若追加冲突/新未决事实，H06 如实更新或标记不可证明。人工关闭未知风险不算成功、不将旧未知重新写成确定失败。H06 不修改任何 H04 原事实、回执或 recovery_item。

---

## 5. V1 单规则与可重放的时点语义

规则 ID：**toolcall.repeated-without-success.v1**。默认阈值保留：A 三次/15 分钟，B 两个不同 operation；均是报告条件，不是额度。

### 5.1 两个分支：在可靠事实的序列切点判断

**共同顺序：** 使用 §6.1 的全局不可复用持久事实序号 seq，按真实原始提交顺序消费；同 D 批的调用用原 call_ordinal 确定顺序，不把同 D 内的其它 intent 当已经执行。检测以该切点以前已可靠提交的身份/结果/未决事实为准，不查询扫描时最新状态冒充历史。批内不可拆解 D 的原子接受事实；D 后的 E/F 可独立排序。原 d_logical_ms 为 H04 可信持久时间，时间用于窗口，不替代序号判断先后。

**A — 连续终态非成功（notice）。** 对每个可匹配 key（effective 或 raw_rejected 各自独立），按 (d_seq,call_ordinal) 排列实际尝试的不同 operation。D 意图本身不是失败样本；首次真实 E 执行许可或实际预拒绝/本地执行事实标记该次尝试，尚未确认结果不算终态。每次新可信终态非成功事实（含原未决转为可信失败/拒绝）到达时，检查截至该事实切点、已知可比较的同 key 尝试序列的连续末尾：最近至少 3 个不同 operation 均具可信 rejected/failed 终态、三笔 D 时间跨度 <=15 分钟，期间没有成功、未决或其它不能证明非成功的同 key 尝试。未确认结果不能跳过来拼三次；不因其它 key 调用重置。本版选择只报告**在该切点确证的连续尾部**，不在后来知道更多结果后无限回溯寻找曾经未证明的 A 模式；这属于保守覆盖边界。相同 op 的重复 F/fact_version 不增数；A 触发以该切点满足阈值的最后一个实际调用及其原证据为幂等身份（同 key/规则/观察代际），不因同一末尾被反复核查就重发 incident。后续失败延续时仍须实际满足最近三次窗口，不把一次孤立失败当新触发。参加 A 的实际尝试均须晚于当前成功/quiet/gap 等已生效的序列屏障；同 D 批次在屏障之后才实际尝试的调用仍可计。相同 key 可信成功隔断 A 序列；已经确认的历史报告保留。细节见 §6.2 封口。跨重启亚阈值状态从 H04 索引事实重建，不依赖内存计数或已有 incident。未知/人工结算不计作失败，不制造成功；若它位于连续尾部则不能声称该尾部全为非成功终态。

**B — 未决期间再次调用（warning）。** 仅 effective 模式，比较两个不同原 operation A、B，A 的 (d_seq,call_ordinal) 早于 B，目标/Tool/有效输入均可信一致。在以下任一切点有 A 的真实 H04 未决状态（accepted/pending/unknown）时命中：

1. B 的 D 接受切点已具备当时真实可证明的完整 key；
2. B 后续首次实际逐调用 E（含本地 E）或有可信相同有效输入的真实预拒绝 F，进入执行尝试切点。

第二条覆盖同批 [A,B] 一起 D→A E→A F unknown→B E 的真实顺序。B 若在 E/F 前没有可证明的 D key，只用后面的实际切点，不借迟到参数回填 D 历史。D 阶段标为“重复意图”，E 标为“可能派发的重复尝试”，F 若确证未发则标“重复尝试被拒绝”；E Arm 绝不等于已执行，B 最终拒绝也不抹去先前观察到的意图风险。不得把两个切点当两次 operation 或把内部 phase 当模型新调用。

A 的未决区间由其实际可靠事实开始与真实结算结束，半开区间 [unresolved_from_seq, resolved_seq)；尚未结束时右端开放。若状态后续出现可信新未决/冲突，使用原追加事实重建各有效区间，不能只靠 operations 当前状态或一个可被覆盖的起止时间；无法证明则标覆盖不完整。以 B 的真实切点是否处于对应 A 区间内判断，不使用同毫秒时间戳排序。A 仍未决时 B 可以跨 15 分钟窗口触发，静默时间不是 H04 结算证据。若有多个未决前序，V1 只需选一个确定性的真实先例作为触发 witness（例如截至切点最近进入未决且原调用较早者），不构建所有 pair 的组合图；报告不宣称列举 Agent 全部未决风险。完整 incident 成员范围按 §6.2 定义。

反例要求：A F accepted(seq90)→B D/E(seq95)→A 迟到 succeeded(seq100)→B F(seq101)。实时与事后扫描在完整证据、相同规则版本下都产生 seq95 的历史风险，随后标注原 A 已取得后续结算；不得因扫描时 A 已 succeeded 得出从未发生过 B。若 A 在 B 切点以前已可靠结算则不命中。A/B 同一 operation 的重投不命中；每个较新 operation 在同一规则/观察代际仅有一个首个 B 命中身份。D 与 E 都命中时，E 及后续 F 只更新首次报告的真实阶段事实，即使期间报告已封口；不能因 success/quiet/成员轮转再次把该 operation 计为新的 B 触发。可附可证明的后续重叠证据，但首验不要求枚举所有 witness；仅真实 E/F 发生不等于首个 witness 当时仍未决，后续重叠须另有区间证明。

### 5.2 时间与覆盖不确定性

窗口、quiet、TTL 使用 H04 §5.1 可信持久时间策略：原 D logical time 及真实事实时间独立于 seq，不直接用 Date.now()/客户端时间或通过每行 +1ms 逻辑序号伪造真实经过时间。遇到可信时间异常（回拨/大幅前跳/未校准）冻结依赖经过时间的 A 新窗口判断、quiet/TTL 回收；标记该时间区间 time_uncertain。B 的持久顺序/未决区间判断不依赖墙钟，证据充分可继续。授权时间校准不得重写历史事实、重置旧未决或把不可信时间区间宣称为完整覆盖；H04 的时间策略及独立存储安全边界不由 H06 改动。

缺身份、未验证 profile、缺事实、缺时间、消费 gap 的范围不能当“已证实无异常”。证据可比较的样本仍可生成相应事实报告；不能把不可比较记录插入某个 key 或保证该 key 的真实全业务序列完整。跨 gap 的连续序列不得拼接为已证实连续；只从缺口后的完整证据开始新的 A 判断。B 如有原 H04 保留的完整未决区间及本次可信切点，可依据明确这对 operation 的证据独立判断；若中间结算关系不可证明则不命中。覆盖状态必须单独呈现（§7.2/§8）。

### 5.3 报告措辞

| 命中 | 可报告 | 不得声称 |
| --- | --- | --- |
| A notice | 已比较的相同调用连续多次未取得可信 succeeded | Tool 一定有缺陷；无副作用；应停止或重试 |
| B warning | 前一同签名调用结局未确认时，出现重复意图/可能派发的尝试/真实预拒绝（注明阶段） | 重复效果已发生；原调用一定已执行/未执行 |
| insufficient_evidence | 覆盖不足的原因/数量/区间；不是模式 incident | 零报告即无异常、猜测目标/结果 |

不推断业务幂等或进展，不给自动重试建议，不将报告用于自动 Note、暂停或 H04 unknown 核销。

---

## 6. 最小持久证据与报告模型

### 6.1 H04 原事实上的紧凑可索引证据（不是第二日志）

H04 §3.3/§4.2/§6 已允许 operations 与 operation_facts 的逻辑 Schema 细化，H06 不改变 D/E/F/G/H 或建立另一个事实总线。D02 在原表/原事务补充如下能力（字段名候选）：

- 全局单调、不复用的 fact_seq：D 接受的原 intent 也在同一 D 事务产生可扫描的紧凑事实头（每 operation 或等价带 ordinal 的原事实；不复制响应/参数），E/F/可信后续事实同各自原事务取序号。所有被扫描的状态变更，包括首次匹配身份绑定、实际预拒绝、未决/结算，均能按同一 cursor 有序读取。候选 SQLite INTEGER PRIMARY KEY AUTOINCREMENT，或在现有主库 meta 中可靠推进的等价序号；**不直接假设普通 ROWID 在 GC 后永不复用。** 回滚事务空洞合法，D 多 intents 同事务可分配连续序号，但扫描必须尊重整批原子性；游标不以时间戳/fact_version 单独实现。
- operations 保留原 d_seq/call_ordinal/d_logical_ms、实际尝试关联、匹配身份的内部 digest/mode/版本与证据生效 seq（可用索引辅助字段），当前可信分类及原未决事实引用；operation_facts 保留可重建历史切点的原紧凑事实头（seq、operationId、fact_version、真实 phase/outcome/来源、可信时间、必要匹配证据版本/结算引用）。候选索引 (agent_id,match_key_digest,d_seq,call_ordinal) 与 (operation_id,fact_seq)；必要未决索引是同事务更新的查询加速，不覆盖原追加事实。若缓存单个 unresolved_from_seq/resolved_seq，只作当前区间索引，完整历史以原事实为准。
- 仅需紧凑身份/分类/顺序，不依赖 F-delivery 的完整 32 KiB 模型结果、原参数/Ref/Context、Provider payload 或历史正文。H06 绝不能为报告保留大载荷或改变 H04 保真恢复所需的依赖。具体物理分列/拆分 payload 留 D02。亚阈值的 1/2 次失败可通过上述索引读取仍覆盖的事实头恢复，不需要额外 per-key 永久序列表。未匹配也保留有界原因，H06 查询不得回扫业务库/重算历史明文。
- H04 的旧备份还原/数据空间迁移按 §9.5 离线核查，不能假设旧备份后 seq/keyVersion 与未来记录连续。H06 原报告/游标按可信空间及观察 generation 校验；存在回退/不可对账时明确覆盖缺口、重新建立受控观察起点，不复用外部已见报告身份或假称完整重建。正常重启/Host epoch 变更不重置 cursor。

### 6.2 派生 incident：准确但有界

R2 不引入通用治理状态机。保留三类小型报告物化数据（精确 DDL 待 D02）：

- watchdog_incidents：rule/version、空间/观察 generation、可信 key、incidentId、首个触发证据 seq、分支 A/B 命中位、最高等级、first/last relevant call time、是否 sealed、seal reason、当前证据完整性、准确范围及计数。原公开名仅展示。
- watchdog_incident_operations：**有界完整成员引用集合**，不是样本表当完整集合。每成员 operationId 唯一，关联触发/证据切点及必要 witness、当前可信分类/原事实引用；只存关联，不复制原执行内容。候选每 incident 最多 128 个不同成员；查询最多展示 16 个样本（优先未决，再稳定序号），不把 16 当检测/结算上限。
- watchdog_consumer_state：规则版本、正常处理 cursor、H04 独立维护的 coverage floor/gap 概要引用、观察进度/覆盖统计；gap 独立小记录见 §7.2。

**最小 episode 选择（明确区别于无界范围回扫）：** 对同一 key/规则观察 generation，至多一个开放报告聚合组。仅当实际分支触发才新建/追加：A 的首次成员为该切点最近满足阈值的三次调用，延续时加入新的合格调用/必要窗口见证；B 加入本次重复 operation 和确定的前序未决 witness（即使该 witness 来自已封口旧组）。D/E 双切点、同一 operation 的迟到更新不重复加入同组；记录已处理的实际触发事实关联，不能在封口后因旧 fact 重放另开报告。B 的一个 witness 足以证明存在历史重叠，不生成全量两两组合。一个 operation 可作为不同报告的证据（例如旧未决 witness 跨组），occurrenceCount 是**该组全部不同成员**数，另可显示重复触发成员数；不能将多个组成员数相加宣称全局唯一调用数。完整成员仅指本组已定义触发范围，不声称该 key 的所有未决操作均在其中。若必要成员/证据未能记录，明确 incomplete，不作完整结清判断。

- 顺序消费时，以首个真实触发的 seq（及规则/空间/key）形成稳定 incident identity；同事务写 incident/成员与 cursor，重复通知/同 seq 重试读原提交，不增计数。现有成员引用中保留可索引的原触发 operation/branch 关联（A 尾部末项、B 较新项），同一规则/观察代际的同触发只指向原报告；witness 引用不是新触发。重复扫描/迟到 D/E/F 不新建重复报告。去重关联只在仍可能消费/引用原事实的有限观察保护范围内保留；若因容量清理无法继续证明已消费身份，先按 §7.2 宣告相应观察缺口与有效起点，不借清理重放已处理旧触发。新触发按已有 open group/封口事实处理；双分支命中位只增，历史最高等级 warning > notice，不因迟到成功或 A 命中降级。已发生的真实触发不删除；若原证据后续冲突，标注 evidence_incomplete/disputed，不仍称已验证。组内事实引用和检测 cut 可由 H04 索引核验，不复制所有生命周期行。
- **封口与当前不确定性正交。** 新的可信同 key succeeded 结算（按 seq）封口当前报告的重复序列；它是成功屏障而非旧 unknown 核销。后续 A 必须由成功屏障后真实新尝试重新达阈值（同 D 批晚于成功事实的实际尝试按原调用关联可计；已经尝试的旧失败不能再开组）。新 B 仍可引用早于成功屏障的真实未决 witness，但以新重复 operation 的实际切点开组。已封口旧 incident 只更新原成员事实、不吸收新失败计数。普通 30 分钟无新可比较调用按可信事件时间惰性封口（即使仍未决也可封口聚合，绝不表示结清）。区分最后新可比较调用时间（可不命中，不增加成员数）与最后触发/后续结算时间；在处理下一相关可靠事实前以其原可信时间检查静默间隔，不以实际扫描时墙钟或迟到 F 刷新最后调用时间。无新事实时查询可据可信时间显示 quiet，但不能由查询改写历史分组；可靠处理下一切点时落实封口。封口后只以新触发开组，单次新失败不自动生成 A，旧尝试的迟到失败不得跨 quiet 屏障凑阈值。quiet 不是 H04 结算。时间异常不使用静默封口。达到 128 成员边界时先安全封口，再由真实新触发开启新有界报告；不能截掉必要成员或借滚动样本让旧组变已结清。若无报告容量则走 gap。
- 当前证据状态独立显示：terminal_only（纯 A、无曾经未决证据），unresolved（完整成员中任一有真实未决），evidence_reconciled（曾有未决且完整成员均由原 H04 可信终态/明确授权关闭追查结算），incomplete（必要证据缺失/冲突/无法完整判断）。完整成员中尚无可确认结果的 intent/arm 同样阻止宣称全部证据已结清；尚未分类不得伪装 unknown/failed。人工关闭未知风险显示 closed_uncertain，不改成功/失败；evidence_reconciled 只是本组追查责任有事实结算，不等于业务成功/全 Agent 无未决。封口、quiet 与当前证据状态独立，旧报告可 sealed+unresolved；任一真实未决/缺证据（含第17个未展示成员）不得被样本选择掩盖。迟到 F 通过有界反向成员索引更新原报告，可分批/显示待对账；不能用已过期的缓存状态声称当前已结清。查询核对当前可用证据水位；滞后明确标注 as-of seq，非实时保证。
- 管理员查看不核销/修改原 operation、Agent Control、Session 或 Scheduler。报告不是授权或业务状态。

### 6.3 候选限制（观察存储与时间片，不是执行额度）

| 项目 | 候选默认/原则 |
| --- | --- |
| A / B | 3 个实际非成功调用/15 分钟；2 个不同 operation 的未决重叠，不设 B 时间 TTL |
| quiet / 已封口且结算报告保留 | 30 分钟 / 30 天（可信时间）；纯 A 不需要虚构 reconciliation |
| incident 成员 / 展示样本 | 128 个完整引用 / 最多 16 展示；封口轮转，不丢未决责任 |
| 报告数量与物化总字节 | 有限每 Agent + 全空间预算；D01 选可验证的有限默认值，不影响准入 |
| 观察专属紧凑事实保留 | 有限 lag/lookback/报告引用总数及字节上限，含已消费但 A 尚未达阈值的最近窗口；候选未消费跨度 10000 事实头、额外观察证据总 16 MiB（按实际序列化及索引实测收紧） |
| 消费任务 | 候选每事务 <=32 紧凑事实头，另限制索引查询行、成员更新、字节和最坏耗时；局部失败有限重试（候选同位置 3 次）及退避 |

参数均待 D01/D02 实测，不引入用户消费配额/治理状态。A 需要的最近窗口与历史 B witness/已达阈值报告的额外引用保护**全部计入同一有限 H06 观察保留预算**，不是每 incident 无限占用。H04 自身必须保留的未决/恢复/审计事实不由 H06 限额删减。报告不因 active unresolved 而无限占用独占存储；优先正常回收已封口且已结算的报告，若观察总预算仍不足，允许明确覆盖缺口、缩减/封存派生报告或停止物化（§7.2），不核销 H04 原未决。完整详细历史不承诺永存；管理员能看到丢失范围及其影响。

---

## 7. 有界消费、保留退出与故障隔离

### 7.1 主线程短批、可靠续读

1. H04 完成原真实 D/E/F 等事务；可发 best-effort 内部提示有新事实，绝不 await H06 报告。H06 只读原事实，不进入执行回调/dispatch gate/ToolResult 交付。
2. Host 的现有可信维护循环在唯一 better-sqlite3 主连接上调度短同步小批处理，使用 seq 严格有序读取；报告、必要去重/封口/覆盖统计与正常 consumer cursor 同一事务提交。提交不明按 H04 读回；不能先推进 cursor 再写报告。必要工作分批，批次间以 setImmediate 或等价宏任务真实让出事件循环。无第二 DB 连接/Worker、无长读事务/游标跨 await，不在主线程一次扫描全库或大量组合 pair；每次查询/更新行数、字节、工作量均受限，超预算细分/显式 gap，不仅事后看耗时。正常运行补扫与重启恢复复用同一游标机制，无独立事件总线。
3. 对触发时点的历史状态，按 §5.1 原切点查询/replay 紧凑事实，而非用 operations 的当前摘要覆盖历史。跨重启亚阈值证据保留在有限观察 lookback 内；已消费首两次仍可由索引与原事实重建。高水位之后没有新事实则不空转；恢复通知丢失仍可定期有界补扫。不占 RunPermit、不创建 Turn、不唤醒 Agent。
4. 分段处理长的关联更新时，只有该切点所需报告/去重均可靠完成才确认其 cursor，或先保存原有限进度与不可宣称完整的状态；不留无限事务。重扫/崩溃恢复必须幂等，若不能在有限资源内证明完整则按 gap 降级。完整证据与相同规则/观察起点的回放与在线消费产生相同历史触发与组边界；发生 gap 后只承诺实际仍覆盖的范围。

### 7.2 有界逃生阀：H04 保留权威优先于 H06 完整检测

**Architect 接受显式放弃部分观察责任，不承诺无损异常检测。** H06 对事实头的额外保留是有界、可撤销的软依赖；正常时按有限 lag、A lookback、报告成员引用保护必要紧凑证据，不保护 payload，不得形成 H04 对任意未消费事实的永久 veto。H04 原有未决/恢复、activeTail、continuation、checkpoint、授权防重放、审计依赖仍是硬保护。

- 正常报告容量不足、解析毒丸、局部报告约束失败、cursor 损坏、重复处理超过有限重试或观察滞后/额外保留字节超上限时，明确降级；优先尝试有限补扫。由 H04 的可信 GC/维护边界执行**不依赖 H06 规则处理器、报告表成功写入**的最小退出事务：在原 H04 主库独立的小型、有界、预留容量的 observation coverage 元数据（候选 watchdog_coverage_gaps / host_meta 小记录）写入原因、跳过/失去证据的 seq 范围、可取得的计数/时间、受影响 scope（不能证明时全空间），并单调推进最低有效观察水位 gc_floor（含被放弃的 lookback/报告独占引用范围）。在同一事务中解除对应 H06 独占依赖，才允许 H04 按自身其它依赖清理该范围可删事实头。采用保守连续前缀 floor（必要时覆盖更宽区间），不为每个缺失 operation 新建永久墓碑。已消费但仍用于亚阈值/报告的引用也受 floor 约束；旧报告查询以其证据范围与当前 floor/gap 的交集标注 incomplete，不能依赖先逐条成功更新全部报告才让 GC 前进。正常报告 cursor 不冒充已扫描：有效续读点为 max(committedCursor,gc_floor)，跳过的范围永远标为 gap，受影响旧报告显示 evidence_incomplete，不能因引用失去而判 reconciled。对保留字节/样本的其它容量回收同样纳入 H04 有界保护，不允许 H06 表的外键永久卡住 GC。
- gap 元数据须有独立硬容量/短事务；多个区间超限可保守合并成更宽的“不完整”范围，明确计数未知/下界，不能用丢弃最旧 gap 的方式让旧区间重新显示完整。正常补扫若仍有原事实可明确补证，但不自动回退水位、不重新提交相同旧 incident 或宣称全部已补齐；超出覆盖范围的 A 连续链断开。B 可凭原 H04 独立保留且足够的具体历史证据检测，缺口不是旧未知已结算的依据。
- **已经扫描但不可匹配也是覆盖不足。** 有界聚合已处理、可匹配、排除/证据不足数（按唯一 operation 与实际分类切点去重，延迟首次绑定可更新相应统计）、原因类别（无 route/receiver、未解析 Ref、参数或 Context 超限、无可信 outcome、未验证 profile、时间异常等）、观察 key/scope 限定及 seq 范围。计数无法可靠重建时明确 unknown，不伪造精确遗漏数量。管理员即使看到 cursor 追平、0 incidents，也能区分在可比较范围内未发现模式与无法判断。
- 若最小退出事务本身无法可靠提交，不推进 cursor/floor，不假称已经观察、不删除仍受真实 H04 依赖保护的数据；先隔离 H06，按 H04 的存储健康/容量规则保守处理。预留容量及独立于 H06 局部错误的退出路径是 D01 验收门槛；真实主库或保护元数据也失效时不能承诺 Host 仍可执行，H04 fail-closed 优先。不得用无限 H06 重试/保留承诺代替这一明确出口。

### 7.3 局部失败与主库存储失效分流

规则错误、不可匹配输入、报告物化局部失败等只降级 H06；有限重试/可信读回或 §7.2 gap 退出。不得把报告事务失败传播为 Tool failed、D/F/G 回滚、RunPermit 拒绝、自动控制或调用 Driver.onUpdate。H06 无权设置/解除 Operational Control。

真正主连接 SQLITE_CORRUPT/IOERR/FULL、commit 不明、所有权异常等存储级信号必须在停止本批/保留实际不明事实后交 H04 §9.5 统一判断、可靠读回及全局存储 gate；不能吞掉底层损坏继续派发。若 H04 确认主库故障则原可靠受理/真实派发与 terminate-only 等契约照常生效。观察器局部失败不制造主库失效假象，也不承诺真正存储故障时无影响。主线程微批/摘要成本、报告容量退出及最坏积压是实际验收条件。

---

## 8. 管理员查看与安全

### 8.1 访问边界

- V1 仅通过 H05 Human Administrator 的可信本地管理入口提供只读查询；可复用已有 CLI/API 形态。
- 不新增模型 Tool、Host ContextDrivenSource、App View、Helper API 或外部公网端点。
- Agent、普通 App、Background Helper、管理 App 均不能借模型 Tool/现有自主管理证明查询 Watchdog 报告或内部摘要；未来如需委托查看，必须另行设计明确的最小范围授权。
- 报告查询不授予 pause/resume、重试、关闭 App、改变 grant 或核销 unknown 的权限。

### 8.2 报告最小化

报告只展示管理员判断异常所需的受限字段：

- incidentId、规则版本、报告类型/状态；
- agentId、目标安装/代际引用、publicToolName；
- 首次/最近真实观察时间、组内不同成员数与触发次数（按已定义范围）、历史最高等级、封口及当前证据状态；
- 实际覆盖范围/规则与观察代际、已处理与可匹配/排除数量或 unknown、原因、落后与 gap；证据状态标注有效 as-of seq。零报告不等于完整无异常；
- 每个样本的 operationId、requestCorrelation/call_ordinal（必要时）、可信 outcome/dispatch 分类及 fact_version；
- 安全的受限错误码（若来源为 H04 可信事实且通过长度/字符集校验）。

绝不复制完整 effectiveArgs、原始 Prompt、完整 ToolResult.data、业务对象正文、模型回复、任意 App error.message 或 stack。内部匹配 digest 不返回给查询客户端。查询单个 operation 的进一步详情仍走 H04/H05 原有管理员授权与脱敏边界。

---

## 9. 验收矩阵（W01-01–W01-26）

原 21 组均保留并精确化；新增 5 组组合断言。全部待 D01 实测。

| ID | 场景 | 预期 |
| --- | --- | --- |
| W01-01 | 3 个同可信 effective/或同 raw_rejected 模式实际 rejected/failed（含 TOOL_INVALID_ARGS）15 分钟内 | 一个 notice，唯一成员；同模式同 scope，真实预拒绝不冒充派发；不限制调用 |
| W01-02 | A 已 accepted/unknown，B 同 effective key 在 D 或实际 E/F 尝试时匹配 | B warning 保留对应历史切点、实际 phase；不宣称重复外部效果 |
| W01-03 | 同签名大量 succeeded（含业务空结果） | 不报告 |
| W01-04 | 不同参数、多个 WorkspaceCreate/Terminal receiver 的同 args；B 成功 | 不合并不同 receiver/Context/参数；B 成功不重置 A |
| W01-05 | 同名重装，系统 close_app/inspect_ref 复用 app_id；不同安装 | 原目标安装代际/实际 View/Ref 独立，未解析目标不猜归组 |
| W01-06 | 跨 Session/epoch；同名 App 打开顺序导致 publicToolName 前缀改变 | 稳定可信目标才跨包比较；临时名称不作身份；较窄 mount/Turn scope 不宣称跨重开完整检测 |
| W01-07 | 同 operation 多 fact_version、D/E 双观察点、重复通知/消费 | 同组 operation 只计一次；保存历史 phase 与最新原事实 |
| W01-08 | 跨请求复用 toolCallId | 原 operation 区分，不漏检/误去重 |
| W01-09 | 同批 A/B D，A F unknown/accepted 后 B E；A F succeeded 对照 | 命中实际后续切点；成功对照不误报 B；不把 D 同批意图当先前已执行 |
| W01-10 | actual route 已知但 busy/参数/schema/Ref 拒绝 vs armed/unknown；无目标预拒绝 | 真实可证 effective 才比较，raw_rejected 仅 A 同模式；不可匹配显示覆盖不足；不为摘要绕过原 gate/解析；Arm 非发送 |
| W01-11 | A accepted→B D/E→A 迟到成功→B F→观察补扫；同毫秒、实时与重启 | 按持久 seq 的历史重叠保留 warning，原 A 当前结算更新，不用最新状态抹历史 |
| W01-12 | 单个 accepted/pending 长期待核查，无新相同调用 | 不凭等待判失败，不生成重复报告 |
| W01-13 | 前两次失败已消费无 incident 后强退，第三次失败；D/E/F 提交与 cursor/报告提交窗口强退 | 由原索引事实重建亚阈值序列；原子幂等续读；seq 不因 GC/重启复用 |
| W01-14 | H06 局部报告事务失败/积压，毒丸超过有限重试 | 不影响 D/E/F/G、后续 Tool 或 permit；正常 cursor 只随可靠报告推进；独立 gap/floor 后可有界退出 |
| W01-15 | incident/证据容量、长时卡 cursor、报告表局部失效；H04 大载荷可删 | H04 独立 gap/floor 事务释放观察专属依赖，不保留 payload、不删恢复硬依赖；水位/区间原子且可见；无无限 H06 保留 |
| W01-16 | Agent/App/Helper/管理 App 越权查询或修改 | 仅 Human Administrator 可信只读查询；不授予控制 |
| W01-17 | 超大 Ref、敏感低熵参数、恶意错误码、密钥轮换/丢失 | 有界密钥化摘要不构造完整 48 MiB 字符串、不输出原文/digest；超限/新版本不混算，覆盖可见；捕获局部失败不影响真实调用 |
| W01-18 | cursor 损坏、反复消费失败、重启、真实 SQLITE_FULL/IOERR/CORRUPT、gap 提交失败 | 可信 gap/floor 或保守不推进；局部降级不影响执行；存储级错误上报 H04，真实故障 fail-closed；不伪造扫描 |
| W01-19 | A 三次失败后成功，之后一次失败/再三次失败；同 D 批成功后新实际尝试 | 旧组封口，单次孤立失败不并回旧报告；新合格尾部才触发；成功不核销另一 unknown |
| W01-20 | 17 个以上未决成员，16 展示样本均结算，非展示成员未决；人工风险关闭 | 全成员范围正确，仍 unresolved/不可证明；仅原 operation 结算，closed_uncertain 不伪装 succeeded |
| W01-21 | 任一检测命中或覆盖降级 | 无自动 Note/LLM、暂停、隔离、恢复、重试或消费额度/准入变化 |
| W01-22 | 全部 Native Tool 缺可信目标/参数，cursor 追平且零报告 | 排除原因/数量/覆盖范围可见，非完整无异常；未验证 PTC 不宣称覆盖 |
| W01-23 | B warning 后 A notice，同 key 成功/quiet 封口；迟到旧回执与新组交错、成员达到上限 | 最高历史等级不降；组封口与未决独立；实际新触发轮转，旧事实只更新原成员；跨组 witness 不当全局唯一计数 |
| W01-24 | 大批积压/长 Ref、唯一主线程有真实 IPC/D/E/F；同一切点大量关联报告 | 有界摘要/索引/短微批与宏任务让出，无长读游标；实际最坏延迟实测，不可完整处理时 gap |
| W01-25 | 时钟回拨/异常前跳、管理员校准；A 15min/quiet/TTL 与 B | 依赖可信经过时间的判断/回收冻结，时间覆盖不足；B 仅按可信 seq 判断，校准不重写原事实 |
| W01-26 | D 尚无匹配证据、E 才取得；跨 gap 的 A/B、旧备份恢复或 seq/身份版本变化 | 不回填 D 证明；不拼缺口连续链，B 仅确证区间；观察 generation/水位防错误追溯，无虚假完整恢复 |

---

## 10. 实施归属与待复审选择

### 10.1 R2 候选设计决定

保留 W01 单一确定性检测与只读报告，不自动治理。可信匹配由真实路由、安装代际、接收目标、原 Context、有效参数模式共同证明；无证据则缩小范围/排除，密钥化摘要有界。以原 H04 全路径事实及持久顺序支持历史切点、亚阈值恢复；report/cursor 是派生数据。H06 允许显式失去部分观察完整性，以有界 gap 保护 Host，不削弱 H04 自身硬依赖。封口与不确定性分开，完整成员有界，展示样本不核销。未来自动治理按 §1.3 独立设计。

### 10.2 D01/D02 实施事项

- 原 H04 表与事务补充不可复用 seq、D 事实头、实际匹配身份捕获/绑定及紧凑头与 payload 独立 GC；精确 DDL/索引、容量及原关联。复用已有通用路由/参数/执行 hook，不新建并行 Journal 或第二连接。
- 验证 Core validateResolvedInput 的规范化前后值、真实预拒绝覆盖、原 receiver/Context/Ref 归属、Native 系统实际 route、可信有界 HMAC 及 Host 私有密钥生命周期；不变原 Core/SDK/Driver 依赖和授权顺序。
- 实现有界 episode/reducer、原事实 cut 查询/重放、报告与 cursor 原子提交、H04 维护独立 gap/floor 退出、可验证的保留预算与管理员查询。实测同步主线程最坏工作量及底层故障传播。
- W01-01–26 与原 T/S/R/K/P01 验收全部保留；未验证 profile 不声称覆盖，实际 H04 仍按原契约。未测试不作为已验证能力。

### 10.3 候选默认值与复审门槛

两位 Reviewer 未要求改变原 3 次/15 分钟、2 次未决、30 分钟 quiet、30 天报告保留；保留候选并补足 H06 自身有界工作/证据限制。具体容量与条数/耗时通过 D01 校准，不是 Agent 执行额度。R2 选择保守 receiver scope、effective/raw_rejected 分离、不可复用 seq、128 完整成员/16 展示、可丢观察的 H04 独立 floor；请定向核查是否闭合反例且不引入过度设计。未验证实际能力保持相应覆盖不足，而非假称检测完备。

## 11. 双 Reviewer R1 审核处置

R1 338 行，SHA-256 `65e44facba26f4d572ac6c420ef4eb4cf43e7de4b077c513b0f3d46ea91645bb`。Astra REJECT（3 P1/2 P2）；Carbon APPROVE WITH CONDITIONS（3 P1/3 P2/1 P3）；均无 P0，均认可单一观察器、H04 唯一事实权威、异步消费与未来治理单独设计。R2 合并处置如下，尚待独立复审，并非已由 Reviewer 关闭。

| 合并项 | 来源 | Architect 处置 / 验收 |
| --- | --- | --- |
| C01 真实身份与受限摘要（P1） | Astra C01、Carbon C01 | 接受。§3：真实路由/receiver/Context、临时公开名仅追溯、稳定系统代际、保守实例范围、两模式分离、有限 HMAC；不为预拒绝强行解析 Ref 或放宽 gate。W01-01/04–06/10/17 |
| C02 历史未决重叠及亚阈值续读（P1） | Astra C02、Carbon C02 | 接受。§5/§6.1/§7.1：D/E/真实预拒绝切点、时点证据、同批与迟到区间、不可复用 seq（不依赖普通 ROWID）、索引恢复亚阈值；D 后才取得 key 不回填 D。W01-02/07–09/11/13/26 |
| C03 有界 GC 退出（P1） | Astra C03、Carbon C03（GC） | 接受。§6.3/§7.2–7.3：H04 独立小型 gap/floor 事务仅解除观察专属依赖、无大载荷保留；局部失败、lag/容量均有出口；真实存储故障仍 fail-closed。W01-14/15/18 |
| C04 完整成员与 episode（P1，合并从严） | Astra C04、Carbon C03（样本）及 C04 | 接受，选择有限完整成员引用而非无界范围回扫。§6.2–6.3：128 成员/16 展示、封口轮转、历史等级/当前证据独立、全成员才可结算、witness 跨组明示。W01-19/20/23 |
| C05 覆盖不足（P2） | Astra C05 | 接受。§5.2/§7.2/§8：已扫描但排除也标覆盖不足，区间/原因/数量或 unknown；零报告不等于全覆盖。W01-22/26 |
| C06 主线程及真实存储故障（P2） | Carbon C05 | 接受。§3.4/§7.1/§7.3：有界摘要、小批、让出主线程，区分局部与 H04 真存储故障。W01-17/18/24 |
| C07 可信时间（P2） | Carbon C06 | 接受。§5.2/§6.3：H04 可信时间异常冻结时间判断/TTL，seq 不是时间，B 独立。W01-25 |
| C08 范围及下游验证（P3） | Carbon C07、双方验收补充 | 接受。§1.3/§3.1/§9/§10：Native-only，PTC 与自动治理另审；保留全部原验收，新增组合反例。 |

R2 仅修订 H06 与索引，保留 H01–H05、阶段二联合交接、P01 冻结正文及 R1 任务书；不改变 W01 或新增自动治理实现。HEAD 342953d6，既有源码差异不动。P01 送审哈希与 Owner 冻结状态更新后的实际哈希已分别记录于原复审交接；本轮按当前冻结文件核验。仅静态源码核对与文档修订，未安装依赖、未运行测试。
