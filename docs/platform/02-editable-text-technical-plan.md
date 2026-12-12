# P02 EditableText 技术方案：一个入口，调用原 App

> 状态：独立评审建议，待 Owner 决定。依据 [P02 原提案](./02-editable-text.md)（35b5139，全文 552 行）；本文不表示功能已实现、产品已迁移或版本已发布。配套：[实施计划](./02-editable-text-implementation-plan.md) · [验收计划](./02-editable-text-acceptance-plan.md)。

## 1. 结论和边界

**已确认的目标**：平台统一交互和呈现，App 决定业务语义。一次 Edit 只提出一次文本变更；“工具执行完毕”“申请已经受理”“正式内容已经生效”是三个不同判断。

**建议**：外部采用原提案路线 B，内部只复用路线 A 的 View Tool。一个 Desktop 的最终模型请求最多出现一个 `system-edit_text`。目标来自本次真正展示并采用的动态 View，不是字符串权限。解析后仍是原 App、原 opening、原 Context 的一次普通 Tool Invocation。两个 App 同名同文，仍应在 **Host 接受响应时** 就能分别确认归属，而非等写完才猜。

**范围**：V1 只做完整、有界的文本，单次精确替换；用两个隔离示例证明直接生效和持久提案。现有业务工具、审批、幂等、文件写入和恢复责任留在 App/Host。无 JSX、通用组件引擎、文本库、工作流、第二条执行链或新增第三方依赖。不要求旧应用自动迁移。

## 2. 事实：先确定可复现基线

### 2.1 分支，不把文档当实现

以评审开始时的远端 heads、独立拉取结果和本地只读 refs 为准。检查了本地实际源码及未提交状态；没有在原工作树切分支、写文件或把未提交内容并入基线。下表相对 M 的数字依次为本分支独有提交 / M 独有提交；所有行与 M 的 merge-base 均为 M。

| 引用 | 完整提交 | 关系 | 核查结果 |
|---|---|---|---|
| M · `main` | `1532a5e7421689fc64537ec999cedc6fa07e9f31` | 0/0 | 本地及远端。已有 View、Tool、Ref、Turn 等基础和 P01 方案，不含下述完整 Managed/P01 实现 |
| `sol/im02-execution` | `1532a5e7421689fc64537ec999cedc6fa07e9f31` | 0/0 | 本地同 M；远端此名未列出，没有独有代码 |
| P · `plan/editable-text` | `35b51393fd2ede9f879b534adca464f64305c899` | 1/0 | 起始头；仅新增 `docs/platform/02-editable-text.md`，+552，不含平台实现 |
| A · `astra/managed-platform` | `77861f4dd2a6b5bac17752b11053af1adf26f233` | 8/0 | 本地命名，远端此名未列出；提交可从 N 追溯。78 文件 +5675/−437 |
| N · `neon/managed-wire-error-feedback` | `ad4060d6afb8b7cec96925082f91261844830581` | 9/0 | 本地及远端。A 的直接子提交；相对 M 为 78 文件 +5993/−440，相对 A 为 10 文件 +338/−23 |

A 的链路：`4677cf2` 恢复包元数据；`bb7289d` 加入 Versioned Static 和 Managed Runtime；`435d127` 绑定实际模型输入来源；`ced7b41` 接入发送/响应/执行日志；`b472b2b`、`1c0941b`、`c5816fa` 分别处理回放参数键序、终态预算错误、模型用量归属；`77861f4` 调整 Driver/Adapter 配套版本。N 再改 Driver 的 wire、错误反馈和相关测试/依赖，不是仅换版本号。

`git merge-base 35b5139 ad4060d` 为 M；`git rev-list --left-right --count 35b5139...ad4060d` 为 `1 9`。可用 `git ls-remote --heads origin`、`git show-ref --heads`、`git diff --shortstat 77861f4 ad4060d` 复核。远端没有分支名不等于没有提交。

**推荐实施起点是 N 的固定 SHA，而非 P 或 main**：后续经授权从 N 创建新的实施分支，把 P 和三份计划当设计输入。P 只提交方案；本次不合并任何分支。如果平台维护者指定更新基线，先证明包含 N 或给出等价契约及回归证据，再重新核查差异。

### 2.2 包版本、已发布产物和实际消费是三件事

以下省略包名前缀 `@aotui/`。检查各提交的包内 `package.json`，并逐包读取 npm 公共 registry 的 `dist-tags` 和 `versions[version].dist.integrity`；tag 会移动，不能作为锁。

| 包 | M / P / sol | A | N = npm `superagent-c0-rc` = 消费端锁定 | npm `latest`（核查时） |
|---|---|---|---|---|
| [core](https://registry.npmjs.org/@aotui%2fcore) | 0.2.0-rc.1 | 0.2.0-rc.2 | 0.2.0-rc.2 | 0.2.0-rc.1 |
| [sdk](https://registry.npmjs.org/@aotui%2fsdk) | 0.11.0-rc.1 | 0.11.0-rc.2 | 0.11.0-rc.2 | 0.2.0 |
| [runtime](https://registry.npmjs.org/@aotui%2fruntime) | 9.0.0-rc.1 | 9.0.0-rc.2 | 9.0.0-rc.2 | 2.0.0 |
| [agent-driver](https://registry.npmjs.org/@aotui%2fagent-driver) | 0.3.2 | 0.4.0-rc.2 | 0.4.0-rc.3 | 0.3.2 |
| [agent-driver-adapter](https://registry.npmjs.org/@aotui%2fagent-driver-adapter) | 0.6.0-rc.1 | 0.6.0-rc.3 | 0.6.0-rc.4 | 0.6.0-rc.1 |

- [SuperAgent 工作分支快照 S](https://github.com/zhangweijp/AOTUI-SuperAgent/tree/e6b97b18f4ea941e21860a9a9dea44ceab280918) 为 `plan/agent-organization-cognition` 的 `e6b97b18f4ea941e21860a9a9dea44ceab280918`。[Host 直接依赖](https://github.com/zhangweijp/AOTUI-SuperAgent/blob/e6b97b18f4ea941e21860a9a9dea44ceab280918/super-agent-host/package.json#L8-L12) 和 [锁文件](https://github.com/zhangweijp/AOTUI-SuperAgent/blob/e6b97b18f4ea941e21860a9a9dea44ceab280918/pnpm-lock.yaml#L239-L258) 五项 exact pins 一致；五个 sha512 integrity 与 registry 一致，Adapter peer 也对应上述 Driver/Runtime。本地另一个检出点 `3f51c22` 的 Host 清单也钉住同组版本。
- M 组可在 `candidate-20261210` 看到，A 的 Driver rc.2、Adapter rc.3 也存在于 registry 的版本记录。N 组记录没有 `gitHead`。能证明版本与锁包完整性匹配，**不能**由同版本号反推 npm 包逐字节构建于 N，也不能由此断定某台机器当前运行的二进制。实施前还要做打包消费对照。

### 2.3 沿真实调用路径核对

下列平台路径和行号均相对 [N 源码树](https://github.com/zhangweijp/AgentOrientedTUI/tree/ad4060d6afb8b7cec96925082f91261844830581)，不是 P 上的同名文件。标 S 的路径相对上节 SuperAgent 快照。测试文件是现有覆盖线索，不是本次运行报告。

| 层 | 已实现、可复核的代码 | 对 P02 的约束 |
|---|---|---|
| SDK | `sdk/src/tools/view-type-tool.ts:28-43,208-232,268-279`；`sdk/src/app-factory/frames.ts:94-127`、`refs.ts:55-98`、`createApp.ts:69-104` | ViewType 注册 handler，Frame 同步捕获 key、字符串正文、JSON Context 和 Ref。Ref 链接转义标签，不能拿来承载原文。enabled 是本帧可见性，不是实时撤权 |
| Core | `core/src/tool/view-owned-tools.ts:349-402,436-454`；`core/src/projection/coordinator.ts:207-220,346-371`；`core/src/snapshot/types.ts:47-82`、`validate-snapshot.ts:195-242,287-347` | type + key 维护 opening，重开生成新的 viewInstanceId；原始 Context 与可见 View 分离。当前 View 只有字符串 body 和工具集合等，并无字段级写入来源 |
| 协议 | `core/src/app/app-factory.interface.ts:4`、`core/src/snapshot/app-wire-profile.ts:5-28`；`sdk/src/app-factory/connect-app.ts:35-47,242-243`；`runtime/src/transport/external-app-protocol.ts:9,130-149`、`snapshot/receiver.ts:27-33,55-110` | App v9 已协商 attention / versioned-static-view。生产、接收和静态声明都有精确字段检查；单改 SDK 或偷塞 JSON 不会自动贯通。Attention 是可选唤起提示 |
| 观察与执行 | `core/src/invocation/snapshot-selection.ts:90-127`、`request-sources.ts:66-87,334-345`、`app-interaction.ts:374-443,470-476` | 只按被选 Tool × View 找接收者，取冻结 Context、校验参数和预算、保留原执行绑定后才准入。Turn 失效、工具未选、opening 被换是不同失败点 |
| 呈现与路由 | `runtime/src/adapters/desktop-presentation.ts:280-305,345-365,404-434`、`view-message.ts:3-16,23-45`、`native-invocation.ts:19-80`、`standard-invocation.ts:125-165,255-274,338-347,451-460` | 完整 body 才有业务工具。Native/PTC 共用业务集合，普通工具名只映射一个 App。XML 包裹会转义或诊断性改写字符。close_view 已有系统入口转真实 Invocation 的先例 |
| Managed | `agent-driver/src/core/managed-contracts.ts:99-126`、`managed-wire.ts:40-88,345-368`、`agent-driver.ts:493-521,1254,1313-1314`；`runtime/src/engine/app/worker-host.ts:420-449`、`runtime/src/engine/managed-execution.ts:11-35,189-227,231-242` | 实际响应带 args；接受后的 intent 不带 args，按序执行。Worker arm 后才 send，匹配材料是真工具、receiver、原 Context、有效入参；尝试、终态、冲突和结果交付各有证据 |
| P01 / 窗口 | `core/src/snapshot/versioned-static.ts:4-10,19-55`；`agent-driver-adapter/src/versioned-presentation.ts:80-105,188-218`、`window-budget.ts:43-61,90-122`、`semantic-aotui-driven-source.ts:481-483,574-590,633-656` | 有集合版本、条目校验、来源、动态排序、最终接受后确认、预算重排；并非只有 P01 文档。但长期静态供给只读，不是当前动态授权。重新渲染要重算目标和开销 |
| 真正的跨 App 断点 | `agent-driver-adapter/src/semantic-aotui-driven-source.ts:204-225,602-646,657-704,821-856`；S `super-agent-host/src/agent/scheduler.mjs:757-767`、`managed-driver.mjs:288-317` | Adapter 用公开名构造 toolBindings，Host 又用 `get(call.publicToolName)` 找安装授权。向这张 Map 连写两个 Edit 会覆盖，完全不写又可能漏掉接受时归属。Driver 按名找到同一个 Adapter 没问题；**Adapter 内的 App 归属**必须再按本次 target 区分 |
| Host | S `super-agent-host/src/agent/runtime-journal.mjs:17-28,46-78,111-125`、`storage/journal.mjs:519-553`、`storage/watchdog.mjs:19-34,96-121`、`storage/recovery.mjs:48-68` | 现有 arm 可核验或后补安装，Watchdog 对完整目标和参数取有界摘要。崩溃后 intended 与 armed 分别按 interrupted_before_arm、unknown 处理；不能把允许后补当作共享入口可不绑定的理由 |

已有测试锚点：`runtime/src/kernel/{managed-execution,versioned-static}.e2e.test.ts`、`agent-driver-adapter/src/versioned-presentation.e2e.test.ts`、`agent-driver/tests/core/{managed-work-loop,managed-wire}.test.ts`。它们不证明 P02 已通。

## 3. 取舍：最小需要增加什么

| 候选 | 判断 |
|---|---|
| 只生成同签名的 App Tool | 可以验证写入语义，不能满足模型侧唯一入口；多个 App 仍各有名、Schema 和指南 |
| 从 body 抓标签，或把 String Ref 当作可写 Ref | 否决。显示文字可被业务内容伪造；Ref 授权的是取值及限定消费，裸 JSON 值不证明来源。也不能区分同 View 的多个字段是否分别获准 |
| 系统工具直接写 Snapshot，或 Adapter 直接回调 App | 否决。绕过真实 handler、安装授权和 worker 事实；Snapshot 也不是业务数据库 |
| **推荐：封装普通 View Tool + 可信字段元数据 + 唯一系统投影** | 保留现有执行、回执、恢复。只补上字符串 body 表达不了的字段边界、当前被采用的目标，以及按目标确认来源的契约 |

有意修改提案例子：不支持把组件插值成字符串后再扫描；不让 `app.view.field` 裸地址跨轮复用；不默认开启写入；不以当前正文推断 Diff 基准。`ViewType` 是 handler 所在处，`frame` 是数据所在处，`Turn` 是本次授权所在处。

### 3.1 SDK：平铺片段，不做组件树（建议 API，并非现状）

```ts
const Detail = defineViewType<{
  docId: string; titleRevision: number; bodyRevision: number
}>()({
  name: "Detail", multiplicity: "multiple", idPrefix: "doc",
  onEdit: ({ context, input }) => acceptChange(context, input)
})

Detail.frame(() => ({
  key: doc.id,
  context: { docId: doc.id, titleRevision: doc.titleRev, bodyRevision: doc.bodyRev },
  body: [
    "标题\n", editableText({ key: "title", text: doc.title, enabled: canRename }),
    "\n正文\n", editableText({ key: "body", text: doc.body, enabled: canEdit,
      comparison: proposal ? {
        before: { label: "生效 V1", text: proposal.base },
        after: { label: "提案 P7", text: proposal.candidate }
      } : undefined,
      feedback: note })
  ]
}))
```

- 修订建议仅给普通 Frame 的 body 加一种平铺输入：`string | readonly (string | EditableText)[]`。上例展示一个 Frame；仍在 `app.publish` 的同步回调内构造，按已有方式登记类型。Ref 仍可在普通片段用 `ref(...).link(...)`，不把 link 当正文。不支持嵌套、异步、拼成 Markdown 的组件或 Frame 级回调。旧字符串 body 不变。
- `editableText({key, text?, enabled?, comparison?, feedback?})`：key 必填，`^[A-Za-z_][A-Za-z0-9_]{0,63}$`，在一次 View 内唯一，大小写敏感，独立于 Ref。Text、Diff、Feedback 至少一项；缺 text 不等于空字符串。仅 `enabled:true` 且有完整 text 和 `onEdit` 才可编辑，其余只读；无正文却显式启用、重复 key、启用却没有 handler 均拒绝整帧。可只展示 Diff 或 Feedback。无权限数据必须在 App 发布前去掉，禁用编辑不等于隐藏正文。
- 普通 ViewType 至多一个 `onEdit`，复用现有 ToolReturn。`input = {key, previousText, oldText, replacement, nextText}`：previousText 为冻结全文，oldText 为原片段，replacement 是 `new_text`，nextText 是计算出的完整候选。不要把片段命名为与新全文混淆的 newText。App 不信任模型提供的对象、版本或权限，执行端重查。
- 同一字段用稳定 key，View 的 key 绑定业务对象。多行对象用非复用的槽键和冻结 Context 中的 `key → 对象/字段/观察版本` 对照；列表重排不得按当前下标解引用。单实例切换对象也显式换 Frame key。一个字段的变更若影响另一字段的合法性，App 共用对象版本，而非机械拆成两个独立版本。

### 3.2 数据与信任边界（建议增量）

| 位置 | 最小数据 | 谁生成、谁验证 |
|---|---|---|
| 封闭 ViewType 声明 | 普通工具描述中可选语义标志 `semantic: "editable-text"`；一个内部工具，如 `aotui_edit` | SDK 把 onEdit 编译为一个普通绑定，Core 和接收端验证唯一、固定入参契约、非静态。名称本身没有语义；同 View 新旧声明冲突在注册时报错，不吞掉老工具 |
| 动态 View 快照 | 沿用 `body:string`；可选 `textBlocks: [{ key, start, end, hasText, enabled, comparison?, feedback? }]` | SDK 原样拼接所有文字，text 在 body 中只存一份；start/end 是内部 UTF-16 半开边界，不是模型参数。缺 text 只占零宽；有序不交叠，零宽同点按数组序。Core 发布和 Runtime 接收同样校验形状、偏移、码点边界、key、容量和绑定；未知字段失败。比较双方是 App 明确供给且可披露的数据 |
| 一次最终呈现及采用 | `target → (appId, instanceId, viewId, viewInstanceId, toolId, key)`，从原 observation 关联 snapshotId/sourceEpoch、原 opening、安装/注册及 source proof | 只把必要的 `{target,key}` 随该 View 的选择提交，其他字段从原 Turn/目录/捕获源取，不从模型或自报 JSON 恢复。选中关系须是原可编辑声明的子集，禁止同 target 多路、同 key 重授和跨 View 移植。Context 和授权凭据不进提示 |
| 一次执行 | 固定有效参数 `{key,previousText,from,to,replacement}` + 已有原 Context / receiver | 平台只从采用的原文和唯一匹配算出范围，SDK 封装在调用 App 前以字面切片构造 oldText、nextText。范围是内部实现；不接受模型给定的 offset、业务 ID、Ref slot 或计算结果。不是新增 Invocation kind |

`enabled` 按字段控制，而非把同一个 View 的全部文本一起开放。存在至少一个启用字段时才挂内部 Tool；如果 Host 禁工具、View 或工具未选，则字段一律无可调用目标。仅声明而未投影的内部绑定不能进入普通工具命名、PTC、`<view tools>` 或 Console。legacy `staticText`、P01 `vstatic` 没有此字段。

### 3.3 外部输入与精确规则

```json
{"target":"et_0123456789abcdef0123456789abcdef","old_text":"采购","new_text":"集中采购"}
```

`system-edit_text` 是一个固定、闭合、三字符串必填的 Native Schema，不列举地址，不用普通业务工具的 `args/view_id/refSlots` 外壳。只接受自身 JSON 数据字段，不做类型转换。建议 `et_` 加 128 位不透明随机数的 32 位小写十六进制编码；同一候选内一对一，冲突拒绝；下一 Turn 重新签发。长度固定便于预算，每个候选自行核算。标记只作索引，不是持有即授权；不以不可猜性代替授权。

以冻结文本 T、片段 O、替换 N' 为输入，建议按以下顺序：

1. 检查闭合输入、当前路由、Unicode、容量。Unicode 标量序列逐字匹配；拒绝孤立代理项。保留 BOM、制表、尾空格、末尾换行、组合字符和零宽字符，不 trim、不做 NFC、大小写转换、反转义、正则或模糊搜索。
2. `O === ""` 只在 `T === ""` 时允许，位置为 0；空格、空行都不是空字符串。其余用 `i = T.indexOf(O)`，−1 为未命中；`T.indexOf(O, i+1) !== -1` 为歧义（`aa` 在 `aaa` 中两次）。不拆分已有 CRLF 对；LF 文件与 CRLF 文件不做等价匹配。不对用户可见字符簇作额外猜测。
3. 区间 `[i,i+O.length)`；`O === N'` 拒绝无变化。候选为 `T.slice(0,i) + N' + T.slice(i+O.length)`；先算候选 UTF-8 字节再构造。`$&`、`$1`、反斜线是字面量。插入须保留唯一锚点并加入内容，删除令 N' 为空，整段重写令 O 为完整 T。V1 不含 replaceAll、批量、局部文件或 patch。
4. 参数、匹配、限额问题在调用 App 前拒绝；复用已有错误容器。建议稳定原因 `EDIT_INPUT_INVALID / EDIT_TARGET_UNAVAILABLE / EDIT_NOT_FOUND / EDIT_AMBIGUOUS / EDIT_NO_CHANGE / EDIT_LIMIT`。无权、过期、未知目标统一不可用，不回显未见文本。业务版本冲突由 App 返回 `REVISION_CONFLICT`，要求重新观察。

**复用到哪一步**：N `demo-apps/aotui-ide/src/core/file-system-service.ts:393-428` 的 `applyEditReplacement` 在直接匹配之后还会尝试按行去空格、缩进/空白归一、反转义、锚点等，且支持 replaceAll；只能借用唯一性检查和字面拼接，不能直接搬函数。`ide-session.ts:565-590,608-614` 的磁盘观察、批处理与真实写盘仍属于 IDE。S `apps/office-app/src/service/organization.ts:248-263` 和 `knowledge.ts:313-319` 的精确查找、空文本与重叠处理更接近需要；其 operation_key、事务、ACL 不上移。S `apps/memory-app/src/app.ts:37-53` 的 update 还改其他字段，不等于 Edit。

## 4. 呈现：让模型能精确复制正文

建议在现有动态 View 内用固定顺序的独立记录。示例中当前是 V2，而 Diff 仍比较 V1 与 P7。示例仅用于说明数据，未显示的授权信息绝不从这里还原。

```text
EditableText target=et_0123456789abcdef0123456789abcdef
Text "A\u003cB\r\nC"
Diff "生效 V1" → "提案 P7" prefix=1 suffix=1
- "旧"
+ "新"
Feedback "当前正式版 V2。P7 仍以 V1 为基准。\n下一步：请核对差异。"
EndEditableText
```

- 只读头写 `EditableText readonly`，没有 target。仅为存在的项目输出对应记录。Text 是**一个** JSON 字符串值；先用确定的 JSON 字符串编码，再把 `< > &` 和 XML 不可直接表示的标量（如 U+FFFE/FFFF）写成 JSON Unicode 转义，最后复用外层 View XML 包裹一次。不要让 diagnosticXmlText 把真实字节变成不可逆的诊断符号。按外层协议读取后对 Text 值解 JSON 一次即可还原；工具传解码后的字符串，不把 `\r\n` 当四个可见字母。引号、反斜线、字面 `\u003c` 和真正的 `<` 必须能区分。禁止 trim、插行号、折行、Markdown 转换或截断后保留 target。
- Feedback 接受 App 自定义多段文本、Markdown 源码、状态、意见、下一步等，按同一数据编码，无可执行标记。正文、反馈和外部普通文本都可能有诱导语；结构化授权仅保证不会凭文字注册能力，不保证模型永不选错已获准目标，仍要做误选评估和 App 鉴权。
- Diff 只能由平台对明确的 `before:{label,text}` 和 `after:{label,text}` 计算；两者都要有明确来源标签，业务版本由 App 保证，不用 “Text 就是 before” 的捷径。V1 取最长共同前缀、再取不重叠的最长共同后缀，按 Unicode 标量计数，将 CRLF 作为不可拆单元，输出中间单段删除与新增，空段照样输出，相同则写 `unchanged`。这是可确定重建的单段差异，不承诺最短行级 diff；多处相距远的变化可能放大。对比内容本身不授写权，要改草稿就另声明字段。
- 建议首版保护值，不是现有包保证：单个 T/O/N'/候选及比较每侧各 ≤ **8 KiB** 原始 UTF-8；每 View ≤ 16 块，每侧标签 ≤ 128 B，反馈 ≤ 2 KiB，回执 ≤ 4 KiB（规范 JSON）；整段 Diff 呈现 ≤ 4 KiB（编码后）。Diff 超限只保留双标签、变更长度与明确 `diff omitted`，不得冒充完整 Diff。超大 Text 不自动切片，App 改用只读预览/专用工具；超限声明或超限参数明确报错。若 App 需要完整 Diff 才可编辑，必须关闭 enabled 或改走业务流程。
- 仍计入 App wire 整帧 10 MiB、声明 2 MiB、回复包络 544 KiB、Presentation adoption 1 MiB 和各层更严上限。局部尺寸过关不代表总预算足够。现有 Managed matching 仅 64 KiB / 4096 nodes / 深度 32；S Watchdog 也对其自身材料另设 64 KiB 限额。转义、Context 和标识符可能超标。建议对 **P02** 在发送给 Worker 前检查完整匹配材料，两端都不能把 `insufficient_evidence` 或截断摘要当可确认的真实归属；超限拒绝，不扩大全局上限。不要以 32 MiB Invocation 本地估算额度代替 wire 或模型限额。
- 对最终消息、工具、指南及预算提示一起测量；放不下时按现有窗口策略让整个 View 变 hint/omitted/折叠等，移除其所有 target，最后一个消失再移除 Schema 并重算。不要截正文来凑。动态 target 变化会影响摘要、排序和缓存，必须测量，不能为了命中缓存复用历史地址。

## 5. 时序与故障边界

### 5.1 从发布到唯一入口

1. **Publish**：SDK 在已有同步 capture 里编译片段、验证 key、捕获业务 Context，将 onEdit 封成带语义标志的已注册 Tool。`ContextBusinessDeclaration` 当前要求 tools 或 onClose（`sdk/src/tools/view-type-tool.ts:133-140`），须让 onEdit 单独满足这一约束；不是只补类型。生产端和接收端都校验固定描述、Frame、能力和边界，不把客户端 offset 当业务权限。发布失败不安装部分绑定。
2. **Observe → render**：在已获准的动态 View 上取完整 body、有效工具和字段交集。若该 App 缺授权、工具被过滤、只有 preview、View 折叠或最终采用的窗口没有完整原文，不产出 target。内部 Tool 先从普通 Native/PTC 投影剔除；单列系统入口并沿用现有 Schema 检查、冲突检测和预算。入口被排除时同步撤下所有可写标记和采用项。多 App 同一 Desktop 只需一次 Schema；若多个来源重复宣称此系统工具，拒绝该候选，不按顺序覆盖。
3. **Adopt**：仅采用本次真实生成的最终候选。`projectDesktop` 产出不可变计划，`stageAdoption` 核对相应 Turn、原观察、安装与注册、实际 body 呈现、工具、字段和最终 Schema。用候选绑定的私有对应关系核对，不能信任复制后任意改写的 adoption JSON。Core 的 `selectSnapshot` 收紧同一选择：开启内部 Tool 必须同时选中合法的字段，工具未选、越界选择或重复 target 都失败。未采用/释放的候选无权限；不得把某次测预算时的完整候选拿来授权最终被省略的字段。
4. **Resolve**：同一只读解析逻辑供 Host 绑定和 Runtime 调用。只在当前采用的表中按完整 target 查，不解析字符串、不全局搜索同名 key、不回退到当前最新对象。再检查当前授权、安装/注册、instance、Turn 和当前窗口是否已被收起；同一响应先折叠后 Edit 也不新派发。旧地址不能在新 Turn 复活。已经准入的调用既不靠后续折叠取消，也不能因为后来禁用就宣称没有发生。
5. **Invoke**：建议在 Core host 面增加一个很小的受控准备函数，按已采用字段从持有的原 Snapshot 切出 T，执行 §3.3，产生冻结的普通 `kind:"tool"` 请求，使用真实 appId、viewId、toolId、从原 callId 派生的 invocationId 及内部有效参数。只给这个请求附不可序列化、限原 Turn 的准备证明（例如模块私有 WeakMap 按请求对象关联 Turn）；在 `request-sources.ts` 复制请求前检查带语义标志的工具。裸 `turn.invoke` 传自造内部参数、复制请求、跨 Turn 请求、refSlots 均不可绕过。准备函数不自行执行、不保留第二份 Snapshot、不另发 ID。
6. **Dispatch**：Runtime 在 `invokeStandard` 中像 close_view 一样路由到 **一次** `turn.invoke(request, wait)`，保留 Managed operation、signal、timeout；不走 `executeManagedLocal`，不伪造系统成功。原 Core 依次校验 receiver、Schema、原 Context、资源和准入；真实 worker 传递原工具调用，注册表再检查 opening。SDK wrapper 生成候选交给 App。平台计算不读最新文本重新套补丁。
7. **Settle**：沿既有 Invocation / ToolResult / Managed fact / model delivery 返回，结果用原公开工具名及 callId，不能漏掉 Adapter 的 `toolsSettlingOnAbort`（当前只选普通 route 和 close_view）。释放 Turn 一并释放表；不会删除已准入操作的执行事实。

### 5.2 Managed：接受时归属与派发时授权必须一致

两个 App 都显示 `key=body`、文本 `预算 10`。本次同一公开名下，T₁ 对应 A 直接生效，T₂ 对应 B 写提案。即使响应先 B 后 A，或第一调用让某个 App 重新发布，第二调用也不能按**新页面**重新选对象。

| 时点 | 建议保存或核对的事实 | 失败处理 |
|---|---|---|
| 最终请求 | 原 adapter contribution / captureRef、真实呈现样本、最终工具声明、目标表；原 request/attempt 与实际 wire 对齐。不要把 `system-edit_text` 放进单值 toolBindings | 贡献无法证明、工具被删、预算重排后还带旧表：不发送这个候选 |
| 接受模型响应 | 在原 capture 上提供按 `(publicToolName, args.target)` 解析的只读能力，如 `inspectContribution(...).resolveEditTarget(target)`。S 在 `resolveToolBinding` 里逐 call 解析，**在 recordAcceptedResponse 前**固定安装、incarnation、grant；用已有 `operation.reference` 记录有界、非正文的路由凭据（registration/instance、snapshot、opening、真实 tool、key 或其受保护摘要及目标/入参关联），连同 request、ordinal、callId、operationId 可回查 | 同一 capture 在多条消息重复出现先按证明去重。未知/非法 target 只形成可审计的拒绝，不冒领其他 App，不允许此后补绑；本应有而缺失或矛盾的来源证据阻止执行 |
| 派发前 | 对同一个 accepted intent 保持原始参数，不以新请求替换；检查当前 permit、grant、toolsEnabled、实例和 registration、opening、真实 receiver、key 及原参数关联。Host 对该工具须拒绝空绑定或与接受时不一致的绑定。继续使用 `entry:"worker"`、原 `backendRequestId`、turnId、invocationId、arm 后再 send | 撤权、同名新安装、不同字段或对调两次调用均零 worker send。不能仅比安装 ID。每个操作独立验证，不拿 B 的证据执行 A |
| 记录与恢复 | `publicToolName` 是统一入口；匹配用真实 view-tool / receiver / 原 Context / effectiveArgs。临时 target 和调用 ID 不放入语义匹配参数，避免每轮随机值消掉重复模式。以 operation、原 locator、worker 请求和 App 回执关联事实、结果交付与迟到终态 | 不能把工具名当目标，不能把未确认的记录当成功。冲突终态要求对账；只重试事实记录或结果交付，不重发写操作 |

**实现成本不能藏在 Adapter 后面。** S 的 scheduler、accepted reference 和 arm 一致性检查需要消费者配合。优先扩展已有证明、reference（S `storage/journal.mjs:480-500` 限 8192 B）及 hook，不新增数据库表；用可信捕获的规范化入参或受保护摘要核对，不能相信模型提供的摘要。不得把原文另写进诊断、Watchdog 或可公开日志；现有模型请求/历史本身可能包含敏感文本，沿用既有访问与留存控制。标准 Inspector、PTC 不能读取私有目标表。若消费者尚未显式支持按 target 绑定，Managed 下不开放 Edit，不能静默回到按名猜来源。平台仓内用真实 Driver/Runtime 加测试 Host 证明契约；SuperAgent 接线另需授权，未接通不能宣称产品可用。

### 5.3 App 接管：从操作回执到业务状态

- **执行点再查**：可信主体和租户、Context 所指对象与字段、实时 ACL、版本和状态必须在同一写事务或等价条件写边界成立。检查影响行数。即使字面未变也核对版本，防止改过又改回。直接写 V1→V2、保存草稿、建提案分别由 App 选择，后两者不能误报正式生效。外部系统需要其自己的幂等/查询机制。
- **回执约定**（示例，非 Core 状态机）：复用 `core/src/tool/tool-result.ts:6-14`。成功 data 至少明确 `effect:"applied"` 或 `effect:"accepted"`（就所标正文而言），后者带可查询的业务引用和下一步，App 可加 `status:"draft"`、`"pending_approval"` 等。已知拒绝用 `success:false, error:{code,message}`，不承诺缺少证据时可以重试。示例：
  - `{"success":true,"data":{"effect":"applied","revision":2}}`
  - `{"success":true,"data":{"effect":"accepted","status":"pending_approval","reference":"P7","next":"等待审核"}}`
  - `{"success":false,"error":{"code":"REVISION_CONFLICT","message":"请重新观察此详情"}}`
- **申请完成就结束 Invocation**：事务保存申请、原始版本、before 和 candidate，发布只读正文 + 显式比较 + App Feedback。审核时再查权限、正式基线、提案状态，版本变了由 App 拒绝、要求重提或明确走业务冲突处理，不默认把旧提案写到新正文。拒绝保留正式文本，反馈退回原因；批准才发布新版。需要可编辑草稿时以另一个 key 独立绑定。
- **刷新与唤起**：持久化确认后 `app.publish` 最新完整 Frame。写成但 publish 失败，保留成功回执并注明 `refresh:"failed"` 和查询方式；只重建投影，不重写。后续状态由 App 决定何时更新/清除 Diff、Feedback，需 Agent 处理才在可用时 `requestAttention()`。该信号不含业务事实、不保证离线送达；关闭时依赖 App 既有持久记录/Host 唤起能力，重开重新观察。不得拿静态正文或其他 App 的同文代替目标已读证明。
- **不确定性**：`core/src/invocation/app-interaction-types.ts:81-85` 区分未准入、已准入 pending、unavailable 和终态。传输超时、发送后失联、存储提交不明、缺结果、迟到冲突均保留原事实；业务结果未确认就明确“未知，先查”，不得报未修改或自动重提。若 App 能返回但外部副作用未知，应给 `success:false, error.code:"EFFECT_UNKNOWN"`、可查询引用和明确未知提示（只表示无法确认，不推断业务失败），不能用 applied/accepted 猜测。启动恢复按既有日志区分未 arm 与已 arm 无终态。
- **防重复**：同 Turn 原 invocation 防重复不等于跨轮 exactly-once。建议示例 App 在冻结 Context 绑定一次业务变更的稳定操作键（按主体、对象、字段、原版本、操作代次区分），事务保存输入指纹和回执：同键同意图返回原回执，同键异参拒绝；另有唯一待审/版本约束，不复用历史授权。不得以临时 target 充当跨轮幂等键。保留 S [A00 §4.4](https://github.com/zhangweijp/AOTUI-SuperAgent/blob/e6b97b18f4ea941e21860a9a9dea44ceab280918/docs/apps/00-business-suite.md#L185-L197) 的详情页和 operation_key 查询责任；不能直接删旧键或仿造客户端键。三参无法适配的业务继续用原工具，直到单独评审迁移。

## 6. 兼容、成本与待决项

**协议**：建议沿用 App v9 capability 协商，新增可选 `editable-text`，仅双方协商成功后传新的声明标志和字段。旧 App 不变；需要该能力而对端不支持时明确拒绝启动，非必需时由 App 显式选择原有只读或原业务工具，不能自动把编辑绑定降级成公开工具。SDK/Runtime 生产和消费、Node Worker/命令协议、Core 公开类型及白名单需成组验证；若旧 peer 不能安全协商，先停下重审包或协议版本。未验证的 stdio/外部 Host 不自动打开。另须 Host 对最终呈现及按 target 归属显式 opt-in；只有 App 能协商不够。

**入口**：Native 优先。Native + PTC 共存时仅 Native 有这一系统入口，隐藏绑定不进普通共同工具集合、run_code、导入声明或自动补全。纯 PTC 只读且无 target，原工具照常；Managed 仍要求 Native。旧工具在未迁移应用中照常存在；所谓“唯一”是 P02 的唯一入口，不能同时给同一迁移字段生成第二个普通 Edit。不会自动删 IDE 专用编辑或 Memory 复合更新。

**收益待测**：与相同应用、窗口、业务任务的旧实现比较最终发出的工具数、重复 Schema 和指南字节、含 target / Diff / Feedback 的整包输入、重建与异常、首次命中、错误对象、额外轮次和端到端耗时。单 App 可能更贵，按 App 数、文本长度、特殊字符和预算分层；只看 Schema 不能推出 token 或质量提升。方法及否决条件见验收计划。

### 请 Owner 决定（默认建议，尚未授权）

| 编号 | 建议选择 | 不批准时 |
|---|---|---|
| D1 | 后续从 N 独立实施，P 仅保留方案 | 等指定等价基线，不向 main 或旧方案树移植 |
| D2 | 批准平铺 SDK、显式 enabled、三参单入口、本轮不透明地址及 App v9 可选扩展；先 Native | 不以解析普通文本或多个同名工具过渡 |
| D3 | 先用 8 KiB、单段 Diff、可逆 JSON 文本和两类已知成功语义做有界验证 | 根据真实文本分布和复制实验调整，不默认大文件或多处编辑 |
| D4 | 平台两个示例与测试 Host 先证明；另批 SuperAgent 按目标接线及业务幂等方案、迁移和真实模型评测 | Managed 消费者保持关闭，不承诺产品已支持；不发送真实模型请求、不发布包 |

**停止条件**：任一入口能绕过采用或原 App；同名跨 App 不能从接受到恢复证明归属；文本不可逆或旧客户端会误开放；发生静默覆盖或未知后自动重写。出现任一项先修正设计，不以更少工具抵偿风险。
