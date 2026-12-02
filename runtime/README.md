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
            kind: 'tool', appId: app.appId, toolId: tool.id, invocationId: 'edit-1',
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

`registerApp` 同步捕获来源、元数据、JSON 配置及 `toolsEnabled`。`openApp(installationId)` 分配原实例并启动。基于清单启动时先调用 `readAppManifest`。可信 Host 也可以提供确定的绝对模块路径、固定命令参数数组，或 Runtime 已配置的执行后端名称。目录报告 `registered`、`starting`、`running`、`closing`。在 `openApp` 返回前可用目录提供的原 App 和实例 ID 关闭真实启动中的 owner。

## 观察与调用

`preview` 供纯查看。正式请求用 `desktop.beginTurn()` 同步取得一个 Preparing Turn，再用 `turn.observe(apps)` 一次结算各原实例的观察结果。成功项提供同源页面、Tool 和 Ref 元数据。`policy.project` 和低级 `turn.adopt(selection)` 都按 `views: [{ viewId, toolIds }]` 逐页收窄工具。`refs` 随正文选择，`closeViewIds` 在采用时可独立选择。选择失败保留旧 Active 和待采用的观察。`observe([])` 和显式空选择也可以完成流程。

标准模型 Host 从 `@aotui/runtime/adapters` 导入 `projectDesktop` 和 `adoptPresentation`。对同一观察可反复呈现和预算试算。每个 App 布局可用 `nativeViews`、`ptcViews` 分别选取接收页与工具。`nativeViews` 缺省时取入选正文的全部原工具，`ptcViews` 缺省时为空。Provider 排除只作用于 Native，TS 使用 `checkTool`，纯数据使用 `excludedTools`。正文 `<view tools="a,b">` 列出该页已交付的业务操作，具体入口的接收页见各 Tool 声明。控制同一候选最终交付的 Messages、Tools 和 `run_code` 绑定，完成 Host 总预算检查后调用 `adoptPresentation(desktop, turn, chosen, { allowApp })`。成功同步绑定该候选的实际路由并替换旧 Active。低级采用单独使用时，程序仍可调用 `turn.invoke`。

在 `finally` 调用 `turn.release()`。释放立即归还 Preparing 槽位，Runtime 负责晚到结果与实际资源归还。已经进入的业务继续按真实执行合同结算。

标准绑定通过 `invokeNative(name, args, callId, options?)` 执行原请求的 Native 调用和系统操作。Native multiple 工具用顶层 `view_id` 选页，业务参数中的 `$ref.app_id.view_id.ref_id` 表达引用。低级 `turn.invoke` 直接接收业务 `args`，multiple 用独立的 `viewId`，有意引用用 `refSlots: [{ param, index? }]` 标记裸地址 `app_id.view_id.ref_id`。`inspectRef` 和 `readPublicRefs` 同样用裸地址。可信外部 PTC 集成从 `ptcTools` 取原业务 Schema，按 `adoption` 限制实际交付的接收者并提交显式槽位。内置 Console 使用绑定的 `invokePtc`。两种入口共用 Core 的接收者并集及 Ref 授权，各自的标准路由按获选接收页判定。

标准窗口操作返回原 App 或 View opening 的局部 `windowTransition`。Host 保存布局与备注。展开时先用新的 Preparing Turn 获取原实例的新授权页面并试算完整请求。在安装前，用最新布局状态重走原 Active 的窗口路由并复核自己的布局修订。成功安装才反馈成功。独立关页返回真实调用结果，`removal: "unconfirmed"` 表示等待下一次观察确认页面消失。`close_app` 返回真实关闭结算或等待状态。

Runtime 私有持有原观察的 Context，执行端检查它仍是同一次打开。业务角色、目标与最新外部状态由 App 复核。来源页或 App 关闭后，原有效 Turn 仍按冻结的 scope 和消费者授权解释 Ref。可检查获准 Ref 的 Schema，同轮直接读值限获准的 public Ref。

低级 Host 为每个 App 实例显式分配 `invocationId`，同一原调用重提时使用原 ID。标准绑定提供 `deriveInvocationId(callId, consoleSlot?)`，可在派发前得到收据定位所需的 ID。普通工具编号的槽位为 `null`，Console 子调用使用稳定的正整数序号。stdio 在本地对 UTF-8 canonical JSON `[desktop.id, turnId, callId, consoleSlot]` 做 SHA-256，再编码为无 padding 的 base64url。保留原 App 实例身份以查询收据。

`createDesktop({ policyForApp })` 与 `openApp(installationId, { policy })` 可提供可信 Host 投影、派发和收据读取策略。`policy.authorize` 在解析后收到 `rawArgs`、`effectiveArgs` 和 `refSources`。远端 stdio Host 在提交前逐次作审批与调度决策。`toolsEnabled: false` 同时收紧模型可见资格和执行端。Core 保留真实受理与按原轮防重事实，单 App 同时只执行一个业务操作。

`Receipt` 有三种已受理终态。`completed` 携带业务结果，`rejected` 确认未进入处理函数，`unknown` 表示终态结果无法确认。未受理的 `rejected` 带 `admitted: false`，已受理但等待先结束时返回 `pending`，业务仍可在途。可按原 App 实例及调用 ID 查询收据，或用相同 ID 等待原请求。读取许可未确认或收据正文已淘汰时返回 `unavailable`，仅已获读取许可时才可暴露已受理记录及定位符。一次成功编辑可伴随下一次观察失败，实际执行结果和投影故障分别判断。

**批次调用由 Host 调度，不由 Runtime 排队。** 同一模型回复可含多个 Tool Call；同一 App 实例（在原 Desktop/Turn 内按绑定的 appId、instanceId 识别）的普通调用应按原顺序串行派发，跨 App 的独立操作可按需并行。不要直接将同 App 调用交给 `Promise.all` 等并发执行器，否则未受理调用会返回 `INVOCATION_BUSY`。等待超时、`pending` 或结果不明不证明前一实际执行已结束；不要假设槽位已释放或自动重试。Host 保留本批原 Turn，逐调用收集真实结果、对齐模型 Tool Call ID 后统一反馈；普通 Frame 更新不授予新资格，涉及 App 开关、Turn 替换或业务依赖的操作不要无条件重排。最简单的集成是按模型返回顺序逐个 await。

## 关闭与资源

App、Desktop 和 Runtime 均提供 `beginClose()`。同次关闭共享一个 Handle，`wait({ timeoutMs })` 只限制这次等待。Runtime 停止接纳新工作，给已进入的业务及 App 清理有限 grace。到期仍未结束时主动请求后端终止。真实退出、通道排空及资源释放由实际所有者确认。App 清理失败也可在资源实际释放后重开。迟到退出会解除原占用，原关闭报告保留结算时的事实。对已结算且仍占有资源的实例重试 `beginClose()` 仅推进释放。

默认 Node Worker 运行受信 App 代码并提供执行线程和生命周期边界。需要 OS 权限隔离的 Host 可配置实际承担隔离的后端。`worker.maxWorkers` 约束 Runtime 实际占用的执行后端槽位，`worker.timeoutMs` 用于协议请求和实际关闭 grace。操作等待由每次 `WaitOptions` 指定。

## Command 与自定义后端

用 `registerApp({ installationId, name, command, config })` 启动本地 JSON Lines App。`command` 是固定可执行文件及参数。App 协议 v5 在 `open` 交付声明与首帧，后续按需读取当前 Frame。Node Worker 加载 App 的 `connect(send)` 并与它交换同一纯数据协议。Runtime 负责正式观察的历史持有。Command 单行实传字节由 `worker.commandMaxLineBytes` 约束，默认 16 MiB。Node Worker 检查实际 structured clone 的数据结构和分配估算。Python Files 可以用标准库直接运行。 [aotui-app v5 协议](examples/app-protocol-v5.md) · [Python App](examples/python-files.py)

自定义后端通过 `createRuntime({ executionBackends })` 注册。每次 `start(launch, emit)` 同步交回该实例唯一的执行 Handle。完成回复关联原请求和原实例，接收端按同一数据合同校验 Node Worker、Command 和自定义后端的 Frame。调用携带同一次原 opening、固定操作和原 Context，由后端核对当前 opening。`terminate()` 请求终止，`channelEnded` 确认完整回执已经交付或通道故障，`exited` 报告实际退出并排空通道。宿主据实际退出归还执行资源。

## Python Host 与 stdio v6

安装包提供 `aotui-stdio`。每个进程托管一个 Desktop。以 UTF-8 JSON Lines 写入 `{id, method, params}`，按相同 `id` 匹配 `{id, result}` 或 `{id, error}`。请求行最多 1 MiB。先以 `{protocol: "aotui-stdio", majorVersion: 6}` 初始化，可通过 `capabilities.required` 和 `capabilities.optional` 协商 `command-apps` 与 `output-events`。 [Wire 向量](examples/stdio-v6-vectors.json)

**stdio 调用也受单 App 单在途约束。** 不要将同 App 的 `invoke` 请求直接用 `asyncio.gather` 等并发派发；按原实例串行，等待真实执行结束，或在前一调用仍在途时明确停止派发后续同 App 调用。不同 App 的独立调用可以并行；按原调用 ID 收集并反馈批次结果。见上文[观察与调用](#观察与调用)。

| 方法 | 参数及结果 |
| --- | --- |
| `desktop`、`listApps` | 返回 Desktop ID 或实际登记与运行状态。 |
| `registerApp` | 传明确的 `installationId`、`name`、`modulePath` 或已协商的 `command`，以及可选的作者配置及元数据。模块入口由可信 Host 解析。成功返回 `null`。 |
| `openApp`、`getRunningApp` | 按 `installationId` 打开，或用 `appId`、`instanceId` 查找当前实例。成功返回原实例的 `app`、`appId`、`instanceId`。 |
| `preview` | 传 `app` 实例句柄，返回当次预览页面。 |
| `beginTurn` | 返回 `{turnId}`。已有 Preparing 时拒绝新建。 |
| `observe` | 传 `turnId` 和 `apps` 实例句柄数组。整组结算后返回 `status: "observed"` 和 `apps`，每项为 `{status: "observed", observation}` 或带实例身份和 `issue` 的拒绝。 |
| `presentTurn` | 传 `turnId`、`apps: [{appId, instanceId, views, nativeViews?, ptcViews?}]`、已过滤的 `catalog: [{installationId, collapsed?, note?}]` 和 `capabilities`。布局以 `viewInstanceId` 标识，`kind` 为 `body`、`hint`、`collapsed` 或 `omitted`。可传 `compact` 和 `excludedTools`。返回 `views`、`tools`、`ptcTools`、`refs`、Desktop 文本及带原 `turnId` 的 `adoption`。 |
| `adoptTurn` | 传 `turnId`，标准入口用获选的 `presentation: adoption`，程序入口用 `selection: {apps: [{appId,instanceId,views,refs,closeViewIds}]}`。成功返回原 `turnId` 及 `cleanupIssues`。 |
| `invokeNative` | 传 `turnId`、`name`、模型 `args`、`callId`，以及可选 `timeoutMs`。窗口调用带 `windowState: {appCollapsed,viewCollapsed?}`。`kind` 区分调用、Ref 读取、App 开关、窗口转换和拒绝。 |
| `invoke` | 传 `turnId`、`kind`、`appId`、`invocationId` 及可选 `timeoutMs`。业务工具加 `toolId`、`args`、可选 `refSlots` 和所需的 `viewId`。以 `kind: "closeView"` 及 `viewId` 请求关闭页面。返回原 Core 调用结果。 |
| `inspectRef`、`readPublicRefs` | 按 `turnId` 读原冻结数据。前者传 `address` 与 `mode`。后者可传 `addresses` 筛选 public 值。 |
| `readReceipt`、`releaseTurn` | 读收据用 `invocationId` 加 `app` 或原 `appId`、`instanceId`，可选 `timeoutMs`。释放仅作用于指定 `turnId`，返回 `cleanupIssues`。 |
| `subscribeOutput` | 协商后传 `apps` 实例句柄列表，接收独立的 `{event: "output", signal}` 通知。 |
| `closeApp`、`shutdown` | 关闭 App 时传原 `appId`、`instanceId`。都可传 `timeoutMs`，返回 `{status, report}`。调用方等待结束后仍可请求真实释放结果。 |

布局变更影响下一次采用。释放可在观察尚未返回时生效，另一个 `beginTurn` 可取得新的 Preparing 身份。关闭来源 App 后，原 Active Turn 仍可读取当时允许的 public 数据。输入结束时释放桥接进程的 Turn 并关闭 Runtime。包内 TypeScript 双文件 App 依赖同批 `@aotui/sdk`，可配合仅用 Python 标准库的 Host 示例运行。 [Python Host](examples/python-host.py)
