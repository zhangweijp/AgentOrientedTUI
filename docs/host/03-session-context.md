# H03 — Session / Context

- 状态：R3 定向复审候选稿。R2 复审 Carbon APPROVE（C01–C11 全部 RESOLVED），Astra REQUEST CHANGES（10 项 RESOLVED、C04 PARTIALLY RESOLVED，唯一新增 P1 为健康空帧提前交接）。本轮仅收紧 C04 空帧判据及 S09，见 §13 补充处置；待定向复核与 Owner 确认。
- 上游：[Architecture Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md) §6–9；[H01 R2](01-host-architecture.md)、[H02 R2](02-scheduler-attention-lifecycle.md)、[H05 R2](05-security-permission.md) 已冻结；[H01](../noise/H01-R2-Review-Summary.md)、[H02](../noise/H02-R2-Review-Summary.md)、[H05](../noise/H05-R2-Review-Summary.md) 复审交接均为约束。
- 源码依据：HEAD `342953d6`；本轮定向核实 agent-driver 的 context-regions、tool-result-budget、agent-driver、llm-client、Provider 历史变换、公开接口，Adapter 的 Static/Projection/Turn 生命周期及相关测试断言，Memory App 当前供给语义。并补充核实 window-budget、空 View 验证、最终 markup、反馈合并、同批 ID 映射和 Provider 自动注册；工作区已有 34 个已跟踪文件未提交变更；未运行测试。
- 本篇定义 Session 认知事实、Host Source、消息投影、可信 Note、请求/响应关联、预算及 Compaction 语义。H02 是运行调度权威；H04 负责可靠存储、事务/日志、恢复与 GC；P01 负责版本化静态协议；不另造业务 Engine 或 Context Engine。H02/H03/H04 须联合审核。

## 1. 目标与非目标

Session 是 Agent 的当前认知连续性，不是 Agent Identity、业务 Task、Desktop 或 Runtime Turn。冷休眠后恢复同一有效 Session，重新 Observe/Present/Adopt；不反序列化旧的 Turn、Ref grant、Tool 路由或 LLM 内存。长期 Memory/Knowledge 仍是普通 AOTUI App，自主记录与共享由应用规则决定。

Host 负责持久事实的选择、认知交接、可靠历史与必要压缩。AgentDriver 继续负责 Source 聚合、Context Region 组装、工具 schema、输入预算与模型/Tool 执行；SemanticAOTUIDrivenSource 继续负责当前 Desktop 呈现/Turn 授权。H03 不复制其拼接、工具配对、窗口规划、Provider 编码及重放适配逻辑，不增加第四个 ContextRegion。

V1 不自动为每条 Attention 新建 Session，不要求 Final、冷休眠或每次 Compaction 都切换 Session；不默认在休眠时调用 Reflection 模型，不批量读取/复制 App 数据库到历史，不自动 Memory 整理，不通过向模型灌输历史 Tool 使其拥有旧权限。

## 2. 持久 Session 与认知交互单元

### 2.1 对象与所有权

| 对象 | 语义与权威 |
| --- | --- |
| AgentId / DesktopId | H01 Registry 的稳定身份；与 Session 生命周期独立 |
| SessionId | Session 模块拥有；唯一 ownerAgentId，持久当前指针，每 Agent 至多一个当前认知 Session |
| Session revision / checkpoint | 当前有效历史输入的可靠版本与覆盖边界；H04 存储、CAS/事务及恢复 |
| Run / execution epoch | H02 实际认知执行权与单次 Driver run；同一 Run 内可有多个逻辑模型请求 |
| requestCorrelation | 一次业务或压缩逻辑模型请求的可信关联（§6）；不同于输入签名 |
| Turn / invocation | Runtime 当次采样、采用与派发授权；不可跨重启直接复用 |
| Interaction unit | 按逻辑请求组织的可持久响应、成组 Tool 意图/结果与必要历史输入事实；不等于业务任务 |
| Host Note / unresolved facts | Attention 由 H02 维护责任，Crash/未决事实由 H04，Governance 由 H06；H03 仅选择呈现与认知交接，不能代替控制/业务事实的权威 |

建议 V1 Session 持久字段保持最小：sessionId、ownerAgentId、previousSessionId（可选）、生命周期 current/archived、当前历史 revision/checkpoint 引用。历史按持久顺序组织，而不是按模型返回的时间戳猜测因果；current 指针只有 Session 模块一个权威，不在 AgentDefinition 另存一套。逻辑记录名不等于数据库表数量。

冷/热切换、Driver 重建或 Host 重启不必改变 SessionId；同一 Agent 的身份、个人 Memory space、业务对象仍稳定。新 Agent 首次获准执行时可惰性建立当前 Session。只有明确授权的普通轮转/压缩后继选择、敏感净化等需要新的 Session 时，才可靠建立 successor 与原会话归档，原子切换 current 指针。正常关闭只释放执行资源，不删除 Session。

### 2.2 历史与执行事实的区分

历史是已发生认知交互的可重建投影；H04 Execution Journal 是执行是否已 admission/发生、结果是否未知的权威。一个交互单元以可信 requestCorrelation 为边界，保存必要的历史输入锚点、SDK 规范化的有序响应（assistant / Provider 已执行 parts / SDK tool 消息等）、Client Tool intent 与实际交付/恢复事实。原始 Provider call ID 可跨请求重复；存储关联必须至少包含 requestCorrelation + 本次调用标识/序号，不能把 toolCallId 当全局键。保留本轮原 toolCallId 给 Provider 配对，不把 Host ID 塞进模型协议伪造新调用。

**响应接受的无歧义检查是派发前屏障。** 当前 LLMClient.call 通过 history.find(assistant)、completed Set 和 toolCalls filter 归一化；executeToolCalls 逐项传递原 ID，attachTrustedToolOutcomes 按 ID 建 Map，pairHistoryToolMessages 按 ID 消费 Set。同一响应内重复 Client toolCallId 可能在过滤阶段已隐藏歧义。因此在 managed 响应归一化/接受边界（不晚于 ID 去重、SDK completed 过滤或本地派发）核对原始有序响应及实际返回调用：同一逻辑响应中每个需要配对的调用具有非空且在其协议命名空间内唯一的 ID，调用声明、已有结果、待派发列表一一归属；无重复结果、无孤立结果、无已完成调用又被派发。首验 Native profile 采用更简单的同响应唯一 ID 约束；如将来混合 Provider 命名空间，必须证明无歧义后才允许。跨请求相同 ID 仍合法。发现歧义、遗漏或不能证明完整时，保留异常原始响应、已发生的 Provider 执行事实与未决责任，不推进成功去重/Note 交接，不派发任何新的 Client Tool；按 H02 有界失败/恢复处理，不逐项猜测哪个 ID 应执行，也不重新编号来掩盖异常。

- 只读流式 delta 用于展示/诊断，不能作为完整响应或提前确认 Attention 的证据。合法完整响应在派发新外部 Tool 前通过 H02/H04 可等待提交屏障；响应、真实 coverage、已知 Provider 执行事实与必要 Client Tool 意图原子关联。保存真实有序 parts、必要的 Provider 重放元数据，不扁平化 assistant；有多 assistant/SDK 步骤被现有归一化遗漏时补最小有序响应契约或禁用相应 profile。
- Native Tool 使用 Driver onToolResult 可等待交付及真实 results，复用公开 attachTrustedToolOutcomes/readTrustedToolOutcome，保持 outcomeStatus、完整 error.code、Console scope/subcalls 等可信事实。Provider/SDK 已执行部分没有本地 Source receipt（results 可能为空），不从业务 JSON、模型文字或空 results 伪造状态。仅意图、明确未派发、已受理 pending/accepted、unknown、完成分别保留。accepted 不自动证明独立持久 Job，unknown 不等于失败可安全重试。旧 Ref、appId、参数只可作为获准的历史/审计事实，不授予新能力。
- **持久响应接受与可回放历史发布是两个边界。** H04 在响应屏障可靠保存本次响应、必要历史锚点、意图与交接；尚未完整结算的 Client Tool 批次（含锚点）不进入普通 History Source 的可回放单元。只在完整合法组可用后发布一次，不能让 anchor/assistant/tool 部分进入下一普通输入。Final 可随接受事务发布；Tool 单元最终发布后发一次 Source 更新，Final 不自唤醒，剩余合格 Pending 由 H02 续跑。当前未完成批次在反馈预算中的临时合并见 §4。
- **恢复封口不是捏造 App receipt。** H04 系统恢复可在合法完整 assistant 声明、唯一 ID 和证据充分时，保留已有真实回执并补齐尚缺结果：确证未派发才用明确标记的 Host 恢复结算 rejected/not-dispatched；已派发或不能排除派发且结果未确认则为明确标记的 Host 恢复结算 unknown（不盲重试），保留原始证据/未决事项。真实 accepted 仍按其含义保存。合成结算只用于合法模型协议组及恢复事实表达，不冒充 App 返回，不把未知改成成功，不取消真实业务责任。若原 assistant 损坏、ID 歧义、证据不足以安全组装或 Profile 不兼容，整组暂不回放，已知成功和未知事项均由可信恢复记录/Crash Note 提供。若此后收到真实回执，按下一段追加迟到结算，而非修改已发表 unknown 为假历史。

**历史发布顺序：V1 采用 append-only 的认知观察顺序。** 在同一有效 checkpoint/revision 的普通历史中，已发布的单元不插回旧位置、不按原执行时间回填或覆写。每个单元一旦发布就固定 publicationSeq 与投影时间；原始执行时间/requestCorrelation 单独保留。若 Q1 未完整发布、Q2 的恢复结论已经发布，Q1 之后补齐时不将其旧 assistant/tool 组按原 timestamp 插入 Q2 之前。H04 仍保存 Q1 的原始响应和真实 receipt；H03 在当前历史末尾追加明确的“迟到结算/恢复对账”已结算历史事实，引用原 Q1 和必要已知/未确认结果，不伪装为新执行或把原 Q1 工具再次派发。若 Q1 在任何后续历史发布前已可安全封口，可发布完整原组；若已发布恢复合成组，迟到真 receipt 同样追加事实、不改旧组。重复回执/版本由 H04 原子去重。涉及已归档 Session 或旧 epoch 的真实事实归原记录；只有经当前授权与 H04 明确的新恢复交接才能在当前 Session 追加安全对账事实，不自动把原旧组拷入后继，尤其不能绕过敏感净化。

选择 append-only 是为兼容 assembleContextRegions 对旧 stableOrder key 保留并追加的行为。保持已发布 Session 交互的因果/观察顺序，不能要求热、冷整份 Prompt 字节相同（Static 实际供给与缓存顺序可以不同）。仅 Compaction/净化/明确前缀变更通过原子新 checkpoint 并重建稳定顺序，不在普通追加偷偷修改历史前缀。

历史以持久顺序组织，逻辑 timestamp 采用与 Adapter.presentationTime 同量纲的稳定单调毫秒刻度，例如发布时 max(Date.now(), lastCommittedTimestamp + 1)，同一完整单元内按原消息顺序分配并持久化，不用 1/2/3 小整数、Provider 返回时间或每次读取的 Date.now() 重排。真实发生时间独立审计。静态呈现的时标仍由 Adapter 管理；在同一 revision 比较热、冷历史交互相对顺序，不保证跨静态单元的物理字节排列相同。H04 决定实际 Schema/事务，不要求持久保存每次 Projection 或完整 Prompt。

## 3. 复用现有 Context Region 组装与稳定前缀

源码：agent-driver/src/core/context-regions.ts 中 normalizeRegion、validateContextMessage、pairHistoryToolMessages、splitActiveTail、groupContiguousToolUnits、assembleContextRegions；agent-driver.ts 中 collectMessages、prepareRequest、captureContexts；tool-result-budget.ts。

| 层次 | 真实现有行为 | H03 约束 |
| --- | --- | --- |
| Static system | region=static 且 role=system 的消息置于最前 | Host 提供可信 Agent identity/role/instructions、必要的通用 Note 解释；保持当前受权配置，不把业务数据写成 system 指令 |
| 非 system Static + 稳定 Session 单元 | 两者按 timestamp 形成 stable units；同内容/时间/region 的 digest + occurrence 标识；previous order 仍有效则保留并追加，旧 key 移除时重建 | 复用 Driver stableOrder，不假定所有 Static 都物理排在所有 Session 之前；不持久化或读写其私有数组 |
| Session | 未指定 region 默认 session；排序后 pairHistoryToolMessages 修复可匹配工具历史，按 splitActiveTail 切分 | Host 输入本身必须是完整可验证的交互组；配对修复是兼容/编码防御，不是持久恢复、去重或执行结算 |
| Dynamic Projection | 只能 role=user + string；按输入 Source/消息顺序收集非空文本，用双换行拼成一个 user message | Host Notes 与 Adapter 当前投影以不同受控块进入同一 projection；每次采样重新构建，不追加到稳定前缀 |
| Active Tail | 最后是 tool 时寻找对应 assistant，整组在 projection 之后；最后为无 Client ToolCall 的 assistant 时无 tail（稳定化）；最后普通 user 可能成为 tail | Active Tail 不是新 Region。managed 最小扩展识别可信已结算历史标记（候选 settled=true），摘要、迟到对账等已结算 user 末尾保留在稳定 Session 前缀，不切入 tail；标记在 stripTiming/实际编码前移除，不由 App/模型设置，不伪造 assistant prefill |

```text
Host Source                     AOTUI Adapter
  static system Instruction       static framework/app text
  session complete units           current Desktop projection + Tool/Ref
  projection trusted Notes
                |
        AgentDriver.collectMessages / assembleContextRegions
                |
   [system] [stable units: static + settled history]
                 [current user projection] [active tail]
                |
       existing result budget + Provider encoding + final guard
```

已发布 Session 单元依 §2.2 只追加；历史前缀替换才安全重建顺序。已结算标记为待实现通用 metadata，legacy 默认行为不变。现有 Adapter 默认通用 AOTUI 交互 Instruction 为 user/static、timestamp=1；应用的 static view 也是文本，不是 Host system 级授权。Host instruction 使用 static/system，说明可信 Note 和历史/业务文本的边界；具体行为由可信 AgentDefinition 控制。建议 Source 列表 Host Source 在 Adapter 之前，使当前 Host Note 块在 AOTUI projection 前拼接；不假定各 Provider wire 上必定是一条相同结构消息，最终发送证据在 §6 验证。Driver 会去除空 assistant 文本、适配 Provider 能力及历史格式；Host 不重复实现同一组装器。

### 3.1 静态供给、冷恢复与 P01

当前 SDK staticText 是初始化声明，Adapter 静态消息按 view.content 在内存去重，成功 Adopt 后保存；关闭仍获授权的 App 可以暂留已经呈现的静态文本（已有测试断言），重新打开相同内容去重。resetStaticPresentation() 清缓存并变更 staticRevision，使旧捕获不能采用；setAppEnabled(false) 清关联 static、pendingAttention，失效 Context。上述不是版本化静态协议，也不保证跨冷重开自动恢复所有静态内容。

按 Baseline §6.3，P01 才定义稳定逻辑来源/key、单调 version、最新有效版本、append/invalidation/rebuild；Resident Memory 当前是动态 View，P01/A04 完成前按现有动态供给使用，不假称已支持版本化。H03 只确定：
- 日常低频版本更新采用 P01 定义的追加语义，旧版本只是历史呈现、最新有效为准；正常重建/Compaction 仅呈现当前仍获授权的最新有效版本，不复制旧内容作为新的当前知识。旧版本不自动成为持久 Session 摘要输入。
- 重新激活/Compaction/撤权后的静态重建从当前有效供给出发；不持久化 Adapter 私有 staticMessages/stableOrder，不凭旧 Runtime appId 或正文相同恢复权限。**已确认缺口：** resetStaticPresentation 清 staticMessages，而 appCollapsed 会跳过 observe，最小化的 running App 会丢失静态供给。动态最小化不能等同于撤销当前有效 Static。Adapter/P01 须在静态重建时对仍授权的 running App 取得可验证最新有效静态版本（建议在受控新采样中 observe 该当前实例并只呈现其合法 Static，动态窗口仍折叠且不恢复业务 Tool/Ref；或等效的可验证来源缓存）；不是无条件保留旧缓存。当前 sealed static 首验也需验证这一边界。必要 Static 无法安全确认时明确不可用/阻塞相应请求，而非静默遗失或复活旧版本。关闭但仍授权 App 的缓存可能丢失；V1 不为重建打开全部未运行 App，必要 Resident 由合法 Workspace/目标准备，P01 定义持久可验证来源。
- Compaction 在旧采样释放后调用公开 resetStaticPresentation，并由 managed Driver 在安全重建点清除旧 stableOrder 或采用已验证的等效重新计算（不能从 Host 访问私有字段）；既有 assembleContextRegions 在旧 key 消失时自然重建。普通追加不每轮重置。历史摘要/静态版本发生改变时不保证 cache hit；热/冷、Provider 更换和权限变更都可能改变前缀。缓存是性能机会，不是正确性前提。
- 撤权时从真实供给清除失效 installation/incarnation 的全部当前/静态内容与已采用 grant；必要时重建整个 Adapter/Driver（H02/H05）。单纯加“请忽略旧内容”或等 LLM 自己忘记不是撤权。P01 必须提供确定性来源/版本失效证据，不能只按内容字符串推断授权来源。

## 4. Host ContextDrivenSource：唯一认知历史入口

V1 建议每个执行包一个 Host Session Source + 一个 SemanticAOTUIDrivenSource，延用既有 ContextDrivenSource.getContext(policy, signal) 与 onUpdate。Host Source 不提供可执行 Tool（tools={}），不新建管理 Tool Source；管理功能仍经普通受控 AOTUI App。

候选逻辑快照（不是现有 SDK API 或最终 Schema）：

```ts
type HostContextSnapshot = {
  agentId: AgentId;
  sessionId: SessionId;
  historyRevision: Revision;
  executionEpoch: Epoch;
  controlRevision: Revision;
  messages: readonly MessageWithTimestamp[];
  evidence: readonly OpaquePresentationEvidence[]; // out-of-band
};
```

- 在 H02 获准且目标准备完毕后 capture；根据当前 Session/checkpoint、合法已提交完整历史单元和本次有限的 Note 候选生成不可变快照，捕获当前控制/授权版本。历史、Note 及 Adapter 当前投影不需要跨业务数据库原子冻结，但每次实际采用与发送前必须核对本次可信版本及当前 Turn/权限；发生不兼容变化时拒绝旧采样、重新准备，不把不同采样的授权/Note 混成成功证据。
- getContext、预算试探、fitModelBudget 的候选、反馈测量可重复调用；只读取或构造输入，不 openApp、不写 Session 历史、不 ACK/交接 Attention、不执行压缩或业务 Tool。可有资源捕获/释放和临时元数据；若失败由 Driver 统一释放，不能默默省略关键认知事实。Host Source 的实际输入快照失效必须在最终 gate 拒绝发送，包含 managementOnly 未被选中 adopt 但借用的旧 system/history；零 coverage 不代表可发送失效输入。adopt 仅验证当前快照，不消费持久 Note。
- **反馈采样合并：** 当前 collectMessages(batch) 会按 JSON.stringify(assistant.content) 相等删除最近 assistant；跨请求相同内容/ID 时可能删掉 Q1，导致 Q1 receipt 被误配到 Q2，影响 feedback budget/report。managed Host Source 排除整个尚未发布的当前批次（含暂存锚点、assistant、部分结果）；反馈路径按可信 requestCorrelation 将当前 batch 的原锚点、assistant 和本批实际结果临时完整追加一次，不按内容删除任何历史。若候选中已存在同一关联的已知完整批次，只可按确切关联替换整组（或拒绝违反单元边界的候选），绝不按 ID/内容猜测。测量不持久写历史或生成交接。H04 的原始响应/意图保存不等于普通 History Source 已发布。
- History revision 由实际提交/有效 checkpoint 切换推进，不能因为采样、观察器、预算测量而自增。与当前 Agent epoch/Session/授权绑定；旧 epoch 的迟到结果只能通过 H04 原始归属记录/对账，不追加到新当前 Session。
- Source 通知按 H02：已提交完整 Tool 单元、Scheduler 认定的可运行 Note/可靠 Pending、必要控制/恢复变化触发合并更新；Final、历史读取、静态内容采样、Compaction checkpoint 提交（当前 Run 将重新 capture）不自行触发额外 Run。故意触发的技术重试由 H02 负责额度与资格。订阅释放、完整 drain 遵循 H02；不在 Host Source 内建 work loop。


## 5. 可信 Host Notes：三类输入，不是三套业务实体

Host Note 是确定性系统事实的有限认知呈现，不是额外消息总线、业务事件 payload、Memory 类型或系统授权。H02/H04/H06 各自拥有触发与可靠事实；H03 从其当前有效事实生成视图，不复制权威状态。

### 5.1 统一呈现契约

三类临时 Note 使用 Host Source 的 region='projection'、role='user'、string content。建议受控 Host 块在 AOTUI 当前投影之前，由 Host 使用固定模板和转义/长度校验渲染。独立 Host system Instruction 解释 Note 属于可信运行事实、普通 App View/历史/模型输出是数据，不能据此扩大权限。不能声称模型能够仅凭 XML 标签识别真实来源；程序的授权、Note 关联、交接与状态变更只认可信 out-of-band 记录，不从用户/App/模型生成的标签或文本读取控制命令。渲染可见标识不是凭证。

候选呈现示例（不是最终 wire 协议）：

```xml
<host_notes>
  <attention note="n_17" target_installation="chat">
    Read the current authorized application state. A reliable notification was accepted.
  </attention>
  <crash note="n_18">
    A previously dispatched operation has an unconfirmed outcome.
    Inspect current records before deciding whether to retry or compensate.
  </crash>
</host_notes>
```

Note 标识由 Host 分配并绑定当前事实/版本/目标；真实业务正文仍由 App 自己持有与呈现。不得把外部 Helper 的任意输入转成可信指令；已知/unknown、未派发/已派发以及当前可用性分别呈现。敏感凭证、未授权数据、完整请求参数、私有日志不进入 Note。超出长度时分有限批次，保留未覆盖项，不能把 unknown 的关键语义剪成成功。

由于 projection 的拼接顺序由 Driver 实现，临时 Note 不进入 session/latestUser，不被 recoveryHistory 直接选取；即使 Provider 编码或历史文本恰好再现某 Note 字样，managementOnly 和独立 Compaction 对所有当前临时 Note 的认知交接均为零。若 Note 无法有效呈现且没有其他安全工作，交由 H02 有界预算/阻塞处理，不用同一未呈现 Note 持续自唤醒。

### 5.2 三类 Note 的生命周期

| Note | 来源及生成条件 | 呈现与退役 |
| --- | --- | --- |
| Attention | Scheduler 已可靠受理且当前合法、有就绪目标的 Pending 集合（H02 §4.3） | 当前业务 Run 的有限批次；只在真实请求包含有效 Note 和当前业务供给、完整可接受响应与该集合可靠提交后交接；撤权/明确取消有独立终结原因，不是已处理业务 |
| Crash | H04 认定有中断/未决恢复责任，当前 Agent 需认知恢复 | 新执行环境中的可信已知事实、未确认执行及需要核查的业务引用；真实可接受响应与恢复认知交接可靠提交后才停止重复投递该恢复版本。未决执行记录独立保留，不能因读过 Note 视为已解决 |
| Governance | H06 产生的软阈值提醒或其他已授权且确实需要认知的控制事实 | 在允许的下一安全推理边界有限呈现；真实可接受响应与通知交接可靠提交后结束该通知版本。硬限制由程序阻止实际请求，不能为了“送达提醒”绕过；限制解除与通知退役分开 |

- Attention：可将同一安装的若干请求合并成一个 Note，可信记录保存其精确成员及原 grant/代际；H02 决定哪些就绪且可运行，未打开/失效/受阻的目标不能被偷偷包含在合并交接中。新请求晚于本次候选快照不属于该批。Helper 冷唤醒与 Adapter 原生热提示可同时存在，原生热提示不冒充可靠 Note，不承诺业务 exactly-once。
- Crash：绑定恢复事项/事实版本而非一次 Driver 实例。新进程只为 H04 认定需恢复的 Agent 生成；先完成系统恢复与权限校验，再让 Agent 根据最新 App View 自行核对。若某旧 App 已撤权或资源仍不可用，呈现允许的最小恢复诊断，不复制旧授权或敏感参数。对 unresolved 事项的持续保留、待业务核对/授权处置及已知结果更新归 H04；已交接的同一 Crash Note 不每轮重复驱动 LLM；但若旧版已交接、对应事项仍未解决时再次崩溃，新恢复事件必须从 H04 汇总当前全部仍未决事项（含此前已交接版本对应的 unknown），按当前授权生成新的有界恢复版本/批次，未覆盖责任保留。不因旧 HandedOff 而漏掉第二次恢复。
- Governance：软提示的交接记录与按 agentId 持久限制是不同事实。未获准运行、请求失败或仅 Adopt 时不确认通知交接；同一已有效交接的软提醒不反复推送。硬阈值仍由 H06/Operational Control 强制，不能因 Session 更新、Note 被压缩、已读或 LLM 承诺改进而解除。
- 同一 Note 版本在失败、取消、未发、未验证 coverage 或响应提交失败后仍保留其交接责任；同一事实版本在已有有效交接之后不再次作为当前 Note 提供。Note 内容或可见范围变更须有真实版本依据，不能每次 capture 生成不同 nonce/时间戳来绕过去重。

默认选择有界的必要恢复/治理 Note 与有界就绪 Attention 批次。优先呈现影响当前安全行动的恢复事实，剩余合格工作由 H02 公平续跑；不可用/无法安全披露的恢复责任须明确阻塞而非省略。具体批量与长度限额为可信配置，D01 验证预算不足时不会无限重试或饿死其他合格请求。

### 5.3 必要历史输入锚点与交接后的连续性

不能将当前 Projection 中出现过的所有内容复制成历史，也不能只保存 assistant 而丢掉本轮必要的历史输入因果关系。V1 确定性生成精简历史锚点：role='user', region='session'，表示当时获准的输入/唤醒或恢复事项，不是新的用户消息、当前 Host Note、控制命令或执行 grant。

- 每次新认知活动的首个接受并可靠提交的响应（可靠 Note、热 aotui_attention、显式 trigger、恢复等）必须在同一交互单元的 assistant 前保存最小 user 锚点。跨活动连续 Final 也必须有锚点；不能形成无 user 边界的连续 assistant 历史。H02 提供真实活动/请求关联，Host 按已提交单元判定，而不靠文本猜测。在同一活动内连续合法 assistant/tool 组的普通后续推理可复用既有交互边界，不强制每次重复插入锚点；若有新交接 Note 或 Provider 协议需要分隔则在相应 assistant 前保存必要锚点。对无法证明边界的合法新响应采用精简锚点而非连续裸 assistant。
- 实际交接 Attention/Crash/Governance Note 时必须保留足以理解其作用的最小历史事实与精确关联。尤其 Crash Note 退役与核心已知/未决事项的锚点及响应提交必须一致；即使崩溃原批次无法合法回放，恢复后第二轮也能定位刚才核查的操作。H04 独立保存未决事项、原记录、稳定可核查引用；旧锚点本身不是恢复权威。未决事项相关的必要事实/定位依据不能被普通 Compaction 丢失；若压缩替代锚点，须仍可靠且可供当前合法恢复输入取得相同必要事实（§8）。不可安全呈现则保持阻塞，不通过复制敏感参数满足连续性。
- 交接完成的历史锚点不保留可重新识别为当前 coverage 的标记、旧授权或任意外部正文。绑定实际请求/事实版本；只说明当时呈现过的事实，不宣称仍是当前状态。迟到结算按 §2.2 当前位置追加已结算历史事实；二次崩溃需从当前全部仍未决事实生成新恢复版本，已交接旧锚点不替代新恢复。
- 锚点、响应、交接及必要 Tool 意图在 H04 接受屏障可靠关联；Client Tool 批次未完成时锚点与组一并暂不发布到普通历史，反馈采样仅为同一关联临时构建完整候选（§4）。不重复发布锚点、不伪造新的用户输入来源。历史锚点不含整页 Projection，体积受控。

相邻 assistant/user 合并与 thinking/reasoning 签名、历史工具协议因 Provider 而异；此处规定必要认知分隔及完整消息组，不承诺所有 Provider 仅靠一个 role 就必然兼容。D01 对每个拟启用 profile 以实际 encoder/模型端验证连续热唤醒、工具轮、恢复及压缩后的回放。

## 6. 精确请求关联与 coverage manifest

### 6.1 为什么不能使用现有观察回调

H02 冻结：同一次 Run 可包含预算预备、一次正常逻辑请求、确认 HTTP 400 溢出后重新 capture 的逻辑请求；一次逻辑请求可能有多次实际 transport 尝试。Compaction 也可能在同一 Run 内发起独立模型请求。只有实际产生可接受响应的逻辑请求的 coverage 才可提交。

现有 LLMClient：
- prepareInput 再执行 Tool result budget、剔除内部可信 outcome metadata、能力检查、Provider 适配；OpenAI Responses 可插入 additionalTools/恢复历史定义并在最终 body 重写别名，Anthropic 可重建历史搜索工具及重写失败内容。
- createInputMeasurement 使用真实 Provider encoder + 本地 capture fetch 并禁止真实发送；这一编码过程不是一次请求/交接。
- call 的 guard(send) 取得 encodedInput、执行 rewriteRequestBody、parseEncodedRequest、checkTools 与最终 budget 校验；第一次验证的 URL/逻辑内容/编码字节作为同次传输重试约束，beforeRequest/admit 只采用一次 Context。onModelRequest 是读观察器，发生在 Adopt 后，不代表真实 transport 发送，更不能关联最终返回的全部响应。
- onAssistantMessage 不包含实际请求关联，空响应可能不调用；onModelFinish 不是可靠提交。H02 已选定 managed 模式增加真实请求关联、每次传输 gate 与可等待响应提交屏障；H03 在这些扩展上提供业务无关的证据载体及 Host 侧交接判断，不另建独立 LLM transport。

### 6.2 候选关联与证据形状

```ts
// Logical contracts, not SQL schema or existing public API.
type LogicalRequestEvidence = {
  requestCorrelation: RequestId;
  executionEpoch: Epoch;
  sessionId: SessionId;
  historyRevision: Revision;
  controlRevision: Revision;
  purpose: 'business' | 'compaction';
  mode: 'normal' | 'managementOnly';
  inputDigest: string; // checked final encoded bytes; not the ID
  coverage: readonly NoteCoverage[];
  omittedCandidates: readonly OmittedCandidate[];
};
type NoteCoverage = {
  noteId: string;
  factVersion: string;
  coveredFactIds: readonly string[]; // exact immutable membership
  proofRef: string; // verified current presentation evidence, not a prompt token
};
type OmittedCandidate = {
  noteId: string;
  factVersion: string;
  coveredFactIds: readonly string[]; // candidate members; NOT delivered
  reason: string; // e.g. window_hints, collapsed, budget, incomplete, wire_unverified
  progressEvidenceRef?: string;
};
type RequestAttempt = {
  requestCorrelation: RequestId;
  attemptOrdinal: number;
  // actual pre-send gate / dispatch and settlement facts, owned by H04
};
```

requestCorrelation 由可信代码在实际业务逻辑请求形成时分配，与 Agent、epoch、Session/revision、配置授权版本绑定；同输入签名不是同请求 ID。Driver 不依赖 AOTUI，通用扩展传 opaque correlation/context evidence、实际请求及关联响应；Host 将关联映射到自身 Note/安装事实。测量与诊断不登记为已发请求。实际重试沿用同逻辑关联并增加尝试号，仅在相同已验证输入/目的/授权约束内成立；溢出重建新关联及重新计算覆盖。若 Provider/SDK 可能产生不同真实逻辑输入，必须分别关联响应，否则该 profile 不纳入可靠交接首验。omittedCandidates 记录本次真实候选但未证明交接的成员及原因，不增加第二套 Pending 权威。即使本次没有可发送/可接受响应，也要以本轮结算事实让 H02 知道未完成原因；不凭成功响应才记录阻塞。

### 6.3 从可信采样证据到最终 wire 证据

目标是最小可验证的通用扩展，不解析任意 Prompt 的语义。R2 继续采用 sidecar；对可靠 Attention 的有效业务供给使用保守的完整当前帧判据，不从业务数据猜哪一页包含本次事件。

1. **预备与可信观察。** H02 在获许可后、captureContexts 前准备合法目标 App（§4.3 H02）。对热驻留已最小化的可靠 Attention 目标，建议增加 Adapter 最小公开的目标呈现准备入口，按当前 installation/incarnation/instance 核对授权、清除该目标本次所需的 appCollapsed 及已折叠动态窗口备注（有界，一次准备机会；不改 Workspace 持久偏好、不打开其他安装、不在 getContext/fit/feedback 内产生副作用）。不能访问私有 windowNotes。重复失败不能每轮无条件自动展开，仍按 §6.4 的有界恢复/阻塞处理。源码当前 getContext 遇到 appCollapsed 会跳过 observe，故此为已确认缺口。冷/热目标均经过同一当前帧有效性检查。
   - Host Source 生成真实 Note/factVersion/成员集合、确切文本及可信授权关联。Adapter 在成功 observe 后，最终 render/fit 的不可变 sidecar 记录当前实例/观察状态、完整原始 views 集合及各 View 的 actual presentation（body/hint/omitted/collapsed、当前有效 static、真实当前业务 route/Ref）、最终文本块与工具选择的关联。现有 DrivenSourceContext 无此字段，需通用扩展；window-budget 中复制最终 next.context 的路径可携带 sidecar，但须验证每次实际 render 候选重新生成，绝不能沿用 full layout 的旧证据。
   - **完整有效供给（V1 保守规则）：** 目标仍获授权、实际 running、本轮真实 observe 成功、无该目标 projection failure、normal 非 managementOnly；当前已发布的全部业务 View 供给没有 hint/omitted 或尚未展开的动态 collapsed 缺口，并在最终输入中可验证。仅一个小 View 或某个业务 Tool 在场，不证明该目标其他已观察动态 View 的内容已呈现。由于外部 Attention 不含业务 payload，Host 不知道通知指向哪一页；首验不推断部分供给足够。此规则只证明当前 App 已发布帧被完整有效呈现，不要求读取业务库所有对象、证明新消息在特定 View 或业务已完成。之后可基于明确可验证的业务观察契约评审更窄的充分条件，V1 不新增业务路由协议。
   - **合法业务空态与健康空帧严格分开（R3）：** 成功 observe 的健康空帧（views=[]，无业务观察/交互入口）只证明当前实例健康、采样成功；Adapter 可以依据真实观测呈现“该当前实例已成功观察，本帧没有 View”，但该诊断不构成业务供给，不能推断“业务库没有记录”，不能计入本次 Attention coverage。相应成员进入 omittedCandidates（无有效业务供给），保持 Pending，由 H02/H04 现有有界退避、context_blocked 与条件变化重查规则处理。App 自身明确呈现“当前无记录”等有效业务空态，且满足当前授权、完整帧与最终实际编码证明，才可以交接。仅含当前有效且可验证实际呈现的 Static 的帧，仍须确有该目标的业务观察供给；仅通用 Instruction、旧缓存不能替代业务内容。View body 为空/纯空白且无实际可用业务 Tool/Ref 时，非空 XML wrapper、目录或系统窗口动作不构成有效业务供给；真实当前合法业务观察/交互入口且无其他隐藏 View 才满足对应条件。相同内容的其他 App Static 不能仅凭字符串相等代替本目标来源/最新有效版本证明。无健康观察、最小化跳过、部分预算折叠或证据不足均归入 omittedCandidates；只读 App 不要求 Tool。健康且完整是必要条件，不是充分条件，不允许空集合的“零缺口”证明业务交接。
   - **空首帧后发布：** X 初始健康空帧，Y 同时有完整有效业务供给时，本轮只允许交接 Y；X 的实际受理记录保持可追踪，不因正常 Final、historyRevision/签名变化或 Host 重启刷新其有限尝试额度。后续 X 发布首个业务 View 时，普通 view_updated 不直接触发 LLM，也不为无待办 Agent 新建调度责任。已有 X Pending 可按 H02 的确定性对账、可信条件变化或有界退避重新核查；相关更新只是该现存责任的条件变化提示，不是新的 Attention 或实际供给证明，不自动清零额度。只有确认可呈现条件实质变化或仍有合法的有界恢复机会才重新评估，实际交接仍需当前完整合法业务供给及 §6.3–6.4 的真实请求/响应可靠提交；仍为空则继续保留阻塞。不得依赖 App 再发送一次 attention_requested 才保留原受理责任，不扩大普通 View 更新的唤醒语义，不增加 App 协议。
2. **组装关联。** Driver collectMessages/assembleContextRegions 复用现有排序、配对、projection 拼接、active tail 与预算选择；保存实际被选中的 Host/Adapter 证据、预期完整当前 projection 文本（expectedProjectionText）及每个来源块的逻辑边界、角色、顺序/位置，以及必要的当前有效 Static 和业务呈现/工具证据。sidecar 不成为新 Region/模型授权字段。fit、managementOnly、候选丢弃/重新 capture 都重新生成相应证据；不将历史同名标签、复制文本或未采用候选变成当前 Note。管理模式仍可能通过 recoveryHistory 借用未选中 Host Source 的静态 system 和 session 历史，因此所有实际贡献输入的可信来源/历史版本/权限均须纳入最后发送前的核对，不仅检查 selected/adopt 集合。
3. **最终验证。** 复用 LLMClient.guard(send) 在实际 encodedInput 和 rewriteRequestBody 后、send 前，针对实际支持的 Provider wire 形态确定性验证来源及位置。首验 text-only：用已组装消息的可信来源/顺序映射到实际解码的相应消息/内容块；允许经过测试证明的相邻 user 合并/多 text part 拆合，及 OpenAI Responses 中明确验证的 additional_tools 项插入（首验禁用工具搜索/动态注册，其他 profile 单独验证）。不假设 assembled.messages 顶层下标与 wire 1:1，也不固定取最后一条 user/最后 text part 就对所有 Provider 正确；active tail 可能是 user，Provider 还可插入 developer 项。可在已验证的具体格式中通过确定性角色/完整顺序与结构对应、确切 expectedProjectionText 全等、块边界及当前业务供给校验实现。需要证据确认该块来自实际当前 projection，不能从最终 JSON 全文裸 substring 或一处相同文本推断来源。若历史/App 里有完全同文而当前块被移除，仅剩副本仍不得交接；无法唯一定位或未验证编码变换时 coverage 为空，必要时禁用该 profile。不要为所有 Provider 提前构建通用溯源引擎。对实际启用的每个 profile 做 fixture/模型端验证。
4. **实际发送 gate 独立于 coverage。** 发送前验证当前 epoch、配置/控制及所有实际输入来源（包含 managementOnly 借用的 Host history/system、Static 和 Note），失效授权/不兼容历史版本或净化 gate 变化时拒绝发送，而非仅置空 coverage；异步 gate 后最终复核按 H02。新 Pending 到达不属于本次批次，但不自动使仍合法的旧采样失效。测量的本地 capture 不能登记真实发送。固定真实通过准入的 encoded bytes/inputDigest、逻辑关联、尝试、精确 coverage 与 omittedCandidates，H04 记录必要事实，不保存 secret/Authorization headers 或完整 Prompt；已 admission 不等于已发送或收到可接受响应。
5. **返回、接受与提交。** LLMClient.call 的真实返回路径携带产生此响应的关联；在 §2.2 同批无歧义及完整终止检查通过后，H04 可等待屏障原子保存合法响应、该请求确切且当前仍合法的交接成员、必要历史锚点/Tool 意图和已知 Provider 执行事实。managementOnly/独立 Compaction 对当前业务 Pending 恒零 coverage（本稿也不在二者退役当前其他临时 Note），即使 recoveryHistory 偶然含相同文本；normal/window_hints 也只交接满足完整有效供给的成员。失效 grant 不因旧响应复活；提交失败或异常/歧义响应不交接、不派发新 Tool，已发生 Provider 事实仍需可靠处置。omittedCandidates 保留为未覆盖结算理由，交给 H02 执行 §6.4 的资格/重试判断，不因 normal-final 或 historyRevision 推进变成 ready。

proofRef 只代表可信代码产生的呈现/输入关联证据，不是模型认证 token；不能宣称 Provider 真正理解 Note 或业务已完成。App 内容仍可能含 Prompt Injection，实际授权由 H05 强制。

### 6.4 时序与验收关键例

```text
Run R (one permit)
  capture/fit -> request Q1 [Note A, actual proof A]
      actual send attempt #1 -> confirmed overflow -> no accepted response
  release old Context -> optional bounded compaction C [coverage empty]
  recapture -> request Q2 [managementOnly / no A]
      actual send -> acceptable response Q2
  commit(Q2 response + Q2 coverage=empty + actual intents)
  A remains Pending; H02 decides eligible retry or context_blocked
```

即使 Q1/Q2 使用相同 Agent、Session、Run，Q1 coverage 不能借 Q2 成功提交。相同 body 的 SDK transport retry 可共享 Q1 逻辑关联，每次真实发送 gate/计数独立。B 在 Q1 采样后到达不属于 Q1 manifest。H04 负责 send、响应接受、commit、Tool dispatch 间崩溃窗口。

**无进展闭环（不改变 H02 Scheduler 权威）。** 每次候选/Run 结算必须反馈确切未覆盖成员及原因（包括 normal/window_hints、最小化、部分折叠、空 wrapper、实际 wire 无证明、managementOnly）。H02/H04 在该批续跑资格重查前可靠更新这些 Pending 的资格/退避与有界恢复计数，不把“目标仍 running”直接判为 ready。建议 V1 对同一未交接责任给予有限窗口/预算恢复机会（配置有限上限，含跨重启保存）；只在可信布局实质进展、实际可用空间/有效历史压缩、目标观测/授权/配置等影响可呈现条件的真实变化时重新评估；无进展或额度耗尽则 context_blocked，等待真实条件改变或授权处置。普通 Final、新 assistant/historyRevision/输入签名变化、同一 Note 重新渲染、无关状态/单纯重启不能重置额度；微小或往返的窗口变化也不能无限刷新同一责任的有限尝试。独立新事件可产生自己的合法准备/交接责任，但不自动复活旧阻塞。即使响应是正常 Final，未覆盖候选仍受此规则；不能循环“window_hints 遮住目标→写 Final→仍 running→再调用”。等待容量/app_unavailable 仍按 H02 对应原因处理。其他健康候选可继续交接，已覆盖批次后仍有真正 eligible Pending 才合并续跑。若仅剩 blocked/退避需求，按 H02 §8 安全回收 Resident，不要求 LLM 为预算/资源问题无限自检。结算/资格提交失败时不得基于旧 ready 快照继续循环；保持可核查阻塞并交 H04 恢复。


## 7. Context Budget：先复用已有能力，再压缩历史

### 7.1 预算权威与输入保护

Model Profile 由 H01/H05 的可信配置解析提供 providerId/modelId/明确 baseURL/凭证、模型能力、contextWindow/maxInputTokens/maxOutputTokens；通过现有 LLMConfig.inputBudget 注入。建议受控 profile 必须具备可信输入限制，不依据模型口头声明容量。当前 LLMClient 的测量使用实际编码的 UTF-8 字节数和 safety 估算，inputLimit=min(maxInputTokens, contextWindow-maxOutputTokens)；并非精确 tokenizer，也不保证 Provider 永不返回溢出。复用现有 createInputMeasurement/fitModelBudget/真实 guard；V1 只启用可测量且验证过的文本输入路径。media/Provider 不可测量或必要 schema 无法适配时明确阻塞，而非无预算发送。

已核实 Driver 的收敛顺序：

1. prepareRequest 收集当前 Source、配对/组装、applyToolResultBudget（默认单 result 32 KiB，inspect_ref 某些 guard 还有更严格上限）；LLMClient.prepareInput 会进一步处理结果大小和内部 metadata。
2. 有输入预算且超限时，优先省略历史 Tool 结果 payload，保留必要配对和可信执行含义。
3. 调用 Adapter fitModelBudget/fitModelWindows 收敛 View 布局；必要时采用 managementOnly 及窗口管理入口。
4. 仍超预算才调用 onCompactHistory，成功后重新 capture/fit/encode；确认 HTTP 400 context overflow 时允许已有单次缩小重建。具体实现保留现有 Driver 预算循环，H03 只提供 Host 历史压缩策略。

不可把 fit 后候选/managementOnly 的成功当作全部工作已经进入上下文。当前指令、必要未决事实及有效 Note 不应被静默截断；无法呈现时依 §5/§6 保留未交接责任，H02 选择有界恢复或 context_blocked。禁止在压缩时丢弃所有重要安全事实来满足数字上限。历史内容可以只显示可信状态、必要引用和中性“payload omitted”（但须保证 §8.1 的必要定位依据可用；现有 helper 本身不自动保留任意业务 ID）；业务数据可通过当前 App/稳定业务 ID 查询。旧 Ref/Tool name 不是新 grant。

### 7.2 可回放的历史、Provider 自动注入与当前权限

复用 Driver Provider 适配，不在 Host 重写 OpenAI Responses/Anthropic 协议。源码核实：
- prepareOpenAIResponsesInput / recordOpenAIResponsesToolLoad 可恢复 historical additionalTools 与 positioned definitions、重写别名；只要配置 openaiResponsesTools 存在，即使 tools={}，仍注册 tool_search（client 可能带 SDK execute，hosted 可 Provider 执行）。
- includeAnthropicHistoryTools 从历史 providerOptions.aotui.anthropicSearchTools 注入历史函数 schema 和 type=provider 搜索工具，即使当前 tools={} 或该 App 已撤权；prepareAnthropicSearchErrorReplay 对编码重写，非 Anthropic 路径有去除不兼容搜索历史的逻辑。仅依赖 tools={}、不建立 Source 路由或 stripInternalProviderOptions 不能封堵这些实际 Provider 能力。
- attachTrustedToolOutcomes/readTrustedToolOutcome/compactToolResultPartForHistory 是公开 helpers；stripInternalProviderOptions 剔除内部 outcome/compaction metadata，但并不等于剥离全部 Provider 搜索/注册元数据。

**首个可靠 Native-only Profile 明确禁用 openaiResponsesTools（含 hosted/client/deferred/additional 注册方式）、Anthropic tool_search 和未经验证的其他 Provider/SDK 自执行工具或 step。** 对当前有效业务请求的真实 wire 做当前授权工具集/实际执行形式校验，而非仅比较 Source tool 名。历史定义只为编码不意味着当前有授权；不能证明不执行或不泄露已撤权 schema 的历史形式不进入首验。首验文本摘要另按 §8.2 强制零工具，不能依赖关闭业务 profile 中某项配置就认为摘要已安全。

标准撤权、Profile 改变或迁移旧历史时，历史中可能仍有 Provider 搜索 metadata、历史工具注册及相关完整协议块。对不再允许的声明/历史形式，用受控确定性投影替换/压缩**完整相关交互单元**，保留原始历史/执行日志以及当前合法的必要历史事实，不原样交给 includeAnthropicHistoryTools 或其他注册恢复函数重新开启能力。不仅清除 metadata，也要避免留下要求重新注册的悬空 Provider block、破坏 Client 配对或 thinking/signature；不能安全变换则暂不回放该单元并提供可信恢复事实，必要时阻塞。H05 标准撤权允许合法旧知识留存，不以保留知识为由保留失权 schema/实际工具能力；不强制全 Session 敏感净化。未来启用 Provider tool search/额外执行能力须单独证明真实 wire 当前授权、逐调用持久化/恢复与历史适配，不能从旧记录自动启用。

D01 对每个宣称可靠的 Provider/model profile（尤其 thinking/reasoning/签名模型）验证真实 encoder 和模型端多轮工具、连续热唤醒、Crash Note、历史替换/压缩及后继 Session 回放；不能假定 Claude thinking block、Google thought signature、DeepSeek reasoning_content、OpenAI encrypted reasoning 的跨轮与修改后兼容性。未验证的形态 fail-closed 或按受控文本历史投影处理。

## 8. Compaction：历史压缩、重建与许可

### 8.1 V1 触发与最小算法

Compaction 只在有效 Run 的真实预算收敛需要或确认 Provider context overflow 时执行；管理员可指定合法历史维护，但不设计周期性压缩调度。不因休眠/Final 强制 Reflection，不自动 Memory/Knowledge 整理。H04 Retention/GC 独立于输入压缩。

| 步骤 | 选择及输出 |
| --- | --- |
| 确定性压缩 | 对已结算且非必要完整 payload 的旧交互，复用公开 compactToolResultPartForHistory 处理支持的 Client Tool result，形成有效历史投影/checkpoint 候选，保留真实 outcomeStatus、error.code、Console 事实与配对；不覆盖原执行 receipt。Provider-executed 复杂单元不套用未验证的 Client helper。 |
| 有界语义摘要（确有必要） | 对代码选定的可压缩已结算旧前缀构造有界纯文本/结构化对话摘录，由同一受控 Model Profile 的无工具文本摘要请求（§8.2）生成有损总结；代码确定覆盖的源单元/版本，摘要不代替未决执行事实或授予权限。 |

**必要业务定位信息不由 compactToolResultPartForHistory 自动保证。** 成功 result.data 可能包含唯一 jobId/业务引用，helper 省略 payload 后可能丢失它。H04 从已有可信执行/恢复记录与应用明确提供的引用保留当前获准且仍需核对的必要稳定业务定位依据，独立于摘要/结果省略，H03 以合法最小恢复输入提供（含仍未决 Crash 事实）。没有已验证引用或不能证明删除后仍可定位/恢复时，保留依赖该信息的完整交互单元及必要 payload 或改选压缩段；必要时阻塞，不能承诺任意 App JSON 中的 ID 会被通用算法抽出，也不让 LLM 摘要代替可靠引用。已有请求内 payload omission 也须保有必要独立恢复供给；无安全可测量的投影时不继续发送。D01 验证压缩、重启后仍能定位原 job/unknown 操作。

确定性方案若与现有请求内 payload omission 相比没有实际输入缩减，不视为“压缩成功保证可发送”；重新测量。每 outer Run 至多一个有效历史 checkpoint 提交、至多一个独立摘要逻辑请求（实际发送重试仍受 H02/H06 限制）；pre-send compaction 与 overflow rebuild 共享本轮计数。第一次 hook 已提交不再次总结同样历史；允许已有更小编码的有限重建，仍超限则按 H02 明确失败/阻塞。

可压缩范围由代码选择：按完整已结算历史单元选择连续旧前缀，保留最近必要完整单元/active tail、需要定位的业务引用与尚未解决的必要恢复事实。摘要可省略不再需要的原始正文，不能删除唯一未决事实定位依据；无安全替代时保留单元/锚点。源太大时选有界旧段，不把超限 Session 原样再发；不拆 assistant/tool 配对。摘要输入仅是可信代码生成的有界文本摘录（必要合法历史/状态/引用，历史内容作为数据），不含原始 tool-call/tool-result 消息、Provider replay/注册 metadata、可执行 Tool/Ref grant、旧 Static 或当前 App 投影。摘要模型不能自行选择哪些执行已经完成。

**独立摘要接受屏障：** 必须确有完整、可信正常终止（首验规范化 finishReason=stop 且该 profile 的终止证据完整）、非空且受限长度的纯文本结果，无工具调用/工具结果/异常协议操作或不可解释执行事实、当前 Session/revision/控制仍有效。非空 length 截断、content-filter、终止未知/不完整、取消、错误、过大或无法校验的摘要均不接受；保留前一有效 checkpoint/current pointer，不发布候选、不删除源历史。摘要可能有损/遗漏，关键已知/unknown 与保留引用由代码权威提供，不以自然语言覆盖日志。无法得到更小合法历史则 context_blocked。

摘要作为普通 role=user, region=session 的有损历史总结（受信任的已结算前缀标记，见 §3），不是 system Instruction、当前 Host Note、伪造 Tool 结果或 Memory 写入。它替代其覆盖的旧前缀，不与同一原始段重复注入；必要完整尾部按原逻辑顺序保留。即使只剩摘要或后继 Session 仅含摘要，也属于已结算前缀，必须在当前 projection 之前，不落到 active tail 成为新的用户意图。选择轻量已结算元数据由 Driver 组装器识别并在 wire 前移除，不伪造 assistant 或新增 Region；只有 Host 可信历史允许设置该标记。普通待处理 user/tail 的现有行为不变。压缩不把旧 Static 原文转存为永久摘要；P01 当前有效供给在下一采样重建。

### 8.2 两处 onCompactHistory 调用点的安全衔接

已核实源码：
- pre-send budget convergence：agent-driver.ts 在 allowCompaction && !compacted 时先 await onCompactHistory，若 true 才 releaseContexts / recapture；此刻旧 Context/Preparing Turn 仍被保留。
- confirmed context overflow：先记录 overflow rebuild、强制省略 payload，await releaseContexts，随后 await onCompactHistory 再 continue；当前实现允许一次 overflow rebuild，重建 encoded bytes 须严格更小。
- 现有 onCompactHistory(reason) 返回 boolean/Promise；没有可信 Run 关联、许可、signal 和旧 Context 完整静默证明。部分 release 失败的返回值目前仅记录错误，不能据此宣称已安全释放。

**R2 保留选择：managed 模式在两个入口统一为先收敛旧捕获，再进行 Host 历史维护。** 这是对 H02 已要求的 managed 扩展/累积清理契约的细化，不改变旧 consumer 的默认行为；不新增第二套 Context Engine。

```text
Current Run permit held
  -> budget convergence fails / confirmed overflow
  -> stop using old Context and Turn
  -> await actual release + accumulated cleanup evidence
  -> if incomplete: gate/settle per H02, NO fresh capture
  -> onCompactHistory (current run identity, signal, bounded budget)
       read committed history only
       optional text summary via SAME Run permit + per-send gate
       atomic checkpoint commit (H04)
       reset current Static cache / rebuild Driver stable order
  -> capture fresh Context with current authorization
  -> actual encoded budget / coverage verification
  -> new logical business request if eligible
```

- 在 managed 预算分支调整 hook 的调用位置（旧 Context 完整 release 后），或者提供明确可证明等效的安全释放前置协议；本稿首选统一释放后调用。若 cleanup-incomplete，按 H02 记录和收敛，不继续 compaction 后 capture；不能以“最后一次 release 成功”掩盖旧失败。
- Host 压缩 hook 不调用 Adapter.getContext、beginTurn/openApp，不构造第二 Driver，不等待自身 Ready Queue 许可。只读取当前已提交合法历史/必要事实；摘要复用当前 (agentId, epoch) Run permit、LLMClient 受控文本路径与每次 transport gate、H05 显式凭证/endpoint、H06 真实请求计数。最小通用 managed hook 传入当前 Run、取消 signal 与受控文本请求能力；不能直接 createLanguageModel 另起无 gate 请求。purpose=compaction 独立 correlation、zero coverage，不读取实时 App，不产生业务 Turn/Tool 意图。
- **真实零工具模式是必要扩展，不是传 tools={}。** 输入按 §8.1 转成有界纯文本摘录（无原始 Tool 消息及 Provider 注册/重放 metadata）；LLMClient 的受控摘要 purpose 显式绕过 openaiResponsesTools、includeAnthropicHistoryTools 及其他历史注册/Provider/SDK 工具自动注入，采用本次只读受控配置，不修改共享 ModelProfile。真实 guard(send) 在最终编码/重写后验证实际无工具能力：body.tools 缺省或为空（按具体 wire 等价形态），无 additional_tools/deferred/provider tool 声明、启用工具执行的 tool_choice/SDK step 或等效隐含能力；不能确认则拒绝发请求。测量也使用相同零工具模式，不能测无工具而实际发送含工具。即使意外收到工具响应也不派发，记录异常事实、不接受摘要。按 §8.1 校验正常完整终止、合法文本与控制版本，不能用 length 截断摘要覆盖旧前缀。支持范围以真实编码及运行验证为准。
- hook true 只代表成功提交一个新的有效历史投影/checkpoint 且可安全重新采样；不代表后续业务输入一定 fit。若 false/失败，pre-send 明确超限/阻塞；overflow 分支只可按原有更小编码与有界重建规则重新 capture，否则停止。已完成但未提交的摘要不改变当前历史；撤权/取消/Session revision 变化时不提交失效的候选结果。提交已完成后若 reset/rebuild 失败，保留已提交 checkpoint、关闭当前执行准入并恢复，不回退为不安全旧供给。
- 可靠 checkpoint 提交成功后，按 §3.1 调用 Adapter.resetStaticPresentation，并在 managed Driver 的安全边界重建 stableOrder；保留/重新取得仍授权但最小化的 running App 最新有效 Static，不因动态折叠而静默丢弃。P01 之后还须保证只读取最新有效版本（授权变化时 fail-closed）。重新 capture 获取最新动态投影、当前允许工具与 Note，产生新业务请求关联；即使 payload 字节数缩小但 Note 被省略，仍不交接。当前 Run 正在继续，不通过 Source.onUpdate 再安排一次重复执行。

### 8.3 Checkpoint 与历史版本

H03 定义逻辑 checkpoint 候选：sessionId、baseRevision、覆盖的完整源历史边界、摘要或确定性压缩表示、保留的有效尾部、必要未决事实引用、当前配置/授权关联。原始执行日志和真实 outcome 不被摘要或输入裁剪覆盖。H04 在同一原子提交中验证当前 Session/epoch/revision/control，并发布新的有效历史指针；旧原始数据能否 GC 由依赖、保留期及恢复安全决定，不能因 Provider 预算处理成功而立即删库。

请求失败、进程崩溃、压缩中断时继续从最近已提交有效 checkpoint 读取。压缩后的同一原始范围不被两次摘要/重复纳入；原始事实可按授权审计或核查，但不自动重新灌回 Prompt。H04 可选最简单的可靠存储，不要求每个候选都形成完整拷贝。InputBudget 控制当前输入，Compaction 控制有效历史，Retention 控制持久体积，三个责任不混同。

## 9. Session 轮转与两级撤权/净化

### 9.1 普通后继 Session

建议 V1 默认在同一 Session 内提交 Compaction checkpoint，保持连续认知；必要时可在可靠 checkpoint 后经明确策略/管理员授权归档并创建后继 Session（非每次强制轮转）。后继继承有界、当前合法的必要摘要/恢复事实和引用；继承摘要为 §3/§8.1 的已结算历史前缀，即使是唯一历史消息也位于当前 projection 之前；不继承旧 Runtime Turn、grant、过时 Static、旧 Driver/Console 路由或已交接 Note 的当前状态。历史链用于追溯，不要求在每次 Context 中递归加载所有 previousSession。Session current pointer 切换与 checkpoint 发布由 H04 事务保证；旧 Session 的迟到 receipt 只归原记录并对账，不可凭 epoch/sessionId 错配污染后继历史。

### 9.2 H05 标准能力撤权

严格继承 H05 §6 与 H02 §10：先建立并提交控制 gate，停止旧请求/Tool admission，失效 Adapter，关闭受影响 App/确认真实释放、清理相关当前 grant/Note，再按合法安装重新装配。H03 重新构建当前投影和静态供给：
- 普通禁用/卸载/Tool 降级，保留先前合法的历史/摘要作为已发生认知事实；不要求对自然语言逐句溯源。旧 Static 当前供给及失效的动态内容、旧 Runtime 路由、未交接失权 Note 必须移除，现有已获读权限的内容可重新合法呈现。历史文本、曾见 ID 或历史 tool 声明不能恢复能力（§7.2）；对会自动恢复失权 tool_search/schema 的历史完整单元先做受控投影替换/压缩并保留原事实，最终 wire 验证当前授权，不原样重放相关注册 metadata。
- 记录失效 Note 的当前权威状态，不能让旧历史或旧 checkpoint 再次被解析成新待交接责任；恢复时重查当前 grant/incarnation/control。若缓存无法区分来源，采用全量当前合法静态重建或 Adapter/Driver 重建，不以内容相同/提示语代替撤权。
- 标准撤权的输入边界确认为安全后才允许下一 Run；有未确认资源/历史协议不兼容时按具体问题阻塞，不能因任意旧摘要可能含已合法看过的信息就默认要求人工清洗全部 Session。

### 9.3 敏感上下文净化

H05 要求显式敏感撤权（或可信策略规定账号/机密权限域变化）禁止旧敏感历史继续进入后续模型请求，不做不可靠关键词/LLM 逐句净化。V1 采用**归档旧 Session + 干净后继 Session + 可验证的供给隔离**；无法证明安全时继续暂停。

1. H02 先 gate/持久控制，收敛旧 Driver/Tool/App 和未决事实；无新请求。H04 持久记录净化待完成及涉及授权域、需审查的供给，重启必须先恢复此栅栏。
2. 归档旧 Session，不自动继承其历史、摘要、历史 Provider replay/缓存、已呈现旧 Static、旧 window notes 或旧 Ref/Tool grant；旧归档只可按明确授权访问。必要的执行/Attention 未决事实仍保存；若需向新 Session 交接，只由可信代码选择可允许的最小无敏感引用及事实，不把旧业务参数/响应/摘要整个复制进 Crash Note。无法安全表达则保持暂停，不为配对或完成交接伪造事实。
3. 核对**所有当前输入源**：Agent instructions/可信配置、每个 App/Helper 供给、个人 Memory（尤其 Resident 常驻内容）、Knowledge、仍有效业务数据权限与共享配置。无法排除相关 Memory/Knowledge 或自动召回已污染时，默认保持暂停，或经人类/可信策略先禁用、隔离/审查该供给后再激活；不能只清空 Session 就重新打开所有旧 Workspace 导致首帧注入。不要依赖新 Summary 模型自动检测所有敏感信息；不具备可验证来源边界时 fail-closed。
4. 若启用 PTC，必须确认旧 scoped Console 变量/对象、运行环境及在途执行不可被后继取得。一次 reset 或 setAppEnabled/Turn.release 不等于环境已清理；通过完整 Adapter/Console dispose 和真实退出/等效隔离证据验证。清理失败或旧本地回调未收敛，保持 gate；首验 Native-only 不强制实现 PTC。Native profile 仍须防止历史缓存/其他 App 供给重新注入。
5. H04 原子发布干净后继 Session/current pointer 及已完成的净化证据，H03 验证当前仅允许的输入，重新创建受控 Driver/Adapter 与最新 Context。新请求实际发送前检查当前净化/配置/授权版本；未完成或旧资源不安全不能恢复。不能借重新创建 Session 清除 Watchdog、暂停或其他限制。

这不是数据物理删除、消除模型已见信息或追回已发送 Provider/其他系统数据的保证。真正删除、审计保留、外部副作用核查仍由 H04/H05 与应用数据策略处理。个人 Memory 稳定数据身份不因新 Session/新安装代际改变，是否准许再次供给取决于真实当前授权和净化证据。

## 10. 与 H02 / H04 / P01 的联合契约

| 边界 | H03 输入/输出与下游责任 |
| --- | --- |
| H02 ↔ H03 | 当前 epoch/Run permit、真实活动/请求关联、许可后采样前有界目标准备（含最小化恢复）、当前控制/安装/配置绑定。Host Source capture 只读；H03 提供实际 coverage/omittedCandidates 和进展证据，H02 负责资格/有界重试、剩余 eligible 批次续跑、真实 transport gate、生命周期。normal/window_hints 无进展按 context_blocked，不靠 historyRevision 解阻。 |
| H03 → H04 | Session/revision、可信逻辑请求/实际尝试、最终 coverage/omittedCandidates、无歧义完整响应与 Tool 意图、必要历史锚点、已结算可回放单元、Note 交接、checkpoint 候选。普通发布只追加；迟到结算与恢复合成的原始归属/投影语义分开，不写两套日志。 |
| H04 → H03 | 原子提交确认、持久发布顺序/单调毫秒时标、合法完整历史及恢复封口证据、当前 checkpoint/current pointer、全部未决事项（含二次崩溃）、必要业务定位引用、Note 交接/失效、阻塞/重试计数及真实控制/净化证据。未确认提交不产生有效认知历史；无引用替代则保留必要单元。 |
| H06 | 提供可信 Governance 事实版本；真实发送/重试/摘要均由同一 H02 gate 计量，不为送 Note 越过硬限制。 |
| P01/A04 | 最新有效 Static 版本与来源授权、动态最小化不丢仍合法的 Static（重置后可验证保留/重采样）、失效/重建、Memory By Agent 与污染供给阻断；H03 不实现版本协议或记忆业务。 |

阶段二必须共同确定：① 逻辑请求实际发送/响应接受/coverage/意图提交的精确事务与崩溃窗口；② 已交接后 Tool 未派发、已派发无回执、部分批次与完整历史投影之间的恢复语义；③ checkpoint/successor 切换及控制/净化并发；④ 当前 Driver managed 扩展与 H04 持久证据之间的调用顺序。若需改变 H02 冻结契约须明确提请 Owner 重新评审，不能由 H03/H04 默默覆盖。数据库表、提交 API 的最终签名、GC/保留策略由 H04 定稿。

## 11. 验收矩阵（D01 继承）

使用 fake Provider/确定性编码 fixture、实际 Adapter/Runtime 探针、故障注入及虚拟时钟；所有下列场景尚未运行。除 H02 T01–T19 外，重点验证：

| 编号 | 场景 | 必须成立的结果 |
| --- | --- | --- |
| S01 | 冷休眠/重启/Driver 重建与普通 Compaction | 同一合法 Session/Agent 连续性，重新采用当前 Turn，不复活旧 grant；无需自动切 Session |
| S02 | 混合 Region、重复内容/时间；Q1 未发布、Q2 先结论、Q1 迟到结算；同 revision 热/冷；仅有已结算摘要 | Session 因果/观察顺序一致，迟到事实追加引用 Q1，不回插；稳定单调毫秒时标；摘要在 projection 前；不要求整份 Prompt 字节相等 |
| S03 | 跨请求同 ID；同一响应重复 ID/歧义 completed/孤立结果；部分批次与 Provider parts；Q1/Q2 assistant 内容/ID 完全同、结果不同 | 跨请求正确配对；同批歧义新增本地派发=0、Note 不交接；反馈按关联追加/替换整组不删 Q1；保留真回执及明确 Host 恢复封口，不伪造成功 |
| S04 | 连续两次热/显式唤醒 Final；未完成批次的反馈采样、重复 getContext/fit；完整 Tool 单元提交 | 必要 user 历史锚点与对应单元可靠保存/发布，不产生连续裸 assistant；同内容旧历史不误删，反馈不落盘；Final/测量不自唤醒，完整 Tool 单元合并通知 |
| S05 | 三类 Note；Adopt/未发/失败/提交失败；Crash Note 首轮只读 Tool 后第二轮；已交接但 unknown 未决再次崩溃 | 当前 Note 有界且可靠交接才退役；核心锚点/定位依据供后续核查；二次崩溃汇总全部当前未决，旧 HandedOff 不漏项；控制不解除 |
| S06 | 正常请求含 A，B 晚到；历史/App 带同 noteId 或完全相同正文，最终仅保留副本 | 只交接真实当前 Host Note 与合法目标供给；副本即使同文不产生 coverage；B 独立 |
| S07 | Q1 含 A 溢出，Q2 managementOnly 或不含 A；recoveryHistory 借用旧 user/system；采样后撤权 | 仅实际产生响应的关联可提交，A 保留；managementOnly/独立 Compaction 零交接；实际借用旧快照失效时拒绝发送而非仅置空 coverage |
| S08 | 实际支持的 Provider 合并相邻 user/assistant、分拆 text parts、Responses developer/additional_tools 位置（扩展 profile）；当前块被删而同文历史仍在；测量/重试 | 按可信来源/实际 wire 结构确定性校验，不靠固定顶层下标或末尾 substring；缺失/歧义 coverage 空；测量不发送，同逻辑重试逐次准入；未验证 profile 不启用 |
| S09 | 热最小化/冷恢复；X、Y 均已 ACK，X 健康首帧 views=[]/refs=[]/tools=[]、Y 完整业务供给，X 随后仅普通 view_updated 发布首个业务 View；另测 X 多 View 部分 hint/omitted、normal-final 无进展、static-only、空 body 无 Tool/Ref、App 明确无记录空态 | 许可后采样前有界预备；首轮只交接 Y，X 的空帧诊断不交接，进入 omittedCandidates 且保持 Pending；普通 Final/historyRevision/改签名/重启不重置额度；X 条件实质变化后按既有受理责任重新评估并在实际有效业务供给与响应提交后交接，普通 view_updated 不直接唤醒 LLM；合法业务空态或有效 Static 业务供给可交接，空 wrapper/仅指令/系统动作/部分视图不足；H02 有界退避或 context_blocked，不阻碍 Y |
| S10 | 同批 ID 歧义、空 stop/截断/异常响应、响应/意图 commit 失败、提交后崩溃 | 接受前无歧义校验；不合格响应无新 Client Tool/交接/成功去重，已有 Provider 事实保留；可靠提交后不丢事实，按 H04 恢复 |
| S11 | pre-send compaction（旧 Context 尚存）、overflow compaction（旧已释放）；release 首次失败 | managed 两路径统一安全边界；不 beginTurn/新 Driver，不掩盖清理失败；失败不继续不安全采样 |
| S12 | maxConcurrentRuns=1 的摘要；Profile 配置 openaiResponsesTools/旧 Anthropic metadata；非空 length/filter/未知终止、取消、过大、提交失败、两调用点 | 同 permit、实际 gate；纯文本摘录，实际 tools/等效能力恒空，不执行工具，零 coverage；不完整摘要不推进 checkpoint/current pointer，有界次数 |
| S13 | 压缩成功 payload 内唯一 jobId、unknown/未决 Crash 锚点；原始协议组、Provider 签名/长 Session 真实重放；重启 | 保留必要合法定位引用或完整单元；旧摘要/省略不能丢失定位依据；配对及真实结果保留；实际模型/编码验证，超预算阻塞而非循环 |
| S14 | checkpoint/后继切换崩溃窗口、Q1 迟到 receipt 在 Q2 发布后、旧 epoch/归档 Session/净化后回执 | 仅已提交有效历史/current pointer；已发布顺序不变，迟到事实正确原归属和受权追加，不复活旧授权或自动污染后继 |
| S15 | running App 最小化后 resetStaticPresentation/Compaction；冷重开、普通 Static 更新、撤权、P01 Resident 失效 | 动态仍折叠不恢复 Tool；仍授权当前有效 Static 保留/重采样，失权/过期不复活；不能确认必要供给则诊断阻塞；P01 未验证不声称支持 |
| S16 | 标准卸载有旧摘要；历史 Anthropic search metadata/OpenAI 工具注册；toolsEnabled 降级 | 保留合法历史事实，剥离或受控替换不兼容完整单元；实际 wire 不恢复失权 schema/Provider 工具；首验禁用自动注入，不能确认安全则阻塞 |
| S17 | 敏感净化：旧摘要、个人 Memory Resident、Knowledge、旧 window note、PTC Console 污染 | 干净后继无旧污染供给；未证明安全时 gate 保持；旧归档限制访问、未决事实保留 |
| S18 | 共享 Profile 撤权/配置变化；normal 或 managementOnly 仅借旧 Host 历史/指令且未 adopt；压缩中撤权/响应提交并发 | 最终 gate 验证所有实际输入来源与版本；零 coverage 仍拒绝失效请求；逐次真实发送检查，旧响应只保留事实、不派发无权操作/复活 Note，受控重建 |

## 12. R2 设计取舍与待复审事项（R3 保留）

本轮希望 Reviewer 重点确认：

1. Host Session Source 是否充分复用现有组装、配对、active tail、Provider 历史和工具预算机制，而没有复制 Driver/Adapter 的 Context Engine；完整交互组与执行日志的边界是否可实施。
2. 三类临时 Note 使用 projection 的分区与可靠退役策略是否可同时满足 H02 交接和 H05 撤权；历史输入锚点不能成为新的当前 Note。
3. 通用 sidecar + 最终实际编码校验 + requestCorrelation 是否足以建立可验证的覆盖证据；建议首验文本、可验证 Provider profile，缺失/歧义不交接，不要求存完整 Prompt；重点检查预算/Provider 重写及跨请求响应归属。
4. managed compaction 两路径先释放旧 Context，复用当前 Run permit；确定性压缩优先、必要时有限无 Tool 摘要，same Session 默认、可选后继；是否存在违反 H02 清理或重复许可的问题。
5. H05 两级撤权、P01 静态重建及 Memory/Knowledge/PTC 污染防护是否可靠且没有引入逐句历史溯源系统；尚待 H04 明确的事务与恢复边界是否足够清楚。

本篇所有新增接口/sidecar、Provider 验证范围、预算数值和摘要实现均为 R2 候选契约，不代表已有能力；Native-only 文本首验也必须通过实际关联、预算、清理及恢复测试后才能宣称可靠。H04/P01 仍待设计，阶段二联合审核不能省略。本轮只修订 H03 设计正文及更新索引，保持 H01/H02/H05 已冻结原稿，未修改源码、创建 Host package 或运行测试。

## 13. 双 Reviewer R1 审核处置与复审门槛

R1 审核原稿 SHA-256 `dc149d04b53ed9d3db4f5ea13c9b3728fd83c703d80e9a15393e193b7eaa8292`（379 行）。Astra REQUEST CHANGES：2 P1、3 P2、2 组补充验收；Carbon APPROVE WITH CONDITIONS：3 P1、3 P2、1 P3。两份均无 P0，均认可复用 Driver Context Region、临时 projection Note、sidecar/真实发送关联、压缩复用许可与两级撤权。以下为合并 Architect 裁定，不代表复审已通过。

| 合并项 | 来源 | 裁定 / R2 落点 |
| --- | --- | --- |
| C01 历史发布顺序与时标 | Astra P1-1；Carbon P3-1 | 接受。§2.2/§3/§8.3：选择认知发布顺序只追加，迟到对账引用原请求，单调毫秒时标，前缀变更仅 checkpoint；S02/S14。 |
| C02 同响应 ID 无歧义 | Astra P1-2 | 接受。§2.2/§6.3：归一化/接受前验证完整唯一配对，歧义零新增 Tool、保留异常及 Provider 已发生事实；S03/S10。 |
| C03 反馈采样同批归属 | Astra P2-1 | 接受。§2.2/§4：Host Source 排除未完整发布单元，反馈按真实关联临时整组追加，不按内容删除；S03/S04。 |
| C04 目标供给及无进展续跑 | Carbon P1-1；Astra 补充验收（空 wrapper）及 R2 唯一阻塞 | 接受。§6.2–6.4：可靠目标预备、完整当前帧且无隐藏动态 View；R3 明确健康空帧诊断不足以交接，实际合法业务供给为必要条件，业务空态可交接；omittedCandidates 与有界资格/退避不变，normal/window_hints 同样阻塞；S09。 |
| C05 必要锚点与已结算摘要 | Carbon P1-2 | 接受。§3/§5.3/§8.1/§9.1：新活动及交接必要 user 锚点，Crash 核心事实连续性，可信 settled 标记（通用最小扩展）使摘要在 projection 前；S02/S04/S05。 |
| C06 Provider 自动注入/无工具摘要 | Carbon P1-3 | 接受。§7.2/§8.2/§9.2：首验禁用工具搜索/未验证自执行能力；文本摘录、零工具真实 wire guard；历史完整单元受控变换不复活失权 schema；S12/S16。 |
| C07 压缩必要业务定位引用 | Astra P2-2 | 接受。§7.1/§8.1/§10：可信独立引用或保留相关单元/payload，不假定 helper 自动抽取 jobId；S13。 |
| C08 摘要完整终止 | Astra P2-3 | 接受。§8.1–8.2：正常完整可信终止、合法受限文本且无工具；非空 length 等不推进 checkpoint；S12。 |
| C09 最终 wire 证据与零覆盖撤权 | Carbon P2-1；Astra 补充验收（同文副本、managementOnly 撤权） | 接受问题，不将末尾块算法宣称通用。§4/§6.3：验证实际支持 profile 的合并/拆分/位置映射，缺失歧义不交接；所有实际贡献输入即使未 adopt/零覆盖也经过授权 gate；S06/S07/S08/S18。 |
| C10 最小化运行 App 的 Static | Carbon P2-2 | 接受。§3.1/§8.2/§10：当前合法 Static 重建独立于动态折叠，实际采样/有效来源验证，失败明确阻塞；S15。 |
| C11 恢复封口与二次崩溃 | Carbon P2-3 | 接受，区分真实回执与 Host 恢复结算。§2.2/§5.2–5.3：合法唯一配对组可按证据封口，迟到真回执追加；新崩溃汇总仍未决事项，未决定位依据不可丢失；S03/S05/S14。 |

复审重点：这些规则是否能通过现有 Driver/Adapter 的小范围通用扩展实现；历史发布与 pending/coverage/结算时序是否和已冻结 H02 一致。无需重写 Context Engine 或回改 H02；H02 既有 context_blocked、有限重试、续跑和真实 gate 承接 H03 的新增证据，具体事务由 H04 联合确认。Provider encoder/模型端重放兼容、逐 profile 的 wire/零工具验证、P01 最新静态供给仍待实现验收；不把静态阅读或测试断言当作测试通过。H01/H02/H05 冻结正文与 SHA-256 不变，HEAD 342953d6，原有 34 个已跟踪未提交变更保持未动。本次只修订 H03 与索引，未运行测试、未修改源码。

### R3 定向修订：仅 C04 健康空帧交接判据

R2 送审原稿 428 行，SHA-256 `f3a8604ee437c54afe75a90985ef8e30b312548a43f555b0600a76ab592ca474`。Carbon R2 APPROVE（其 R1 7/7 关闭，C01–C11 全部 RESOLVED）；Astra R2 REQUEST CHANGES（其 R1 5/5 关闭，C01–C03、C05–C11 RESOLVED，C04 PARTIALLY RESOLVED）。Architect 接受 Astra 唯一新增 P1：健康空首帧不能仅凭 Adapter 诊断完成可靠 Attention 交接；H02 §4.3 已要求当前可用业务观察/交互入口。定向核实 runtime/src/engine/app/worker-host.projection-refresh.e2e.test.ts 的 healthy empty first frame 断言及 Adapter 对 attention_requested 的更新过滤；未运行复现测试。

R3 只修改 §6.3 空帧/业务空态判据、S09 对照验收及版本/评审记录，不改变其余已解决的 C01–C11 运行契约，不修改冻结 H02。X 空首帧、Y 健康时只交接 Y，X 保留 Pending 与未覆盖原因；普通 Final、历史变化、重启不重置额度；已有责任的真实可呈现条件变化再评估，普通 view_updated 不直接发起 LLM 请求。后续 Projection 内部 unchanged/updated 分区作为独立 Adapter 呈现优化讨论（不以 KV Cache 命中为目标），未纳入本次 R3 或改变当前正文的交接规则。

R3 待 Reviewer 定向核验 C04，既有十项关闭结论不要求重复全面审查；最终冻结由 Project Owner 确认。H04 仍需定义现存 Pending 的条件变化核查、遗漏原因/有界计数持久化与响应接受/历史发布事务；P01/D01 继承已约定的证据和实测条件。未修改任何源码、未执行自动化测试。
