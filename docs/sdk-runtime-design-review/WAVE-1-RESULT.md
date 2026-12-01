# AOTUI Wave 1 开发交付报告

**Wave 1 已通过独立验收。** [负责人最终复验](WAVE-1-CR.md#第二轮独立复验与最终阶段判定)

2026-12-01。以下为开发自测与候选制品记录。负责人独立 CR 和验收由项目负责人主持。

第 6 节记录 W1-CR-01 至 W1-CR-04 的回修、复测及本轮新安装制品。第 1 至 5 节保留上一轮开发交付的实测记录。

## 1. 基线与工作树

HEAD 为 `fbd491b5d3745ad1c2027c61761347b8c9420d2a`，主分支起始领先远端三项，暂存区为空。接手时工作树有 13 项修改，覆盖 SHA-256 防重初步实现、SDK Ref 捕获初步实现、Core 与 SDK 相邻类型和回归、AGENTS 及三个当前使用文档。保留原工作树，将初步实现接入完整路径。原始状态、diff 和调用者审计见证据目录的 `status-start.txt`、`diff-start.patch`、`W1-00.md`。候选以主工作树的可审 diff 交付。

本机为 Darwin arm64，Node 24.15.0、pnpm 10.15.1、Python 3.14.0。主目录按 Core → SDK → Runtime → Driver 和 Adapter → Host 的依赖顺序重建。独立制品冻结源码与锁文件，以离线内容寻址缓存安装，在两个隔离目录重新构建，并用生成 tarball 在 Core、纯 TS 作者及 Host 三种消费者中首次安装和锁定重装。独立 ES2022 检查使用 TypeScript 7.0.2、`strict`、`exactOptionalPropertyTypes` 及 `skipLibCheck: false`。

起始工作区实测 Core 构建和 822 项通过，SDK 构建和 84 项通过，SDK 静态类型因旧作者协议字面量退出 1。Runtime 构建通过，345/347 项通过，两项 Node Worker 启动回归使用了旧作者协议标记。归档 HEAD 的性能对照来自隔离的 `git archive`、新的依赖安装及重新构建。起始工作区的 13 项改动未计入归档性能对照。

## 2. W1-00 至 W1-05

| 任务 | 开发状态 | 实现与边界 |
| --- | --- | --- |
| W1-00 | 完成 | 读完六项必读文件，核对 HEAD、暂存区、原 diff、公开入口与实际调用者，复跑基线并记录已有失败。 |
| W1-01 | 完成 | `defineViewType` 保持作者类型与写法。一次注册固定 Schema、enabled、execute、onClose 及 contextual。Core 在运行回调前统一捕获候选 View、Ref 值和 Context。独立 Ref 声明仍在声明时捕获 Schema。删除逐帧行为和跨 SDK 副本的全局 Symbol 重捕获。见 [固定 ViewType](../../core/src/tool/view-owned-tools.ts#L138)、[原子发布](../../core/src/projection/coordinator.ts#L94)、[SDK 声明](../../sdk/src/tools/view-type-tool.ts#L105)、[Ref 作者入口](../../sdk/src/app-factory/refs.ts#L104)。 |
| W1-02 | 完成 | App 保存当前 Frame 与实际 opening。Runtime 按需 Pull，Receiver 验证后保存冻结观察和私有 Context。相同公开数据而 Context 不同的观察保留独立执行依据。原 Turn 选择和授权决定原资格，派发携带固定操作和原身份，执行端在真实进入前核对同一次打开。见 [Store](../../core/src/snapshot/store.ts#L26)、[采样](../../core/src/invocation/snapshot-sampling.ts#L76)、[Runtime Receiver](../../runtime/src/adapters/snapshot/receiver.ts#L91)、[执行 owner](../../runtime/src/engine/app/worker-host.ts#L234)、[AppKernel](../../runtime/src/worker-runtime/app-kernel/AppKernel.ts)。 |
| W1-03 | 完成 | 移除公共逻辑 Frame、raw、resolved 旧配额。用真实 JS 捕获、Sink 接纳、Command 单行、Worker clone、展开与在途工作界限接续保护。Web Crypto SHA-256 在预接纳后执行，累计计量实际在途、记录、标识和 Receipt。已授权的实时收据读取不会因历史空间耗尽消失。见 [JSON 计量](../../core/src/snapshot/json.ts#L79)、[Store 接纳](../../core/src/snapshot/store.ts#L230)、[Ref 展开](../../core/src/tool/snapshot-value-arguments.ts#L45)、[Invocation](../../core/src/invocation/app-interaction.ts#L301)、[Command 解析](../../runtime/src/adapters/local-command-backend.ts#L41)。 |
| W1-04 | 完成 | App JSONL 切换至 `aotui-app` major 4，Worker wire 为 `app-worker/v15`，作者工厂标记为 `view-type-tools-v11`。五个 Demo 生成清单同步。Python 文件 App 删除历史样本和旧 JS 容量模拟，保持真实版本、权限、打开身份和关闭。Host 的 `aotui-stdio` 保持 major 4。见 [App v4](../../runtime/examples/app-protocol-v4.md)、[协议向量](../../runtime/examples/app-protocol-v4-vectors.json)、[Python App](../../runtime/examples/python-files.py)、[外部接入](../../runtime/src/adapters/external-app-protocol.ts#L9)。 |
| W1-05 | 完成开发自测 | 已迁移公开 Core 示例、SDK 装配夹具、Runtime 和 Python、Driver/Adapter/Host、Demo 测试及生成清单。独立打包、消费和末次验证通过，交负责人独立 CR。 |

所有权从注册与本地发布进入 Runtime 后，沿原样本 → 原 Turn → 原资格和 Ref → 一次实际派发前进。关闭或替换页使用真实 opening 校验。业务权限、版本和实际副作用由 App 判断。调用方等待结束后，执行与数据持有仍归实际执行的 owner。转译后的迟到旧 epoch 非法帧只结束原请求，Producer 恢复通知只清理匹配的 Producer 诊断。

App、Worker 与 Python 的样本历史表、App 端 `releaseSample`、`Invoke.sampleId`、逐 Frame Tool/close 处理器和 v3 现行包资产已退役。Runtime 的 Snapshot hold、实际在途持有及 Host v4 的公开样本释放仍用于当前调用链。低级 `/host` 的既有自定义执行资源回调仍可为真实外部资源提供独立持有。SDK 根入口、Ref 寻址、Host 呈现与预算策略沿用现有合同。Wave 2 的统一 Turn 入口与呈现、Wave 3 的作者接口未进入候选。

## 3. 真实资源边界

| 旧保护 | 当前实际保护与失败时机 |
| --- | --- |
| 8 MiB 逻辑 Frame | Core 本地 JSON capture 和 Runtime 接收分别估算将分配的树。字符串用两字节/UTF-16 code unit 的保守成本，按节点估算结构开销。Runtime Store 同时计入当前封存声明、当前数据、公开比较材料，默认当前 64 MiB。其独立历史持有默认 32 MiB，计入历史数据及每个真实 hold 的管理成本。接收失败可以与健康本地 Commit 同时发生。 |
| 100,000 个逻辑节点、深度 48 | 删除这两项统一逻辑约束。JS walker 有栈深与实际遍历分配边界，本地 depth 160、2,000,000 nodes、96 MiB 估算，Receiver 在独立 48 MiB 捕获估算内校验。Node structured clone 另设 depth 164、1,048,576 nodes、48 MiB 的估算。稀疏巨大数组先按长度检查。 |
| 128 KiB raw input、4 MiB resolved input | raw 在复制前按实际输入估算取得容量，单次捕获边界 32 MiB。每个展开位置和 Ref 记账，完整操作包含原 Context、closeView、opening 与应用信封，在业务 Schema 和发送前检查。派发估算 48 MiB，实际后端还有独立边界。 |
| 外部流、Worker 消息、Schema 编译 | Command 发送前测量实际 UTF-8 JSONL，接收在 `JSON.parse` 前检查有界行及结构分配。Runtime 默认 16 MiB，可通过 `worker.commandMaxLineBytes` 设置。Python 示例还独立保护其物理流。Worker 在两端检查实际复制数据结构。Schema 保持 64 KiB canonical UTF-8 编译边界，另保护编译器输入树与深度。Host v4 自有的线路、Console 与 Ref 读取边界保持在各自入口。 |
| Pending work 与 history | App 的请求、授权、读取、摘要、采样与实际执行按真实所有者接纳。应用交互的待处理总估算 96 MiB、128 个同时占用，WorkerHost 只保留四个真实未完成的采样请求。防重记录预算 4 MiB，包含实际 ID、元数据与固定摘要的估算。历史收据正文最高 32 MiB，退休正文最高 16 MiB，原 TTL 继续生效。历史内容缺失后仍保留有效 Turn 的防重记录。 |

这些是可复现的分配估算和各传输的物理行大小。采集进程 RSS 另有记录。实际模型请求的 token 预算仍由 Host 按最终请求计算。

## 4. 验证证据

证据目录为 `/private/tmp/aotui-wave1.D6vMjp`。下表的简写文件名均位于该目录。候选包括主目录新构建及独立安装的 tarball。

| ID | 结果 | 回归入口与观察到的事实 |
| --- | --- | --- |
| S01 | PASS | Core `view-owned-tools.lifecycle.test.ts` 和 `phase1-contract.test.ts` 验证一次注册、多个 opening 调用同一固定实现、静态和普通页、固定 single ID、独立 opening、重定义及逐帧行为拒绝。SDK 类型与 `createApp.test.ts` 验证有 Context、空对象和缺席的作者合同，`neutral-seal.e2e.test.ts` 验证真实 Command 声明与 Context 存在规则。 |
| S02 | PASS | Core `turn.test.ts` 的 content-identical Context 用例、`scoped-interaction.close.test.ts` 的原 close 用例、Worker 的 `keeps the original execution version even when the visible bytes are identical`、Python 文件编辑与关闭。旧样本执行 v1，新样本执行 v2，同类型文件页正确路由，原 Context 与 Ref 不随原输入修改。 |
| S03 | PASS | Core 固定行为及 close 回归覆盖更新禁用后原资格、当前授权、退休、停止及旧 opening 拒绝。真实 Worker、Python、IDE 和 Terminal 验证业务版本、替换 opening、只读与实时运行状态，Root 真实采样竞态验证正文更新与撤权。 |
| S04 | PASS | Core `phase1-contract.test.ts`、`coordinator.test.ts`、SDK `createApp.test.ts` 验证 getter、循环、稀疏 JSON、重入、异步回调拒绝、未安装错误 opening，以及修复后的完整发布。真实 Worker 一次业务落盘、投影失败、原收据防重和修复通过；IDE 故障注入用例由真实 Worker 执行真实磁盘读写。 |
| S05 | PASS | Core `turn.test.ts` 对同内容不同私有 Context 检查普通快照与 `policy.project` 的字段，Runtime 预览和采样、Host v4 与 Worker 非法 envelope、Context 缺失/静态 Context 负向测试通过。原数据仅进入可信执行参数。 |
| S06 | PASS | `snapshot-sampling.test.ts`、Worker 的 100 次 Pull 与丢弃用例、`neutral-execution.test.ts` 的迟到和旧 epoch 失败、`neutral-python.e2e.test.ts` 的迟到 Command、Root stdio EOF 测试。真实 Command 先返回迟到帧，桥接结算后测试 PID 报 ESRCH。App 后端调用没有样本历史或释放消息。 |
| S07 | PASS | Core `ref-conformance.test.ts`、`snapshot-value-arguments*.test.ts` 和 `public-refs.test.ts`，Worker 的 `worker-host.ref-invocation.test.ts` 以及 Root 的 Native/Console。覆盖作用域、名义、数组位置、普通 JSON、字面转义、原授权及已关闭来源旧值。Python 地址及解析向量 139/139。 |
| S08 | PASS | Core `b2-invocation.test.ts` 和 close 回归，Worker/Command 的真实通道、关闭 grace、排空、释放与 stdio 收据。覆盖同 ID 重读和冲突、不同 ID Busy、Tool 与 close 共用槽、等待 Pending、失联 Unknown、物理退出、收据读取权限与 TTL 时钟回归。 |
| S09 | PASS | `b2-invocation.test.ts` 验证键顺序等价、定长 SHA-256、摘要取消和迟到退休、不可协作授权累计接纳、四个约 511 KB ID 的记录接纳及拒绝后的原防重。大正文压力覆盖历史耗尽后实时结果和旧指纹。另用 `measure-turn-retention.mjs` 实跑累计记录、收据、实际在途与释放。 |
| S10 | PASS | Core 资源边界回归、新 Node/Python 大 Frame 及真实 IDE 启动恢复。34 个 IDE 页面正文合计超过旧 8 MiB，原磁盘文件完整。Root Native 接受 130 KiB 输入并在真实分配边界拒绝 17 MiB 输入。Worker 接受 5,120,000 字节展开。Core 的较深结构、逾 100,000 节点、稀疏巨大数组及 Command 4,096 B / 16,777,216 B 的等于及多一字节路径均有回归。 |
| S11 | PASS | `worker-host.ref-invocation.test.ts` 用真实跨 App Node Worker 的 500 KiB public Ref 重复 200 次，拒绝时无授权、IPC、handler 或大规模编码。重复 10 次正确进入 handler。低级 Core close 测试按真实编码计量完整原 Context 与接收页字段，较小配置在授权前拒绝。 |
| S12 | PASS | `receiver.lifecycle.test.ts`、`retention-lifecycle.test.ts`、`measure-local-frame.mjs` 验证同一健康 epoch 的接纳失败与释放后重试。真实 Node 和 Python 测试验证本地业务完成、远端观察失败、原 Turn 和原 Ref 仍可用。物理断流后的派发撤销由另一路真实测试确认。 |
| S13 | PASS | Python `verify-command-protocol.py` 7/7；Runtime 的 `neutral-python`、`neutral-seal`、`node-worker-backend` 与 Root stdio 验证 App major 1–3 拒绝、已退役字段、错误实例/关联/结构、v4 合法 Frame/terminal、Worker v15 与 Command 的容量差异。 |
| S14 | PASS | Core `phase1-contract.test.ts` 的原 Ref Proxy 枚举一次，原 Context 按对象身份证明单次深捕获并在回调之前冻结。SDK 声明时与发布时两条回归继续验证嵌套 Ref Schema 以及非法 Ref 值。Core 针对首次接收与后续 Frame 比较已编译契约身份，覆盖 Plain、Standard、TypeBox、两项扩展、Unicode 和非法 Schema。 |
| S15 | PASS | 真实 tarball 消费者、ES2022 严格 types、Core transitive import 审计和 Root `public-app.integration.test.ts` 的实际多包加载。共享 SDK/peer 依赖成功，独立 SDK 副本行为拒绝、诊断匹配并且零执行副作用。 |
| S16 | PASS | 下表三条实际链路全部完成。Host 4 的子进程和封包经真实 stdin/stdout、模型请求捕获、磁盘和释放验证。 |
| S17 | PASS | 下文同机同输入本地与 IPC 比对、原 Context/Ref GC 可达性、累计样本、Receipt、取消与释放证据。保留 Command 时延与容量估算成本的实测差异。 |
| S18 | PASS | Core/SDK/Runtime、Driver/Adapter/Host 重建，五个 Demo 实际编译与加载。当前包资产、清单、导出及具体示例通过独立安装，生产输入与候选工作树匹配。 |

### 实际命令、退出码与产物

| 命令 | 退出码与实测 | 记录 |
| --- | --- | --- |
| `pnpm --dir <core\|sdk\|runtime> run build` | 各 0，新 dist | `wave1-{core,sdk,runtime}-build-delivery.log` |
| `pnpm --dir <core\|sdk\|runtime> run test:run --reporter=dot --maxWorkers=4` | 各 0。Core 32/810、SDK 4/84、Runtime 53/349，前者为文件数，后者为用例数 | `wave1-core-final-tests.log`、`wave1-sdk-tests.log`、`wave1-runtime-tests.log` |
| `pnpm --dir sdk run typecheck:static`、`pnpm --dir host run test:driver-types` | 各 0 | `wave1-sdk-types.log`、`wave1-host-types.log` |
| `pnpm --dir agent-driver-v2 run build`、`pnpm --dir agent-driver-adapter run build`、`pnpm --dir host run build:all` | 各 0 | `driver-build.log`、`wave1-agent-driver-adapter-build-delivery.log`、`wave1-host-build-delivery.log` |
| `pnpm --dir <agent-driver-v2\|agent-driver-adapter> exec vitest run --reporter=dot --maxWorkers=4` | 各 0，193 和 67 项。本机回环与真实 Seatbelt Console 使用 Node 24 | `wave1-agent-driver-v2-tests.log`、`wave1-agent-driver-adapter-tests.log` |
| `pnpm --dir host run test:run --reporter=dot --maxWorkers=4` | 0，103 个文件、1,204 项，包括此前失败的 20 项 GUI | `host-delivery.log` |
| `pnpm run test:adapter-integration --reporter=dot --maxWorkers=3` | 0，14 个文件、45 项。生产路径从 Host 独立安装目录解析，Provider 请求发往本机 fixture | `root-delivery.log`、`root-current-turn.json` |
| `pnpm --dir demo-apps/<app> run build` 与对应 `test:run`，SQLite 用 `pnpm --dir demo-apps/sqlite-work-items test` 和 `node --test demo-apps/sqlite-work-items/test/sqlite.test.mjs` | 各 0。Lite Browser 3、Planning 29、Terminal 6、SQLite Worker 6 和本地 3；IDE 72 项 Jest、7 项 ViewType、Workspace 生命周期及 49 项 scoped 实际场景 | `wave1-<app>-{build,tests}.log`，IDE 构建在 `test:run` 中，SQLite 附加 `wave1-sqlite-tools-tests.log` |
| `python3 -B core/tests/fixtures/verify-ref-conformance.py core/src/tool/ref-conformance-vectors.json` | 0，139 组 | `wave1-python-ref-vectors.log` |
| `python3 -B runtime/src/e2e-test/fixtures/verify-command-protocol.py` | 0，7 项 | `python-command-final.log` |
| `python3 -B <consumer>/node_modules/@aotui/runtime/examples/python-host.py --bridge <consumer>/node_modules/.bin/aotui-stdio` | 0，实际 Python Host v4 → TS App | `wave1-python-worker.json` |
| `python3 -B tests/fixtures/verify-turn-stdio.py <consumer> <wave1-python-worker.json> <root-current-turn.json>` | 0，实际 Python Host v4 连接 TS/Python App，含流、数字 Ref、外部 App 协商、回执和真实模型请求对比 | `wave1-python-cross-language.json` |
| `node --expose-gc core/tests/fixtures/<verify-snapshot-reachability\|measure-local-frame\|measure-turn-retention>.mjs` | 各 0，源码 dist 与隔离归档基线 | `wave1-verify-snapshot-reachability.log`、`wave1-measure-local-frame.log`、`wave1-measure-turn-retention.log`、`benchmark-local-before.log` |
| `node /private/tmp/aotui-wave1.D6vMjp/measure-host-ipc.mjs <repo> <worker\|command>` | 基线和候选四次各 0 | `wave1-ipc-{baseline,candidate}-{worker,command}.log` |
| `node scripts/release-local.mjs --offline --store-dir /private/tmp/aotui-stage5.Y3QOr6xM/cached-store --out /private/tmp/aotui-wave1.D6vMjp/wave1-artifacts` | 0，34 个阶段通过，98 条命令留证。Core 0.1.0、SDK 0.9.0、Runtime 8.0.0 及 Driver/Adapter 均从双独立构建中选择制品，在六次消费安装或重装中复核 | `wave1-artifacts.log`、`wave1-artifacts/release-manifest.json`、`wave1-artifacts/input-files.json` 及对应报告 |
| `git diff --check`、`git diff --cached --check`、`git rev-parse HEAD` | 各 0，HEAD 保持基线，暂存区为空 | 最终工作树审计 |

`<consumer>` 取 `release-manifest.json` 中 `host-first-package-consumer` 的实际 cwd。对清单中 Core、SDK、Runtime、Driver、Adapter 的 302 项文件重新计算 SHA-256。唯一差异是打包冻结后补强的 Core 单次枚举断言，已运行其全套单测。制品源码、锁文件和公开资产与工作树一致。

### 三条跨语言实测

| 链路 | 业务与释放结果 |
| --- | --- |
| TS Host → Python Command App major 4 | 两个文件各自开页，关闭 A 后仍按原已授权 Ref 将 A 内容写入 B。外部替换后，旧版本写入报告冲突；同名重开后原 opening 拒绝。真实落盘、原定位收据重读及关闭释放均经过 Runtime `neutral-python.e2e.test.ts`。 |
| Python Host major 4 → TS Node Worker App | 安装包的 Python Host 经真实 stdio 打开两页，通过原 public Ref 编辑 B。磁盘为 `a.txt = Alpha`、`b.txt = Bravo updated`，有终态收据，包括关闭页、释放 Turn 和 App。与 TypeScript 标准 Host 实际捕获的请求核对，View 消息及业务 Tools Schema 一致。 |
| Python Host major 4 → Python Command App major 4 | 安装包运行 Python App，具名参数和 Host 能力协商正确。关闭 A 后按原 Ref 将 Alpha 写入 B，读取原收据，然后关闭 App，运行时报告真实释放。旧 App major 1–3 从同一路径明确拒绝。 |

### 资源与竞态测量

同机归档基线与候选采用相同文件规模。本地 `measure-local-frame` 的计时包含同步 Commit 与 Receiver，IPC 计时包含真实 Runtime 的 Observe 或 Invoke，两个后端各测量 40 次交替修改 64 KiB 文件，另有五次预热。

| 场景 | 基线 p50 / p95 | 候选 p50 / p95 |
| --- | --- | --- |
| 本地，小帧 20 次 | 0.59 / 0.83 ms | 0.37 / 0.63 ms |
| 本地，1,202 页 20 次 | 44.30 / 46.90 ms | 30.66 / 40.55 ms |
| 本地，300 页 100 次 | 38.29 / 41.44 ms | 28.04 / 32.33 ms |
| Worker Observe | 1.746 / 2.013 ms | 1.472 / 2.185 ms |
| Worker Invoke | 2.264 / 2.628 ms | 1.235 / 1.987 ms |
| Command Observe | 2.095 / 2.513 ms | 3.142 / 4.279 ms |
| Command Invoke | 1.610 / 2.044 ms | 1.831 / 3.188 ms |

本地测量进程峰值 RSS 为基线 504,192 KiB、候选 435,072 KiB。300 页测次释放后 GC 的 heapUsed 分别为 13.78 MiB、15.23 MiB。同一业务输入在候选的 Receiver 另外保存原 Context，且计量改用实际所有者的保守估算。持有探针留下 12 份 Context 压力样本或 8 份大正文样本才接纳拒绝，释放后同 epoch 重试通过，持有降为零。归档基线对应 28 和 16，分别触到不同 owner 的旧策略。这些数字用于识别真实性能和接纳变化。

GC 探针验证 Producer 12 代发布只留下当前 Context 与固定行为，关闭后两者均不可达。Runtime 原样本在用时保留冻结 Ref 和 Context，来源停止后原 Turn 可保留原 Ref，释放后旧数据不再可达。1,000 次连续调用都留有对应记录，压力运行累计观察 1,080 份正文、32,254,560 B 估算，退休后为 42 份、16,548,420 B。等待结束且状态未知时仍有一个真实在途和一个持有，实际结束后记录、持有、openings 全为零。历史正文超限的单测另证实时结果、防重及读取权限。

## 5. 旧测试迁移、失败归因与自审

- `view-owned-tools.lifecycle.test.ts` 中专测 Producer 历史表字节、引用和逐帧行为替换的断言随其所有者退役。身份、固定 ID 冲突、拒绝不消耗编号、独立 opening、原资格、在途持有与实际释放由 `phase1-contract`、`turn`、Worker/Command 及 WeakRef 探针接续。Root 旧样本表断言迁到实际采用/释放、旧 Context 拒绝派发，stdio 测试改为观测迟到回复及真实 PID 退出。
- 原精确逻辑字节/节点阈值的测试迁至物理解析、内存估算和实际可接受的超旧额度场景。Host 的数据库、工具路由、预算、观察、权限及释放断言保留。旧 IDE 8 MiB 正常恢复边界改为 34 页成功。仍有价值的部分恢复、未消费 opening、一次真实写入和恢复路径由可控注入分配失败触发，使用真实 IDE Worker 与文件。真实技术容量另由 Core、Node 和 Command 端到端测试覆盖。
- 开发中的失败全部留有原日志。前两轮装包曝光旧 `SnapshotStoreOptions.limits`、README 代码片段位置、跨包夹具未提供 contextual；另一次装包发现实际 JSON 字节算法改变了 Schema 近边界。现行消费测试重新编译三个 README 片段、实际 author type、64 KiB canonical Schema 边界以及独立复制行为拒绝。Root 首次七项失败来自 App v3 fixture 字段、旧 8 MiB/128 KiB 预期及已退役 App 端 release 断言，末次 Root 全量通过。
- 沙箱内第一次 Driver 4 项、Adapter 1 项、Host 的回环及 IDE LSP 关闭受本机回环或进程组选项影响，Host 首轮另外发现 20 项 GUI 夹具仍用逐帧行为。迁移 GUI 夹具后，Node 24 和允许本机回环及真实 Seatbelt、LSP 子进程的条件下复验。独立 Python Ref 向量首次空参数退出 1，使用向量文件后 139/139。归档 Worker IPC 首次缺同版本 SDK 解析，补上隔离归档的 SDK 链接后两端四次运行完成。
- 自审测到历史正文满后本次等待可能丢失已经完成的结果，现直接结算已授权的实时等待，历史接纳仍为 best-effort。再次测到每帧 WeakRef 会将已退役条目钉在同一个 JS job 中，改为随 Store 的实际退役或释放切断私有 Context。发布候选继续先冻结 Ref/Context，再运行 enabled。Root 附加回归确认超前帧接纳失败仍保留旧 Turn。
- 值得独立 CR 复跑的点包括 G2 的临界内存估算、Command Observe 实测时延增加、发出前实际操作信封估算、拒绝后同 epoch 重新接纳，以及实时收据和历史正文分离后对读取权限与退休竞态的保持。Worker 与 Command 归各实际资源所有者保护，Runtime 不掌握任意外部 App 的进程内分配。
- 未执行远端模型的缓存命中、计费与网络时延，未做跨平台发行矩阵及生产压力负载。性能样本限本机和已描述的数据及迭代次数。上述范围不属于 Wave 1 的实际代码验收，也未据此声称外部性能收益。

交付给负责人独立复核。源码与当前文档位于主工作树，平行设计权威未建立。Git HEAD 与暂存区保持接手时状态。

## 6. 独立 CR 回修

2026-12-01。本轮依据 [WAVE-1-CR](WAVE-1-CR.md) 回修四项。证据目录为 `/private/tmp/aotui-wave1-cr.Usc8Od`。环境为 Darwin arm64、Node 24.15.0、pnpm 10.15.1、Python 3.14.0。

### W1-CR-01 私有 Context 诊断

- 修复前的定向回归在本地 Core、真实 Node Worker、Python Command 和 Adapter 消息中读到了私有键。合法 Context 在 Store 接纳时超出真实容量也会暴露路径。Core 三项、Runtime 四项、Adapter 两项分别以退出码 1 复现。见 `cr-01-core-before-final.log`、`cr-01-runtime-before.log`、`cr-01-adapter-before.log`。
- Producer 在复制 Context 失败时把公开路径止于 `$.views[i].context`。Core 接收及存储计量从可信公开页面标识恢复页面位置，无可核对的页面则使用 `$.viewContexts`。Runtime 的紧凑帧在进入 Core 前失败时使用 `$.frame.views[i].context`。错误码和原因保留。见 [Producer](../../core/src/projection/coordinator.ts#L128)、[Core 接收](../../core/src/snapshot/validate-snapshot.ts#L81)、[Runtime Receiver](../../runtime/src/adapters/snapshot/receiver.ts#L165)。
- 修复后断言普通预览、观察、目录诊断、Adapter 模型消息及 Desktop 普通日志中没有合成的私有键和值。非法 Context 被拒绝，合法 Context 仍受实际存储接纳。真实写入保留完成收据，重复调用只读取原记录，原 Turn 仍能使用原 Ref，正确发布后同一 opening 恢复。见 [Core 回归](../../core/src/projection/phase1-contract.test.ts#L433)、[Worker 回归](../../runtime/src/engine/app/worker-host.projection-refresh.e2e.test.ts#L207)、[Command 回归](../../runtime/src/e2e-test/neutral-seal.e2e.test.ts#L87)、[Adapter 回归](../../tests/agent-driver-adapter/real-core.integration.test.ts#L110)。

### W1-CR-02 派生 Tool 关系的实际分配

- 修复前，1500 页与 1500 Tool 组合提交出 225 万个关联。两个 26 Mi 字符的 Tool 说明能穿过固定注册并继续访问后续 Schema。Receiver 会先调用 `JSON.stringify` 构造约 2700 万字符的转义 Tool ID。三项 Core 回归和一项 Receiver 回归以退出码 1 复现。见 `cr-02-core-before.log`、`cr-02-receiver-before.log`。
- 现有 Core JSON 计量在复制作者字段时也为生成的关联计入实际槽位。固定关系在建立数组和调用 enabled 前接纳，有条件的关系只在谓词为真时计入。声明注册累计计量元数据、已编译 Schema 与派生 ID，先校验转义后的 ID 所需空间再编码。一次 Receiver 转译为一组共享声明生成一份 ID 与描述，先接纳关系数组和索引的分配。Core 的声明查询按现有名字查找，避免编码未激活的工具名称。见 [现有 JSON 计量](../../core/src/snapshot/json.ts#L108)、[固定注册](../../core/src/tool/view-owned-tools.ts#L160)、[关联生成](../../core/src/tool/view-owned-tools.ts#L246)、[Receiver 转译](../../runtime/src/adapters/snapshot/receiver.ts#L30)、[Core 声明查询](../../core/src/snapshot/validate-snapshot.ts#L331)。
- 固定乘积超额时，探针证明 enabled 调用数为 0。全为条件关系时，计量在完成 225 万次关联之前拒绝。失败保留原本地 epoch 和 opening。缩小实际关系后，1500 个存在但条件关闭的页面能提交，首次新 opening 仍从未消耗的 ID 开始。真实 Worker 跑过同一乘积负载，原 Turn、Ref、写入收据和释放继续有效。真实 Command 的紧凑帧只携带 62 个短工具名和约 400 KiB 的类型名，展开会越过接收端现有的 48 MiB 分配估算。回归验证拒绝发生在转译边界，原 Turn 仍可执行，随后可以用同一 opening 观察无启用关系的健康帧。见 [Core 乘积回归](../../core/src/projection/phase1-contract.test.ts#L468)、[固定声明回归](../../core/src/tool/view-owned-tools.lifecycle.test.ts#L28)、[Worker 回归](../../runtime/src/engine/app/worker-host.projection-refresh.e2e.test.ts#L240)、[Receiver 分配探针](../../runtime/src/adapters/snapshot/receiver.test.ts#L13)。

### W1-CR-03 现行发行文档

对照握手向量，脚本在修复前确认标题、两种普通声明、Core 本地绑定叙述共四处不符，退出 1。修复后五项断言通过，退出 0。App 升级后的 v4 文档给出必需的 `contextual`、`hasClose` 和固定 single `id`。低级 Core 说明使用原 Context 调用固定行为，以及真实执行资源的持有入口。见 [App v4](../../runtime/examples/app-protocol-v4.md#L49)、[Core README](../../core/README.md#L13)、`cr-03-before.log` 和 `cr-03-after.log`。

### W1-CR-04 Command Observe

同机用独立归档与上一轮第一次安装制品复现 Observe p95 为 2.068 ms 和 2.864 ms。将解析前分配检查的逐字节 `Buffer` 迭代替换为索引扫描，字符串主体使用 `Buffer.indexOf` 跳到下一个引号，按相邻反斜杠奇偶判断结束。解析前行字节、结构深度、结构密度及 UTF-8 检查继续生效。真实 Command 回归用探针确认密集帧和过深帧没有进入 `JSON.parse`，大量转义引号、反斜杠、结构标点与 Unicode 在字符串中仍完整透传。见 [Command 解析](../../runtime/src/adapters/local-command-backend.ts#L41)、[真实 Command 回归](../../runtime/src/e2e-test/neutral-seal.e2e.test.ts#L146)。

复用 `/private/tmp/aotui-wave1.D6vMjp/measure-host-ipc.mjs`，以同一真实 Python 文件 App 连续编辑 64 KiB 文件。每组按轮换顺序依次运行归档 v3、上一轮独立安装和本轮新安装，每次 5 轮预热、40 轮记录。`node <脚本> <对应运行目录> command` 九次均退出 0，磁盘校验与实际资源释放均通过。

| 组 | 归档 v3 Observe p95 | 回修前 Wave 1 p95 | 回修后 Wave 1 p95 |
| --- | ---: | ---: | ---: |
| 1 | 2.031 ms | 2.869 ms | 2.209 ms |
| 2 | 2.026 ms | 2.921 ms | 2.285 ms |
| 3 | 2.034 ms | 2.846 ms | 2.230 ms |
| 三组中位数 | 2.031 ms | 2.869 ms | 2.230 ms |

回修后 p95 中位数下降 0.639 ms，距归档基线仍有 0.199 ms。Observe p50 中位数为归档 1.838 ms、回修前 2.721 ms、回修后 2.109 ms。短 Node CPU profile 中，解析前扫描由 28 个采样降至本轮未采中，编码字节计量与诊断摘要仍出现在采样中。当前路径仍须检查不可信线数据的分配、捕获原观察与 Context、计量存储并区分同 epoch 的数据。基线差值包含整条链路，未单独量化每项开销。Profile 只观测本机 Node，且未用作计时样本。原始记录为 `cr-04-{archived,before,after}-{1,2,3}.json` 和 `cr-04-command-{before,after}.cpuprofile`。

### 实际检查、退出码与制品

定向检查在各项修复时执行。后续回归、构建和制品验证使用最终修复工作树。带 `<consumer>` 的命令使用本轮 `release-manifest.json` 中 `host-first-package-consumer` 的实际目录。根集成测试同时检查工作树路径及新制品的公开入口，Provider 请求发往本机测试端。

| 命令或验证 | 退出码与结果 | 本轮记录 |
| --- | --- | --- |
| `pnpm --dir core exec vitest run src/projection/phase1-contract.test.ts src/snapshot/validator.metadata-boundary.test.ts --reporter=dot`、`pnpm --dir sdk exec vitest run src/app-factory/createApp.test.ts --reporter=dot` | 各 0，CR-01 后 32、21 项通过 | `cr-01-core-after.log`、`cr-01-sdk-after.log` |
| `pnpm --dir runtime exec vitest run src/engine/app/worker-host.projection-refresh.e2e.test.ts src/e2e-test/neutral-seal.e2e.test.ts --reporter=dot`、`pnpm exec vitest run tests/agent-driver-adapter/real-core.integration.test.ts --reporter=dot -t 'Context diagnostics safe'` | 各 0，CR-01 后 Runtime 26、Adapter 场景 2 项通过 | `cr-01-runtime-after.log`、`cr-01-adapter-after.log` |
| `pnpm --dir core exec vitest run src/projection/phase1-contract.test.ts src/tool/view-owned-tools.lifecycle.test.ts src/snapshot/validator.metadata-boundary.test.ts --reporter=dot`、`pnpm --dir runtime exec vitest run src/adapters/snapshot/receiver.test.ts src/engine/app/worker-host.projection-refresh.e2e.test.ts src/e2e-test/neutral-seal.e2e.test.ts --reporter=dot` | 各 0，CR-02 后 46、35 项通过 | `cr-02-core-after.log`、`cr-02-runtime-after.log` |
| `pnpm --dir runtime exec vitest run src/e2e-test/neutral-seal.e2e.test.ts --reporter=verbose -t 'before JSON.parse\|quoted punctuation'`，以及 `pnpm --dir runtime exec vitest run src/e2e-test/neutral-seal.e2e.test.ts src/e2e-test/neutral-python.e2e.test.ts src/kernel/neutral-execution.test.ts --reporter=dot` | 各 0，优化前 3 个资源保护探针通过，优化后 50 项定向通过 | `cr-04-guard-before.log`、`cr-04-command-targeted-final.log` |
| `pnpm --dir <core\|sdk\|runtime\|agent-driver-v2\|agent-driver-adapter> run build`、`pnpm --dir sdk run typecheck:static` | 各 0，生成新 dist 并通过作者静态类型检查 | `final-<模块>-build.log`、`final-sdk-types.log` |
| `pnpm --dir <core\|sdk\|runtime> run test:run --reporter=dot --maxWorkers=4` | 各 0。Core 32 文件、816 项，SDK 4 文件、84 项，Runtime 53 文件、359 项，共 1,259 项 | `final-{core,sdk,runtime}-tests.log` |
| `pnpm run test:adapter-integration --reporter=dot --maxWorkers=3`、`pnpm --dir agent-driver-adapter run test:run --reporter=dot --maxWorkers=4` | 各 0，根集成 47 项、Adapter 67 项 | `final-root-tests.log`、`final-adapter-tests.log` |
| `python3 -B core/tests/fixtures/verify-ref-conformance.py core/src/tool/ref-conformance-vectors.json`、`python3 -B runtime/src/e2e-test/fixtures/verify-command-protocol.py` | 各 0，139 组 Ref 向量、7 个 App v4 测试 | `final-python-ref.log`、`final-python-command.log` |
| `python3 -B <consumer>/node_modules/@aotui/runtime/examples/python-host.py --bridge <consumer>/node_modules/.bin/aotui-stdio`、`python3 -B tests/fixtures/verify-turn-stdio.py <consumer> <证据目录>/final-python-worker.json <证据目录>/final-product-turn.json` | 各 0，安装包 Python Host 真实调用 Node Worker 与 Python Command，验证文件、流边界、数字 Ref、协议协商，核对 TS Host 请求的实际 Messages 和 Tools | `final-python-worker.json`、`final-python-cross-language.json` |
| `node --expose-gc core/tests/fixtures/verify-snapshot-reachability.mjs` | 0，原观察使用期间保留原数据，停止或最后持有释放后回收相应 Context 和 Ref | `final-snapshot-reachability.log` |
| `node scripts/release-local.mjs --offline --store-dir /private/tmp/aotui-stage5.Y3QOr6xM/cached-store --out /private/tmp/aotui-wave1-cr.Usc8Od/artifacts` | 0，两次隔离构建，34 个阶段、98 条命令。六个消费目录完成首次安装、锁定重装及实际运行。独立 ES2022 类型检查开启 `strict`、`exactOptionalPropertyTypes`，`skipLibCheck: false` | `final-release-local.log`、`artifacts/release-manifest.json` |
| `node <证据目录>/verify-artifact-provenance.mjs <项目根目录> <证据目录>/artifacts`、`python3 -B <证据目录>/verify-protocol-doc.py <App 文档> <协议向量> <Core README>` | 各 0。308 项冻结输入的 SHA-256 和文件模式与工作树一致。五个 tarball 与清单一致，六个消费目录的实际安装文件通过哈希校验。Runtime 包含 v4 文档、向量和 Python 示例，App / Host 均为 major 4，Worker 为 v15。Core 作者标记为 v11 | `final-artifact-provenance.log`、`cr-03-{after,installed}.log` |
| `node <证据目录>/verify-installed-cr.mjs <consumer> <项目根目录>/runtime/src/e2e-test/fixtures/neutral-raw.py` | 0，新安装的 Runtime 独立运行非法 Context、合法 Context 存储拒绝、Tool 扩展拒绝三个反例。每项保留原 Ref、单次写入和 opening，最终资源释放 | `final-installed-cr.log` |
| `git diff --check`、`git diff --cached --check`、`git rev-parse HEAD` | 各 0，HEAD 保持 `fbd491b5d3745ad1c2027c61761347b8c9420d2a`，暂存区为空 | `final-git-diff-check.log`、`final-git-index-check.log`、`tracked-after.patch` |

### 自审、失败归因与本轮证据范围

- 保留了修复前的失败日志。中间验证还发现测试误把 `token.ready` 当作投影健康、在 preview 中读取仅 observation 拥有的 Tool 绑定、匹配了 startup 外层错误消息。修正后分别直接断言故障 publication、实际观察的 Tool 绑定及内层协议诊断。一次 Runtime 中间构建退出 2，细化封存描述的类型后重新构建通过。制品核对脚本首轮退出 1，纯作者项目的 Core 实际通过 SDK 传递安装，沿真实解析位置复验后通过。
- 分配计量继续采用现有节点和字符串估算。派生 ID 编码前用转义 UTF-8 长度保守约束所需空间，极大的非 ASCII 标识可能较实际 JS 堆上限更早被拒绝。本轮通过受控反例验证提前拒绝与恢复，没有做进程耗尽实验。Context 路径修复针对框架生成的诊断，保留 App 自行生成业务结果和诊断的责任。
- 本轮按 CR 影响复跑 Core、SDK、Runtime、Adapter、根集成、发布消费及跨语言验证。第 4 节的 GUI、Demo 全量矩阵为上一轮证据。本轮未复跑这两套独立矩阵、跨平台发行、生产负载及远端模型计费或缓存命中。
- 本轮只修改四项 CR 所涉源码、回归及现行协议文档。启动与关闭合同、App major 4、Host major 4、原观察与原 Context 所有权继续由原有架构实现。开发回修交付时的状态为「待负责人 CR/验收」。
