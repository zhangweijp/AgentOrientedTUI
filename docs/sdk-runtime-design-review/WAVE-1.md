# Wave 1 · 语义与协议地基：研发交付与独立验收

> 状态：Wave 1 已通过负责人独立验收，详见 [最终复验](WAVE-1-CR.md)；以下保留本波原始任务与验收合同。源代码基线 `5a15b383c`；设计基线 `9f4826660`；实施前 Review 补充 `ece655221`。本文是第一波执行说明，不是新的公共合同或第 11 项议题。权威目标合同见 [INDEX.md](INDEX.md)、[IMPLEMENTATION.md](IMPLEMENTATION.md) 及对应分类文档；真实反例导致设计冲突时由负责人决策，不由开发者暗中修改合同。

## 1. 目标、范围与非目标

目标：使 App 只拥有当前业务世界、固定 ViewType 行为与当前健康 Frame；Runtime 唯一拥有原历史观察/Context、授予资格与实际执行；在真实资源保护下以同一语义支持本地 Core、Node Worker、Command App。App Wire 一次切至 major 4。价值是删除双重历史状态、跨语言 JS 内部核算和重复捕获，而不是换语言、追求 LOC 或拓展功能。

本波包含 #01、#02、#05 底层 contextual、#07 本地/接收与必要执行保护、#08 公共 Schema 边界、#10 App 升版；#03、#05 作者 API、#06C、#08 当前 Validator 是回归护栏。基于现有 Host v4 完成真实交互，不新建第二套内部执行路径。

**明确不做：** #04 的 beginTurn/one-shot observe/Host 所有权切换、Host major 5、#06B 删除引用目录、#09 XML 可见转义、#06A 公开 Ref builder、五个 Demo 的作者 API 大迁移、替换 TypeBox、补充 Context Schema、新多语言 SDK/平台。除被本波破坏性接口直接影响的迁移外，不改 Driver、Adapter、Console、Host 或 App 业务。现有 Host v4 逐样本所有权仍是本波唯一 Host 合同；不要把它与 App v3 的 retained sample 混为一谈。本波不发布混合阶段包到远端。

不新增 Validator/Resource/History/Selection Manager、通用 Registry、额外 Session/Token、自动重采样/重试/排队/裁剪/回滚、旧版本兼容分支。新机制必须证明现有原语不能表达；否则删除、复用或保持现状。

## 2. 起点与在途工作（交接时实际核对）

| 事实 | 已知状态 |
| --- | --- |
| Git HEAD | ece655221，main；前一设计基线 9f4826660 |
| 已有文档修改 | AGENTS.md、sdk/README.md、runtime/README.md、.agents/skills/aotui-app-builder/SKILL.md 未提交；含已确认的现行作者说明，必须保留 |
| 已有源码切片（未提交、待 CR） | core/src/invocation/app-interaction.ts 及 b2-invocation/scoped-interaction.close/scoped-interaction 三个测试；sdk/src/app-factory/createApp.ts、refs.ts、sdk/src/tools/schema-export.test.ts |
| 基线证据 | Node 23.11.0 / pnpm 10.15.1 / Python 3.14.0；Core build（含 TypeBox 守卫）+ 171 项定向旧合同测试通过；SDK build/typecheck:static + 77 项定向旧合同测试通过 |
| 在途切片证据 | SDK 77 项定向测试和构建/类型检查通过；SHA-256 迁移后 Core invocation 8 个文件共 178 项通过（含新增竞态）；不等于全量、资源、真实包或跨语言验收 |
| 当前仍未完成 | 固定行为注册、Runtime 原 Context 持有/派发、App v4、Core 唯一深捕获、七项容量迁移及完整真实资源接纳、完整消费者/发布资产迁移 |

在开发前重新检查 HEAD、git status、staged/unstaged diff、依赖实际解析、工具链与现有测试；若用户或其他工作有新的改动，保护并单独说明。不得 reset/clean/checkout 覆盖，不复制旧 dist 冒充新实现，不擅自提交用户原有工作。开发继续使用本仓库，不并行启动另一写入者。

**在途代码重点 CR：**

- SHA-256 使用标准 Web Crypto，现存 requestFingerprint 仍先 canonicalJson + TextEncoder 分配，再检查待摘要字节；pendingTasks 跟踪实际 hash 直到 settle，尚未覆盖整个申请的预先接纳、所有未结束任务、Active Turn 防重记录/ID/Receipt 等累计资源。不能凭固定摘要声称 OOM 风险消失；摘要 32 字节，当前 64 个 hex 字符的表示另有 JS 成本。待实现者复核重复/冲突、撤权、已占槽位、等待、关闭、摘要失败、实际资源边界及平台可用性；不允许异步引入派发竞态。
- SDK readFrameRef 已停止深捕获/校验实际 Ref value，保留声明时 Schema 导出和校验。但 Core coordinator 中 Ref capture 与 capturePreparedSnapshot 仍重复深复制；须完成权威路径收敛，验证所有待提交数据在 enabled 前已捕获，并用真实 test/测量证明。当前局部测试不证明单次深拷贝。
- 跨 SDK 副本重捕获默认删除，但存在专门消费者：sdk/tests/fixtures/sdk-copies.ts、worker-app-contracts.mjs、sdk/tests/package-consumer/verify-package-consumer.mjs、tests/agent-driver-adapter/public-app.integration.test.ts 的实际复制 SDK 用例。区分现有特化兼容测试与真实必须跨副本的消费者。迁移旧兼容成功预期为已确认的共享 SDK/peerDependencies 正向和独立副本拒绝负向合同，保留其它包消费、错误诊断及真实执行覆盖。若发现真实组合无法满足，提交反例评审，不默默保留重捕获。

## 3. 影响面评估

| 范围与风险 | 影响路径（入口提示，必须搜索真实调用链） | 必须保住的合同 |
| --- | --- | --- |
| Core Producer / 高 | core/src/tool/view-owned-tools.ts、projection/coordinator.ts、app/app-instance.interface.ts、app/app-factory.interface.ts、producer.ts | 固定 handler 一次注册、当前 opening、同步原子 Commit、完整同源捕获 |
| Core 数据与 Host / 高 | snapshot/{types,store,validate-snapshot,json,snapshot-support,projection-limits,ref-capture}.ts、invocation/{app-interaction,request-sources,snapshot-sampling,snapshot-selection}.ts、tool/{snapshot-value-arguments,tool-parameters}.ts、host.ts | Runtime 原数据和来源、私有 Context、原 Ref/授权、失败真实、防重/在途/释放、实际接纳 |
| SDK / 中 | sdk/src/tools/{view-type-tool,schema-export,schema-types}.ts、app-factory/{createApp,refs}.ts、src/index.ts、type-tests、package-consumer | 当前 defineViewType 双阶段、ref/arrayRef/formatRef/refs[]、Schema 声明捕获、Input 类型与诊断，固定行为内部迁移 |
| Runtime 执行 / 高 | runtime/src/spi/{runtime/execution-backend,worker-protocol/*}、worker-runtime/{index,app-kernel/AppKernel}.ts、engine/app/worker-host.ts、adapters/{execution-transport,worker-message-capture,node-worker-transport,external-app-protocol,local-command-backend,snapshot/receiver}.ts | 一次声明、Pull、原 Context 回传、身份、实际进程退出、通道排空、真实消息边界 |
| App v4 / 高 | runtime/examples/python-files.py、app-protocol-v3.md/vectors.json、neutral-raw.py、verify-command-protocol.py、App 协议握手/封包、README 和打包清单 | v4 单一现行协议、旧 v3 明确拒绝、Python 无样本历史/内部配额 |
| Host v4 / 中 | core/examples/public-core.ts、runtime/src/stdio.ts、python-host.py、Driver/Adapter、Host CLI、root tests | 保持本波 Host public observe/adopt/release 及现有呈现；只迁移必要内部调用，不提前 #04 |
| 消费者与发行 / 中 | 五个 Demo、aoapp.json、SDK/Core/Runtime examples、scripts/{release-local,consumer-boundary,generate-aoapp.test}.mjs、已安装包测试、lockfile/manifest | 构建、实际模块解析、版本标记一致、无私有导出泄漏；不批量改业务 |

影响面不是文件改动配额。实际不受影响的消费者可保留现状并提供构建/行为证据；所有必要迁移不能遗漏测试夹具、发布入口、动态导入或版本检查。Core 不引入 Node 专属模块，Worker/Command 使用各自实际平台能力。

## 4. 开发任务与依赖（同一波、按切片做闭环）

| 任务 ID | 交付与业务意义 | 依赖 |
| --- | --- | --- |
| W1-00 | 核对当前 diff，复现基线并记录新旧入口/真实消费者；制定实际改动清单 | 无 |
| W1-01 | 固定声明及权威本地捕获；删除逐帧行为与跨 SDK 副本重捕获 | W1-00 |
| W1-02 | 原 Context / 历史所有权迁移，统一本地、Worker、Command、Runtime 采样与执行 | W1-01 |
| W1-03 | 按真实所有者保护数据/资源，迁移七项限制及 SHA-256 防重；与 W1-01/02 同步 | W1-00，依赖实际新数据流 |
| W1-04 | App v4 一次干净切换、Python 和所有协议/清单/版本资产同步 | W1-01/02/03 |
| W1-05 | 回归消费者、旧路径审计、重新构建与实际包验证、交付报告 | W1-01 至 04 |

W1-01 与 W1-02 牵涉同一低层合同；允许按实际依赖合并源码提交/验证，不要求每个中间文件状态都能运行。禁止为了小提交或拆任务而增加临时双轨。每个可运行切片结束执行相应测试，尽早修复，不带未解释的失败跨切片；全部 Wave 1 验收前不得推进 Wave 2。

### W1-01 · 固定行为与权威捕获

- 在每个 App 实例初始化时一次注册固定 ViewType Tool（name、description、业务 Schema、enabled、execute）与可选 onClose；固定普通声明带 contextual:boolean，静态页无 Context。作者闭包访问真实业务。Frame 不提供行为或任意执行函数；不逐页复制 handler 表，不从旧帧重绑。Core 和 SDK 现行公开作者写法继续可用，低层 Producer 破坏性接口同步迁移所有调用者。
- 只在权威提交入口深捕获实际作者 Ref/Context JSON 一次，冻结后用于 enabled 与完整安装；先捕获所有候选数据，再执行可重入回调。深拷贝次数不是 Schema 必须单遍访问的承诺。确保本地已拥有的不可变数据不会被 Snapshot 内部又全量拷贝/重复验证；接收者建立独立保证。必要时收敛内部函数调用关系，不引入可信数据包装或认证缓存；普通 Object.isFrozen/TS 类型断言不能代替来源证明。
- 现有独立 ref/arrayRef 在声明时捕获 Schema，实际值在 Publish 时捕获；保留已有 Schema 更改前后的两份声明语义，现有非 JSON/非法 Ref/索引/同帧完整校验不削弱。固定 Tool Schema 注册/首次接收编译，后续帧不再重新传/编译不变定义；逐帧变化 Ref Schema 仍校验。
- 默认删除 Symbol.for('@aotui/sdk/view-type') 特化跨副本行为重捕获。实际共享 SDK 使用真实多包解析/peerDependencies；不强求每个不同 App 进程只有同一物理模块，问题是一个 App 组合中的声明归属。保留真实身份 WeakMap 及必要错误识别。
- 保持 #08 的纯公共 Schema 与两项 x-aotui-ref 扩展，库特有元数据只在 SDK 导出消化，正常业务键/值不删；继续使用当前 TypeBox 和守卫，不新增 Context Schema 或 Validator SPI。

### W1-02 · 原观察所有权与执行入口

- App 维护当前健康完整 Frame 与当前 opening，一次注册固定行为；轻量 update 通知，Runtime 按需 Pull；不改成每次 commit 发送完整帧/远端 ACK。Runtime 把同次 Frame 的正文、Ref、Tool/close 资格、原 Context 及来源冻结成原观察；Context 缺席与 {} 不归一化，Context 不进入模型/普通 Host snapshot/preview/诊断/可覆盖参数。
- 删除 Producer 历史 Sample/HeldTable、retainedSamples、sampleIds 及其仅为远端保留而存在的 retain/releaseSample、invoke.sampleId、清理和容量路径（以真实调用链为准）。不机械删除 Runtime 所需的内部 Snapshot 持有、采样身份、Host v4 独立样本释放和实际在途引用。不得在 App、Worker、Python 或本地 Producer 中隐藏旧样本表。
- Runtime 解析原资格、真实输入与 Ref 后，以可信通道下发原 viewId/viewInstanceId/ViewType、固定操作、原 Context（存在时）及业务 input（仅 Tool）。App 入口检查原实例/同次打开、实际业务数据及权限；调用前最后检查开页身份，普通更新不能用最新 Context/最新 enabled/最新 canClose 替换原资格。closeView 走同一原绑定规则。保持实际在途资源直到真实终结/退出，等待结束不等于实际完成。新观察失败不覆盖原健康 Turn；业务写入成功、后续投影失败仍是真实成功事实。
- 公开相同而 Context 不同的原观察不得错误共用执行依据；Runtime 内部存储可共享相等数据但保留实际独立采样来源。不可把 Context 放入普通公开 Snapshot、Host policy.project 暴露面、日志或模型工具 Schema 来方便派发。

### W1-03 · 实际资源保护及去配额

- 逐项对照 protocol.md#topic-02：删除 8 MiB 逻辑 Frame、100000 节点、深度 48、128 KiB raw input、4 MiB resolved input 作为公共业务合法性限制；按真实解析/分配/编译保护处理深度/节点；保留可配置 Command 实际单行字节与 Worker 实际发送/接收保护、Runtime 真实当前/历史/在途持有接纳。16 MiB/32 MiB 可作为已有策略基线但不定义公共合法性。不换一个名称偷偷恢复原逻辑配额，不以 Infinity 或仅 Worker heap 当安全方案。
- 原 Ref 放大接纳先于大规模深拷贝、完整序列化或昂贵 Schema 遍历：500 KiB 重复 200 次只是代表例；检查完整实际请求、每个展开位置、原 Context、closeView 与身份/字段。发送端在 postMessage / 行编码前进行必要保护，接收端仍独立验证；不能先分配巨型包再报错，也不能用 Command JSON 字节要求 Worker 模仿内部布局。记录实际保护对象、计量方式、默认/配置归属及失败时机，不声称估算等于实际 heap。
- SHA-256 保留规范化请求等价，定长摘要、不同请求同 ID 冲突、同请求重复读原记录，不伪造结果。既有捕获/临时字符串/字节与 native digest 实际占用均保护；不得只检查已经分配的 bytes；累计防重记录、ID/metadata/Receipt/待授权/待读取/待观察/待摘要工作按实际所有者有界接纳。取消等待不释放未完成 native/Policy 工作，不以删除旧指纹或已获准数据释放内存。资源不足拒绝新的未受理请求或报告已受理真实非进入；已派发未知不可伪称未执行。保留现有 Receipt TTL/读权限/防重语义。
- 必须验证同一 Frame 本地成功但远端因实际接纳失败时，原 Turn 仍按真实资格可用；接收/传输成功可在未伪造 epoch 的同一健康 Frame 重试，失败不回滚、不自动重试/裁剪、不把旧数据当当前。资源回收看实际完成/退出而非逻辑句柄释放。
- 不增加新的资源调度/管理平台；使用现有资源所有者的有限接纳、实际资源释放及必要简单内部计量。每个移除的保护列出对应真实保护对象；没有接替边界就不删除。

### W1-04 · App Protocol major 4

- 完整更新 aotui-app hello major、一次性声明与 Frame/Invocation/终态、Worker 内部协议和作者协议标记（按真实破坏性变更更新，不强行指定额外版本号）；v3 及 retired 字段明确拒绝，不自动回退、别名或按端实现不同语义。保留请求关联 ID，不误删真正的通道生命周期。
- 更新 Python 标准库 App（删除 self.samples、历史 Binding 表及 logical_frame_issue 的 JS 内部模拟；保留当前真实业务数据、开页、版本/权限、局部 Commit 故障与恢复），迁移 app-protocol-v3.md / vectors 到 v4 单一现行文件、neutral-raw.py / verify-command-protocol.py、真实测试和发布清单。历史只留 Git。
- Host stdio 仍 major 4；仅调整被内部迁移影响的 Python Host/TS Host 真实调用及测试。保留 Host v4 协议/逐样本释放语义，Wave 2 再单次切换；不要新增兼容两个 App major 的桥。
- 所有包实际版本、依赖及生成 aoapp.json 与当前构建一致；引用已经重命名的现行文件时同步维护文档/发布脚本。更新本波涉及的现行 README/AGENTS/Skill，保留前期用户文档修改，目标未来 API 不冒充当前 API。

### W1-05 · 清理与交付

追踪所有实际 imports/exports、动态加载、手写 Core Consumer、测试夹具、pack 脚本与 Python。只删除失去职责的路径；迁移或新增同等强度的行为测试，说明每个被删/改的旧测试为何不再表达目标合同。以新构建和实际安装包复现关键功能。交付最终 diff 和 `WAVE-1-RESULT.md`（实施者创建，初始模板见第 7 节；此文件尚不存在），进入负责人 CR，不自行标记已验证或推进下一波。

## 5. 测试计划（开发自测 + 可复现的独立验收）

ID 是验收用例编号，不是新代码实体。优先在已有测试文件迁移/补足，使用真实公开入口；测试用 gate/deferred 控制时序，不依赖 sleep 猜测竞态。旧合约专门验证已确认退役字段/上限时，替换为新合约正负用例，而非删除行为保证。

| ID / 优先级 | 场景、刺激及必须观察到的事实 | 主要现有测试入口 |
| --- | --- | --- |
| S01 / P0 | 普通/静态、single/multiple；一次注册，多页共享 handler；重定义/逐帧 handler/非法 Context 有无被拒；静态不带 Context；{} 与缺席精确区分 | core/src/tool/view-owned-tools.lifecycle.test.ts、core/src/projection/phase1-contract.test.ts、sdk/type-tests、SDK createApp.test.ts |
| S02 / P0 | 正文/Refs/Tools 完全相同，Context v1→v2；原 Turn 调用/close 得 v1，新观察得 v2；原 context/Ref 不受后续修改；不能按公开内容错误去重；多个页正确路由 | core/src/invocation/{scoped-interaction,scoped-interaction.close,turn,snapshot-sampling}.test.ts、真实 Worker/Command |
| S03 / P0 | 普通更新禁用 Tool/close，原资格仍可调用固定行为；真实业务权限/版本变化可拒；Host 撤权/Turn 退休/App 停止/同名关闭重开禁止旧调用；无重新 enabled | Core invocation + runtime worker-host.* 与 neutral-python.e2e |
| S04 / P0 | getter 不执行、循环/稀疏数组/非法 JSON 拒绝、enabled 改动其他页/重入/异步拒绝；原身份/epoch/数据不发生错误安装；修复下一帧；业务已写入但投影失败不伪报写入失败 | phase1-contract、coordinator、SDK createApp、Worker projection-refresh |
| S05 / P0 | 正常 Host snapshot、preview、policy.project、消息/工具/诊断中放入唯一 Context 哨兵值检查不泄漏；恶意调用附加 context/错误来源拒绝；执行端只接受原可信请求 | Core public-entry、Runtime public-entry/receiver、Worker/Command/stdio Host v4 |
| S06 / P0 | 高频本地提交不传完整帧，Pull 一次采样同源完整数据；未采用/迟到/释放及原 in-flight；App 执行端无历史 Sample 表/retain/releaseSample | snapshot-sampling、retention-lifecycle、worker-host.projection-refresh、neutral Python |
| S07 / P0 | Ref 普通参数（string/object/array）、显式 refParam、private/protected/public、直接元素/字段、字面转义、顺序/重复/optional absence；源 App 关闭后获准原 Ref 仍可读/传值 | core/src/tool/{ref-conformance,snapshot-value-arguments}.test.ts、ref-v2、core/src/invocation/public-refs.test.ts、现有 Adapter 集成 |
| S08 / P0 | 一次实际业务调用、不同 ID busy、相同 ID 重复/冲突、超时 pending、通道失联 unknown、真实退出释放、close 与 Tool 共用槽、批次不自动刷新；receipt 读授权及防重过期边界 | b2-invocation、scoped-interaction、worker-host.tool-invocation/ref-invocation/resources、runtime lifecycle |
| S09 / P0 | SHA-256 同规范请求键顺序相等/不同字段冲突；摘要、Policy、授权、执行、读取均用 gate 测试等待取消/Turn 退休/关闭/异常/迟到；关闭不谎称 native/Policy 结束；防重存储不持有完整请求；记录/ID/Receipt/待任务累计接纳耗尽仍安全 | b2-invocation 与同一资源持有测试；实际内存/记录统计或可复现 fixture |
| S10 / P0 | 合法大于旧 8 MiB Frame/128 KiB raw/4 MiB resolved、旧节点/深度界限外的合理数据（真实后端配置允许才应通过）；同一数据在更小真实限制时明确拒绝；极端对象/深度/消息解析安全；不能依赖模型 token | snapshot/validator、projection、真实 Worker/Command，基于安全受控大小；每项旧限制逐项证明 |
| S11 / P0 | 500 KiB public Ref×200 及原 Context/close 放大在安全资源不足时于昂贵展开/序列化/handler 之前拒；资源够时正确传递；含直接 Host 输入、跨 App、重复值、消息长度和真实分配观测；不先分配大包再检查 | snapshot-value-arguments、worker-host.ref-invocation、transport；复用小配置与实测压力，避免真实 OOM |
| S12 / P0 | 本地健康 Commit 成功、实际远端回复超限/Runtime 接纳失败；新观察明确失败、原 Turn 不被冒名替换；释放资源/调整实际边界后同 Frame/epoch 可重新观察；真实断流退出另行撤销 | receiver.lifecycle、worker-host.projection-refresh/resources、neutral Python |
| S13 / P0 | App v4 hello/声明/frame/context/invoke/终态合法与非法向量、旧 major 3 和 retired fields 拒绝；错误实例/请求关联/非法消息；Worker 与 Command 同语义；传输物理容量可不同 | runtime/src/e2e-test/neutral-python.e2e.test.ts、neutral-seal、verify-command-protocol.py、node-worker-backend、external/worker message tests |
| S14 / P1 | Ref 声明时 Schema 捕获、Publish 时 value 捕获、实际值错误不安装；本地实际深拷贝一次及固定 Tool Schema 不逐帧重编译；Plain/Standard/TypeBox、两扩展/业务同名键、Unicode 溢出、unsupported | sdk/src/app-factory/createApp.test.ts:273–334（原基线）、schema-export、core/tool/tool-parameters、schema/ref vectors、现有测量 fixture |
| S15 / P0 | 真实共享 SDK 多包正向，独立副本行为定义拒绝（含无副作用/正确诊断）；现有包消费和作者类型未削弱；Core 不新增 Node 专属依赖；真实公开导出 | sdk-copies fixtures、worker-app-contracts、public-app.integration、verify-package-consumer、public-entry |
| S16 / P0 | TS Host→Python App(v4)、Python Host(v4)→TS App、Python Host(v4)→Python App(v4)，实际文件打开/修改/原 Ref、收据及释放；Host major 4 仍匹配；真实安装包/新 dist，无旧包兜底 | runtime/examples/python-{files,host}.py、neutral-python.e2e、tests/agent-driver-adapter/b4-public-stdio.integration.test.ts、Core 公共示例 |
| S17 / P1 | 同任务同环境对照本地复制次数、峰值内存、IPC/Commit/Observe/Invoke 延迟、反复采样释放和持有；对照已存在测量 fixture，记录实际数字、未测范围及差异原因 | core/tests/fixtures/{measure-local-frame,measure-turn-retention,verify-snapshot-reachability}.mjs，按新合同迁移其中旧预期 |
| S18 / P0 | Core/SDK/Runtime 及受影响 Driver/Adapter/Host、实际 Demo 编译/加载，生成清单与协议/包依赖一致；公开 API 示例可用；无旧协议分支/无 Wave 2/3 越界 | 现有 build/consumer/集成测试与 Git diff 审计 |

### 测试执行顺序与现有命令

在实际依赖版本/链接正确的前提下执行；不使用历史通过数替代新结果。先定向测试每个切片；Wave 1 交付时至少完整运行 Core、SDK（含静态类型）、Runtime 的现有测试，以及受影响 Host/Adapter/实际消费者的必要测试。Root 集成测试按实际变更覆盖（若整套合理且可运行则执行），最终 Wave 3 才承担完整发行矩阵。构建脚本会清理各自 dist（正常生成物）；禁止清理业务目录、用户数据或整个 Git 工作树。

```sh
(cd core && pnpm run build && pnpm run test:run)
(cd sdk && pnpm run build && pnpm run typecheck:static && pnpm run test:run)
(cd runtime && pnpm run build && pnpm run test:run)
```

在相关包构建后使用 `pnpm exec vitest run <现有测试路径>` / 根 `pnpm run test:adapter-integration`，按包依赖顺序重新构建受影响 Driver/Adapter/Host 和实际 App。使用真实 `runtime/dist/stdio.js` 执行 `python3 -B runtime/examples/python-host.py --bridge <绝对路径>`，并用已有 Python App/Host 路径验证三条实际连接（Host 仍 v4）。消费验证复用 scripts/release-local.mjs、sdk/tests/package-consumer/verify-package-consumer.mjs（要求真实 consumer directory、evidence 和 profile），按脚本参数/平台能力执行，不能伪造依赖或用源码路径/旧 dist 替代实际包。第一波最低要求为与本波改动相关的新构建 Core/SDK/Runtime 包公开入口及 App v4 Python 资产的实际安装验证；完整发行矩阵在第三波。真实环境阻塞要具体说明，不跳过硬门禁宣称通过。

性能/资源证据用已有 fixture、必要的局部测试计数和进程级测量；对照源码基线时使用隔离临时构建或已核实的可比证据，不 reset 用户工作树。记录机器/版本/实际配置、输入规模、重复次数、预期与实测、真实状态，绝不为演示制造 OOM 或设任意百分比指标。

## 6. 负责人独立 CR 与验收计划

开发者提交候选实现 ≠ 通过验收。负责人先审 diff，再独立复现，并给出阻塞项及处置；Gemini 不能代替此结论。只以真实源码、测试定义、实际执行与包内容为证据。CR 顺序：

| Gate | 负责人检查（不得以代码行数、测试总数或 AI 自述代替） | 通过标准 |
| --- | --- | --- |
| G0 范围/基线 | 比对 ece655221 及在途 diff，检查用户文件保护、所有必要消费者、未授权范围、无新核心概念/双轨、版本/文档边界 | 范围清楚，App v4 / Host v4，未提前 Wave 2/3 |
| G1 所有权/语义 | 逐条追踪注册→Commit→Pull→接收→原观察/选择→解析→派发→Receipt/实际退出；审 Context/Ref 等价、私有性、开页/实例身份与原资格；搜索历史所有者及 retired 字段，不机械删内部合法 hold | S01–S08 全部符合，独立重跑最关键的原 Context/权限/重开/源关闭用例 |
| G2 资源与竞态 | 检查分配、复制、序列化/clone/解析、记录、Policy/hash、实际任务计量的入/退时机；检查所有 await/reentry、非协作任务、通道损坏及 cleanup；真实负载下证明无静默驱逐/无界积压 | S09–S13、S17 中资源正确性通过；每个删除的业务限制都有实际保护证据；资源或身份失败一票阻塞 |
| G3 SDK / 依赖 | 审现有 API、类型、声明 Schema 捕获与实际值唯一捕获、库元数据及真实多包消费；检查不必要防御是否真删而不削弱外部边界 | S14–S15；需要的 TS/JS/真实包行为均有证据，不能只信 source tests |
| G4 真正交付 | 从候选源码重新构建，独立跑必要 unit/type/集成、三条跨语言真实业务及实际安装包；核对测试向量/README/manifest/lockfile/导出、退出事实及残留 | S16–S18，旧 App major 明确拒绝、Host v4 保持、关键测试真实通过；无旧 dist/测试降级 |
| G5 结论 | 记录 findings（严重性+file:line+可复现条件+影响+修复建议）及通过/未通过/阻塞，分类合同和阶段状态只按事实更新 | 没有未解决的硬门禁失败；P1 观测性/性能问题按实际风险处理，缺少证据不声称收益；经负责人确认才进 Wave 2 |

CR 特别查：是否为了 32 字节摘要引入新的无界队列或假取消；是否为了 8 MiB 减法把 OOM 转移到 Worker 主机；是否为了单次拷贝信任作者冻结对象或推迟到 enabled 之后；是否为了删 sampleId 把最新 Context/新开页当原操作；是否为了通过新测试将仍需验证的安全/业务事实、旧失败、真实消费者从断言中删掉。

独立验收至少挑选/复现 S02、S03、S05、S08–S13、S15–S16 的关键正负及竞态/资源场景，完整校验实际命令结果与产物来源；其余按风险、diff 和现有有效证据决定是否重复运行，不机械全矩阵反复。发现缺陷时由 Gemini 修复，负责人复验受影响测试和相邻语义。未执行/受阻/推断分别记录；不宣称本波已验证，直到硬门禁有真实证据。未授权进入 Wave 2、发布或推送远端。

## 7. 开发交付报告（由 Gemini 创建 WAVE-1-RESULT.md）

只需要一份报告，不新增管理系统。包含：

1. 基线 HEAD、原工作树修改、实际使用的 Node/pnpm/Python 与依赖解析；完成的源码切片/提交或可审 diff，保留的用户修改。
2. W1-00 至 W1-05：每个任务的完成/未完成/阻塞、主要文件/行、为什么改、没有改什么；列出实际所有权路径和旧路径删除证据。
3. S01–S18：PASS/FAIL/BLOCKED/NOT RUN、具体测试文件+用例名、执行命令、退出码、数量/实测数据、产物来源。提供可复现资源/竞态证据、真实保护边界的去留表、三条跨语言真实结果。
4. 旧测试变更清单及迁移理由、旧 major/已退役字段负向测试、公开 API/版本/打包资产检查、剩余风险或设计反例。说明没有把任何仍应验证的行为测试改成空断言、mock-only 或 skip。
5. 自审发现与修复、仍需负责人 CR 的问题、明确未通过门禁。状态只能是“待负责人 CR/验收”或“阻塞”，不自行标记“已验收”、不改设计决策，不开启 Wave 2。

此文件是研发执行依据；完整目标合同仍在分类设计文档。所有决策均按四原则：真实共性、必要职责、长期净收益、最小机制。
