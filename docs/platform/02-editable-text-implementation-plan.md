# P02 EditableText 实施计划

> 状态：供 Owner 审批，未开始实施。输入：[原提案](./02-editable-text.md) · [技术方案](./02-editable-text-technical-plan.md) · [验收计划](./02-editable-text-acceptance-plan.md)。本文的提交单元、API 和测试都是后续建议，不是已有能力或上线承诺。

## 1. 起点、交付边界与最短路径

**现状**：方案起始提交 P = `35b51393fd2ede9f879b534adca464f64305c899`，只在 main 上新增提案。建议代码基线 N = `ad4060d6afb8b7cec96925082f91261844830581`（`neon/managed-wire-error-feedback`），包含 A 的 Managed Execution、P01 和后续 Driver 修正。S = SuperAgent `e6b97b18f4ea941e21860a9a9dea44ceab280918` 是消费者核对点，不是本仓实施分支。版本、SHA、目录及已知缺口以技术方案第 2 节为准。

**已确认目标**：模型面对一个入口；平台计算精确变更和统一呈现；App 负责对象、权限、持久化及流程。不是把编辑改成一个全局写服务。示例必须同时运行两款 App，不能用两个单 App 演示拼成结论。

**待批准**：先确认技术方案 D1–D3，以及 D4 中平台测试 Host 的范围。获批后才从固定 N 建独立实施分支和干净 worktree；记录远端当时头、merge-base、P 与 N 的差异。若上游推进，先核对变化，不自动换基线。本方案分支只放三份计划，不向它推功能、不合并 main、不发布 npm。真实 SuperAgent 改造、产品迁移和付费/真实模型调用另批。

**最短可评审路径**：先固定完整原文和授权，再做唯一入口；先有真实归属证据，再对 Managed 开放。实现期间默认不开放 P02，不允许以普通工具名暂时代替完整功能。核心集成路径如下，编号指独立提交，不代表需要新模块或长期维护一组开关。

```text
I00 → I01 → I02 → I03 → I04
            └────────→ I05 → I06
I03 + I04 + I06 → I07 → I08 → I09
I07 → I10 → I11
I09 + I11 → I12 → I13
```

I05 从 I02 开始；I06 还需 I01 的匹配规则。I08/I09 与 I10/I11 可在测试 Host 和 App 示例的不同文件并行。接口冻结前不并行改同一处 selection 或映射，提交顺序服从依赖。先验证可独立判定的契约，再串起两款 App，不建未使用的框架。

## 2. 可独立接手的切片

每项产物含同提交测试。下列路径相对 N；“验证”给出最小合并条件，A 编号对应验收计划。前置不成立即停在上一个可复核提交。I00 是基线取证，不为进度制造空提交。

### I00 · 固定版本与对照组（无依赖）

- 在干净副本核实 N、各包清单、发布包 integrity、S 的锁文件和现有测试入口；记录 Node、pnpm、平台及跳过项。保存未引入 P02 时的直接写、提交提案、普通 Native/PTC、静态供给和预算投影对照，使用合成数据。
- 验证 A01：基线故障与本次回归分开。无法还原现有 Managed 行为时先解决基线，不从 main 猜契约。交接物为 SHA、命令、结果及对照输入。

### I01 · 纯文本规则（I00）

- 在 Core 中放一个无外部依赖的内部纯函数及向量。只算唯一匹配范围、边界和候选容量；按统一规则校验 Unicode、CRLF、空值、重叠和同值。把字面拼接固定为 SDK 封装可复用的逻辑。不要导入 demo 或更改 IDE 现有编辑算法。
- 验证 A04：向量独立跑通，无 IO、无 Tool、无 App。断言错误分类、原始字节与预期候选；特别覆盖 `aa` / `aaa`、`$&`、代理项和 8192/8193 B。交接稳定输入、输出、失败表。

### I02 · 可信快照表示（I01）

- `core/src/snapshot/{types,validate-snapshot,app-wire-profile}.ts`、`projection/coordinator.ts`、`tool/view-owned-tools.ts`：只给非静态 View 增加可选 textBlocks，给内部 Tool 加经封闭声明校验的语义标志。验证同 View 唯一 key、区间、显式启用、handler、比较双方和总量；原 Context 与字符串 body 复用已有存储。让禁工具观察不产生可写能力。
- 验证 A02/A03：用内部 fixture 做发布、保持、采样和失败不部分安装；声明伪造、工具与字段不一致、静态输入、非法范围均拒绝。旧快照序列化不多一个默认字段。此时不导出作者 API，不向模型暴露内部工具。

### I03 · 接收端先行的协议协商（I02）

- `core/src/snapshot/versioned-static.ts` 的 capability 类型及验证、`runtime/src/transport/external-app-protocol.ts`、`transport/snapshot/receiver.ts`、必要的 execution transport 与 Worker 消息验证：为 App v9 增加 `editable-text` 可选协商。声明、普通 Frame、接收后重建的 ToolDescriptor 同步保留标志。只在协商成功的通道收发，接收端按与生产端相同的不变量复验。P01 的 static 协商独立。
- 验证 A03：新旧双向 hello、required 失败、未协商偷发、缺 handler、raw command 与 Node Worker 相同 fixture；原 v9 不带扩展的成功/失败行为不变。未经过 I07 的消费端不开启写入；不能因为能解包就自动开放。

### I04 · SDK 作者 API 与普通执行封装（I03）

- `sdk/src/app-factory/{createApp,frames,connect-app}.ts`、`tools/view-type-tool.ts`、`src/index.ts`：导出 `editableText` 及必要类型。编译平铺 body，保留原始字符串、现有同步 ref() 和 JSON Context；允许 contextual ViewType 只声明 onEdit。把 onEdit 封成单一内部工具，用固定参数在 handler 前得到 previousText、oldText、replacement、nextText。内部名冲突在注册失败，不覆写老工具。
- 验证 A02/A03/A04：仅从 SDK 根入口编译示例和反例；同 View 两字段、不同对象复用 ViewType、动态只读、只有反馈/比较、空正文、同步生命周期与原工具共存均通过。用内部执行 fixture 验证传值，不开放普通内部工具名供调用。

### I05 · 采用的目标与普通工具隔离（I02）

- `core/src/invocation/{app-interaction-types,snapshot-selection,request-sources}.ts`：将字段选择随同该 View 的选择一起验证，目标索引随原 Turn 存活。内部工具必须选到具体合法字段；不允许工具单独授权、重复映射、从 Ref 推导或跨 Snapshot/Opening 移植。
- 先拒绝直接调用内部工具，防止半成品外露。验证 A06：未 Adopt、弃用候选、关页重开、跨 Turn、伪造选择、普通工具同名、禁工具均不能产生写调用；原 Ref/close 行为不受影响。交接选取与释放测试。

### I06 · 从采用的原文准备真实 Invocation（I05、I01）

- 通过 `@aotui/core/host` 提供窄准备入口：按目标读取持有的原始 body 和边界，匹配一次，产出冻结 `kind:"tool"` 请求和仅限该 Turn 的对象身份校验。`request-sources.ts` 在复制前校验内部请求来源；`app-interaction.ts` 仍执行原有 contract、Context、admission、receipt 流程。不新增通用路由层。
- 验证 A04/A06/A11：非法匹配零 handler、伪造/复制/换参/换 Turn 失败；合法调用沿普通路径只执行一次，旧观察不被换成最新文本，opening 失效由原契约拦截。交接真实接收者和旧调用行为断言。

### I07 · Native 唯一入口与标准呈现（I03、I04、I06）

- `runtime/src/adapters/{desktop-presentation,view-message,standard-invocation}.ts` 及对应入口定义：在普通工具命名与 PTC 生成前分离内部绑定。按完整 body 和已选字段生成本次候选的 target，集中渲染 Text、单段 Diff、Feedback；独立校验候选来源、最终工具可用性和采用项；从采用表转一次真实 turn.invoke。复用已有 XML 包裹、错误容器及系统参数捕获，不直接调用 handler。
- 验证 A05/A06/A07：完整最终投影可逆；两 App 一份 Native Schema；隐藏工具不出现在 Native/PTC、view tools 或裸调用；纯 PTC 只读。入口排除、工具名冲突、布局失效、编辑与折叠同响应均安全。此提交可用非 Managed 的受控公开入口验证，Managed 仍关闭。

### I08 · Adapter 最终候选与来源证明（I07）

- `agent-driver-adapter/src/semantic-aotui-driven-source.ts` 复用 capture、inspectContribution、授权复查和 fitModelWindows；在原证明上按 `(name,target)` 解析实际来源，保留非 Edit 的旧 toolBindings。加入 toolsSettlingOnAbort。最终预算每次重排同步更换标记、授权和 Schema；检查空正文、纯反馈不会因 trim 或标记错误计入业务覆盖。
- 验证 A06/A07/A09/A13：同一 capture 多条贡献不造成歧义，多来源冲突不可覆盖；丢弃候选地址失效；禁用、折叠、hint、omitted、仅管理、P01 重建均无越权。先只让具备新契约的测试 Host 进入下一步。

### I09 · Managed 接受、派发和执行事实（I08）

- 在平台集成测试中接入最小测试 Host，真实调用 Driver、Adapter、Desktop、Worker 和 journal hooks。按原调用参数逐个绑定，提交 accepted operation 与有界 reference，arm 前比对安装、grant、原 instance/opening/字段和参数关联；拒绝 Edit 空绑定后补、伪造、超限或失配。复用现有 `entry:"worker"`、recordExecutionFact、交付和冲突处理；不走 local apply。核查 `runtime/src/engine/{managed-execution,app/worker-host}.ts` 证据，优先只改缺口。
- 验证 A08/A09/A12：两次同名调用不同 operation、真实接收者、授权和 worker ID；撤权/串换零发送，丢失终态不重放。若 Driver 既有契约完整，只补回归不改 Driver；不得为通过测试绕过 wire、arm 或 fact。只在测试 Host 明确支持时开启。

### I10 · 示例 A：直接改写（I07）

- 在现有集成 fixture 体系加入一个仅用公开 SDK 的小 App，两个字段、稳定对象与版本，按事务条件修改、留回执、发布新 Frame，注入刷新失败。只用临时隔离存储，不抽象平台文本服务。
- 验证 A08/A10/A11/A12 的 A 侧：只改指定字段，版本增加恰一次，旧版并发、重复请求、撤权和业务校验正确；已写但刷新失败可查原结果。交接初始/预期终态与故障开关。

### I11 · 示例 B：持久提案与回访（I10）

- 另一独立安装与存储，用与 A 同名的 View、key 和同文。B 保存原版、候选、申请和回执，支持草稿或提交，示例业务方作出通过/退回决定，重新发布明确基准的 Diff 及定制 Feedback，必要时请求 Attention。用关闭重开验证持久性，不把审批长挂成 Invocation。
- 验证 A08/A10/A11：B 成功受理不改变正式文本，重复不建第二单；原版变化不静默覆盖，审核权限失效可拒绝；未授权不展示审批内容。两示例不依赖实际 Office/Memory 数据。

### I12 · 联合故障验证（I09、I11）

- 在 `tests/agent-driver-adapter` 等已有集成套件，用同一输入分别跑 A/B 正反顺序和故障矩阵，每轮都让两款 App 同时出现在一个最终请求中。保留脱敏请求、采用项、每个 intent 到事实与业务回执的关联、隔离存储前后差异和重启证据。测试过程禁用真实模型及外部业务副作用。
- 验证 A08–A13 全部强制项。必须从真实入口证明，无写入不等于没发请求；分开数准入、arm、send、handler、commit 和模型交付。不能靠假 route、仅快照或单元测试替代。发现实现缺口回到对应切片单独修复、重跑受影响及跨 App 用例。

### I13 · 公开包和成本决策（I12）

- 仅在隔离环境打本地包，用仓外消费者验证公开导出、新旧组合和演示；保留同输入基准对照、限制与迁移说明。验证 A01/A03/A07/A13/A14，并做全量检查。输出可独立复现的评审材料，分别标注“平台已证”“消费者未接”“真实模型未测”。
- 真实 S 接线是单独审批项：需要检查 `super-agent-host/src/agent/{scheduler,managed-driver,runtime-journal}.mjs` 及 storage 的接受记录、匹配、恢复和 Watchdog；按原 grant 绑定并用真实 Host 重新做 A08/A09/A12。不能用平台测试 Host 成绩替代，也不能在该切片擅自改 S、换 pins 或发布。

## 3. 验证与交接规则

下列是**未来验证入口**，本次文档评审不运行产品测试。在获批的隔离副本中按仓库实际锁文件准备环境。先构建上游再验证下游；每个切片先跑相关套件，联合关口跑全量。Driver 没有 `test:run`，不要照抄其他包的脚本。

```sh
pnpm check
pnpm test:contracts
pnpm -C core build && pnpm -C core test:run
pnpm -C sdk build && pnpm -C sdk typecheck:static && pnpm -C sdk test:run
pnpm -C runtime build && pnpm -C runtime test:run
pnpm -C agent-driver build && pnpm -C agent-driver exec vitest run
pnpm -C agent-driver-adapter build && pnpm -C agent-driver-adapter test:run
pnpm test:adapter-integration
```

- 快速定位：Core 的 `turn.test.ts`、`view-owned-tools.lifecycle.test.ts`、`app-wire-profile.test.ts`；SDK 的 `author-connection.test.ts`；Runtime 的 `desktop-presentation.test.ts`、`standard-invocation.test.ts`、`managed-execution.e2e.test.ts`；Adapter 的 `b2-turn-invocation.e2e.test.ts`、`versioned-presentation.e2e.test.ts`；Driver 的 `managed-work-loop.test.ts` 和 `managed-wire.test.ts`。选择邻近测试文件补向量，不为每个切片另造 runner。
- 根 `package.json:5-19` 有本地 link overrides，workspace 绿不等于包可用。仓外消费只从公开入口导入，检查实际解析的依赖树、类型声明、导出路径和 peer；保留既有包作对照，不复用本地 link 冒充发布物。
- 每个切片同提交带最小测试、必要的契约变更和可复现命令；提交后立即非强推并读回目标分支 SHA，失败先核对远端，不覆盖别人改动。交接记录：`切片 / 父 SHA → 远端 SHA / 变动路径 / 命令和结果 / 未测项与原因 / 下一依赖`。长测试结果后补记录，未通过不进入下一依赖。
- 回退：优先让下一次呈现撤掉 P02 并停止新派发；已准入的依原证据收敛，未知先对账，不因回滚清空申请、业务回执或日志。回退成组兼容包和 App 协商，旧能力独立运行；不把隐藏绑定当作临时公开入口。

## 4. 完成界线

只有同一统一入口、两个真实 App 路径、持久化与故障恢复、公开包兼容及可复核预算证据一起成立，才建议 Owner 验收平台候选。若要宣称认知效率或真实产品收益，还需独立的模型评测和产品接线证据。没有这两项可以交付受限的技术结论，不能把它们记作通过。
