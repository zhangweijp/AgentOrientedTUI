# AOTUI SDK / Runtime 实施依赖与统一验收计划

> 设计基线：源代码评审基于 `main@5a15b383c`，十项决策以 [INDEX.md](INDEX.md) 链接的分类记录为准。本文是实施计划，不是已经实施的事实。全部设计确认，不等于源码改造已授权或通过验收。

## 0. 目标、范围和执行红线

目标是使 AOTUI 成为可广泛接入 LLM Agent 的简单、强大、稳定 Infra；只承担事实的权威责任，不引入非必要实体、兼容/回退、预留抽象。十年净收益、真实消费者及可复现测试是变更依据，不以代码行数、API 数或假设需求立项。

- 先提交独立设计基线，再开始源码工作。保留现有用户工作树修改及业务数据，不通过 reset/clean 等破坏性操作取得干净环境。记录实现起点、工具链、实际依赖与未跟踪/未提交的相关事实；此前文档中已记载的最小实验仅作基线证据。
- **一个实现、一套语义、两个独立协议，各一次大版本切换。** 波次 1 App major 4；波次 2 Host major 5。目标分支不得保留同时支持旧/新 major 的生产路径。中间阶段可以存在尚未迁移的另一独立入口，但不发布混合版本，不为其增加兼容层；该阶段可运行路径保持一致，下一波完成剩余公开合同。整套发行在最终门禁通过后进行。
- 保持 #03 单 App 单在途、Host 同实例串行批次调度；#05 保持当前 Context TS 作者写法；#06C 保留通用 Ref 传参；#08 暂保留 TypeBox 验证器及必要补丁。它们是回归护栏，不是新重构任务。#07 随真实所有权变化清理，#10 全程约束跨语言迁移。
- 保留原 Turn、原 Context/Ref/资格、实际入口身份、失败反馈与真正在途生命周期。App Commit 成功与远端接纳不同，等待终止与执行终结不同，资源槽位释放与实际占用不同。禁止自动重采样、回滚、裁剪、重试、替代数据或扩大授权。
- 每波开始先读对应设计与现行 AGENTS，核对调用者/发布入口/测试；每波以实际构建、对应测试及清理结果为阶段门禁，失败先修复真实问题，不带病进入下一波。确实依赖下波改动的测试标明暂未完成及理由，最终门禁必须补齐；不删除失败测试或靠旧 dist 骗过验收。

## 实施前独立 Review 补充（已确认，适用于现有议题）

- **#02/#07 · 实际资源保护是第一波硬门禁。** 在现有资源所有者的接纳入口保护实际当前/历史数据、在途执行、Active Turn 防重记录与 Receipt、尚未终结的 Policy 回调、消息及 Ref 展开；拒绝新接纳不驱逐原有效资格或防重事实，不新增资源/配额管理器。将防重 fingerprint 从保留完整规范化请求字符串改为定长密码学摘要（优先标准 Web Crypto SHA-256，保持 Core 无 Node 专属依赖），按已有 canonical JSON 语义比较同一请求；摘要的 32 字节原始值（若编码则有固定额外开销）不等于整个记录的内存成本，也不保证无界记录数安全。计算摘要前仍保护实际捕获/编码资源；异步摘要不得绕过受理前时效复查、防重和真实等待边界。保留现有真实执行及读取授权语义，摘要碰撞风险不得描述为数学上绝无冲突。用同一请求不同键序、不同请求同 ID、等待/撤权及压力测试验收。Worker 发送完整回复前保护实际 structured clone/消息分配，接收端独立验证，不能只依靠接收后的大小检查或 Worker heap 限额。
- **#04 · 原观察来源绑定。** 标准呈现计划、最终实际模型请求及采用操作必须绑定原 Preparing Turn 身份，拒绝错 Turn 计划，即使 App/instance/View/Ref ID 全同。复用 Turn 身份，不恢复逐样本公开 snapshotId、不新建 SelectionToken/PlanRegistry。可信 Host 自建 Selection 是对其指定 Turn 的明确选择意图，Runtime 不可能仅凭业务 ID 判断 Host 实际发送了哪份内容；Host 负责实际请求与选择一致，Runtime 负责指定 Turn 的真实资格及数据。
- **#06B · 发布、可发现、授权三个集合不要求相同。** 删除自动目录不等于删除底层声明或授权；Host 明确按原观察、真实请求与策略选择 Ref，Runtime 验证 scope/消费者等原资格。已知地址或现有 Console 能力可使用实际获准数据；不从任意 Markdown 扫描推导发布/授权，不新增发现工具或尾注。真实 Planning、SQLite、跨 App 使用测试验证模型能够正确选择局部引用；若发现可用性明显回退，按原评审原则修正细节，而非增加兜底。
- **#07 · 保持第一波仍在使用的作者合同。** 现有 ref()/arrayRef() 在声明时捕获 Schema、在 Publish 时捕获业务值（sdk/src/app-factory/createApp.test.ts 的声明/嵌套 Schema 回归）。第一波消除业务值重复深复制/验证，不提前把现有 Schema 声明时机改为 Commit；第三波切换新 Frame 作用域入口时再明确新捕获语义。如果真实依赖要求共同迁移则前移相应切片，不新增兼容中间层。
- **执行纪律与可证伪性。** 每波只运行相关必要检查，最终全栈/实际发行验证；不新建 Benchmark 平台、多语言 SDK 或演示功能。#06A/#06B 的收益以真实作者与模型对照为准，失败先修正实际问题或按证据回到原设计，不以既有批准为由强推不合适的实现。以上均为现有议题实施约束，不新增议题 11。

## 1. 三波次依赖总览

| 波次 | 主决策 | 前置及同步范围 | 完成条件 |
| --- | --- | --- | --- |
| 1 · 语义与协议地基 | #01、#02、#05 底层、#07 本地/接收、#08 边界 | SDK 内部、Core Producer/Host、Worker/Command、Python App、运行时接收与实际资源 | 固定行为 + 原 Context 归 Runtime；App v4 干净切换；实际资源保护成立；现有作者/Host 消费者能继续构建验证 |
| 2 · Host 生命周期与呈现 | #04、#06B、#09，#07 Host 收敛 | 依赖波次 1 的原观察；Core Turn、Runtime、stdio、Driver/Adapter、Console、Host/预览、Python Host | 唯一 Turn 所有权；Host v5 干净切换；无自动 Ref 目录；合法自由文本可呈现；实际选择、预算和执行一致 |
| 3 · SDK 作者合同与全栈验收 | #06A、#07 残留清理、#08/#10 回归 | 依赖前两波的稳定 Frame/Turn；SDK、全部真实 App、示例及实际安装消费者 | 单一 Ref 作者入口、完整回归、压力/竞态证据、实际包及跨语言端到端验收 |

#06A 的作用域作者 API 在第三波公开切换，但 #07 的唯一 Core Producer 深捕获是第一波的底层合同，不能等第三波才消除 SDK→Core 重复深复制。第一波在现有作者入口上直接接入新的权威捕获路径，第三波替换 Ref 作者入口，不同时维护两套新旧实现。#07 的跨 SDK 副本重捕获默认随 #01 在第一波删除；第三波核对实际多包消费及残留。若编译/实际依赖要求某项前移，记录理由并同波完成真实闭环，不另建过渡兼容机制。

## 2. 波次 1：语义与协议地基

研发执行入口：[Wave 1 任务书与独立验收](WAVE-1.md) · [Gemini 开发交接 Prompt](WAVE-1-GEMINI-PROMPT.md)。本波源码由 Gemini 实施，候选交付由研发负责人独立 CR 与验收，未通过不得进入下一波。

实施顺序：

1. 从 [#01](protocol.md#topic-01) 固定普通 ViewType 行为和 `contextual: boolean`、一次注册开始。SDK 保持 #05 的作者写法；Core Producer 以实际注册的行为生成当前 Frame 及资格。完整数据先权威捕获/复制/冻结，再运行 enabled，原子安装；不逐帧携带行为。对 #07 合并 SDK 内部数据捕获与 Core 的实际提交路径，不增加 TrustedJson/认证层。
2. Node Worker、本地 Core Producer、Command/自定义后端统一当前 Frame + Pull、私有 Context 在 Runtime 冻结并回传的合同。移除 Producer 历史 sample/retain/releaseSample 与按 sampleId 执行的全部路径、无用清理责任；固定执行入口验证原打开身份、实际输入及业务状态，不以最新 Context 或 enabled 替代原依据。内部采样身份与真正在途保持。
3. 按 [#02](protocol.md#topic-02) 七项逐一迁移：删逻辑 Frame 8 MiB、100,000 节点固定公共配额、深度 48 业务约束、128 KiB raw args 和 4 MiB resolved input 业务配额；保留或合理调整真实解析、16 MiB 传输及实际历史持有保护（32 MiB 只作现有策略基线，不固定为协议），核对 Schema/Receipt/stdio 真实边界。实际 Ref 放大接纳覆盖完整派发（含 Context/close），先保护再昂贵展开/复制/Schema 遍历。不能简单将所有上限设为 Infinity；不强制 Worker JSON.stringify 模拟 Command 字节。
4. 完成 App major 4 单次切换：更新外部协议实现、同构 Worker 内部消息与后端接口、必要作者协议版本/清单、python-files.py、app-protocol-v4 说明/向量（由旧现行文件迁移/重命名）、neutral-raw.py 及相关 App 执行/生命周期测试，旧 major 3 明确拒绝。同步 SDK/Core/Runtime 构建及实际消费者需要的内部调用改造，不把 Context 私有值暴露给 Host。

重点源路径（按实际迁移确认，不是新增模块清单）：core/src/projection、core/src/tool/view-owned-tools.ts、core/src/snapshot、core/src/invocation、sdk/src/app-factory、sdk/src/tools/view-type-tool.ts、runtime/src/worker-runtime、runtime/src/adapters/snapshot、runtime/src/adapters/{node-worker-transport,local-command-backend,external-app-protocol,worker-message-capture}.ts、runtime/src/spi/runtime/execution-backend.ts。

阶段门禁：

| 验收 | 必须证明 |
| --- | --- |
| 固定声明/Context | 多实例共享固定行为；Context v1→v2 原 Turn 传 v1；有无/空对象区分；相同公开数据不同 Context 不误绑定；close 同源；最新 disabled 不隐式撤销原资格 |
| 同步 Commit/真实身份 | 非法数据、getter/重入、关闭重开、业务写入成功而投影失败；失败不推进打开身份，健康下一次提交恢复；原私有 Context 无公开泄漏 |
| Pull/后端同构 | 高频 Commit 只发轻量通知，按需完整采样；Worker/Command/本地 Core 同一语义；App 不感知历史样本 |
| 资源/放大 | 测试 >8 MiB 合法数据在实际环境允许时可接纳；真实超限关联拒绝、旧 Turn 保持；Ref 重复 500 KiB×200 等压力及 close Context、直接 Host 无 token 限额；无先巨量复制后拒绝 |
| 真实执行 | 同 App Busy、防重、超时/断流/实际退出、源关闭后原获准 Ref、真实收据；旧 major 3 拒绝 |
| 工程证据 | 新构建的 Core、SDK、Runtime 和实际 App v4 Python 路径通过对应 unit/type/integration；记录深复制次数、IPC、峰值内存、Commit/Observe 延迟对照 |

## 3. 波次 2：Host 生命周期与呈现

研发执行入口：[Wave 2 并行任务书与独立验收](WAVE-2.md) · [Gemini 并行开发 Prompt](WAVE-2-GEMINI-PROMPT.md)。基于已验收的 Wave 1 独立提交 `97f8699e5`，主代理协调八个独立工作包；共享接口先统一、文件归属唯一、按依赖合流、验收后再进入 Wave 3。

实施顺序：

1. [#04](runtime.md#topic-04)：把独立可持有 Snapshot 公共所有权收归 Turn。beginTurn 先创建 Preparing 身份，一次 observe(apps)，反复预算试算用同一冻结观察，adopt 显式最终选择，release 统一释放。一个 Active + 一个 Preparing；无隐式最新观察、无独立样本 release/transfer。选择定位用原 appId + instanceId，不传 snapshotId。真实内部身份与 Receipt 保留。
2. 关闭四个状态机边界：重复/并发 observe 拒绝，采样未结算不采用；release 同步幂等立即清空 Preparing 槽位，迟到结果只处理原已释放身份、真实资源仍受 #02；纯选择失败保留候选可修正重试；observe([])/全部失败后允许显式 adopt({apps:[]}) 退休旧 Turn。成功原子替换，未采用或失败保留原 Active，旧 Handle 不影响新 Turn，实际在途不提前释放。
3. 同步迁移 Core Host 入口、Runtime public API、stdio Bridge、Driver Adapter、Console、Host CLI/预览/实际集成。继续保持 #03 Host 调度、精确预算、Provider 最终工具校验、Ref 选择/消费者范围/关闭资格四类明确语义，保留 preview。呈现选择仍是明确合同，不以正文字符串或全部当前 App 自动授权。Host 生命周期迁移后删除旧独立 Sample Handle/Set/Map 及转移清理，不增高级包装双轨。
4. [#06B](sdk.md#topic-06)：删除自动追加 Available references，**不新增或重命名为 Refs 的替代目录**。局部根/元素标记，模型依据 XML 原 app_id/view_id 构造完整 $ref 地址；真实 Ref 元数据、原授权和 #06C 传参仍保留。更新系统指令、示例和真实消费者；不扫描/重写 Markdown，不恢复目录。若最终 link 作者入口待第三波，当前 formatter 的输出同步改为简洁局部标记。
5. [#09](presentation.md#topic-09)：保留 XML+Markdown，优先单向可见转义，仅处理 XML 非法自由字符并保留合法源码字面量；无 Presentation 解码污染 Tool/Ref/Snapshot，无严格自转义强制要求。退役只因自由文本字符域失败的异常及无职责 catch/断言，不吞身份/资源/协议真实错误；按实际编码后预算。
6. Host major 5 单次切换：更新 stdio 握手、方法合同、python-host.py、Runtime README、stdio v5 向量及所有调用者/测试（包括 tests/fixtures/verify-turn-stdio.py、project-stdio-turn.mjs、stdio-number-ref.mjs、原 stdio-v4 夹具的迁移/重命名）。旧 major 4 明确拒绝；不并行发布旧公共 API。保持 App v4 不再为 Host 变化升版。

阶段门禁：

| 验收 | 必须证明 |
| --- | --- |
| Preparing/Active | 一个候选/一个有效、one-shot、空采用、选择失败修正、原子替换、释放未采用、旧 release 与慢/迟到/重入/断流竞态 |
| 真实资源 | 连续取消慢观察不会占住逻辑槽位或造成无界实际工作；后端未终结如实报告；活跃调用与原收据不丢失 |
| Host 实际请求 | 多 Source、预算折叠/展开与试算、Native/Console、精确工具/Ref/close 选择、Provider 不兼容、批次调用及结果反馈保持；无私有 Context 暴露 |
| 呈现 | 无任何自动 Ref 目录；局部地址仍可用；NUL/ESC、CRLF、XML 实体、Unicode、属性/备注；合法源码字面量可精确匹配；Ref 原值及 Tool Input 不解码 |
| Python Host v5 | 两种 App 后端都能 observe/adopt/invoke/receipt/release/shutdown，旧 major 4 拒绝；协议说明与向量/包资产同步 |
| 工程证据 | Core/SDK/Runtime/Driver/Adapter 新构建及 Host/真实集成；#04 的状态机、#03/#06C/#09 回归通过 |

## 4. 波次 3：SDK 作者合同与全栈验收

研发执行入口：[Wave 3 并行任务书与最终独立验收](WAVE-3.md) · [Gemini 并行开发 Prompt](WAVE-3-GEMINI-PROMPT.md)。以已验收 Wave 2 独立提交 `066fa84e3` 为基线；仅落实 #06A 与既定最终清理/验收，按文件归属并行，主代理统一合流。

实施顺序：

1. [#06A](sdk.md#topic-06)：公开切换为同步 page.frame(({ref})=>...)，自动注册、统一 ref/arrayRef、handle.link、无手写 refs[]/独立 formatRef。无 Ref 普通 Frame、静态 Frame、#05 Context 写法保持。非数组索引编译期拒绝，运行时非法索引拒绝，同帧重名 fail-fast，回调结束/抛错/非法异步后作用域失效，导出 ref 函数类型供辅助函数。Core 仍接收规范底层 Ref 数据；#07 唯一深捕获路径不重复。
2. 迁移全部真实 SDK 作者：IDE、Terminal、Planning、Lite Browser、SQLite Work Items，及 SDK 双文件、Core/Runtime 示例、作者类型探针、生成清单工具、真实包消费测试。已退役独立作者入口、跨 SDK 副本重捕获、Producer/Host Sample 路径及无用防御残留统一清除。不要把“所有代码中出现 snapshotId/release”视为错误；保留必要的内部采样身份、在途/关闭及实际授权。
3. #08 维持 Plain JSON Schema 优先、Standard JSON Schema 及存量 TypeBox 支持。保持必要补丁直到实际替代版本验证；仅在已确认退出条件满足才清理 TypeBox 特化，不把替换 Validator 当必做项。核对两项 x-aotui-ref 扩展、禁止库元数据泄漏、正常业务同名键保留。
4. 更新现行 AGENTS、SDK/Core/Runtime README、App Builder Skill、协议说明、包导出与示例至真实最终行为；保留 #03 长任务与同实例调度、#05 上手说明等已确认文档。发布资产、清单、依赖/锁文件同源，不维护预先的候选接口。核对每个保留限制与真实保护对象。
5. 执行全栈合同、真实消费者、跨语言和实际资源验证；保留可复现证据。未满足已确认验收条件则明确阻塞发布或回到评审，不将静态检查或局部实验冒充全栈结果。

五个 Demo App 最低端到端业务验证：

| App | 关键场景 |
| --- | --- |
| IDE | 双文件同类型共享 Tool、原 Context 版本/权限、编辑/重开、合法转义字面量与真实控制字符、真实磁盘结果 |
| Terminal | 真实启动/运行/取消、同 App 单在途与后台任务、ANSI/日志呈现、实际退出 |
| Planning | 复杂列表/辅助函数传入 ref、数组 link、名义 Plan/Phase/Task、状态更新、无漏注册 |
| Lite Browser | 真实浏览业务状态及原数据引用、适用的外部数据流/失败恢复；网络依赖以实际可控 fixture 或实测环境说明 |
| SQLite Work Items | 真实 SQLite 状态、对象/版本选择、protected/private scope、持久化与开关页 |

五个 App 的实际场景以现有功能和受支持测试为准；不得为了演示引入新的业务功能。跨 App 无预先约定数据传递至少用真实发布的 public string/object Ref → 普通兼容 Tool 完成，不要求某个 Demo 预先拥有不存在的能力。

## 5. 最终验收矩阵（覆盖 10/10，不替代分类详细用例）

| 议题 | 必须通过的验收 | 阶段 |
| --- | --- | --- |
| #01 | 原 Context/固定行为、同源数据、原资格、开关页、Pull、真正在途与私有性 | 1、全栈 |
| #02 | 七项限制去留、实际放大保护、Commit/Observe 失败分离、各后端资源与旧 Turn 保持 | 1、2、压力 |
| #03 | 同实例按原顺序、跨 App 独立、真实 Busy/Receipt/反馈、长任务取消 | 每波、全栈 |
| #04 | 统一 Turn、单候选、one-shot、同步槽位释放、迟到、修正 adopt、空采用 | 2、全栈 |
| #05 | 现有有/无 Context 语法与深只读、contextual 缺席/空对象、清晰诊断 | 1、3 |
| #06 | 作用域/重名/逃逸/索引、无目录、原 Ref 与通用字面/地址语义 | 2、3 |
| #07 | 权威边界、唯一深捕获、固定 Schema 不重复、时效复查、多包、真实复制/性能证据 | 1、2、3 |
| #08 | Plain/Standard/存量 TypeBox、独立向量、元数据/真实业务字段、溢出/不支持关键词、Provider | 1、3 |
| #09 | 可见特殊字符、合法字面量、真实 XML 结构与预算、原值无污染、退役自由文本异常 | 2、3 |
| #10 | App v4/Host v5 一次切换、标准库跨语言真实操作、无旧 major 回退、依赖/发行包 | 1、2、3 |

最终门禁分为：

- **正确性硬门禁：** 各分类文档中的全部强制边界与验收行必须有实际证据，原业务事实、身份、权限、资源和协议不能回退。对照基线的现有测试，如原测试专门断言已经确认删除的行为（8 MiB 逻辑公式、retain、逐 Sample release、XML 非法字符拒绝），按目标合同改写并保留对应正向、负向及回归覆盖；不能直接删除保护事实的测试。
- **工程与发行硬门禁：** 使用新源码重新构建、实际包安装及真实公开入口测试（避免复用旧 dist、源码直连绕过 package exports、未打包的补丁）。Core/SDK/Runtime 与 Driver/Adapter、Host、五个 Demo 的构建和现有测试；协议说明、版本、向量、发布清单一致。TS Host→Python App、Python Host→TS App、Python Host→Python App 三条真实路径；Python 参考实现不复制 JS 内部公式或逐样本所有权。
- **资源与长期收益门禁：** 可复现记录同一任务与环境下的 JSON 捕获/复制、峰值内存、实际消息、Commit/Observe/调用延迟、取消/迟到与 Ref 放大；实际模型请求 Token、精确编辑及引用使用准确率、Agent 作者盲测首次编译/任务正确率/修复成本。性能及作者体验不预设任意百分比；在没有可比证据前不宣称收益已证明。真实硬性语义或资源失败阻止发行；尚无法获得的模型盲测等明确记为未验证，不伪造通过，并据影响决定是否回到评审，不新增平台或测试框架来追求数字。

## 6. 复用现有测试与交付入口

当前实际脚本（实施前再次核对依赖/命令及新合同后的文件名）：

| 范围 | 现有入口 |
| --- | --- |
| Core | `cd core && pnpm run build && pnpm run test:run`（build 含 TypeBox 守卫） |
| SDK | `cd sdk && pnpm run build && pnpm run typecheck:static && pnpm run test:run` |
| Runtime | `cd runtime && pnpm run build && pnpm run test:run`；neutral-python.e2e.test.ts、execution-backend 与生命周期测试 |
| Driver / Adapter | 各包 build；Driver `pnpm exec vitest run`，Adapter `pnpm run test:run`；根目录 `pnpm run test:adapter-integration` |
| Host | host 的现有 build、test:run、类型检查；按实际 Electron/平台依赖执行 |
| Demo | 各 App 的 build + 现有 test:run（SQLite 用 test）；IDE 使用其已定义构建及专项集成 |
| Python | 新构建的 stdio 可执行文件 + 两份 Python 标准库参考实现；沿用真实 App/Host 协议集成夹具 |
| 交付 | 现有 [release-local.mjs](../../scripts/release-local.mjs) / 根 release:local 与实际包消费测试，按真实使用参数执行；不发布远端包 |
| 合同向量 | [Schema](../../core/src/tool/schema-contract-vectors.json)、[Ref](../../core/src/tool/ref-conformance-vectors.json)、现有 App/stdio Wire 向量随各自版本迁移 |

这不是要求将上述脚本盲目串行执行一遍。实施前根据真实锁文件、依赖、平台和脚本参数建立可复现执行顺序；使用现有测试资产，不新建测试管理系统。对于需真实网络、GUI、LSP、模型凭据或其他环境的用例，记录实际可用性、替代 fixture 覆盖与未执行范围，不声称全部通过。

## 7. 实施结束判定

各波次提交只包含对应一致改造与同步测试/文档，使用 Git 历史而非生产兼容代码保留旧设计。目标方案、实测证据、未实施/未验证项分别记录；更新 Index 状态时需区分已实现、已验证与保持现状。最后确认公共导出、旧协议/路径退役、实际安装产物、真实消费者与跨语言合同、资源释放和文档一致。若实际反例要求改变已确认语义，先修订分类设计及依赖记录再实施，不能悄悄增加兜底。

**Wave 1 已通过独立验收并形成 Git 基线 `97f8699e5`，四项 CR 全部关闭。** [最终复验及证据边界](WAVE-1-CR.md)。**Wave 2 已通过独立阶段验收。** [负责人 CR/复验及证据边界](WAVE-2-CR.md)。先独立提交已验收候选，再准备 Wave 3 作者合同与全栈验收，不宣称 10/10 已完成最终验证。

**Wave 2 已提交验收基线 `066fa84e3`；Wave 3 并行任务书及 Prompt 已准备。** 待 Gemini 实施及负责人最终验收，未开始本波源码改造或发布。
