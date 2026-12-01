# Wave 2 · Host 生命周期与呈现开发交付

**待负责人 CR/验收** · 2026-12-01

开发、集成与自审基于验收基线 `97f8699e5` 和任务书提交 `35303c86c`。开始时暂存区为空，工作树已有 `AGENTS.md` 的长期价值评审段落，实施保留了该段。现行合同的文档随实现迁移。阶段决策见 [Wave 2 任务书](WAVE-2.md)、[实施计划](IMPLEMENTATION.md) 和 [Wave 1 独立验收](WAVE-1-CR.md)。

## 一、分工与合流

环境最多同时运行三名子代理及主代理。首批并行运行 A、C、E，主代理同步负责 B/D 和共享接口。接口稳定后依次补位 F、G 和 H。所有源码编辑在主工作树按文件归属进行，独立安装、测试数据和包构建放在临时目录。共享 `dist` 由主代理按依赖顺序构建。下表是实际分工。

| 工作包 | 实际承担及合流结果 |
| --- | --- |
| W2-00 · 基线和共享接口 | 主代理核对 Git 与验收基线，先确定同一 `Turn` 的观察和采用接口、只读观察及 stdio v5 形状。 |
| A · Core | `wave2_a` 实现 Turn 状态机、内部持有与类型导出，回归覆盖原实例、失败采用、重入和迟到持有。主代理集成低级示例、压力夹具及最终重入修复。 |
| B · Runtime | 主代理实现 Desktop 实例校验和双态所有权接线，迁移托管 Runtime 的真实 Worker / Command 回归。 |
| C · Presentation / Ref / XML | `wave2_c` 实现标准呈现、XML 自由文本转义、SDK 局部 Ref 标记与 Python App 示例同步。主代理补上 layout 对原 opening 的校验。 |
| D · stdio v5 | 主代理实现 stdio 运算方法、原连接 Turn 映射、并发释放和关闭，并更新 Runtime Host 接入文档。 |
| E · Driver / Adapter | `wave2_e` 迁移实际请求、反馈预算、取消和 Native／Console 测试，将同一 Preparing 和采用后的执行归于真正的 Turn。 |
| F · Python 与 Wire | `wave2_f` 迁移 Python Host、Host v5 向量和真实 Bridge 用例，对照 TS 与 Python 请求。主代理补上针对同一 App 的迟到回复复验。 |
| G · 消费者和发行 | `wave2_g` 迁移 Host／Root／Planning／SQLite，`wave2_g_sdk` 迁移独立 SDK 作者和低级 Core 消费者，`wave2_g_ide` 迁移并构建 IDE 的测试与本地示例。IDE 子代理构建后遇到账户用量限制，主代理接管制品安装与收尾。主代理同时维护 Core／Runtime 消费示例、发行资产和最终整合验证。 |
| H · 独立开发自审 | `wave2_h` 只读复核 Core、Runtime 与真实 stdio，复现了同 App 的迟到回复并指出最后一次原持有检查的重入点。子代理执行中止后的定向反例、修复和总复跑由主代理承担。本轮开发自审与 G5 独立验收各有自己的证据。 |

## 二、实际合同与源码

| 决策 | 变更与退役路径 |
| --- | --- |
| #04 · Turn 所有权 | `desktop.beginTurn()` 同步取得 Preparing，单次 `turn.observe(apps)` 批量结算实际实例，成功项只公开 `AppObservation`。`turn.adopt(selection)` 在同一对象上安装 Active，原先的 Active 和未选持有按实际来源清理。采用失败可用原结果修正，释放立即摘除 Preparing 槽位。仍在途的观察和业务由真实所有者跟踪。删除 `AppSnapshot` 公共类型与释放、`RunningApp.observe`、`Desktop.adoptTurn`、逐样本转移。保留内部原 Snapshot 标识、App 和 opening 身份、诊断、接纳及真实执行持有。[公开类型](../../core/src/invocation/app-interaction-types.ts) · [状态机](../../core/src/invocation/request-sources.ts) · [采样](../../core/src/invocation/snapshot-sampling.ts) · [Desktop](../../runtime/src/engine/core/desktop.ts) · [执行后端接线](../../runtime/src/engine/app/worker-host.ts) |
| #06B · 局部引用 | `formatRef(label, ref)` 生成 `[label](id)`，元素仍为 `[label](id[index])`。根与元素名义、Schema、scope、消费者许可仍从原声明和选取判定。删除自动生成的 `Available references`，作者正文中同名文字照常保留。标准呈现读取原 Preparing 的结果，选择绑定其对象；相同 app/view/ref 路由也不能借用另一轮标准选择。[SDK formatter](../../sdk/src/app-factory/refs.ts) · [标准呈现](../../runtime/src/adapters/desktop-presentation.ts) · [模型指令](../../runtime/src/adapters/system-instruction.ts) · [Python App](../../runtime/examples/python-files.py) |
| #09 · XML 呈现 | 非法 XML 自由文本字符显示为 `\u{0000}`、`\u{001b}` 等。XML 实体、CRLF、首尾正文空白、合法 Markdown 和合法源码字面保留。真实 Raw Context／Ref／工具值继续走原 JSON 路径。删除 `XmlPresentationError`、`assertXmlText`、`AOTUI_XML_UNSUPPORTED` 及依赖其失败的分支，路由身份仍单独检查。[呈现边界](../../runtime/src/adapters/view-message.ts) · [目录和正文回归](../../runtime/src/adapters/desktop-presentation.test.ts) |
| #07 · Host 接线与消费者 | Adapter 用同一原 Turn 预算、采用和分发，删除 `samples` 集合与逐样本清理。用已有 AbortSignal 释放取消的准备，采用后分离模型请求取消与真实调用终结。反馈预算用短期 Preparing，释放后原 Active 仍可用。保留实际 Provider 最终工具检查、Console、Native 批次、调用 ID 和来源选择。Core、Runtime、SDK、Host、IDE、Planning 和 SQLite 的消费者均走现行入口。[Source](../../agent-driver-adapter/src/semantic-aotui-driven-source.ts) · [Driver](../../agent-driver-v2/src/core/agent-driver-v2.ts) · [低级 Core 示例](../../core/examples/public-core.ts) · [IDE 本地示例](../../demo-apps/aotui-ide/examples/local-scoped-ide.mjs) |
| #10 · Host major 5 | `aotui-stdio` 在观察前通过 `beginTurn` 分配连接内的 `turnId`。`observe`、`presentTurn`、`adoptTurn`、`invoke`、`inspectRef`、`readPublicRefs`、`releaseTurn` 使用原 ID。`presentTurn` 返回带 `turnId` 的选择，采用返回同一个 ID；受信任 Host 可以显式构造这个 Turn 的选择。`preview`、`readReceipt`、`closeApp` 和 `shutdown` 保留已有独立职责。删除 `releaseSample` 和 Host 的 `snapshotId` 输入，旧 major 4 确认拒绝。App Protocol 仍为 major 4，Worker v15 和作者入口 v11。保留独立 output event、请求 ID 及真实 EOF 等待。[桥接入口](../../runtime/src/stdio.ts) · [Host 集成合同](../../runtime/README.md) · [Python Host](../../runtime/examples/python-host.py) · [Host v5 向量](../../runtime/examples/stdio-v5-vectors.json) |

## 三、自审发现与复现

1. **同一 App 的迟到回包越过了原 Turn 的释放边界。** 自审使用真实 Command v4 子进程，释放仍在观察的 A，再为同一 App 开始 B。旧成功帧先到，B 错报 `SNAPSHOT_SEQUENCE_STALE`；旧失败帧在 B 的健康结果后到，目录错误记录为当前故障。复验脚本新增两种顺序。修复前真实 Bridge 退出码 1，B 得到 `SNAPSHOT_SEQUENCE_STALE`。修复将原信号传到既有请求项，迟到成功结束原请求且跳过 Receiver 安装和持有，迟到失败保留其原错误并隔离目录诊断。已有在途计数仍由回包、超时后的回包或实际通道结束结算。[修复](../../runtime/src/engine/app/worker-host.ts) · [真实 Wire 反例](../../tests/fixtures/verify-turn-stdio.py)
2. **最后一次原持有检查允许重入采用覆盖。** 低级 Core 的自定义持有 getter 在末次检查重入，内部先采用同一观察并明确选零个工具，原外层仍返回 `adopted` 并覆盖授权，定向测试修复前退出码 1。安装前再次核对两个实际状态槽位，外层现在拒绝，既有采用保持一次真实持有和零工具授权。[状态机与重入回归](../../core/src/invocation/turn.test.ts)
3. **安装包独立渲染夹具混用了两份 Core。** Root 首次实际安装复验有 46 项通过和 1 项失败。较早夹具从工作树加载 Presenter，给它传入了独立安装 Core 的 Turn，被原身份校验拒绝。夹具改从创建该 Desktop 的同一套实际依赖取得 Presenter，保留原 XML 和实际 Provider 一致性断言，复跑 47 项通过。[一致性测试](../../tests/agent-driver-adapter/batch-five.integration.test.ts) · [独立包夹具](../../tests/fixtures/phase-five-files.ts)
4. **Planning 断言及 IDE 示例的个别消费者仍引用旧合同。** Planning 全套第一次有两条根 marker 断言失败，改用现行 marker 并直接断言原名义、scope 和业务值，另保留缺失对象的验证。IDE 安装资产更新为同一 Preparing/Active `turn` 与 `releaseTurn`。两份 IDE 工作流初次因残留的 `snapshot` 字段或名称退出 1，更新为只读观察后完整复跑。实际文件测试检查正常源码字面 `\u{001b}`、实际 ESC、原始 Ref 和磁盘字节。[Planning 回归](../../demo-apps/planning-app/test/planning-views.test.ts) · [IDE 安装文档](../../demo-apps/aotui-ide/SCOPED_IDE.md) · [IDE 真实文件回归](../../demo-apps/aotui-ide/tests/scoped-ide.e2e.mjs)

## 四、测试与门禁

命令、退出码、复现实录与包清单见下节。T21 的远端模型可用性按环境单独记录。G5 由研发负责人独立作出结论。

| 编号 | 结果 | 实际验证覆盖 |
| --- | --- | --- |
| T01 | PASS | Core、Runtime 和 stdio 空 Turn。一次只有一个 Preparing 和一个 Active，重复 begin、未采用和旧句柄执行拒绝。 |
| T02 | PASS | 一次批量观察，重入、重复／增量、时序、空／全失败、混合结果、真实采样次数，错误 Desktop、伪造／重复实例拒绝。 |
| T03 | PASS | 两次观察有相同公开坐标和不同 Context／Ref，旧呈现计划和旧 opening 的布局拒绝。直接明确选取绑定指定的原 Turn。 |
| T04 | PASS | 四类显式授予、原消费者、独立关闭、Provider 排除、选择失败后修正、原子替换和分离清理错误。最后一次检查重入时只保留先安装的选择。 |
| T05 | PASS | 不协作 Policy 和真实慢 Command 的释放、立即续开，迟到成功和失败保留原请求归属。真实同 App 反例校验新观察及目录。 |
| T06 | PASS | 源附有实际工作预算，持续放弃的工作完成前仍有占用。4 个未回复传输下第 5 次观察明确容量拒绝，回复后恢复。关闭、EOF、实际已派发等待与物理释放。 |
| T07 | PASS | 原 Context、启用资格、Ref 跨 App 和源关闭、接收页同名重开、真实 Busy、SHA-256 重放、调用后等待超时、Receipt 和实际退出。 |
| T08 | PASS | 纯预览独立于准备与采用，释放未采用计划保留 Active，显式空采用退休 Active，Driver 在无 App 时保留其他 Source。 |
| T09 | PASS | 作者局部根及元素 marker，合法同名正文保留，折叠／过滤／未选的原授权边界。 |
| T10 | PASS | 139 组 Python Ref 向量、真实跨 App 调用、Planning／SQLite 对象选择、名义型与字面转义。 |
| T11 | PASS | XML 自由文本、实体、CRLF、NUL／ESC、非字符和已接纳的孤立代理项，目录、备注、安全属性及非法身份。 |
| T12 | PASS | 实际 Worker 中的 IDE 精确编辑，磁盘写入原字面，工具／Ref 原业务值，另行解析模型收到的合法 XML。 |
| T13 | PASS | 同一观察进行多轮预算比较，真实 Provider 编码及授予、Provider 不支持的工具、模型预算、折叠展开、Static 和 attention。 |
| T14 | PASS | 真实反馈编排和 Native／Console 工具，以原调用 ID 区分 pending／unknown 和业务终态，同 App 串行派发。 |
| T15 | PASS | 实际 v5 握手、旧 v4 和方法／字段拒绝、相同 `turnId` 的生命周期、独立 output event 及请求原 ID。 |
| T16 | PASS | 真实 stdio 在旧请求尚未回复时释放／新建／采用，旧 id 与原实例校验，关联两种迟到回复，关闭及 PID 退出。 |
| T17 | PASS | TS Host→Python App v4、Python Host v5→TS Worker、Python Host v5→Python App v4，实际文件与 Ref／Receipt／释放，TS／Python 请求断言对照。 |
| T18 | PASS | 安装和重装的实际导出及严格类型负向用例，公开观察移除 `id`、`release`，移除 `RunningApp.observe`、`Desktop.adoptTurn` 及重复采用返回句柄。 |
| T19 | PASS | Wave 1 CR-01 私有诊断、CR-02 派生 Tool 成本、CR-03 App v4 资产、CR-04 Command 解析边界。原资源保护、Ref 展开和防重回归。 |
| T20 | PASS 工程集成 | Host GUI 预览测试和真实本地 CLI，Topic／IM 请求，IDE／Planning／SQLite／Terminal／Browser 的真实数据操作。人工 GUI 为 NOT RUN。 |
| T21 | PASS 本机 | Core 持有与实际资源压力、可重复呈现和请求大小，Worker／Command 同条件计量。真实远端模型使用为 NOT RUN。 |
| T22 | PASS | 最终整合重新构建、受影响套件、独立安装制品与实际源码输入核对，旧公共入口及旧 Host 资产审计。 |

主要回归入口按验证链路可定位到 [Core 状态机](../../core/src/invocation/turn.test.ts)、[Runtime 真实在途与预览](../../runtime/src/engine/app/worker-host.projection-refresh.test.ts)、[Runtime 原 Context 与资源](../../runtime/src/engine/app/worker-host.projection-refresh.e2e.test.ts)、[标准呈现](../../runtime/src/adapters/desktop-presentation.test.ts)、[XML 值域](../../runtime/src/adapters/view-message.test.ts)、[Driver 反馈所有权](../../agent-driver-v2/tests/core/tool-execution-owner.test.ts)、[实际 Provider 和回执](../../agent-driver-adapter/src/b2-receipt.e2e.test.ts)、[Host v5 集成](../../tests/agent-driver-adapter/b4-public-stdio.integration.test.ts) 和 [TS／Python 对照](../../tests/fixtures/verify-turn-stdio.py)。

## 五、可复核命令和数据

统一使用 Darwin arm64、Node 24.15.0、pnpm 10.15.1、Python 3.14.0、SQLite 3.51.0。最终构建在 Core TypeBox 守卫启用下按 `core → sdk → runtime → agent-driver-v2 → agent-driver-adapter` 运行各包的 `pnpm --dir <package> run build`，退出码均为 0。`AOTUI_CONSOLE_NODE` 指向同一 Node 二进制。`$EVIDENCE` 为本轮证据目录，`$HOST_CONSUMER` 取最终发行清单 `scratch` 下的 `host-first/consumers/host`。涉及本机监听或 Console 的回归在授权的本机运行环境执行。[日志及逐项退出码](/private/tmp/aotui-wave2-integration.ptb1p1)

| 命令 | 退出码 | 实际结果与对应测试 |
| --- | ---: | --- |
| `pnpm --dir core run test:run --reporter=dot --maxWorkers=4` | 0 | 32 套件，821 项。T01–T08、T10、T19，包括实际重入修复和源关闭后的原 Ref。 |
| `pnpm --dir sdk run test:run --reporter=dot --maxWorkers=4`；`pnpm --dir sdk run typecheck:static` | 0／0 | 4 套件，84 项，SDK 静态类型通过。T09、T10、T19。 |
| `pnpm --dir runtime run test:run --reporter=dot --maxWorkers=4` | 0 | 53 套件，364 项，含实际 Node Worker、Command v4、呈现及业务生命周期。T01–T12、T17–T19。 |
| `pnpm --dir agent-driver-v2 exec vitest run --reporter=dot --maxWorkers=4`；`pnpm --dir agent-driver-adapter exec vitest run --reporter=dot --maxWorkers=4` | 0／0 | Driver 10 套件 195 项，Adapter 4 套件 68 项。T08、T13、T14。 |
| `AOTUI_PACKAGE_CONSUMER_DIR=$HOST_CONSUMER pnpm run test:adapter-integration --reporter=dot --maxWorkers=3` | 0 | 14 套件 47 项，实际安装的 Core／Runtime／SDK／Driver／Adapter，24 个 OpenAI、Anthropic、DeepSeek 本机请求场景，真实 IDE、SQLite、Planning、Terminal、Browser、stdio。T09–T20。 |
| `pnpm --dir host run build:all`；`pnpm --dir host run test:driver-types`；`pnpm --dir host run test:run --reporter=dot --maxWorkers=4` | 0／0／0 | Host、Electron 与 GUI 构建，Driver 类型，103 套件 1,204 项。Vite 报告大分块警告。T08、T13、T14、T20。 |
| `pnpm --dir host exec tsx test/b2-receipt.e2e.ts`；`pnpm --dir host exec tsx test/batch-four-topic-budget.e2e.ts "$HOST_CONSUMER" "$EVIDENCE/delivery-host-topic-budget.json"` | 0／0 | Topic 和 IM 的 Native／Console／关闭收据，真实关闭释放，最终包的 8 次 Provider 请求、折叠与恢复。T13、T14、T20、T21。 |
| `python3 -B core/tests/fixtures/verify-ref-conformance.py core/src/tool/ref-conformance-vectors.json`；`python3 -B runtime/src/e2e-test/fixtures/verify-command-protocol.py` | 0／0 | 独立标准库 Python 分别验证 139 组 Ref 及 7 项 App v4 协议检查。T10、T17、T19。 |
| `python3 -B "$HOST_CONSUMER/node_modules/@aotui/runtime/examples/python-host.py" --bridge "$HOST_CONSUMER/node_modules/.bin/aotui-stdio"`；`python3 -B tests/fixtures/verify-turn-stdio.py "$HOST_CONSUMER" "$EVIDENCE/delivery-python-worker.json" "$EVIDENCE/delivery-product-turn.json"` | 0／0 | Python Host→TS Worker 和 Python Host→Python App，各有真实磁盘与收据；13 项 stream／版本／输入检查、实际跨请求比较、慢 Command 与同 App 隔离。TS Host→Python App 同时由 Runtime 测试覆盖。T15–T19。 |
| `pnpm --dir demo-apps/<app> run build`／`pnpm --dir demo-apps/<app> run test:run --reporter=dot --maxWorkers=2`，`<app>` 依次为 `terminal-app`、`lite-browser-app`、`planning-app` | 0／0，每包 | Terminal 6 项、Browser 3 项、Planning 29 项。`pnpm --dir demo-apps/sqlite-work-items test` 的 6 项和 `node demo-apps/sqlite-work-items/demo.mjs <临时数据库>` 也均退出 0。独立查询只修改目标工作项。T10、T20。 |
| `pnpm --dir demo-apps/aotui-ide run build`；`pnpm --dir demo-apps/aotui-ide run test:jest`；`pnpm --dir demo-apps/aotui-ide run test:view-type-tools`；`pnpm --dir demo-apps/aotui-ide run test:workspace-create-lifecycle` | 0／0／0／0 | 实际 IDE 包及 darwin-arm64 TypeScript 7.0.2 native LSP 构建；Jest 7 套件 72 项，View 合同 7 项，Workspace 生命周期 1 项。T07、T12、T20。 |
| `AOTUI_IDE_CONSUMER=<独立安装目录> node demo-apps/aotui-ide/tests/<fixture>.mjs <独立证据.json>` | 0，每份 | `scoped-ide-admission.e2e` 6 场景、`scoped-ide.e2e` 6 场景／51 次调用、`scoped-ide-edges` 22 场景、`scoped-ide-close.e2e` 2 场景、`scoped-ide-session-close.e2e` 8 场景、`scoped-ide-capacity` 6 场景、`local-scoped-ide.e2e` 9 场景。实际旧版本冲突、精确文件写入、语言查询、进程退出、持久化及命令行恢复。T06、T07、T12、T20。 |
| `node --expose-gc core/tests/fixtures/<fixture>.mjs`，`<fixture>` 为 `verify-snapshot-reachability`、`measure-turn-retention`、`measure-local-frame`；`node --expose-gc <安装目录中的 measure-hosted-resources.mjs> <profile>` | 0，每份 | T05–T07、T19、T21 的真实保留容量、关闭后资源归还和两档 Hosted 压力。 |
| `AOTUI_IDE_CONSUMER=<独立安装目录> node --expose-gc demo-apps/aotui-ide/tests/scoped-ide-performance.mjs <证据.json>` | 0 | IDE 既有三个测量轮次、同轮原内容、重复打开与关闭和真实 LSP 进程组归还。默认沙箱的 `ps` 采样被拒绝，初次退出 1，授权后同候选复跑。T21。 |
| `node scripts/release-local.mjs --offline --store-dir /private/tmp/aotui-stage5.Y3QOr6xM/cached-store --out "$EVIDENCE/artifacts-delivery"`；`node "$EVIDENCE/verify-artifact-provenance.mjs" "$PWD" "$EVIDENCE/artifacts-delivery"` | 0／0 | 34 项发行步骤全部完成，冻结 309 个源码输入，独立两次构建及包字节比较，三类消费者安装与重装共六套，实际 ES2022 严格类型、无旧 API、安装 payload、版本和文件权限验证。T18、T19、T22。 |

最终七组 Vitest 共 2,783 项通过。最终 Driver、Adapter、Root 和 Host 的实际测试日志分别为 `driver-delivery-tests.log`、`adapter-delivery-tests.log`、`root-delivery-tests.log` 和 `host-delivery-tests.log`。第一次在默认沙箱跑 Root 有 loopback 与 Console 权限失败，授权后发现并修复第三节所列独立制品夹具错误。自审后 Runtime 一次编译失败源于从错误入口导入 `CancellationSignal`，改用现有根入口后完成正式构建及发行。C/F 的附加单文件 `tsc` 探针分别遇到 CLI 配置与第三方类型声明重复，采用仓库规定的完整构建、严格包消费者类型及实际运行证据。[最终证据目录](/private/tmp/aotui-wave2-integration.ptb1p1) · [Planning／SQLite 定向日志](/private/tmp/aotui-wave2-g.ui7kjL)

最终发行包为 Core `0.1.0`、SDK `0.9.0`、Runtime `8.0.0`、Driver `0.3.2`、Adapter `0.5.0`。清单逐包给出 SHA-256、输入、实际解析路径和安装日志。独立核验解包后的文件与各个真实安装相同，并校验 App v4、Host v5、Worker v15、作者 v11，Host v4 现行资产已移除。另以 `npm pack --offline --ignore-scripts --cache <临时缓存> --pack-destination <临时目录> ./demo-apps/aotui-ide` 打包 IDE `0.1.2`，在独立目录 `pnpm --dir <独立目录> install --offline --store-dir <离线库> --ignore-scripts` 安装四个实际 tarball，安装及逐字节核对均退出 0。IDE 包 113 个文件，SHA-256 `1f46eaeb24d0f67e559e2fe6eb3ac5c96a74ff7482d9f1a5c6ce6ef54c1a62eb`。初次 npm 默认缓存写入被拒，pnpm 首次按普通依赖解析时离线源缺少 Core 元数据，复验为独立消费者显式把传递依赖也指向同一批 tarball。[发行清单](/private/tmp/aotui-wave2-integration.ptb1p1/artifacts-delivery/release-manifest.json) · [源码与包核验](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-provenance.log) · [IDE 制品和证据](/private/tmp/aotui-wave2-integration.ptb1p1/ide-candidate)

### 实际请求、跨语言与资源

- **实际请求。** Root 的 Driver 将 View Messages 和最终 Tools 交给真实 Provider 编码器，测试服务在本机收取实际请求。Topic／IM 预算以实际编码后的 UTF‑8 字节估算，预算 39,000，折叠与提示后分别估计 36,398／36,262 字节。隐藏正文时工具及 Ref 访问被拒，恢复正文后局部 marker 回归。真实调用 ID 对应实际 Native／Console 收据，反馈试算结束后原 Active 仍可工作。[24 个请求场景](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-provider/summary.json) · [Topic／IM 请求](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-host-topic-budget.json)
- **同一双文件用例。** 独立 Python v5 和 TS Host 的实际页面顺序为 `directory`、`File_2`、`File_3`，对照业务工具名、Schema、正文及磁盘事实。`a.txt` 保持 `Alpha`，`b.txt` 成为 `Bravo updated`。慢 Command 的旧请求在实际回复前已经释放，新的 Turn 完成采用，冻结 Ref 保持 `pre-fault-ref`，实际 Command PID 消失。同 App 两种迟到回复分别只对旧请求得到 `TURN_NOT_ACTIVE`、`APP_PROJECTION_FAILED`，新观察健康，目录无旧 issue。[实际 Wire 与跨语言对照](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-python-wire.json) · [Python Host 实录](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-python-worker.json) · [TS 实际请求实录](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-product-turn.json)
- **持续持有。** 已采用一轮时连续生成并放弃 20 份准备，每次从同一观察做完整和预算提示呈现，原 Ref 与原 Active 均保持。两档各持续 1,000 次真实调用并检查重放，两个 App 关闭后均确认资源释放与 Python PID 退出。单文件 1,250,000／4,190,000 B，双 App 同时呈现 2,501,133／8,381,133 B；准备和释放 p95 为 47.11／156.60 ms。Host 峰值 RSS 为 374,688／765,472 KiB，关闭后 GC 的使用中堆为 14.63／25.84 MiB。Core 另行验证拒绝超出实际持有预算后的恢复、早期稀疏输入拒绝、实际未结算工作占用和退役后持有归零。[1,250,000 B 记录](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-hosted-baseline.jsonl) · [4,190,000 B 记录](/private/tmp/aotui-wave2-integration.ptb1p1/delivery-hosted-near-limit.jsonl) · [Core 留存复测](/private/tmp/aotui-wave2-integration.ptb1p1/measure-turn-retention-delivery.log)

### 同条件 IPC 复测

用已验收 Wave 1 和本轮最终独立安装包对照。每个后端三组交替顺序，64 KiB 文件，每组先暖机 5 次再记录 40 次。Wave 2 的观察计时包含 `beginTurn` 后完成一次观察。每次保存真实业务收据，最后确认磁盘与释放。表中毫秒为三组的同分位数中位值。十二次运行均退出 0。[逐组 JSON 与退出码](/private/tmp/aotui-wave2-integration.ptb1p1) · [Wave 2 测量脚本](/private/tmp/aotui-wave2-integration.ptb1p1/measure-host-ipc-v5.mjs)

| 后端 | Wave 1 观察 p50／p95（ms） | Wave 2 观察 p50／p95（ms） | Wave 1 调用 p50／p95（ms） | Wave 2 调用 p50／p95（ms） |
| --- | ---: | ---: | ---: | ---: |
| Node Worker | 1.236／1.460 | 1.250／1.434 | 0.816／1.008 | 0.821／1.009 |
| Python Command | 2.116／2.251 | 2.126／2.285 | 1.199／1.381 | 1.209／1.381 |

这一档负载下观察 p95 的差值分别为 −0.026 ms 与 +0.034 ms，保留现有实际资源保护。大页压力记录表明真实承载仍与数据、同轮持有和进程环境有关。远端模型的引用成功率与实际费用需要真实模型证据。

独立 IDE 压力复跑三轮的边界观察 p95 分别为 25.48、25.40、25.48 ms，最高采样进程树 RSS 489.88 MiB。第一轮有一次重开后关闭耗时 1,015 ms，原实际进程组和资源检查照常通过。保留逐次原始值供负责人复核。[IDE 测量实录](/private/tmp/aotui-wave2-integration.ptb1p1/ide-candidate/delivery-performance-checked.json)

## 六、阶段门禁与未验证范围

| Gate | 开发交付判断 |
| --- | --- |
| G0 · 范围 | 基线、文件归属、现行 API、App v4／Host v5 和旧路径清理已核对。SDK 作者入口未升级，Wave 3 Frame Ref 未实施。 |
| G1 · 所有权 | T01–T08 的开发验证通过，含独立发现的两项重入及迟到回复回归。 |
| G2 · 呈现和请求 | T09–T14 的开发验证通过，含实际 Provider 编码和安装包 IDE 精确编辑。 |
| G3 · Wire 和跨语言 | T15–T18 的开发验证通过，含两种进程后端、三条语言连接、同 App 晚回复和干净安装。 |
| G4 · 回归和制品 | T19、T20、T22 的工程复跑、制品与文档资产核验通过；T21 本机压力及 IPC 复测通过。外部环境项见下。 |
| G5 · 独立验收 | **待负责人 CR/验收。** |

- 未执行远端 OpenAI、Anthropic、DeepSeek 真实推理，未验证真实模型的局部 Ref 使用成功率、Provider 缓存命中、计费、生产时延和独立 Agent 从零编写 App 的效率。实际 Provider 本机协议回归和作者项目严格类型、运行验证已有独立证据。
- 未执行手动图形界面会话和其他平台发行，Host GUI 自动化预览与 Electron 构建、实际本地 IDE/stdio、macOS 真实进程及 TS LSP 回归已执行。
- 已核对 `git diff --check` 与 `git diff --cached --check`，暂存区为空。源码与报告留在工作树，HEAD 为 `35303c86c`；没有执行提交、推送或发布。
