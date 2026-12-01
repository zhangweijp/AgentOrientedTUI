# Wave 2 · Host 生命周期与呈现：并行研发任务书与独立验收

> 状态：Wave 2 已通过负责人独立阶段验收，详见 [WAVE-2-CR.md](WAVE-2-CR.md)；下文保留原任务书和门禁合同。Wave 1 已验收并独立提交。实际起点 97f8699e5，源设计基线 9f4826660，Wave 1 验收见 [WAVE-1-CR.md](WAVE-1-CR.md)。本文件为执行安排，不是第 11 项设计议题。目标合同以 [INDEX.md](INDEX.md)、[IMPLEMENTATION.md](IMPLEMENTATION.md) 及相应分类决策为准。

## 1. 本波目标与边界

本波把 Host 手工管理逐 App 样本的合同收归原 Turn，使一次模型请求的准备、观察、实际选取、执行及释放由一个真实所有者管理。同步删除重复 Ref 呈现目录，使 XML 外壳不拒绝健康业务自由文本；aotui-stdio 一次升级 major 5。

- 实施 #04、#06B、#09、#07 Host 清理及 #10 Host 升版；#01/#02/#03/#05/#06C/#08 及 Wave 1 四项 CR 是强制回归护栏。
- 保持 App major 4、固定行为、原 Context 与 Ref、真实接纳、同 App 单在途、原资格、防重、Receipt、实际执行终结；不重新重构 Producer、Worker 或 App 协议。
- 不提前实施 Wave 3 的 Frame 作用域 Ref 作者 API。现有 ref()/arrayRef()/formatRef()、声明 Schema 捕获和底层 Ref 合同保持，仅修改 formatRef 根/元素呈现。Python App 的局部 marker 同步改动不需要 App Wire 再升版。
- 不新增 SelectionToken、PlanRegistry、TurnManager、Session/Lease、Sample Handle、自动排队/重试/重采样、兜底或新的发现目录。Core 平台无关，Host 模型预算与调度职责不下沉。保留真实现有内部采样身份及实际在途持有，不机械删所有 snapshotId。
- 研发可以并发，**运行时业务仍遵守 #03 单 App 单在途。** 不因并行开发而扩大 Desktop 的 Preparing/Active 数量或引入新的运行时并发策略。

## 2. 影响面评估

| 范围 | 风险 | 改造目的与主要入口（实施前按真实调用链复核） |
| --- | --- | --- |
| Core Host | 高 | core/src/invocation/{request-sources,snapshot-sampling,snapshot-selection,app-interaction-types,app-interaction,public-refs}.ts；core/src/{host,index}.ts；唯一 Turn 生命周期、来源绑定、实际释放 |
| Runtime Desktop | 高 | runtime/src/engine/core/desktop.ts、spi/runtime/kernel.interface.ts、index.ts 与 App 管理/关闭/后端取样调用者；绑定原 Desktop/instance，删除 RunningApp.observe 公开入口 |
| Presentation | 中至高 | runtime/src/adapters/{desktop-presentation,view-message,system-instruction,public-tool-name,tool-projection}.ts；源选择绑定、删除自动 Ref 目录、XML 可见转义、实际模型工具/预算 |
| Host Bridge | 高 | runtime/src/stdio.ts；Host major 5、beginTurn/observe/present/adopt/release、双槽映射与原请求关联、真实并发 release |
| Driver / Adapter | 高 | agent-driver-adapter/src/semantic-aotui-driven-source.ts、Console、window budget；agent-driver-v2/src/core/agent-driver-v2.ts（实际必要才改）；Provider 最终请求、预算/反馈试算、静态 prefix、attention、折叠、批次 |
| SDK / App 呈现 | 低 | sdk/src/app-factory/refs.ts、formatRef 相关测试/文档、runtime/examples/python-files.py 的 marker；不改作者 API 或业务 |
| Python Host / Wire | 高 | runtime/examples/python-host.py、tests/fixtures/verify-turn-stdio.py、project-stdio-turn.mjs、stdio-number-ref.mjs、stdio-v4 现行资产迁移、b4-public-stdio |
| 真实消费者 / 发行 | 中至高 | Core/Runtime 示例、SDK 消费夹具、IDE/Planning/SQLite 的 Host 测试、Host CLI/GUI、Root integration、release-local、manifest/exports/README |
| App v4 Producer/Runtime Receiver | 低 | 已验收行为保持；只做新 Host 所有权必需的内部调用/测试迁移，Wave 1 CR 不回退 |

真实路径依据：当前 request-sources.ts 的 samples/transferSnapshotOwner；snapshot-sampling.ts 的独立 AppSnapshot.release；desktop.ts:106/124；stdio.ts:22–24、220–268、271–359、395–430、479–555；semantic-aotui-driven-source.ts:244–280、297–315、478–553；agent-driver-v2.ts:273–294、613–643、729–745。当前 stdio 本来按请求 ID 并发 dispatch，不能把它改成逐行 await 导致 release 被慢观察阻塞。SDK refs.ts:72–82 为局部标记改造入口。行号以 Wave 1 验收候选为基线，实际提交后重查。

## 3. 并行开发组织（重点）

Gemini 主代理担任集成负责人。**优先实际调用所处环境提供的子代理能力，并发启动全部可独立工作的工作包。** 只使用实际可用工具；如无子代理/资源受限，如实说明并按依赖顺序推进，不虚构已启动代理。没有必要为增加代理数量拆散同一状态机。

### W2-00：冻结基线及跨代理接口（主代理，短前置）

核对 Wave 1 已验收候选的独立 commit 确实存在、HEAD/dirty/staged、已知用户修改、真实依赖与版本；尚未提交则先完成用户已要求的 Wave 1 基线提交，不把 Wave 2 文档或其他无关工作混入。不得丢弃/覆盖用户文件。所有子代理基于同一确切提交，不从正在变化的工作树复制半成品。阅读确认设计与 Wave 1 CR。

主代理依据 #04 与实际消费者，在分派写任务前固定一次最小共享接口：Core Turn / Desktop / 只读观察 / 实际选择 / standard presentation 来源绑定 / stdio v5 请求与响应形状。直接以真实要交付的 TypeScript 类型、最小契约说明与测试 fixture 作为共享接口；不要创造临时 public stub、桥接老 API 或兼容层。必要命名/返回形状由主代理统一，已确认设计不可改。对消费者提前开始的研究、测试设计、独立呈现任务不必等待接口；依赖类型的代码只需等待接口约定/最小共享提交，而不必等 Core 全部实现。

### 工作包和写入归属

| 工作包 | 建议子代理 / 负责范围 | 依赖及并发策略 |
| --- | --- | --- |
| A · Core Turn | 1 个核心语义代理：Core invocation、公共类型/导出、Core 相关测试；唯一写入者 | W2-00；第一批立即开始；优先交付实际类型/契约给下游；对状态机独立负责 |
| B · Runtime Desktop | 1 个 Runtime 代理：Desktop、kernel.interface、Runtime index、App owner/关闭的必要接线及非 Bridge/Presentation Runtime 测试 | 与 A 同时摸底，接口固定后并行开发；不自行另定 Core 类型 |
| C · Presentation + Ref | 1 个代理：Runtime presentation adapters 与其测试、SDK formatRef 局部改造及 SDK 对应测试、Python App 正文 marker | 独立呈现/marker/字符处理可立即开始；来源绑定和 selection 形状用 A/B 固定合同；只触及对应文件 |
| D · stdio v5 | 1 个 Bridge 代理：runtime/src/stdio.ts、对应 Wire 入口测试、Runtime 现行 Host 协议说明/README 协议部分 | 与 A/B/C 并行实现既定接口；真实集成需 A/B/C；不写 Python Host 与 Root Wire fixture |
| E · Driver / Adapter | 1 个代理：agent-driver-adapter、agent-driver-v2 必要改造、两包内部测试 | 第一批阅读实际 request/feedback/expansion 路径，接口固定后并行实施；保留通用 DrivenSource 协议，必要改动须有真实消费者证据 |
| F · Python Host / Wire 消费 | 1 个代理：python-host.py、tests/fixtures/verify-turn-stdio.py、project-stdio-turn.mjs、stdio-number-ref.mjs、stdio-v4→v5 assets、Root b4-public-stdio.integration.test.ts | D 确定共享 Wire 合同后立即并行写消费者、负向向量与真实并发测试，不等待 Bridge 完成 |
| G · 真实消费者 / 集成 | 1 个代理：剩余 Root integration/fixtures、Host CLI/GUI、Demo Host 示例/测试、Core 公共示例和测量 fixtures、Runtime/SDK package-consumer 及发行脚本；除已分配文件 | 第一批进行真实调用清单与测试迁移；按接口并行更新；实际测试等待相应依赖 |
| H · 独立开发自审 | 1 个只读测试/审查代理：攻击状态机与资源、来源绑定、跨语言和真实模型请求；从源代码和可运行切片提反例 | 可立即开始设计反例，随 A–G 交付检查；不直接改共享文件；向唯一文件 owner 报缺陷。最终负责人 CR 仍独立于 Gemini 自审 |

建议首批 A–H 八个工作包（能力允许时启用八个代理），**这不是硬性必须同时八个进程**。资源不足优先 A/C/E/F/H 及必要消费者研究，B/D 按接口可用并发。子代理若要进一步分派，只能分配互不重叠文件或纯只读工作；禁止两人同时编辑 stdio.ts、request-sources.ts、semantic-aotui-driven-source.ts、共享类型、同一测试文件、README 或 package/lockfile。若冲突，主代理确定唯一 owner 并重新划分。核心源改动、公共导出及调用者测试的责任不得遗漏。

工作隔离建议使用真实可用的 agent isolation 或独立 Git worktree/branch（基于已提交 Wave 1，先核对路径与已有工作），每包独立构建输出、测试/临时数据和依赖环境；不能共享可被并发清理的 dist、覆盖 node_modules 或生产业务数据。若工具只能共享工作树，严格按文件所有权编辑，不并发运行会清理同一依赖构建产物的 build/install；主代理统一构建。禁止 reset/clean、强制合并、未经许可 push。无需新增生产调度架构、任务管理平台或为并行创建永久抽象。

### 合流顺序与阶段门禁

1. A 的真实共享类型/语义先建立，B 同步接线。C 独立呈现、F Wire 客户端、E 路径迁移、G 消费者测试可提前并行；H 尽早对局部状态机与来源提出反例。
2. 按依赖合入 A+B，执行 Core/Runtime 状态机及 Wave 1 回归；C 合入并验证标准呈现/来源；D/F 与 E/G 以同一公共合同合流。接口不符直接由 owner 修复，不用 adapter fallback/旧 API 双轨填缝。
3. 主代理逐包审 diff、检查重叠与旧入口、按依赖顺序新构建，再运行综合门禁。只读 H 对实际合并产物复查，不能只审各自 worktree 的绿色测试。共同提交由主代理统一组织；报告每包 owner、commit/diff、命令退出码、阻塞和真实交付结果。不强制每个孤立切片在其它包尚未合入时全栈可运行。
4. 最终由主代理创建 WAVE-2-RESULT.md；负责人独立 CR/验收通过才可进入 Wave 3。严禁子代理自行改 INDEX 为已验收、启动下波、发布或推送。

## 4. 开发任务与关键合同（所有代理共用）

### A/B · 统一原 Turn 所有权

- Desktop 同时最多一个 Active、一个 Preparing。beginTurn 同步取得真实身份；已有 Preparing 明确拒绝，不等后端、不排队、不自动替换。一次被接纳的 observe(apps) 在异步开始前消耗机会；返回每个请求 App 的实际成功/失败，整组结算前不可 adopt。错误 Desktop、重复实例、伪造/重开 App handle 必须严格拒绝，不能以 appId 查最新实例替代。无默认重新采样。空 observe 正常结算。
- 本地 Core 与 Runtime 内部采样所有权由同一 Turn 管理；保留内部真实样本身份、授权和 execution hold。公开观察只读且无 release、逐样本转移或独立持有；删除 RunningApp.observe / Desktop.adoptTurn 旧公开入口及 Core 相应旧合同。不能只是外面加 beginTurn、内部仍依赖公开样本释放路径。
- observe 输入的完整身份/成员先捕获，实际采样可使用受保护的现有并行/串行方式（不规定全部并行），不得因一次多 App observe 产生不受 #02 保护的实际分配。不能因一个失败吞其余结果，不能 Promise.all 首个 reject 导致后续成功资源无主。
- adopt 仅针对当前已结算 Preparing 的原 appId+instanceId、四类明确选择：views/tools/refs（含 consumers）/close。纯选择错误不退休 Active、不破坏本 Preparing；同一冻结观察修正后可采用。成功原子退休原 Active、同一身份转 Active、释放未选和旧资源；cleanupIssues 不伪装采用失败。拒绝前或重入后重新核对实际状态；不允许同一 Turn 采用扩权。Active 的 invoke/inspectRef/readPublicRefs 验证真实当前身份；Preparing/Released/Retired 无资格。
- release 同步、幂等，立即摘除原 Preparing 槽位。迟到采样/Policy 结果只属于原身份，Runtime 自行归还所有不再需要的持有；无 Host 逐样本 cleanup。利用现有可取消边界，不把等待取消等同真实任务结束。连续 begin/release/慢采样仍受 Wave 1 接纳保护；后端容量不足明确拒绝观察，不能锁住新的逻辑 begin。关闭/连接丢失同时清理对应 Preparing、Active；不停止已真实进入的业务，直至真实执行终结/退出再释放其持有。
- observe([]) 与全失败/全未选后显式 adopt({apps:[]}) 合法；原 Active 资格确实退休。仅取消候选保留原 Active。不自动空采用。App 关闭后已采用 Turn 的原 public/获准 Ref 仍可按 #01/#06C 使用，执行目标身份失效如实拒绝；不因关闭粗暴清除全部原 Turn。

### C · 标准呈现、来源与 Ref/XML

- #06B：根 marker 从带 scope/type 的冗长形状变为 [label](id)，数组 [label](id[index]) 保持；保留 formatRef 现有合法索引/label 诊断，删除无职责的仅为显示类型而重复 Schema 操作。删除自动 Available references，**不得改名为 Refs、移到其他位置或新增发现接口**。普通业务正文可能合法包含同名文字，不能搜索并删作者原文。
- 发布、可发现、授权三集合独立；正文布局、真实选择及策略决定标准呈现授予哪些 Ref，保留原 Ref metadata、scope、consumers、nominal refParam、普通值/路径及字面转义。未选/折叠/过滤/撤权不得由字符串恢复资格；没有目录不承诺自动发现未表达 Ref。同步系统指令、局部标记示例与测试，完整地址从原 XML app_id/view_id 和局部地址构造。不提前分配 View ID，不扫描/重写任意 Markdown。
- 复用既有 Preparing Turn 身份绑定标准呈现输入/产出、最终实际模型请求和 adopt，不恢复公开逐样本 id 或新 token/registry。即使两个 Turn 的 app/instance/view/ref ID 全相同，标准 A 计划不得用于 B；直接可信 Host 自建 selection 仅是对指定 Turn 的明确意图，Runtime 无法推断 Host 实际发送的任意消息。若需要调整现有 projectDesktop 接口，让真实 Turn 拥有并验证原只读观察来源，不能只由调用者随意填一个 turnId 声称匹配。多次试算用原观察，实际最终 Provider schema / 原路由 / 原 Ref 与 close 资格一致。
- #09：XML 1.0 仅对非法自由文本字符做可见转义（具体拼写简单明确，优先现有候选 `\u{0000}` 等），不默认改写正常源码字面 `\u{001b}`；不强制可逆、不新增解码。普通 XML 实体、CRLF、空白、Unicode、属性安全保留，拒绝真实非法路由身份而非把它转义合法化。View 正文、App 名称、description/whatItIs/whenToUse、折叠备注、目录/诊断及其他实际 XML 自由文本入口一致处理；不扩大实际外部 JSON 字符域。转义不能进入真实 Snapshot/Ref/Context/Tool Input/Result。取消仅针对自由文本字符域的 XmlPresentationError/AOTUI_XML_UNSUPPORTED 路径；真实身份/资源/传输错误不吞。保留正常合法源码逐字符匹配，真实控制字符与同拼写字面量可在单向投影中重合，精确传值仍用 Ref。
- Host budget 使用最终编码后的真实 Messages/Tools；不为了 token 假装原字符长度就是模型输入。真实 Planning/SQLite/跨 App 局部引用可用性用现有模型/fixture 与作者例子验证；区分确定性真实协议/工具测试和真实远端模型准确率，没有环境不要宣称后者已验证。

### D/F · Host major 5、标准库接入

- 在同一波一次切换 aotui-stdio major 5；旧 major 4 明确拒绝、旧字段/method 拒绝，不兼容回退。保留 App v4、Worker v15、作者 v11。beginTurn 在 observe 前分配本连接原 Turn 身份；observe(turnId, apps)、presentTurn 针对原 Turn 的观察及 layout、adoptTurn(turnId, selection)、invoke/inspect/readPublicRefs/releaseTurn 作用于同一身份。具体字段与返回值按 W2-00 的共享合同统一，不新增二套 API。
- Bridge 可维护必要的当前 Preparing/Active 远端身份映射（非逐 Snapshot Map）；真实资源所有权仍在 Turn。删除 stdio releaseSample / snapshotId 选取、迟到 sample cleanup，避免 Bridge 自建平行状态机。旧 id/release 不影响新 Turn；请求关联与独立 output event 保留。慢 observe 未返回时允许 release/new begin 和其它合理请求处理；不得为简化 Python client 或 Bridge 让 release 排在 observe 后面。连接关闭/EOF/shutdown、异步等待与真正后端退出沿已有合同。
- Python 标准库 Host 改用显式 begin/observe/adopt/release（try/finally）；不维护逐 Snapshot 所有权、不重写 Core 授权。迁移既有 v4 Host fixture 到 v5，真实 TS/stdio 请求一致，保留协议向量、声明及实际安装包测试；旧 v4 只留 Git 或明确的负向测试，不保留现行兼容文档。实际 request 字节、结构与并发保护保持。

### E/G · 真实请求与消费者

- Adapter 当前 samples Set/releaseSamples、contexts.size 与 prior.release 属待收敛的 Host 资源所有权；用同一原 Turn 准备/采用/执行/释放，保留真实呈现状态、generation、windowRevision、静态 prefix、Console 生命周期及业务回调职责。不能把全部 ContextOwner 状态一刀切删除，也不能换名保留逐样本所有权。Driver 通用多 Source、最终 Provider 校验、实际选取、messages/timestamps/cache 语义、Native/Console 的批次结果和调用 ID 保持。
- 重点处理预算反馈分支（agent-driver-v2.ts:729–745）和展开/试算：Active 执行业务后可新建一个 Preparing 用于真实反馈预算测量，最终释放未采用候选；不自动退休 Active，不把反馈试算变成再次采用或原调用重采样。并发/取消/窗口变化后确保原资源释放；若确实出现两个同时必须 Preparing 的消费者场景，提供反例由负责人评审，不暗加第二候选。禁止因取消旧模型请求放弃正在执行的真实业务结果。
- 迁移所有旧 API 调用者与负向测试、CLI/GUI/preview、实例/关闭、真实 Core 和 Runtime 示例、SDK/Root/Host/实际 Demo 消费测试及发行脚本。测试中不通过内部 sampling API 或兼容 helper 绕过新公开合同；允许复用简单 test fixture，不建立第二生产入口。保留原错误、业务结果、真实磁盘/数据库和释放证据。现行文档与实际合同同步，历史目标设计保留。

## 5. 测试计划（T01–T22，按风险分包并行）

优先复用现有测试和真实环境，使用 gate/deferred 控制时序。每个子代理自行跑对应定向，主代理在集成后的实际产物上复跑阶段门禁。表中 ID 是任务书编号，不是生产实体。

| ID / 优先级 | 真实刺激与必须观察到的事实 | Owner / 主要入口 |
| --- | --- | --- |
| T01 / P0 | 一个 Active + 一个 Preparing，第二 begin 拒绝，未采用不可调用/读 Ref；非当前旧句柄拒绝；空 observe/adopt 正常 | A/B；core turn、Runtime desktop |
| T02 / P0 | observe 重复/并发、增量追加、采样中 adopt，混合成功失败、全失败、错误 Desktop/重复实例/伪造输入；实际采样次数精确，无最新替换 | A/B；snapshot-sampling/turn |
| T03 / P0 | A/B 观察公开 ID 全同但 Context/Ref 不同；标准 A 计划用于 B 拒绝；可信 Host 自建明确 selection 仅针对指定原 Turn；开页/实例重开拒绝 | A/B/C/D；turn/presentation/stdio |
| T04 / P0 | 纯选择失败保留旧 Active 与同一 Preparing，修正后采用；四类选择成员、consumers、独立 close、Provider 排除；成功原子替换，未选释放，cleanup 失败不伪装 | A/C/E；turn、selection、Driver |
| T05 / P0 | 慢 observe/不协作 Policy 时 release 同步清空槽位，立即 begin；迟到成功/失败不污染 B，不复活、无多余 holds；旧 release 无效 | A/B/D/H；实际 gated fixtures |
| T06 / P0 | 反复 release/begin 后端未实际返回，实际接纳有界；有资源后恢复；关闭/EOF/断流/迟到，真正在途资源不提前释放 | A/B/D；Wave 1 resource/close/retention |
| T07 / P0 | 原 Context v1/v2、原资格 disabled、重开、源关闭仍有原 Ref；Tool/close、同 App Busy、防重/Receipt/等待取消与真实退出不回退 | A/B/G；Wave 1 invocation/worker/CR |
| T08 / P0 | 纯 preview 不创建/替换/扩张 Turn；放弃候选不退休旧 Active；全失败显式空采用清除授权；无 App 的其它 Sources 仍工作 | A/B/E/G |
| T09 / P0 | 无自动引用目录；局部根/数组、label 转义、声明与 grant 正确；折叠/过滤/未选/撤权无恢复；合法业务正文同名字符串保留 | C；view-message、desktop-presentation、SDK ref tests |
| T10 / P0 | 普通 ref 字面/escape、兼容参数、名义来源、路径/顺序/数组及消费者约束；已知无内联 Ref 的授权语义；Planning/SQLite 真实局部引用与跨 App 传值 | C/E/G；ref vectors、real demos |
| T11 / P0 | NUL/ESC、U+FFFE/U+FFFF、已有可接纳的孤立 surrogate、正常 Unicode、CRLF、实体、属性、折叠/描述/目录等自由文本可有效 XML；无标签注入、无旧错误分支 | C；view-message、desktop-presentation |
| T12 / P0 | 正常源码字面 `\u{001b}` 等原样，IDE old_string 精确编辑；真实控制字符通过 Ref 传值、Tool 字面不隐式解码、原 Snapshot 不变；非法身份仍拒绝 | C/G；IDE/Terminal、Core/Adapter |
| T13 / P0 | 多次预算试算使用同次冻结观察；实际编码后的 Messages/Tools 与选择一致；Provider strict/不支持工具、系统能力、fold/unfold、Static prefix、attention | C/E/G；Driver window budget、Root |
| T14 / P0 | 工具后反馈/展开只准备/试算/释放，Active 保持直到明确采用；无隐藏重采样、同实例串行批次、跨 App 独立、真实调用 ID、pending/unknown/结果统一反馈 | E/H；driver、Adapter、Console |
| T15 / P0 | Host v5 握手、旧 v4 拒绝、retired releaseSample/snapshotId 输入拒绝、同一 Turn id 开始至结束、真实方法形状、原 request ID / output event | D/F；stdio v5 vectors、真实 bridge |
| T16 / P0 | stdio 慢 observe 的并发 release/new begin，旧响应/旧 id/错误实例、未结算 adopt；连接关闭/退出；不依赖按行串行执行或新 queue | D/F/H；真实 Python/subprocess gated fixture |
| T17 / P0 | TS Host→Python App v4、Python Host v5→TS Worker、Python Host v5→Python App v4，实际文件/Ref/Receipt/释放及 TS/stdio 真实请求对照 | F/G；python-host、verify-turn-stdio、Runtime |
| T18 / P0 | 公开 TypeScript/包入口不暴露 AppSnapshot.release、RunningApp.observe/旧 adoptTurn、逐样本所有权；独立安装/manifest/版本一致，旧生产入口无兼容分支 | A/B/D/G；public-entry、pack consumers |
| T19 / P0 | Wave 1 CR-01 私有 Context 诊断、CR-02 派生关系、CR-03/04 现行 App v4/解析保护保持；Ref 放大、实际容量失败恢复、SHA-256 防重与非协作任务 | A/B/G；已有 Core/Runtime/installed CR 回归 |
| T20 / P0 | Host 真实 CLI/GUI 预览和关闭、IDE/Planning/SQLite/Terminal/Browser 受影响 Host 集成；真实状态/磁盘/业务结果保持 | G；现有 Host/Demo/Root |
| T21 / P1 | 样本持有/释放、重复试算的采样次数与内存、实际呈现 token/大小、Command/Worker 代表性延迟对照；真实模型引用与作者可用性按环境报告 | C/E/G/H；复用 Wave 1 fixture / 现有 budget tests |
| T22 / P0 | 最终整合后重新构建受影响所有包，迁移所有测试入口/公开示例/包资产；无无关重构、旧 Sample ownership、目录、XML 退役路径、新实体或提前 Wave 3 | 主代理 + H |

T21 性能/模型收益不设无证据百分比，实际资源/正确性仍是硬门禁。没有真实远端模型或 GUI/跨平台环境标明 NOT RUN/BLOCKED，不伪造通过。最终 #06B 的真实模型可用性属于已确认长期验收，需要在真实环境可用时补齐；不得因为缺少环境恢复目录、引入猜测式授权或扩大本波范围。

## 6. 集成构建与交付验收

基于真实依赖路径，新构建 Core → SDK → Runtime → Driver → Adapter → 受影响 Host/Demo；SDK typecheck:static。各包用现有 build/test:run 或实际脚本；Root pnpm run test:adapter-integration（含 AOTUI_PACKAGE_CONSUMER_DIR 指向本轮实际独立安装产物）；保留 Core TypeBox 守卫。不要多个代理并发清同一 dist。最终执行相关完整 Core/SDK/Runtime 及 Driver/Adapter、受影响 Host/消费者回归；使用新构建 Python Host v5、现有 App v4、真实 Worker/Command 和实际包测试。复用 scripts/release-local.mjs 的隔离构建/安装/哈希核对，确保 v5 资产同步，不把 Wave 1 旧制品当新验收，不发布远端包。测试产物与日志保留在明确的独立临时目录，源码与制品来源、实际命令、退出码、运行环境均记录。

| Gate | 负责人独立 CR 与复验 | 通过标准 |
| --- | --- | --- |
| G0 范围/基线 | 核对 Wave 1 已验收 commit、子代理 diff/真实文件归属、公开 API/协议形状、禁止越界 | App v4/Host v5，单一合同，无临时双轨、新实体或提前 Wave 3 |
| G1 Turn 所有权 | 逐段审 begin→observe→adopt→invoke→release/close、原 identity、reentry/await/late、实际 cleanup；独立反例 | T01–T08，单 Preparing/Active、冻结来源、原资格、真实资源 |
| G2 呈现/模型 | 审真实 request/selection 来源、Ref 三集合、XML 自由文本、预算与 Provider、反馈及批次，复跑真实模型请求 fixture/IDE 精确编辑 | T09–T14；无自动目录、合法字面量保持、实际授权一致 |
| G3 Wire/跨语言 | 核对 Host major、早期远端 id、慢观察并发 release/EOF、旧协议拒绝、三条真实连接与包消费 | T15–T18 |
| G4 回归/交付 | Wave 1 强制语义/CR、受影响真实消费者、实际新制品及源输入、静态类型、资源与必要性能证据 | T19–T22，硬门禁真实通过，剩余未验证范围如实列出 |
| G5 决策 | 负责人查看源码和复现，不接受子代理自述替代；发现问题分级、定向修复复验 | 无未解决的硬门禁失败才可通过、更新阶段状态；不主动启动 Wave 3 |

### 交付报告

主代理创建 WAVE-2-RESULT.md（尚不存在），包含真实 Wave 1 基线 commit/工作树、各工作包实际子代理/文件归属/合流 diff、接口及 Wire 形状、删除/保留旧路径及对应责任、T01–T22 每项 PASS/FAIL/BLOCKED/NOT RUN 与命令/退出码/源码/用例/产物、实际竞态/资源/性能及三条跨语言结果、制品与冻结输入核对、独立开发自审发现与修复、未验证范围。报告不能仅拼接各代理自测摘要；必须代表同一最终整合候选。最终状态只能“待负责人 CR/验收”或“阻塞”，未验收不更新成已通过。主代理不得因上下文/工具额度限制而虚称所有工作包完成；若中断，准确记录已完成的切片与阻塞，不另开设计议题。

本波贯彻四原则：通用 Infra、简单强大稳定、最少必要机制、十年真实净收益。并行的是研发任务，不是创建更多运行时所有者。
