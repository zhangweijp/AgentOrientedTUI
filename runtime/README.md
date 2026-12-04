# @aotui/runtime

Runtime 托管 AOTUI App。Host 注册可信来源、打开独立 App 实例，从实际采样选择本轮允许的页面、工具和 Ref。Core 校验选择与调用，Runtime 关联真实执行、收据和资源释放。

## Install an App and make a call

在 Host 项目中安装同批 `@aotui/runtime` 与 `@aotui/core`。以下 Node ESM 示例使用 SDK README 的 Notes App。传入已构建 App 包的目录，`readAppManifest` 从 `aoapp.json` 解析入口和元数据。

```js
import { createRuntime, readAppManifest } from '@aotui/runtime';

const installationId = 'notes';
const { metadata, modulePath } = await readAppManifest(process.argv[2]);
const runtime = createRuntime();
let answer, close;
try {
    const desktop = await runtime.createDesktop();
    desktop.registerApp({ installationId, name: metadata.app_name, modulePath });
    const app = await desktop.openApp(installationId);
    const turn = desktop.beginTurn();
    try {
        const observed = await turn.observe([app]);
        if (observed.status === 'rejected') throw new Error(observed.issue.message);
        const first = observed.apps[0];
        if (first.status === 'rejected') throw new Error(first.issue.message);
        const snapshot = first.observation;
        const view = snapshot.views.find(candidate => candidate.id === 'note');
        const tool = snapshot.tools.find(candidate => candidate.name === 'edit');
        if (!view || !tool) throw new Error('The Notes page and its edit tool must be available.');
        const adopted = turn.adopt({ apps: [{
            appId: app.appId, instanceId: app.instanceId, views: [{ viewId: view.id, toolIds: [tool.id] }], refs: [], closeViewIds: [],
        }] });
        if (adopted.status === 'rejected') throw new Error(adopted.issue.message);
        if (adopted.cleanupIssues.length) throw new Error(adopted.cleanupIssues[0].message);
        const outcome = await turn.invoke({
            kind: 'tool', appId: app.appId, toolId: tool.id, viewId: view.id, invocationId: 'edit-1',
            args: { text: 'Reviewed' },
        });
        if (outcome.status !== 'completed' || !outcome.result.success) throw new Error(JSON.stringify(outcome));
        const updated = await app.preview();
        if (updated.status === 'rejected') throw new Error(updated.issue.message);
        answer = { before: view.body, after: updated.views.find(candidate => candidate.id === view.id)?.body, receipt: outcome };
    } finally { turn.release(); }
} finally {
    close = await runtime.beginClose().completion;
}
if (!close.ok) throw new Error(JSON.stringify(close));
console.log(JSON.stringify({ ...answer, resourcesReleased: close.resourcesReleased }));
```

`registerApp` 同步捕获来源、元数据、JSON 配置及 `toolsEnabled`。`openApp(installationId)` 分配原实例并启动。基于清单启动时先调用 `readAppManifest`。可信 Host 可提供绝对模块路径、合法的 `file:` URL、固定命令参数数组，或已配置的执行后端名称。目录报告 `registered`、`starting`、`running`、`closing`，并为每份登记提供不透明的 `registrationId`。目录采样后可用 `openApp(installationId, { registrationId })` 限定打开原登记。在 `openApp` 返回前可用目录中的原 App 和实例 ID 关闭实际启动中的实例。

## 观察与调用

`preview` 供纯查看。正式请求用 `desktop.beginTurn()` 同步取得一个 Preparing Turn，再用 `turn.observe(apps)` 一次结算各原实例的观察结果。成功项提供同源页面、Tool 和 Ref 元数据。`policy.project` 和低级 `turn.adopt(selection)` 都按 `views: [{ viewId, toolIds }]` 逐页收窄工具。`refs` 随正文选择，`closeViewIds` 在采用时可独立选择。选择失败保留旧 Active 和待采用的观察。`observe([])` 和显式空选择也可以完成流程。

适配器可以在观察结算后、采用或释放前，通过原 `turn.readObservations()` 读回只读观察。原 `desktop.getTurnScope(turn)` 按对象身份为它创建的 Turn 提供不透明 scope。用同版本的标准适配器处理原对象时，两份 Runtime 可以共享或各自安装 Core。

运行中目录的投影诊断以实际接纳的 Frame 和已确认的生产故障为准。恢复通知提示 Host 重取，接纳更高序号的健康 Frame 后才解除真实生产故障。单次传输和等待错误结算对应请求，持有容量恢复后可重取同一健康提交。

### 低级机制入口 vs 可选标准呈现

Runtime 把**低级机制入口**与**可选标准呈现层**严格分离：

- **低级机制入口**（`desktop.beginTurn()` → `turn.observe(apps)` → `turn.adopt(selection)` → `turn.invoke(request)` / `turn.inspectRef(address, mode)` / `turn.readPublicRefs(addresses)` / `desktop.readReceipt(locator)` / `turn.release()`）：不依赖 XML、Markdown、Native `$ref.` 或标准窗口控制，适用于程序化或自定义呈现的 TS / Python / 其他语言 Host。`turn.inspectRef` 在活动轮对形状合法但地址无效的输入返回 `REF_INSPECTION_INVALID`，不可见 Ref 返回 `REF_NOT_VISIBLE`，过期轮统一先返回 `TURN_NOT_ACTIVE`。业务调用提供原接收页 `viewId`。`args` 内的字段由原业务 Schema 约束。
- **可选标准呈现层**（`@aotui/runtime/adapters` 的 `projectDesktop` / `adoptPresentation` 与 stdio 的 `presentTurn` / `invokeNative`）：建立在低级 Turn 之上，为模型提供逐页 XML+Markdown 块、Desktop 文本、Native `$ref.` 编码、标准窗口工具与 `system-inspect_ref`（后者保留模型层 `INVALID_SYSTEM_INPUT` 校验）。Runtime 只产出逐页与目录呈现，不绑定 Driver 的全局 Messages 分区布局；标准 `@aotui/agent-driver-adapter` 将它们组合为单条 `<aotui_projection>`，自定义或跨语言 Host 仍可自由决定消息组织方式。

标准模型 Host 从 `@aotui/runtime/adapters` 导入 `projectDesktop` 和 `adoptPresentation`。对同一观察可反复呈现和预算试算。先用原 `RunningApp` 调用 `turn.observe([app])`。呈现时在 `projectDesktop.apps` 逐项指定 `{appId: app.appId, instanceId: app.instanceId, layout?, viewGrants?}`，其中布局使用 `ReadonlyMap`。请求顶层用 `entrances`（`('native' | 'ptc')[]`，缺省 `['native']`）声明本轮启用的业务调用通道，每个 App 布局用统一的 `viewGrants` 选取逐页工具权限（缺省取入选正文的全部原工具）。呈现和采用中的未知选择字段以 `TURN_SELECTION_INVALID` 拒绝。同一原 Turn 内同一页的同一业务工具只认一份授权，Native 与 PTC 同允同拒。双入口轮次下，若某业务工具在 Native（命名、Schema、`checkTool`/`excludedTools`）或 PTC/Console 任一侧无法交付，则从两侧声明、页面 `<view tools="a,b">` 及采用路由同步撤下并保留原诊断；若整个 `run_code` 通道不可用，则退回仅启用 `['native']` 并报告通道诊断。所有 ViewType Tool 的名称、说明与参数格式保持稳定，不再在工具说明中枚举动态 `view_id`；页面和目录中的 `view_name` 来自原观察。模型通过页面 XML 的 `app_id`、`view_type`、`view_id` 与 `tools` 选择目标。完成 Host 总预算检查后调用 `adoptPresentation(desktop, turn, chosen, { allowApp })`，成功同步绑定该候选的实际路由并替换旧 Active。低级采用单独使用时，程序仍可调用 `turn.invoke`。

在 `finally` 调用 `turn.release()`。释放立即归还 Preparing 槽位，Runtime 负责晚到结果与实际资源归还。已经进入的业务继续按真实执行合同结算。

标准绑定通过 `invokeNative(name, args, callId, options?)` 执行原请求的 Native 调用和系统操作。Native 和 PTC 业务工具将参数放入 `args`。multiple 工具在信封上用 `view_id` 选页。Native 业务参数中的 `$ref.app_id.view_id.ref_id` 表达引用；裸地址是普通字面量，不自动推断为 Ref（普通无约束字符串参数附带最小引用与字面 `$$ref.` 转义说明，有界字符串保留 `maxLength + 1` 转义余量）。低级 `turn.invoke` 接收业务 `args` 和原接收页 `viewId`，有意引用用 `refSlots: [{ param, index? }]` 标记裸地址 `app_id.view_id.ref_id`。`inspectRef` 和 `readPublicRefs` 同样用裸地址。可信外部 PTC 集成从 `ptcTools` 取原业务 Schema，按 `adoption` 中同一份逐页 `toolIds` 限制接收者并提交显式槽位。内置 Console 使用绑定的 `invokePtc`。双入口共享同一份逐页接收集合，单入口轮次拒绝未启用通道的调用。

标准窗口操作返回原 App 或 View opening 的局部 `windowTransition`。Host 保存布局与备注。展开时先用新的 Preparing Turn 获取原实例的新授权页面并试算完整请求。在安装前，用最新布局状态重走原 Active 的窗口路由并复核自己的布局修订。成功安装才反馈成功。独立关页返回真实调用结果，`removal: "unconfirmed"` 表示等待下一次观察确认页面消失。`close_app` 返回真实关闭结算或等待状态。

标准路由在采用时绑定登记身份，并在 `allowApp` 回调前后核对原登记。登记注销或被同一 `installationId` 的新登记取代时，旧路由返回 `APP_STATE_CHANGED`。Host 可用新的 Turn 采用新登记。应用只关闭而保留登记时，标准 `system-inspect_ref` 仍可检查原轮获准的公开快照。

Runtime 私有持有原观察的 Context，执行端检查它仍是同一次打开。业务角色、目标与最新外部状态由 App 复核。来源页或 App 关闭后，原有效 Turn 仍按冻结的 scope 和消费者授权解释 Ref。检查获准 Ref 的 Schema 返回原根声明及所选路径。同轮直接读值限获准的 public Ref。

低级 Host 为每个 App 实例显式分配 `invocationId`，同一原调用重提时使用原 ID。标准绑定提供 `deriveInvocationId(callId, consoleSlot?)`，可在派发前得到收据定位所需的 ID。普通工具编号的槽位为 `null`，Console 子调用使用稳定的正整数序号。stdio 在本地对 UTF-8 canonical JSON `[desktop.id, turnId, callId, consoleSlot]` 做 SHA-256，再编码为无 padding 的 base64url。保留原 App 实例身份以查询收据。

`createDesktop({ policyForApp })` 与 `openApp(installationId, { policy })` 可提供可信 Host 投影、派发和收据读取策略。`policy.authorize` 在解析后收到 `rawArgs`、`effectiveArgs` 和 `refSources`。远端 stdio Host 在提交前逐次作审批与调度决策。`toolsEnabled: false` 同时收紧模型可见资格和执行端。Core 保留真实受理与按原轮防重事实，单 App 同时只执行一个业务操作。

`Receipt` 有三种已受理终态。`completed` 携带业务结果，`rejected` 确认未进入处理函数，`unknown` 表示终态结果无法确认。未受理的 `rejected` 带 `admitted: false`，已受理但等待先结束时返回 `pending`，业务仍可在途。可按原 App 实例及调用 ID 查询收据，或用相同 ID 等待原请求。读取许可未确认或收据正文已淘汰时返回 `unavailable`，仅已获读取许可时才可暴露已受理记录及定位符。一次成功编辑可伴随下一次观察失败，实际执行结果和投影故障分别判断。

**批次调用由 Host 调度，不由 Runtime 排队。** 同一模型回复可含多个 Tool Call；同一 App 实例（在原 Desktop/Turn 内按绑定的 appId、instanceId 识别）的普通调用应按原顺序串行派发，跨 App 的独立操作可按需并行。不要直接将同 App 调用交给 `Promise.all` 等并发执行器，否则未受理调用会返回 `INVOCATION_BUSY`。等待超时、`pending` 或结果不明不证明前一实际执行已结束；不要假设槽位已释放或自动重试。Host 保留本批原 Turn，逐调用收集真实结果、对齐模型 Tool Call ID 后统一反馈；普通 Frame 更新不授予新资格，涉及 App 开关、Turn 替换或业务依赖的操作不要无条件重排。最简单的集成是按模型返回顺序逐个 await。

## 关闭与资源

App、Desktop 和 Runtime 均提供 `beginClose()`。同次关闭共享一个 Handle，`wait({ timeoutMs })` 只限制这次等待。Runtime 停止接纳新工作，给已进入的业务及 App 清理有限 grace。到期仍未结束时主动请求后端终止。真实退出、通道排空及资源释放由实际所有者确认。App 清理失败也可在资源实际释放后重开。迟到退出会解除原占用，原关闭报告保留结算时的事实。对已结算且仍占有资源的实例重试 `beginClose()` 仅推进释放。

默认 Node Worker 运行受信 App 代码并提供执行线程和生命周期边界。需要 OS 权限隔离的 Host 可配置实际承担隔离的后端。`worker.maxWorkers` 约束 Runtime 实际占用的执行后端槽位，`worker.timeoutMs` 用于协议请求和实际关闭 grace。操作等待由每次 `WaitOptions` 指定。

## Command 与自定义后端

用 `registerApp({ installationId, name, command, config })` 启动本地 JSON Lines App。`command` 是固定可执行文件及参数。App 协议 v7 在 `open` 交付声明与首帧，后续按需读取当前 Frame。Node Worker 加载 App 的 `connect(send)` 并与它交换同一纯数据协议。Runtime 负责正式观察的历史持有。Command 单行实传字节由 `worker.commandMaxLineBytes` 约束，默认 16 MiB。Node Worker 检查实际 structured clone 的数据结构和分配估算。Python Files 可以用标准库直接运行。 [aotui-app v7 协议](examples/app-protocol-v7.md) · [Python App](examples/python-files.py)

自定义后端通过 `createRuntime({ executionBackends })` 注册。每次 `start(launch, emit)` 同步交回该实例唯一的执行 Handle。完成回复关联原请求和原实例，接收端按同一数据合同校验 Node Worker、Command 和自定义后端的 Frame。调用携带同一次原 opening、固定操作和原 Context，由后端核对当前 opening。`terminate()` 请求终止，`channelEnded` 确认完整回执已经交付或通道故障，`exited` 报告实际退出并排空通道。宿主据实际退出归还执行资源。

## Python Host 与 stdio v8

安装包提供 `aotui-stdio`，默认启用官方呈现。嵌入 Node 时，用 `@aotui/runtime/stdio` 的 `runStdio({ runtime, input, output, signal? })` 装配纯语义连接，或从 `@aotui/runtime/adapters` 调用 `runStandardStdio` 启用官方呈现。每条连接接管一个专用 Runtime 并创建一个 Desktop。输入结束、输出失败、取消信号和 `shutdown` 共用一次关闭，函数返回实际 `CloseReport`。调用方管理 streams。

以严格 UTF-8 JSON Lines 写入 `{id, method, params}`。每行最多 1 MiB，禁止行首 BOM、解码后重名键和孤立代理项。数字为有限 binary64，绝对值至多 9007199254740991，`-0` 归零。请求 ID 接受字符串或原文精确表示安全整数的数字，例如 `1.0`、`1e2`。重复在途 ID 返回 `id: null` 与 `REQUEST_ID_IN_USE`，原请求仍可结算。先以 `{protocol: "aotui-stdio", majorVersion: 8}` 初始化。通过 `capabilities.required` 和 `capabilities.optional` 协商 `command-apps`、`output-events` 和 `standard-presentation`。纯语义连接的标准能力请求和呈现调用返回 `PROTOCOL_UNSUPPORTED`。 [Wire 向量](examples/stdio-v8-vectors.json)

**stdio 调用也受单 App 单在途约束。** 不要将同 App 的 `invoke` 请求直接用 `asyncio.gather` 等并发派发；按原实例串行，等待真实执行结束，或在前一调用仍在途时明确停止派发后续同 App 调用。不同 App 的独立调用可以并行；按原调用 ID 收集并反馈批次结果。见上文[观察与调用](#观察与调用)。

| 方法 | 参数及结果 |
| --- | --- |
| `desktop`、`listApps` | 返回 Desktop ID 或实际登记与运行状态。 |
| `registerApp` | 传明确的 `installationId`、`name`、`modulePath` 或已协商的 `command`，以及可选的作者配置及元数据。模块入口由可信 Host 解析。成功返回 `null`。 |
| `unregisterApp` | 按 `installationId` 移除已归还执行资源的登记，成功返回 `null`。 |
| `openApp`、`getRunningApp` | 按 `installationId` 打开，可用 `registrationId` 限定为原登记。用 `appId`、`instanceId` 查找原运行实例。成功返回实例的 `app`、`appId`、`instanceId`。 |
| `preview` | 传 `app` 实例句柄，返回当次预览页面。 |
| `beginTurn` | 返回 `{turnId}`。已有 Preparing 时拒绝新建。 |
| `observe` | 传 `turnId` 和 `apps` 实例句柄数组。整组结算后返回 `status: "observed"` 和 `apps`，每项为 `{status: "observed", observation}` 或带实例身份和 `issue` 的拒绝。 |
| `presentTurn` | 传 `turnId`、`apps: [{appId, instanceId, views, viewGrants?}]`、首次采样所得的 `catalog: [{installationId, registrationId, collapsed?, note?}]`、`capabilities`，以及可选 `entrances`（缺省 `["native"]`）、`compact` 和 `excludedTools`。无效字段或已替换登记报 `TURN_SELECTION_INVALID` 并返回字段路径。布局以 `viewInstanceId` 标识，`kind` 为 `body`、`hint`、`collapsed` 或 `omitted`。返回 `views`、`tools`、`ptcTools`、`refs`、Desktop 文本及原 Turn 的 `adoption`。 |
| `adoptTurn` | 传 `turnId`，标准入口用获选的 `presentation: adoption`，低级程序入口用 `selection: {apps: [{appId,instanceId,views,refs,closeViewIds}]}`。成功返回原 `turnId` 及 `cleanupIssues`。 |
| `invokeNative` | 传 `turnId`、`name`、模型 `args`、`callId`，以及可选 `timeoutMs`。窗口调用带 `windowState: {appCollapsed,viewCollapsed?}`。`kind` 区分调用、Ref 读取、App 开关、窗口转换和拒绝。 |
| `invoke` | 传 `turnId`、`kind`、`appId`、`invocationId` 及可选 `timeoutMs`。业务工具加 `toolId`、`args`、可选 `refSlots` 和必填的 `viewId`。以 `kind: "closeView"` 及 `viewId` 请求关闭页面。返回原 Core 调用结果。 |
| `inspectRef`、`readPublicRefs` | 按 `turnId` 读原冻结数据。前者仅做信封/形状检查后委派原 Turn（活动轮坏地址报 `REF_INSPECTION_INVALID`，过期轮先报 `TURN_NOT_ACTIVE`），后者可传 `addresses` 筛选 public 值。 |
| `readReceipt`、`releaseTurn` | 读收据用 `invocationId` 加 `app` 或原 `appId`、`instanceId`，可选 `timeoutMs`。释放仅作用于指定 `turnId`，返回 `cleanupIssues`。 |
| `subscribeOutput` | 协商后传 `apps` 实例句柄列表，接收独立的 `{event: "output", signal}` 通知。 |
| `closeApp`、`shutdown` | 关闭 App 时传原 `appId`、`instanceId`。都可传 `timeoutMs`，返回 `{status, report}`。调用方等待结束后仍可请求真实释放结果。 |

布局变更影响下一次采用。释放可在观察尚未返回时生效，另一个 `beginTurn` 可取得新的 Preparing 身份。关闭来源 App 后，原 Active Turn 仍可读取当时允许的 public 数据。输入结束时释放桥接进程的 Turn 并关闭 Runtime。包内 TypeScript 双文件 App 依赖同批 `@aotui/sdk`，可配合仅用 Python 标准库的 Host 示例运行。 [Python Host](examples/python-host.py)
