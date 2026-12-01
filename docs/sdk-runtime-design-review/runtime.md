# Runtime 集成与所有权

按评审优先级排列。本文记录已确认目标设计，不是当前实现的 API 说明。

<a id="topic-04"></a>

## #04 · P1 · Host API 与样本资源所有权

**状态：已确认；未实施、未验证。**
**决定：方案 E，Turn 统一拥有准备与采用期间的观察资源，取消 Host 逐 Snapshot 所有权；附四项强制状态机边界。**
**基线：`main@5a15b383c`。依赖 [#01、#02](protocol.md) 和 [#03](core-semantics.md#topic-03)。**

### 问题与根因

现行 Host 逐 App 调用 `RunningApp.observe()` 取得可独立释放的 AppSnapshot，手工保留成功样本、处理迟到结果、构建实际选取，再通过 `desktop.adoptTurn(selection)` 转移所有权，最终分别释放样本和 Turn。Adapter 的 samples Set/ContextOwner 与 stdio 的 samples Map/releaseSample 都重复承担这部分生命周期管理。

证据：[公开 Runtime 接口](../../runtime/src/spi/runtime/kernel.interface.ts)、[Desktop](../../runtime/src/engine/core/desktop.ts)、[Core Turn Coordinator](../../core/src/invocation/request-sources.ts)、[Snapshot Sampling](../../core/src/invocation/snapshot-sampling.ts)、[选取校验](../../core/src/invocation/snapshot-selection.ts)、[标准呈现适配器](../../runtime/src/adapters/desktop-presentation.ts)、[Driver Adapter](../../agent-driver-adapter/src/semantic-aotui-driven-source.ts)、[Driver 请求构建及采用](../../agent-driver-v2/src/core/agent-driver-v2.ts)、[stdio Bridge](../../runtime/src/stdio.ts)、[现行 Runtime README](../../runtime/README.md)。

根因不是缺少高级 API，而是把 AppSnapshot 错误地暴露成 Host 的独立资源所有权单位。Host 的实际消费单位是一次模型请求的完整观察集合；它需要查看冻结数据、试算并选取实际呈现内容，不需要独立持有每个 Snapshot。#01 已将历史 Context/观察所有权统一收归 Runtime，#02 将资源接纳归实际所有者；应消除重复的外部样本所有权路径，而不是为它再加一层包装。

长期价值：降低独立 Host 与跨语言桥接接入门槛，收敛资源所有权及迟到结果的权威判定，不因内核内部存储或引用计数变化要求消费者迁移。必须保留观察与采用的语义区别、实际请求预算与选取、原 Turn 的失败保护和真实在途执行生命周期。

### 备选方案

| 方案 | 设计 | 结论与理由 |
| --- | --- | --- |
| A | 保持逐 App observe、逐 Snapshot release、Desktop adoptTurn | 不选；保留重复外部所有权和手工转移 |
| B | 新增 captureTurn 高级 API，原低级 API 全部保留 | 不选；形成两套公共使用合同，复杂消费者仍需管理样本 |
| C | 回调作用域 prepareTurn(callback) | 不选为核心合同；语言回调难映射 stdio，仍需远端身份与释放；未来仅有真实需求才评审语言便利 |
| D | Desktop 隐式持有最近一次观察 | 不选；试算、迟到与重新观察可能覆盖原依据，难以保证来源 |
| E | 同一 Turn 覆盖准备、观察、采用、执行、释放 | 已确认；显式身份、统一资源边界、删除逐样本公开所有权，不新增核心实体 |

### 已确认目标合同

#### 1. Turn 是 Host 唯一的观察资源生命周期边界

- Desktop 同时至多有一个 Active Turn 与一个 Preparing Turn。同步 beginTurn 先取得本次准备工作的明确身份与资源所有者，再开始异步观察；已有 Preparing 时明确拒绝新的 beginTurn，不隐式替换、不排队、不自动重试。此约束是单 Agent/单有效 Turn 的生命周期模型，不是公共业务容量配额；实际未结束工作仍受 #02 的资源接纳保护。
- 同一 Turn 身份覆盖 Preparing → Active → Released/Retired；Preparing 可直接释放。Preparing 无 Tool、Ref 读取或 close 执行资格。Host 可读取已投影的只读观察元数据，反复进行布局、Tool 兼容检查和实际模型请求预算试算，不修改冻结的原观察。Active 不再采样、重新采用不同选取或扩张原资格。
- Snapshot 及原私有 Context、Ref 值、身份和 grant 均由 Runtime 内部持有；Host 取得公开只读观察数据，无单项 Snapshot.release、独立持有或所有权转移义务。Host 自行保存的公开数据由 Host 管理；Runtime 不承诺强制回收调用者仍引用的数据。
- 保留非持有的 preview，供纯页面查看，不创建或替换 Turn，也不授予调用资格。Host 仍拥有完整模型请求、实际预算、调度和结果反馈；Runtime 不引入模型 API、自动裁剪、默认全选或 Batch/Queue。

#### 2. One-shot observe 与选择身份（补充约束一）

- 每个 Preparing Turn 只允许一次被接纳的 `turn.observe(apps)`，从开始异步采样时即消耗该机会；不得重复、增量追加、隐式重采样或为试算更新观察。同一次请求内每个实际 App 实例至多一个采样来源；重复 App 条目、错误 Desktop 或不匹配身份明确拒绝，不隐式挑选最新数据。
- 观察尚未完成时不得采用（即使已经获得部分成功结果），除非整个观察已明确结算；返回每个请求 App 的真实成功或失败结果。取消、部分失败、全失败均不恢复采样机会。需要重新采样时释放原 Preparing Turn，再 beginTurn；反复呈现同一冻结观察不属于重采样。
- 因同一 Turn 内一个 App 只有一份原观察，`turn.adopt(selection)` 及 stdio adoptTurn 不再接收 snapshot 对象或 snapshotId。选取按本 Turn 内的原 `appId + instanceId` 定位；接纳前验证归属、原观察、当前实例状态、选择成员及授权。内部仍可保留独立采样身份用于来源绑定、诊断、去重和调用记录，不将它暴露为 Host 必须管理的句柄。
- 仍保留四类明确选择：viewIds、toolIds、refs（含实际消费者约束）、closeViewIds。正文入选不自动授予全部 Tool/Ref/close 资格，关闭资格可独立选取；实际模型可见信息与可调用能力必须一致。标准呈现适配器直接产出同源选择，复杂 Host 可自行按真实请求构造。不通过解析任意 Messages 猜测选择，也不增加 Selection DSL。

#### 3. release 同步撤销逻辑所有权（补充约束二）

- `turn.release()` 同步、幂等地撤销该身份的准备/新调用资格并摘除其 Preparing 槽位（若它就是当前 Preparing），不等待慢 App、异步 project Policy 或 observe Promise 返回。Active 释放同样只作用于对应身份。旧 Handle 的重复/迟到 release 不影响新的 Preparing/Active Turn。
- 取消准备后允许立即 beginTurn；迟到结果只能关联原已释放身份，不能装入新 Turn、恢复旧 Turn、替换当前观察或产生调用资格。Runtime 统一释放自身不再需要的持有；无法取消的底层工作在实际返回时归还其仍拥有的资源，正常迟到无需 Host 再处理逐样本 release。清理异常、通道故障和真实执行事实仍应据实诊断，不能借“静默丢弃”隐瞒。
- 逻辑槽位立即释放不等于 Promise/底层 IPC 已终结、内存已回收或后端可再次接纳。尽可能通过现有取消能力撤销未完成观察与授权；对不协作的异步工作，及时断开无效所有权关联，禁止其迟到副作用。真实占用仍按 #02 在实际所有者处受资源保护，反复 begin/release 不得造成无界积压。若后端仍占用资源，下一次观察可以明确失败，但 Desktop 不因旧 Preparing 槽位未释放而拒绝新 beginTurn。不为此新增后台调度、重试队列或孤儿任务管理平台。
- 已进入的业务调用独立持有其真实执行所需数据与资源至确认终结/退出（#01、#03）；release 不是业务取消，也不伪造资源已经释放。

#### 4. 采用、失败与重试（补充约束三）

- Host 完成全部预算试算与 Provider 最终请求检查后显式 adopt；只允许当前 Preparing、观察已经结算且尚未释放的原 Turn 采用。采用前确认原来源及当前实例，校验四类明确选择及授权；以原冻结数据为执行依据，不读取最新 Context 或重新授予资格。
- 纯选择校验失败时返回 rejected，原 Active Turn 不变；该 Preparing 保持原冻结观察，允许 Host 修正 selection 后再次 adopt，不需要再次 observe。若来源失效、授权变更或资源不足，只有原观察与生命周期仍满足合同才可再采用；否则明确拒绝或由 Host 释放后重新准备，不自动补齐或换源。
- 成功采用是一次原子安装：同一 Preparing Turn 转为 Active，撤销原 Active 的新调用资格，释放未选中且不再需要的观察和旧 Turn 的持有，保留真实在途调用所需资源。成功后的再 adopt 不得改变选择；不允许由错误或迟到回调复活 Released/Retired 状态。
- 采用成功与旧资源清理结果分别报告；清理异常不伪装成采用失败，采用拒绝也不能损坏原 Active。采用校验及提交之间需复核身份和当前状态，避免异步或重入导致已释放/过期候选生效。

#### 5. 空观察与空选择（补充约束四）

- `beginTurn()` → `observe([])` → `adopt({ apps: [] })` 是合法的完整生命周期，observe 空集正常结算、无 App 采样；同样允许观察全部失败或全部未选时由 Host 显式采用空选择。
- 空采用正常原子退休原 Active 并安装空 Active Turn，清除旧 Tool、Ref 与 close 资格；不因为没有 App 而自动沿用上轮授权，也不因观察失败自动采用空集。失败诊断仍按真实结果向 Host 返回，Host 决定是否采用空集或放弃候选；主动空采用不等同于静默吞掉错误。
- 空 Turn 无 App 业务调用或 Ref 资格，模型仍可基于 Host 的其他 Sources 继续对话。真实在途调用继续按 #01/#03 结算。仅释放未采用候选仍不影响原 Active。

#### 6. 跨语言与消费者迁移

TypeScript、Core Host 入口及 aotui-stdio 使用同一生命周期与失败语义。公开 API 示意（命名及最终返回类型实施时确定）：

| 操作 | TypeScript | stdio |
| --- | --- | --- |
| 开始准备 | desktop.beginTurn() | beginTurn |
| 单次观察 | turn.observe(apps) | observe(turnId, apps) |
| 采用明确选择 | turn.adopt(selection) | adoptTurn(turnId, selection) |
| 调用/获准 Ref 读取 | turn.invoke / inspectRef / readPublicRefs | 相应方法 + turnId |
| 统一释放 | turn.release() | releaseTurn(turnId) |
| 页面查看 | app.preview() | preview |

远端在异步观察前必须取得原 Turn 身份；stdio 的 release 请求抵达 Runtime 后即按同步逻辑释放合同生效，不将网络等待等同于本地同步函数。连接关闭、Desktop 关闭时统一释放该所有者的 Preparing/Active 及可释放资源。不能凭丢失回复重用别的身份；真实执行清理仍按各实际边界确认。

保留 Driver 的真实模型请求构建、Provider 最终 Tool 集检查、窗口折叠与多次预算试算、反馈试算、批次调度及结果反馈。验证同一候选足以覆盖当前消费者需求；现有 Adapter 可能保留用于呈现的只读数据及自身业务状态，不再负责 Snapshot 资源生命周期。已有独立样本接口和 stdio 逐样本 map/releaseSample 同步迁移删除，不另建兼容双轨。#01 移除的是 App 执行端的 releaseSample；#04 进一步移除 Host 协议的 releaseSample，二者不同。

### 理想态

Host beginTurn → 一次 observe 所需 App → 使用同源冻结公开数据反复构建/试算实际模型请求 → adopt 最终选择 → LLM 生成调用 → Host 按 #03 派发并收集真实结果 → release。Runtime 持有所有内部 Snapshot、原 Context、Ref 与授权，自动收敛未选中、迟到、废弃和退休数据；App 只提供当前健康 Frame 及固定行为，不感知历史观察。

**删除：** RunningApp 独立可持有 observe 公共入口、AppSnapshot.release、公开逐样本所有权转移、Host stdio releaseSample 与按 snapshotId 采用、Adapter/Bridge 重复样本所有权管理。
**保留：** 每次真实采样的内部身份、冻结观察、明确选取、原子采用、原 Turn 的失败保护、preview、真实 Invocation/Receipt 与释放。
**不引入：** 新核心实体、双轨高级/低级 API、隐式最近一次观察、默认全选、回调型跨语言协议、自动重采样/排队/重试。

### 验收条件（尚未执行）

| 场景 | 必须证明 |
| --- | --- |
| 多 App 观察与选择 | Host 不逐样本释放；同源数据/原资格准确，无 snapshotId 或对象作为采用参数 |
| One-shot | observe 并发重入、重复采样、追加 App 均不能改变原冻结观察；观察未结算不能采用 |
| 选择身份 | 重复 App、错 Desktop/instanceId、他 Turn 的数据不可绑定；App 重开不误用原观察 |
| 多次预算试算 | 同一候选反复呈现，不重采样；最终真实 Messages/Tools/Ref/close 与选取一致 |
| 部分或全失败 | 各 App 真实失败明确返回，不暗中使用旧 Snapshot 或默认采用 |
| 纯选择校验失败 | Active 不变，Preparing 保留同一观察，修正后可 adopt |
| 取消慢观察 | release 同步幂等腾出原 Preparing 槽位，新 beginTurn 不等待旧 Promise |
| 迟到结果 | 不复活旧 Turn、不污染新 Turn、不授予资格；实际可释放持有正确归还，失败诊断不丢失 |
| 重复取消且后端不协作 | 无无界异步积压；实际资源保护仍有效，未终结不得伪造已释放 |
| 空 observe / 空 adopt | 空集和全失败后显式空采用均正常退休旧 Turn，不遗留旧授权；放弃候选不退休 Active |
| 原子采用/清理失败 | 成功替换一次；未选中观察释放，旧 cleanupIssues 不伪造采用结果；失败保留原 Active |
| Preparing/Retired/Released 调用 | 不可新派发或读获准 Ref；旧 release 不影响新 Turn |
| App 关闭或真实执行在途 | 原有效 Turn 的获准数据、在途执行与收据按 #01/#03 处理 |
| preview | 不创建或替换 Turn，不产生执行资格 |
| Python/stdio/TS/Core Host | 同一状态机语义，无独立 Sample Handle 管理，无新旧双轨；关闭连接/桌面正确清理 |
| 真实 Driver 迁移 | 多 Source 预算试算、呈现/反馈试算、最终 Provider 校验、原 Turn 调用及整批反馈均保持；验证一个 Preparing 足以覆盖实际消费者 |

本轮仅确认目标设计，未实施或验证候选 API。最终命名、类型和具体取消/资源保护实现需以实际迁移及竞态测试确认；若当前消费者有不能由一个 Preparing 解决的真实需求，回到评审而非暗中增加所有者。[#10](protocol.md#topic-10) 确认 Host stdio major 5 单次切换，按 [实施计划](IMPLEMENTATION.md) 验收。
