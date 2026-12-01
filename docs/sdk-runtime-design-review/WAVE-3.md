# Wave 3 · SDK 作者合同与最终全栈验收

> 状态：待 Gemini 并行开发、负责人独立 CR/最终验收。源码基线 `066fa84e3`（[Wave 2 独立验收](WAVE-2-CR.md)），设计基线 `9f4826660`。执行 [INDEX.md](INDEX.md)、[IMPLEMENTATION.md](IMPLEMENTATION.md) 已确认合同，不新增设计议题。

## 1. 目标与范围

最后一波唯一新增公共作者能力是 #06A：Ref 声明、局部 link 与 Frame 发布集合收敛到一次同步构建，消除手写 refs[] 的漏注册风险。#07 随退役路径清理，#08 保留标准公共合同与现有 Validator，#10 完成真实跨语言及发行验收。其余已验收语义与保持现状决定均为回归护栏。

- App major 4、Host major 5 保持；Core Producer、Runtime Turn、原 Context/Ref/授权、XML+Markdown、同 App 单在途、真实 Receipt 与资源合同不重新设计。没有模块合同变更证据不机械升 Worker/作者内部协议版本；SDK 作者 Breaking Change 必须如实反映于实际公共 API、包/依赖/清单/说明。
- 保留普通 page.frame({body,name?,context?}) 和静态 frame()，有 Ref 采用同步 page.frame(({ref})=>({body,name?,context?}))。统一 ref(id,value,options) 自动登记与 link(label)/link(label,index)，删除旧 SDK 根 ref/arrayRef/formatRef、手写 refs[] 与失去职责的公共类型。不保留兼容双轨。底层 Core/Command App 的 JSON refs 数据保持。
- 禁止新增公开 FrameBuilder、Session、Registry、渲染 DSL、内容树、异步渲染、扫描/自动补注册、引用目录、兜底/自动重试、Schema/资源管理平台。保持 #05 Context 作者语法、#06C 寻址与 #08 Plain 优先/Standard/现有 TypeBox；退出条件未满足不换 Validator、不恢复 pattern。仅处理确证缺陷与旧路径，不借收官扩大业务或重构稳定内核。
- 开发与本地发行验收不等于远端发布。无授权不推送/发布，不发送真实业务数据/源码至外部服务或产生额外费用；真实远端模型与其他平台无法执行时如实记未验证。

## 2. 实际基线与影响面

Wave 2 独立 2783 项 Vitest、IDE 6 场景/51 调用、真实 Wire、309 项冻结输入与 5 份 tarball 已验收；这些不是 Wave 3 新测试结果。当前已确认 `066fa84e3` 独立提交，工作树仅 AGENTS.md 长期价值评审段落未提交。执行前重新核对 HEAD、staged/unstaged、依赖及工具链，保留用户修改，禁止 reset/clean 或覆盖业务数据。前两波未验证的远端模型引用成功率/缓存/计费、作者盲测、人工 GUI、跨平台、生产长负载在最终报告逐项处置。

| 影响面 | 风险及真实依据 |
| --- | --- |
| SDK 作者入口 / 高 | sdk/src/index.ts、app-factory/createApp.ts:16–29/96–112/147–173、refs.ts、data-fields.ts、type-tests；现有手写 refs、PublishedRef、arrayRef/formatRef/readFrameRef 改为一次局部注册与原 Core Commit |
| Schema / 中 | schema-types.ts、schema-export.ts、view-type-tool.ts、Core tool-parameters；保留真实推导、名义扩展及必要编译/导出，删除仅为旧作者入口而存在的处理 |
| Planning / 高 | demo-apps/planning-app/src/tui/{PlanningApp,PlanListView,PlanDetailView}.ts；真实辅助函数返回 body+refs 且 refs.push，改为显式传入作用域 ref 并返回普通正文 |
| SQLite / 高 | demo-apps/sqlite-work-items/src/index.ts:72–88、176–204；state 当前缓存 Content(body/PublishedRef[])，迁移为实际业务行/selector/必要普通数据，在 Frame 回调内构建 |
| IDE、Terminal、Lite Browser / 低 | 本次定向检索未见其生产作者路径使用旧独立 Ref formatter；重新核查实际调用者，只迁移必要项，未受影响不改业务；全部新构建和真实行为验收 |
| 实际包消费者 / 高 | runtime/examples/files/app.mts、sdk/examples/files/author-plain.ts、sdk/tests/fixtures/{ref-prompt-app,batch-three-contacts,work-items-plain,ref-app,sdk-copies}、runtime/tests/fixtures/managed-host-app.mjs、stdio-v5/app.mjs、provider-mode-*、public-app integration；同步迁移 TS/JS/真实安装 |
| Core/Runtime/Driver/Host / 低至中 | 只做实际依赖迁移与退役残留审计、全栈回归；不改已验收的权威捕获、执行、Turn 和 Wire |
| 文档/发行 / 高 | SDK/Core/Runtime README、AGENTS、App Builder Skill、release-local、consumer-boundary、generate-aoapp、清单/锁；默认 Plain JSON Schema、新作者合同、实际公开入口 |

## 3. 并行任务及唯一文件 owner

Wave 2 实际环境最多同时运行三名子代理 + 主代理。本波充分利用真实可用能力，首批 A/B/C 并行，主代理统一接口/范围及集成；D/E/F 按容量轮换或并发。若资源受限据实报告，不虚构代理数。先短 W3-00，再让消费代理按统一接口实施，不等待 SDK 全部完成。下面是研发分工，不是生产实体。

| 工作包 | 实际负责范围与依赖 |
| --- | --- |
| W3-00 主代理 | 核对基线、实际旧调用清单、最小作用域函数/link 类型及捕获时序；统一真实目标类型，不创建临时 stub/shim |
| A / W3-01 SDK | sdk/src/app-factory、src/index、必要 schema 类型/SDK 内部测试及 type-tests；首批，尽早给 B/C 共享类型，独占公共接口 |
| B / W3-02 复杂作者 | Planning 与 SQLite 全部受影响源码、示例、各自业务测试；按共享接口立即并行迁移 |
| C / W3-03 消费者 | SDK examples/tests/test fixtures、Runtime examples/fixtures、Root tests/fixtures、实际包消费与受影响 IDE/Terminal/Browser 测试；不写 A/B 文件 |
| D / W3-04 退役审计/文档 | Core/Runtime/Driver/Adapter 旧路径只读审计、README/AGENTS/Skill、协议/manifest/生成清单；仅主代理批准确证问题后改指定生产文件，避免独立重构 |
| E / W3-05 独立开发自审 | 只读反例、真实 JS/TS 作用域与资源、来源与业务失败、作者/模型收益证据；发现缺陷交唯一 owner 修复，不并行覆盖 |
| F / W3-06 主代理/发行 | 合流、全栈新构建、隔离发行及真实 Demo 安装、10/10 最终证据矩阵；可先准备环境，最终统一产物验证 |

优先同一基线的独立 worktree/branch/build 目录；共享工作树则严格文件 owner，主代理统一 build/install。禁止多个代理并发写同一公共类型/测试/README/lockfile，或清理共享 dist/node_modules。接口问题由唯一 owner 直接修复，不造双轨。每个可运行切片先定向测试；主代理审 diff、按依赖合流，再新构建同一候选。子代理各自绿色不等于集成绿色。保留原 AGENTS 用户段落，未经允许不将无关改动混入提交。

## 4. 开发合同与 CR 红线

### W3-01 · 单一作者 API

- frame 回调同步且只执行一次，不保存、不隐式重跑、不提前分配 view_id 或二次渲染。对象/回调均返回相同 body/name/context 合同；静态 frame() 不接收回调，有 Context 仍必填，无 Context 仍缺席。沿现有字段/descriptor/sync 边界检查；旧 refs[] 无论对象还是回调返回均拒绝，不静默忽略。保留 defineViewType<Context>()({...}) 及已有类型推导，不逼作者显式泛型/断言。
- 每次 frame 回调一个局部集合，ref 同步登记真实底层声明，link 只是 Markdown 字符串。第二次同 id 立即同步抛含 id 错误，不覆盖合并，优先在昂贵导出前检查；跨帧/页同名合法。一个声明多 link 或无 link 仍发布一次，不依赖正文扫描。只导出必要的作用域 ref 函数类型供辅助函数显式接收，具体类型名由 A 统一。
- 保留 Schema 对 value 的类型检查、readonly array/tuple、普通 JSON/Standard/TypeBox、refType/itemType；非数组 link(label,index) 编译失败，JS/any/宽泛类型 runtime 检查实际数组、非负安全整数及存在元素（含稀疏拒绝）。根 link 通用，label 维持原转义。不要为推导创建复杂类型 DSL。
- ref 注册函数仅在同步回调实际执行期间有效，正常返回、抛错、非法返回/Promise 后 finally 关闭。拒绝实际 async/Promise，避免 unhandled rejection，不执行任意 thenable getter；逃逸闭包/微任务不能修改已构建/下次 Frame。局部集合不挂长期 ViewHandle/App state；逃逸函数不应无必要地长期持有可释放注册集合/业务值。纯 link 格式化无权注册或修改集合，不创建字符串追踪、额外长期生命周期。
- #07：SDK 只做轻量声明诊断及必要 Schema 导出，优先保留 Schema 声明时规范化捕获的现行语义，真实 Ref/Context value 仍仅 Core Producer Commit 权威深捕获一次；所有候选在 enabled 前捕获。不得在 SDK 重复深复制/冻结实际值、重复执行实际值验证、用 freeze/断言/缓存标志绕过 Core。Schema 编译、规范化、实际约束及外部接收独立验证仍有职责。若调整 Schema 捕获时机，须按 createApp.test.ts:273–335 原合同和 #06/#07 证明一致性，不能丢失必要语义。
- 构建/Commit 失败不部分安装、不消耗错误 opening/epoch、不污染下帧；业务已成功而投影失败仍如实。保留 Wave 1/2 实际接纳、私有 Context、原授权、实际 Ref 放大/派发和 Receiver 防护。删除旧公开函数、手写 refs[] 及失去职责的 PublishedRef/ArrayRefOptions/readFrameRef 等旧适配；必要小型内部登记/格式化函数可以保留，不为旧作者留兼容入口。低级 Core/Command Wire refs 不删。

### W3-02/03 · 真实作者迁移

Planning：辅助函数接收作用域 ref 函数类型、返回普通正文，不返回发布集合；在同步 frame 回调内组合，保持 Plan/Phase/Task 对象选择、状态和持久化。SQLite：业务 state 保存实际行/选中对象/版本等，不缓存 collector/link handle/PublishedRef[] 或自制发布物；每次 Frame 基于真实业务数据生成 body/link/Context，保留 DB 成功与投影失败分离、权限、版本、开关页及健康恢复。不重写服务或业务模型。其它 Demo 没有旧 API 使用时只做必要迁移与真实回归。

迁移全部实际 TS/JS 作者、双文件、普通/名义 Ref、provider/stdio v5 fixtures、真实 SDK 多包与独立安装消费者。共享 SDK 的真实 peerDependencies/解析正向和独立副本拒绝负向不回退。禁止源码别名/旧 dist 规避 exports。每条旧测试改写说明原事实与新等价正负断言，不删仍有职责的测试。

### W3-04 · 最终减法与合同一致性

审计实际生产路径/导出/文档/示例/包中的旧作者函数、Sample 所有权、跨 SDK 副本重捕获、自动引用目录、XML 拒绝、作者库元数据及旧协议。历史设计与明确负向测试保留历史词，不以 rg 零结果为成功；内部 snapshotId、真实执行 hold、Receipt、关闭与诊断有独立职责，不能机械删。无实际问题不改 Core/Runtime/Driver。保留 Plain/Standard/TypeBox 当前子集，两项名义扩展、普通业务键如 ~kind/pattern，必要补丁守卫；不恢复 pattern 或新增特定库适配。README/AGENTS/Skill 更新为真实当前 API、Plain 默认及 v4/v5，保留 #03/#05/#08 合同，不维护过时现行入口。

## 5. 最终测试计划 F01–F24

测试编号只用于验收。前两波 S01–S18/T01–T22 的强制语义全部适用，使用本矩阵对应真实测试证据，不要求机械重复同一命令。strict 类型负向测试必须实际检查 @ts-expect-error，不靠 any 或强转跳过。

| ID / 优先级 | 场景及必须观察的事实 | 负责 |
| --- | --- | --- |
| F01 / P0 | 普通/静态、有无 Context 对象与回调，类型与缺席/{}，静态回调/旧 refs[]/额外字段拒绝 | A |
| F02 / P0 | 根/数组/readonly tuple、Plain/Standard/TypeBox 值推导、辅助函数作用域类型、错误 Schema/value/Context 与非数组索引编译失败 | A/B |
| F03 / P0 | 一声明多个 link、无 link、label 转义，实际仅发布一次，scope/nominal/schema/value/已知地址正确，无扫描或目录 | A/C |
| F04 / P0 | 同帧重名第二次同步失败含 id、跨帧/页同名合法、无部分安装/污染 | A |
| F05 / P0 | 正常返回/抛错/非法返回/Promise 后逃逸 ref 拒绝，微任务不污染、不调用 thenable getter、无未处理 rejection、只执行一次 | A/E |
| F06 / P0 | JS/any 负、小数、NaN/Infinity、超长、不存在/稀疏、非数组索引拒绝，合法根/元素准确 | A/C |
| F07 / P0 | Schema 声明与 Commit value 捕获，getter/循环/非法 JSON、作者突变、enabled/reentry、失败保持原 opening/epoch、真实写入与投影失败分离 | A/E |
| F08 / P0 | SDK 无重复实际值深捕获/验证，Core 一次权威路径、固定 Tool 不逐帧编译、动态 Ref 校验，真实独立 Receiver | A/E |
| F09 / P0 | 真实安装公共导出/声明无旧作者 API，低级 refs 仍可用；共享多包 SDK、独立副本拒绝、App v4/Host v5 | A/C/D/F |
| F10 / P0 | Plain/Standard/TypeBox、名义扩展、tuple/optional/default/null、Unicode 溢出、pattern 拒绝、业务同名键、Provider 约束；守卫/向量 | A/D/F |
| F11 / P0 | Planning 真实 Plan/Phase/Task、根/元素、辅助函数、完成/更新、对象选择及持久化，无漏注册 | B |
| F12 / P0 | SQLite 真 DB、列表 protected/详情 private、版本/状态/权限、实际写入与失败恢复、opening/持久化 | B |
| F13 / P0 | 真实 IDE 同类型多页、原 Context/版本、精确 old_string、实际 ESC/字面、原 Ref、LSP 及实际进程退出 | C/F |
| F14 / P0 | Terminal 真实启动/运行/取消/退出、单在途与后台任务、ANSI；Browser 真实业务/原数据及失败，保持现有功能 | C/F |
| F15 / P0 | public string/object 跨 App 普通兼容 Tool，无预先约定；nominal、scope/consumers、路径/数组/字面/重复、原 Turn/源关闭/放大保护 | C/E/F |
| F16 / P0 | Wave 1 全部硬语义及 CR-01–04：私有 Context 诊断、派生分配前保护、Command parser、大 Frame、实际接纳恢复、防重/在途 | F/E |
| F17 / P0 | Wave 2 原 Turn/one-shot/空采用、跨源计划/reentry/迟到/取消实际工作、原 Active/授权与资源；Host v5 并发 release/new begin | F/E |
| F18 / P0 | Wave 2 无目录、XML 自由文本/合法字面量、原 Ref/Tool/close、Provider 最终真实请求/预算、多 Source/反馈/Console/Native/批次 | C/F |
| F19 / P0 | 三条真实 TS/Python 链路、新安装 v4/v5、磁盘/Ref/Receipt/PID、独立向量、旧 major 拒绝，无内部公式/逐样本复刻 | F |
| F20 / P0 | Core/SDK/Runtime/Driver/Adapter、Host CLI/Electron/GUI 自动化、五个 Demo 全部新构建及现有测试、真实持久化/关闭 | F |
| F21 / P0 | 双隔离构建、5 包发行、三类消费者安装/重装、真实 Demo/IDE 安装产物、exports/类型/manifest/lock/hash/mode/补丁/资产一致 | F/D |
| F22 / P0 | 10/10 强制合同证据、旧路径退役/保留职责、现行 docs/Skill/示例实编译执行、无用户数据丢失、兼容双轨、新概念或越界 | D/E/F |
| F23 / P1 | 同环境代表性捕获/编译、内存/GC、IPC/Commit/Observe/invoke、试算/实际请求大小、真实压力与资源对照 | E/F |
| F24 / P1 | 同等条件 Agent 作者盲测首次编译/行为/漏注册/修复成本，局部 Ref 与旧目录的实际模型引用/任务准确率与 token；不可获得则据实记录 | E/F |

F01–F22 为工程正确性及真实交付硬门禁；环境阻塞必须标明而不是写 PASS。F23 资源正确性仍是硬合同，性能收益不设任意百分比。F24 的实际收益不能凭局部 mock、已有上下文的代理或代码行数宣称证明，最终外部验证边界由负责人决定。

## 6. 构建、实际发行与长期收益

- 使用现有 Core/SDK/Runtime build/test:run、SDK typecheck:static、Driver/Adapter build + vitest、Host build:all/test:driver-types/test:run、Root test:adapter-integration、Python 向量/installed Host、真实 Demo/IDE 既有脚本。按 Core→SDK→Runtime→Driver→Adapter→Host/Demo 真实依赖构建，Core TypeBox 守卫启用；Root AOTUI_PACKAGE_CONSUMER_DIR 指向本轮实际安装产物，不能旧 dist 或路径注入。
- 使用 scripts/release-local.mjs 的隔离双构建、实际消费者安装/重装、冻结输入和 payload 哈希/权限核对。五个真实 Demo 按既有可安装方式打包/实际消费验证，不新建发行平台；版本/锁/manifest 与实际构建一致，不发布远端。完整实际测试矩阵覆盖前两波硬语义，不重复无关测试或构造新业务功能。
- 使用既有 GC/retention/hosted/IDE/IPC 测量、真实 Provider 本机请求；对照同任务、数据/配置/环境/产物，报告真实复制/内存/消息/延迟/资源和局限，估算不等于 heap；不造 Benchmark 平台，不以 LOC 或任意百分比代替收益。
- 作者盲测优先使用可隔离上下文的新子代理：同一小型合成双文件 + 列表/对象选择任务，仅提供对应旧/新实际公开文档、Skill 和已安装包，不给实现答案。同等工具/预算，记录首次产物/编译/行为/修复次数与实际耗用；不能隔离或无可比旧制品时称普通作者验证或 NOT RUN，不假冒盲测。
- 真正模型局部 Ref 可用性使用已有且明确获授权的真实推理环境，合成 Planning/SQLite/跨 App 任务对照旧目录和局部标记，记录真实请求、地址/选择/成功率、token；不主动向外部传送源码或用户数据、产生额外费用。无授权或环境，记录 BLOCKED/NOT RUN，仍完成本机 Provider 编码、XML、工具及实际业务测试，不能宣称真实模型、计费/缓存已验证。人工 GUI、跨平台发行、生产长负载同样按实际可用环境验证；不为此新建平台或自行降级硬门禁。最终发布判定由负责人依据证据作出。

## 7. 负责人独立 CR / 最终门禁

| Gate | 独立验收 |
| --- | --- |
| G0 范围/基线 | Wave 2 commit、唯一作者合同、实际 diff/文件归属/版本/文档，无越界或双轨 |
| G1 SDK 作者合同 | 逐段审 frame/ref/link/Commit、scope/reentry/逃逸/同步/类型/捕获，独立 JS/TS 反例，F01–F09 |
| G2 真实业务/Schema/Ref | Planning/SQLite 实际业务、真实 App/跨 App/nominal/Provider，F10–F15 |
| G3 Core/Runtime/Host | 原 Wave 1/2 CR、真实资源/授权/原观察/迟到/预算/跨语言，F16–F19 及 F23 必要资源 |
| G4 发行与 10/10 | 同一最终候选完整构建/实际安装、制品/依赖/资产、强制合同及收益证据，F20–F24 |
| G5 最终决定 | 独立源码审查、关键/相关全量复验、真实反例与制品；未解决硬门禁阻塞，不接受代理自述替代；明确最终发布准备与未验证范围 |

CR 特别查：是否用新 wrapper/管理器替代手写 refs[]；是否将 collector 挂长期 ViewHandle；是否丢类型/数组负向或重复深捕获；SQLite/Planning 是否混合业务与投影状态；是否误删低级 refs/真实来源/授权/资源；是否恢复目录或改变 XML 原字面/真实业务值；是否为未知模型收益扩展内核。不为收尾重开已确认议题。

## 8. 交付

主代理创建 WAVE-3-RESULT.md，记录真实基线、实际代理分工/文件归属/合流 diff、最终作者类型与示例、旧路径删除/保留职责、F01–F24 对应实际源码/用例/命令/退出码/结果/产物、五个 Demo/跨语言/资源/制品证据、10/10 决策逐项强制验收（保持现状不宣称重构）、作者/模型收益及全部未验证环境、自审缺陷和修复。报告必须代表同一最终整合候选，不拼接历史绿色摘要。

最终只能“待负责人 CR/验收”或“阻塞”。未经独立负责人批准不标记全部 10/10 最终验证、不发布/推送、不另起 Wave 4。真实反例与已确认语义冲突先交负责人最小反例和取舍，不增加兜底。

四原则贯穿：通用 LLM Agent Infra，简单/强大/稳定内核，拒绝不必要概念/实体/机制，十年真实净收益。
