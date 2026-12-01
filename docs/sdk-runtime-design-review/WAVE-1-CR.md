# Wave 1 独立 CR / 验收记录

## 结论

候选实现的方向正确，**暂不通过 Wave 1 验收，不进入 Wave 2**。独立验证通过的项目不能抵消私有 Context 泄漏和实际资源接纳缺口。要求原开发者定向修复，提交复验材料，再由研发负责人复核。此记录不改变十项架构决策，不引入新的设计议题。

审查基线：HEAD `fbd491b5d`；候选源码为主工作树未提交 diff，暂存区为空。开发者报告见 [WAVE-1-RESULT.md](WAVE-1-RESULT.md)，验收标准见 [WAVE-1.md](WAVE-1.md)、[IMPLEMENTATION.md](IMPLEMENTATION.md)。以下为本次独立审查事实，而非对开发自测结果的转述。

## 独立验证与证据

- 使用 Node 24.15.0、pnpm 10.15.1、Python 3.14.0。重新构建 Core、SDK、Runtime，SDK typecheck:static 通过。SDK/Runtime 的 Core 实际解析路径指向本仓库 core/dist/index.js。
- Core：32 文件 / 810 测试；SDK：4 / 84；Runtime：53 / 349。共 1243 项独立复跑通过。
- Python Host v4 → 新构建 TS Worker：真实文件 a.txt=Alpha、b.txt=Bravo updated，资源释放为真。Python Ref 139 项向量及 App Wire 7 项测试通过。TS Host → Python App 包含在 Runtime neutral-python.e2e 测试中。
- 复核开发者发行清单的 308 个输入文件哈希，仅 core/src/projection/phase1-contract.test.ts 为冻结后补强的测试变更；生产输入一致。5 个 tarball 实际 SHA-256 与清单一致，清单 34 阶段通过。在既有独立安装产物上重新运行 Python Host 和 verify-turn-stdio.py，实际文件操作、Command 与释放检查通过。其 TS 请求对照使用开发者此前的 root-current-turn.json，未重新生成。
- Host 1204 项、Driver/Adapter、五个 Demo 和完整发行矩阵未由负责人整体重跑；仍为开发方提交的证据。本轮未重复打包安装全部制品。
- App major 4、Host major 4、Worker v15、作者协议 v11 均已核对。Producer/Worker 历史样本、旧 App releaseSample、Python logical_frame_issue、跨 SDK ViewType Symbol 重捕获路径的定向检索未发现现行生产残留。Host v4 的逐样本释放仍有独立职责，正确保留。
- 固定 ViewType 行为与私有 Context 分离的基本架构成立。Store 退役 / 释放显式切断 Context 持有，公开 contentDigest 不直接包含 Context。
- git diff --check 通过。

独立日志目录：`/private/tmp/aotui-wave1-independent.ROM6j0/`。开发者原证据目录：`/private/tmp/aotui-wave1.D6vMjp/`。tmp 为本机临时证据位置，不作为永久公共合同。

## W1-CR-01 — P1，阻塞 G1/S05：私有 Context 通过框架生成的诊断路径泄漏

**事实与根因：** core/src/snapshot/json.ts:177–182 将实际对象键加入错误路径；core/src/projection/coordinator.ts:128–136 将该路径附加到 Context 字段路径。Producer fault / update、Receiver capture / Store degraded 及 Host preview/observe 的公开错误继续携带该路径。core/src/snapshot/validate-snapshot.ts:145–159、runtime/src/adapters/snapshot/receiver.ts:110–131 与 core/src/snapshot/store.ts:267–273 是接收侧对应边界。agent-driver-adapter/src/semantic-aotui-driven-source.ts:100–105、290–315 将观察错误的 path 带入普通诊断。成功观察不暴露 Context，并不能证明失败路径没有泄漏。

独立复现（均为合成测试数据）：

1. 本地 Core：先提交正常 Context，再提交 `{PRIVATE_CONTEXT_REVIEW_SENTINEL: undefined}`。Commit 正确失败，但 nextPublication、publishTo 的 issue 与 Store readLatest 的 degraded issue 都出现实际 Context 键。
2. 合法 JSON：Store 使用 maxCurrentBytes=4096；先接纳健康小 Frame，再提交 `{PRIVATE_VALID_CONTEXT_KEY_SENTINEL: 'v'.repeat(4096)}`。本地 Commit 成功、接收拒绝 SNAPSHOT_CAPACITY，公开 path 为 `$["viewContexts"]["Detail"]["PRIVATE_VALID_CONTEXT_KEY_SENTINEL"]`。这不是仅非法作者输入导致的问题。
3. 新构建 SDK + 实际 Worker + Runtime：Tool 在成功业务操作中发布非法 Context。Receipt 正确为 completed/success:true，但随后 app.preview 和 app.observe 的错误 path 均出现 `$.views[0].context["PRIVATE_CONTEXT_WORKER_SENTINEL"]`。复现脚本 context-fault-review.mjs、context-fault-review-app.mjs 及结果 private-context-worker-probe.json 位于上述独立证据目录。

**最小修复边界：** 在现有权威捕获 / 接收 / 公开故障转换处，仅将框架产生的私有 Context 子树诊断限定到安全的 Context 根路径，保留真实错误分类、公开页定位、必要诊断与业务结果。作者本地可获得必要调试信息，但不能沿普通 Host / 模型消息 / 普通日志传播私有子树内容。无需通用日志过滤器、私有数据管理器或自动恢复。不要假设能识别 App 作者任意主动输出的秘密；本问题是框架自身生成的泄漏。

**复验：** 本地 Producer、实际 Worker、Command Receiver 均覆盖 malformed Context 与合法 Context 接纳失败；使用合成哨兵证明普通 Host observation、preview、诊断、Adapter 模型消息与普通日志无私有键 / 值。错误仍被如实拒绝，健康旧 Turn / 原 Ref、业务完成事实、opening/epoch 与恢复合同不变。

## W1-CR-02 — P1，阻塞 G2/S10：框架自身生成的启用关系缺少本地实际资源接纳

**事实与根因：** core/src/projection/coordinator.ts:107–158 的累计捕获保护只覆盖作者输入字段。core/src/tool/view-owned-tools.ts:272–284 对每个 View × fixed Tool 运行 enabled 并 push toolIds，不累计保护所生成的关系。coordinator.ts:269–278 在 locallyCaptured 路径只执行 validateCapturedSnapshot，不对生成部分补充实际接纳。固定声明注册的累计实际占用以及 Receiver 从短 Tool name 扩为完整 toolId / descriptor 的分配也应沿相同责任边界核对（后两处为待核查相关风险，不另称已复现缺陷）。

独立受控反例：一次注册 1500 个固定无参数 Tool，创建同一 multiple ViewType 的 1500 个普通页；正文 small、空 refs、无 Context，全部启用。实际 commitAppFrame 返回 ok:true，生成 2,250,000 个 toolIds 关系；本机该次约 392 ms、heapUsed 差值约 36 MiB。对已经成功安装的 publication.draft 调用 checkJsonLimits，使用该候选自己的 LOCAL_JSON_LIMITS 参数（160 depth / 2,000,000 nodes / 96 MiB estimate / 48 nodeBytes），得到 bytes limit 拒绝。没有执行 OOM 压力或发生 OOM；估算并非真实 heap。此反例说明框架生成的乘积型分配绕过了本地作者输入累计保护，并非说明超过 Worker/Command 传输限制的本地健康 Frame 一律非法。

**最小修复边界：** 由当前实际分配所有者在生成累计关系及其他派生结构之前进行必要保护，复用已存在的捕获 / 资源接纳能力。核对 fixed ViewType 声明累计占用与 Receiver 扩展路径是否有同类漏计；只修有实际职责的缺口。不能用 1500 Tool / 1500 View 这种业务数量上限，不恢复统一逻辑 Snapshot 字节配额，不增加 ResourceManager / 第二套验证系统，不先构造巨大数组再拒绝，也不为了计量重新深拷贝原始数据。维持本地 Commit 与远端接纳独立、失败不消耗 opening 序列、保留原已采用 Turn、随后正常恢复。

**复验：** 有界的乘积型生成回归，验证实际资源不足时在昂贵生成前拒绝；合法数据在实际允许范围内正常提交。测量 / 断言实际受保护生成路径，避免真正制造 OOM。核对本地、Worker 与 Command Receiver 的实际保护，各边界可以不同。已存在的大 Frame、深度、Ref 放大、单在途及资源释放回归继续通过。

## W1-CR-03 — P2，交付一致性：现行协议文档仍包含旧合同

runtime/examples/app-protocol-v4.md 第一行仍写 External App protocol v3；Declarations and Frame 下先列出未含 contextual / hasClose 的旧普通 ViewType 形状，随后又正确要求这两个字段。实际 validate-snapshot.ts:117–120 必须提供二者。core/README.md 的 “A local execution adapter binds the Producer table to the accepted epoch” 仍描述退役的 Producer 历史绑定模型。

修正 v4 标题与唯一声明形状、当前 Core 说明；检查可执行示例、版本标记、现行文档和发布资产一致。真实自定义执行资源仍可持有，不误删 Host v4 当前合同。历史 v3 只留 Git；不得为旧说明增加兼容。

## W1-CR-04 — P2，性能复核：Command Observe 的稳定增量

使用相同 Node 24.15.0、实际 64 KiB 文件、原测量脚本（45 次操作，5 次预热，40 次计量），对开发者的隔离归档基线和本轮新构建候选交替复测三组：

| 组 | 基线 Observe p95 (ms) | 候选 Observe p95 (ms) | 增量 (ms) |
| --- | ---: | ---: | ---: |
| 1 | 2.111 | 2.889 | 0.778 |
| 2 | 2.190 | 2.786 | 0.596 |
| 3 | 2.030 | 2.835 | 0.805 |
| 三组 p95 的中位数 | 2.111 | 2.835 | 0.724 |

三次候选均较慢；增量约 0.60–0.81 ms，三组 p95 中位数约 +34%。不同于原报告单轮 2.513→4.279 ms，不能认为固定退化 70%。实际资源均正常释放。短 CPU profile 显示新增 runtime/src/adapters/local-command-backend.ts:41–55 的 checkParserAllocation 每字节扫描（候选 23 个采样），以及 stringBytes / diagnosticDigest 等热点；profile 只覆盖 Node，未覆盖 Python CPU。日志 command-base-{1,2,3}.json、command-current-{1,2,3}.json 和 command-{baseline,current}.cpuprofile 位于独立证据目录。

要求一次局部、可复现的性能收敛：优先检查新增每字节扫描及重复计量的实际成本（例如 Buffer 遍历实现），保留 JSON.parse 前真实必要的保护，比较相同测试；不引入新解析器、缓存架构、通用性能层。若剩余代价是必须承担的安全保护成本，说明证据与实际收益即可，不以任意百分比或零回归作为硬门禁，不因此阻碍长期架构方向。

## 门禁与交还

| 门禁 | 独立状态 |
| --- | --- |
| G0 范围 / 基线 | 基本通过；现行文档一致性待修 |
| G1 所有权 / 语义 | 阻塞：W1-CR-01 |
| G2 资源 / 竞态 | 阻塞：W1-CR-02；性能 W1-CR-04 待处理 |
| G3 SDK / 依赖 | 已复跑构建、类型与 SDK 测试；多包 / 包消费开发证据已核对，修复后按影响复验 |
| G4 实际交付 | Core/SDK/Runtime 独立回归及跨语言 / 制品核对通过；W1-CR-03 与最终制品同步待复验 |
| G5 结论 | 不通过，暂不批准 Wave 2 |

Gemini：修复 01、02 后先运行对应定向回归；同步 03 文档；对 04 做有证据的局部收敛。保留 S01–S18 原合同和已通过测试，不改变验收标准。最终更新 WAVE-1-RESULT.md，逐条列实际 diff / 测试文件与断言 / 命令退出码 / 性能复测 / 未执行范围。重新构建受影响依赖，核对新制品哈希与源输入；不混用旧制品冒充修复后验收。不需要重做十项评审、扩大开发范围或反复执行无关全量矩阵。状态仍为待负责人 CR/验收，禁止提前进入 Wave 2、发布或推送。

本记录未修改实现、未提交候选代码。此前独立构建仅更新正常生成产物。

## 第二轮独立复验与最终阶段判定

**结论：Wave 1 验收通过（四项 CR 已关闭，允许在独立 Wave 1 基线提交后进入 Wave 2 任务规划）。** 本结论限定于已确认的 Wave 1 合同和实际已验证环境，不表示最终三波次发布验收已完成。

候选 HEAD 仍为 `fbd491b5d`，暂存区为空，候选以主工作树交付。回修记录见 [开发报告](WAVE-1-RESULT.md) 第 6 节。本轮独立证据：`/private/tmp/aotui-wave1-recheck.t3gYC8/`；开发者回修制品及证据：`/private/tmp/aotui-wave1-cr.Usc8Od/`。复验使用 Node 24.15.0、pnpm 10.15.1、Python 3.14.0，Darwin arm64。临时日志目录为实际本机证据，不是长期发行资产。

| CR | 独立复验与源码审查 | 判定 |
| --- | --- | --- |
| W1-CR-01 | coordinator.ts:128–136 截断本地 Context 子树诊断；validate-snapshot.ts:81–109、170–175、381–382 和 receiver.ts:165–171 对接收诊断保留公开 Context 根路径。原独立 Core malformed/合法容量反例与真实 Worker probe 均通过；真实 Command、Adapter 诊断回归通过。合法接纳失败仍拒绝，业务 completed/success:true、原 opening、原 Ref 及真实写入恢复均保留。 | 关闭 |
| W1-CR-02 | json.ts:108–114、204 复用既有累计计量；coordinator.ts:158 传入已有 reserveNodes；view-owned-tools.ts:160–243、255–321 对注册、固定/条件启用关系保护；receiver.ts:38–105 在分配索引/关系及编码派生 Tool ID 前接纳。独立 1500×1500 固定关系反例现在 SNAPSHOT_CAPACITY，额外谓词执行 0 次，未安装候选、未推进 epoch/序列，缩小关系后 Detail_2 正常恢复。条件关系、固定声明累计与真实 Command 扩展回归通过。没有恢复统一业务数量配额，没有增加管理实体。 | 关闭 |
| W1-CR-03 | app-protocol-v4.md 标题、声明 contextual/hasClose/fixed id 与实际合同一致；Core README 不再把本地执行描述成历史 Producer table；安装包 v4 文档/向量及 Python 资产与当前源码一致，旧 v3 现行资产不在包中。 | 关闭 |
| W1-CR-04 | local-command-backend.ts:41–76 用 indexOf 跳过字符串，连续反斜杠奇偶判断引号，真实 parser-depth / density 在 JSON.parse 前拒绝，quoted punctuation 正常透传。独立同条件三组复测见下表，接受剩余必要保护开销，不继续为微小差异新增优化机制。 | 关闭 |

### 独立执行与产物复核

- Core / SDK / Runtime 各重新构建成功，Core TypeBox 守卫与 SDK 静态类型检查通过。Core 32 文件 / 816 项、SDK 4 / 84、Runtime 53 / 359，合计 1259 项通过。Python Ref 139 组、App v4 7 项协议向量通过。
- 复跑 root real-core.integration.test.ts 和 public-app.integration.test.ts：2 文件 / 10 项通过（含两个 Context 诊断场景、实际 SDK 多包消费；Driver/Adapter 使用回修交付的 dist，本轮未再重建这两个包）。复跑现有 snapshot reachability 真实 GC 探针通过。
- 独立原始反例结果见 core-cr-counterexamples.jsonl、private-context-worker-probe.json。新安装包实跑 verify-installed-cr.mjs 三项 Command 反例：原 Ref 可用、单次真实写入、opening 稳定、释放为真（installed-cr-recheck.jsonl）。
- 独立核对 308 项当前源码输入 SHA-256/文件模式、5 个 tarball 的实际哈希、34 个发行阶段状态；阅读后重新执行开发者的 verify-artifact-provenance.mjs，核对六次消费安装的实际 payload、冻结输入目录及公开协议资产，全部通过（artifact-provenance.json）。未重新运行整个 release-local 双构建/安装过程。
- TS Host → Python Command 由新构建 Runtime 回归实际执行；另在本轮实际安装的 Host 包中重新运行 Python Host v4 → TS Worker、Python Host v4 → Python Command 与真实文件/收据/释放脚本，结果通过（installed-python-worker.json、installed-cross-language.json）。模型请求对照使用回修报告的 final-product-turn.json，不声称重新生成全部 Root 模型请求。
- App major 4、Host major 4、Worker v15、作者协议 v11 核对一致；无 App v3 兼容双轨；Host v4 的逐样本合同按 Wave 1 范围保留。

### Command Observe 定向复测

复用原 measure-host-ipc.mjs，同一 64 KiB 文件、5 次预热、40 次计量、相同 Node 24.15.0，本轮新构建候选和归档基线交替三组；所有运行退出 0，真实资源释放。

| 组 | 归档基线 p95 (ms) | 回修候选 p95 (ms) |
| --- | ---: | ---: |
| 1 | 2.235 | 2.283 |
| 2 | 2.072 | 2.285 |
| 3 | 2.105 | 2.252 |
| 三组 p95 中位数 | 2.105 | 2.283 |

增量 0.178 ms（约 8.5%），与回修开发者 0.199 ms 增量一致到本次测量的量级。上一轮负责人实测增量 0.724 ms；当前结果支持性能热点已收敛。非同轮比较不能归因每一项 CPU 开销；此测量不是普遍 SLA。保留解析/捕获/资源保护比进一步追求零回归更重要。

### 阶段门禁

| 门禁 | 最终状态 |
| --- | --- |
| G0 范围 / 基线 | 通过：保持 Wave 1 边界及协议单次切换 |
| G1 所有权 / 语义 | 通过：原观察、Context 隐私和实际执行事实回归 |
| G2 资源 / 竞态 | 通过：原派生分配反例关闭、相关压力/取消/真实释放及解析前保护；性能剩余成本接受 |
| G3 SDK / 依赖 | 通过：现有作者合同、类型、Schema 守卫、实际多包与安装验证 |
| G4 实际交付 | 通过本阶段范围：新构建/实际安装/跨语言/原 CR 反例、制品及现行协议一致 |
| G5 负责人结论 | **Wave 1 验收通过，CR-01 至 CR-04 全部关闭。** |

边界：开发方最终 47 项 Root 与 67 项 Adapter、前轮 Host 1204 项及五个 Demo 全量属于开发自测证据；本轮独立只复跑前述相关 Root 用例，不将开发测试与独立测试混计。回修未重跑 GUI/Demo 全量，独立审查也未复跑它们；跨平台发行、生产负载、真实远端模型计费/缓存及完整 Wave 3 发行验收仍未验证。根据已确认的风险驱动测试纪律，这些不作为本次定向回修的新阻塞项；最终波次仍须完成既定相关验证，不能宣称所有环境零风险。

不新增议题、不修改已确认方案，不再要求为本机微小性能差异反复重构。下一步把已验收候选及相关测试/文档做独立 Wave 1 基线提交（注意保留此前用户工作树修改，未授权自动推送）；随后准备 Wave 2 的任务书、Prompt 与独立验收计划。**本轮只更新研发验收记录和状态，不修改实现、不暂存或提交候选代码、不启动 Wave 2。**
