# Wave 2 独立 CR / 验收记录

**结论：Wave 2 阶段验收通过。** 本轮未发现需要返修的硬门禁问题，不新增 CR 修复任务或设计议题。允许在已验收候选独立 Git 基线提交后进入 Wave 3 研发规划；不是最终三波次发行验收。

## 1. 审查基线、范围与证据

源码起点为已验收 Wave 1 的 `97f8699e5`；研发交接 HEAD `35303c86c`。审查对象为当前主工作树候选（暂存区为空）。开发报告 [WAVE-2-RESULT.md](WAVE-2-RESULT.md)，验收依据 [WAVE-2.md](WAVE-2.md) 与 [IMPLEMENTATION.md](IMPLEMENTATION.md)。实际工作包并行采用 3 个子代理加主代理，后续轮换代理、合流和真实反例自审；这是开发方报告的实际分工，负责人按最终整合 diff 和新制品验证，不把并发代理数量作为质量指标。

环境 Darwin arm64 / Node 24.15.0 / pnpm 10.15.1 / Python 3.14.0。独立证据目录：`/private/tmp/aotui-wave2-independent.YkW5jh/`。开发交付及发行证据：`/private/tmp/aotui-wave2-integration.ptb1p1/`。本机临时目录不等于永久发行资产。下述独立执行结果均基于本轮重新构建或经哈希核验的实际新安装包，而不是旧 dist。

## 2. 源码 CR：四条长期原则与关键不变量

| 审查面 | 源码位置与实际结论 |
| --- | --- |
| G0 · 范围 | App major 4、Worker v15、作者 v11 保留，Host major 5。SDK refs.ts 的局部 marker 改造未提前引入 #06A builder；现行生产路径定向搜索未发现 AppSnapshot 公共类型、RunningApp.observe、Desktop.adoptTurn、releaseSample、旧 XML 拒绝或自动 Available references 分支。内部原 Snapshot identity / receipt metadata 仍有独立职责，不机械删除。 |
| G1 · 原 Turn 权威 | core/src/invocation/request-sources.ts:125–228 同一 coordinator 的 Preparing/Active 槽位，观察前捕获原 App handle 与身份，one-shot 开始即消费，Promise.all 的各项处理保存真实成功/失败；runtime/src/engine/core/desktop.ts:42–55 使用原 RunningApp 对象归属校验，错 Desktop/重开不能查最新实例替代。 |
| G1 · 采用与重入 | request-sources.ts:230–267 选择从同一冻结 observation 定位、可选 turn 来源戳；四类实际资格及消费者在 snapshot-selection.ts 中限制。最终检查两次实际状态槽位，再无外部回调安装；成功后分开报告旧资源清理。纯选择失败保留原候选和 Active；空采用显式退休原 Active。开发自审的最后一次持有检查重入反例有真实回归（turn.test.ts:434 起）。 |
| G1 · release/late | request-sources.ts:293–319 先摘除对应逻辑槽位、清除冻结准备结果，再 abort 原任务和清理实际持有；app-interaction.ts:594 起的取消与 snapshot-sampling.ts:214–229 的真实生命周期不伪装未结束 Policy 已完成；worker-host.ts:188–223、302–361 把原 signal 附在实际 pending 请求上，abandoned 成功不安装 Receiver，abandoned 失败不改当前目录故障。每 App 实际 outstanding observe 仍受既有上限保护；旧请求超时/取消不释放未回复的占用。 |
| G2 · 呈现来源与授权 | desktop-presentation.ts:48–84 从 getTurnObservations(turn) 取原 Preparing 自有观察，不接收 Host 任意伪造 observation；原 layout opening、来源成员校验。155–164 的标准 selection 绑定同一真实 Turn；223 在外部 schema check 等可能重入后再次验证 Preparing 仍有效。可信 Host 自建明确 selection 的责任边界保留，不增加认证 token/registry。 |
| G2 · Ref/XML | sdk/src/app-factory/refs.ts 的根标记仅 id，数组索引合同保持；desktop-presentation.ts:166–178 只包装实际正文，不拼自动目录。既有 Console typed refs/工具绑定有独立实际执行职责，未为删除目录新增替代发现机制。view-message.ts 使用 XML 1.0 非法字符的单向可见表示、原 XML 实体、CR 和属性编码，正常反斜杠字面量不改写。实际身份独立验证；不引入 Tool/Ref/Snapshot 解码。 |
| G2 · Driver 真实请求 | semantic-aotui-driven-source.ts:244–272 原 Turn 持有、abort 准备、必要 Console 生命周期；305–328 一次批量观察；358–381 原 Turn 的反复呈现；508–538 实际采用及旧 Context 清理。不再有逐样本资源 Set/释放责任，现有 ContextOwner 只保留真实 Driver/Console 接线职责。Driver agent-driver-v2.ts:296–345、623–644 保护最终实际工具集合，729–745 后续反馈只准备/试算/释放；新增可选 AbortSignal 沿通用 Source 合同传递，不把 Driver 变为 AOTUI 专属。 |
| G3 · Host v5 | stdio.ts:22–25 只保存必要的 Preparing/Active Wire 身份映射；246–255 单次 observe；257–334 原 turnId 呈现/选择；370–415 begin/调用/释放，461–485 继续以独立请求关联并发处理。真实慢请求仍可立即 release/new begin，不设兼容 Sample Map 或排队。旧 v4 拒绝及 v5 资产由实际包/协议测试验证。 |

本次没有发现必须引入新核心概念、兜底、兼容双轨或独立调度器的理由。现有 WeakMap、内部样本 owner、通道 pending 与真实执行 hold 分别承担必要来源和资源职责；不为了表面减法删除。验收确认当前证据支持的合同，不宣称所有任意调度、生产负载或跨平台都已穷尽验证。

## 3. 独立执行结果

已自行重新构建 Core、SDK、Runtime、Driver、Adapter，Core TypeBox 补丁守卫与 SDK typecheck:static 通过；Host build:all 和 test:driver-types 通过。Host Vite 存在大于 500 kB 的 chunk 提示，本阶段不因此增加无关前端重构。

| 套件 | 文件 | 独立通过 |
| --- | ---: | ---: |
| Core | 32 | 821 |
| SDK | 4 | 84 |
| Runtime | 53 | 364 |
| Driver | 10 | 195 |
| Adapter | 4 | 68 |
| Root 实际集成（AOTUI_PACKAGE_CONSUMER_DIR 指向本轮实际安装包） | 14 | 47 |
| Host | 103 | 1204 |
| 合计 | 220 | 2783 |

各次 build/test 实际退出码 0，日志在独立证据目录。命令沿任务书：各包 `pnpm run build`（Host 为 build:all），SDK `pnpm run typecheck:static`、Host `pnpm run test:driver-types`；各包 `pnpm exec vitest run --reporter=dot --maxWorkers=4`，Root `pnpm run test:adapter-integration --reporter=dot --maxWorkers=3`，Host `pnpm run test:run --reporter=dot --maxWorkers=4`。AOTUI_CONSOLE_NODE 为本轮实际 Node 版本。

- Python Ref 合同 139 组、App v4 协议 7 项均独立执行通过。Runtime 真正 TS Host→Python Command 回归通过。
- 阅读并独立执行开发者的制品 provenance 检查，309 项当前源码及冻结输入哈希/权限一致，五份 tarball、34 个发行阶段、实际六套消费者安装的 payload 与协议资产一致；本轮没有重复运行两次完整 release-local 打包安装。
- 对本轮实际独立安装的 Host Runtime，重新运行 python-host.py 与 verify-turn-stdio.py。真实 Python Host v5→TS Worker、Python Host v5→Python App v4 均通过；a.txt=Alpha、b.txt=Bravo updated、真实原 Ref 和 Receipt、物理释放通过。实际 TS 请求对照使用开发者交付的 delivery-product-turn.json；Root 独立复跑覆盖本机 Provider 真实编码请求，并非远端模型推理。
- Host v5 实际慢 Command 反例复验：旧 observe 未回包时已 release 且 B 准备/采用成功；同 App 的旧成功只回原请求 TURN_NOT_ACTIVE，旧失败只回原请求 APP_PROJECTION_FAILED，B 观察为 current original 且不被旧目录错误污染；Command 实际退出、shutdown 释放为真（installed-wire.json）。
- 使用真实 IDE 独立安装目录 consumer-delivery 执行 scoped-ide.e2e.mjs：6 组场景 / 51 次调用通过。包含真实 ESC 与源码字面转义分别呈现、精确磁盘写入、原 Ref、TS LSP、实际关闭和恢复（ide-exact-edit.json/log）。未重新安装 IDE，也未独立重跑其它六份 IDE 工作流或各 Demo 的单独全量套件；这些为开发方已提供的证据，Root 的相关真实业务另已独立复跑。
- git diff --check / git diff --cached --check 通过。

## 4. 负责人新增独立真实 App 反例

不只执行开发新增的单测。在本轮独立证据目录创建 independent-turn-probe.mjs，使用新构建 Runtime 的真实 TS Files App、真实 Worker 与临时文件，完整走现行公共 beginTurn/observe/projectDesktop/adopt/invoke/release。合成文件同时包含正常源码字面 `\\u{001b}`、真实 ESC 和 NUL。实际验证：

1. RunningApp 无公开 observe，Desktop 无旧 adoptTurn，AppObservation 无公开 id/release。
2. Preparing 无 Ref 访问；重复 observe 和第二 begin 拒绝；另一 Desktop 不能观察原 App handle。
3. 原 A 模型呈现保留合法字面、实际控制字符可见、不包含自动目录，真实 Ref 值及原文件包含原始字符。Tool 通过原 Ref 传入 expected 并修改真实磁盘内容，A 继续读取冻结原值。
4. B 在同 appId/instanceId/viewId/opening/Ref 地址下观察到更新值。将 A 的标准 plan.selection 交给 B.adopt 被拒，A 保持有效。使用 B 的同次原计划修正选择成功，B 读取新原值，A 退休。旧 A.release 与旧调用不能影响 B。
5. 空候选 observe([]) 后直接 release 保留原 Active；显式空采用正常退休旧资格，无法读旧 Ref。最终磁盘字节正确、Runtime 真实关闭释放。

脚本与结果 independent-turn-probe.json 均已落盘临时证据目录，13 项布尔断言全部为真。该探针未修改仓库生产或测试源码。开发自审两项竞态回归、原 Wave 1 私有 Context/派生关系/解析边界等测试均包含在独立全量 Core/Runtime/Root 验证中。

## 5. 资源、性能与剩余证据边界

独立重新执行 `node --expose-gc core/tests/fixtures/verify-snapshot-reachability.mjs`：未采用 release 后原历史 payload/Context 可回收，原有效 Turn 保留原证据，退休后回收；停止来源后保留原获准 Ref，而不继续持有无用私有 Context。独立复跑 `measure-turn-retention.mjs`：1000 次同轮调用、防重记录/Receipt 容量与真实 unknown work 在途保留；结束 entries=0、holds=0、currentOpenings=0。实测不是无界负载保证。

使用开发者现有 measure-host-ipc-v5.mjs，同一 64 KiB 文件、5 次预热、40 次计量，重新测量本轮新构建候选各后端三组，均完成真实业务与关闭。与开发者交替同条件的 Wave 1 基线比较（不同测次，不声称本轮严格配对 A/B）：

| 后端 | 开发报告 Wave 1 Observe p95 中位数 | 本轮独立 Wave 2 Observe p95 三值 | 独立中位数 |
| --- | ---: | --- | ---: |
| Worker | 1.460 ms | 1.505 / 1.480 / 1.475 ms | 1.480 ms |
| Command | 2.251 ms | 2.297 / 2.322 / 2.305 ms | 2.305 ms |

同档位调用 p95 中位数分别约 1.049、1.396 ms。所有测次资源释放为真。结果与交付报告同量级，未观察到需要为性能再开启架构改造的证据；不据此宣称普遍 SLA、全负载吞吐提升或模型 Token 成本下降。大页真实压力及其他 IDE 工作流按开发方已有证据保留，本轮未重复全部压力矩阵。

尚未验证：真实远端模型使用局部 Ref 的成功率（#06B 最终实际收益）、Provider 缓存命中与计费、真实生产长负载、独立 Agent 从零作者体验、人工 GUI 会话、跨平台发行与 Wave 3 最终全栈合同。按原 T21/最终验收边界，这些不是本次工程阶段新增阻塞；保留为最终真实环境验收项，不将本机编码器测试或模拟 Provider 结果当真实推理证据。Host 自动化 GUI 与 Electron 构建已独立通过。

## 6. 阶段门禁与决定

| 门禁 | 最终判定 |
| --- | --- |
| G0 范围 / 基线 | 通过，Wave 1 合同保留，未提前 Wave 3 |
| G1 Turn 所有权 | 通过，原身份、同步 release/one-shot、来源/重入与实际清理 |
| G2 呈现 / 模型请求 | 工程验收通过，真实本机请求及 IDE/Ref 原值；远端模型可用性留最终验收 |
| G3 Wire / 跨语言 | 通过，Host v5 / App v4 与真实慢请求、三条连接及实际包 |
| G4 回归 / 交付 | 通过本阶段，2783 项独立复跑、实际制品、原 Wave 1 CR 保护及独立资源证据 |
| G5 负责人决定 | **Wave 2 阶段验收通过，无未解决硬门禁阻塞项。** |

将 #04、#06B、#09、#07 Host 阶段及 #10 Host v5 更新为实际已验收状态；#06A 和最终残留/全栈验收仍属于 Wave 3。保持 #03/#05/#06C/#08 原合同，不新增议题、不为小量测量差异反复优化。下一步先把已验收 Wave 2 候选及相关文档/测试形成独立 Git 基线，保留原用户修改，再准备 Wave 3 并行任务书与独立验收。

**本轮只记录负责人 CR/验收和阶段状态；未改实现或测试源码、未暂存/提交候选、未推送/发布、未启动 Wave 3。** 重新构建只更新正常生成产物。
