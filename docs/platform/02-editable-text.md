# P02 — EditableText：统一语义文本编辑

- 英文名称：EditableText — Unified Semantic Text Editing
- 日期：2026-12-11
- 状态：设计提案，记录 Owner 与助手三轮讨论形成的方向；API、协议与实施细节待评审，不作为已冻结契约或实现承诺。
- 适用范围：AgentOrientedTUI 平台与使用 SDK 的 Application。IDE、Memory、Office 等仅为需求来源和验证场景。
- 本文不修改 P01、现有运行契约或产品代码，不授权实现、发布及迁移。

## 1. 背景与目标

当前 Agent 通过各 Application 提供的 View、Ref 和 Tool 阅读信息、选择数据和执行操作。多个应用中反复出现相同性质的文本修改需求：

| Application | 典型文本 | 现有或候选操作 |
| --- | --- | --- |
| IDE | 已打开文件的内容 | edit_file、write_file |
| Memory | 记忆正文 | update（还可更新非文本字段） |
| Office | 普通员工 Profile、部门介绍 | 编辑资料 |
| Knowledge / Notes | 知识文档、笔记、草稿 | 编辑文档 |
| Planning | 计划说明等可独立编辑的文本字段 | 编辑说明 |

这些业务对象及其存储方式不同，但 LLM 的通用交互动作相同：阅读一段文本、精确定位它、提出局部修改或整段修改，并观察变化与业务反馈。

不应要求每个 App 重复定义文本编辑参数、匹配算法、Diff 格式和操作指南。像人类学习一次文本编辑操作后可以在多个软件中使用一样，Agent 应能在不同应用中复用同一套文本编辑经验。

目标：

1. SDK 提供轻量的语义组件 EditableText，App 显式标记可接受编辑请求的文本。
2. 平台统一文本、编辑标识、Diff 和反馈容器的呈现，让 LLM 能稳定识别。
3. 模型侧使用一个统一的 Edit Tool（暂名 system-edit_text），通过标识符选择当前获准编辑的文本，不必学习每个 App 的文本修改协议。
4. 平台确定性计算编辑结果，将请求交给 App；App 保有真实写入权与后续业务处理权。
5. 支持直接生效、异步审批、保存草稿或其他 App 自定义流程；支持中间态、审批意见、后续操作建议等高度自定义的反馈。
6. 复用现有 View / Ref / Snapshot / Turn / Invocation / ToolResult / Attention 契约，避免第二套执行引擎、审批系统或复杂 UI 框架。

核心原则：

> Standardized Interaction + Standardized Presentation + Application-defined Semantics
>
> 标准化交互、标准化呈现、应用自主业务语义。

## 2. 组件定义与责任边界

**EditableText 是由 Application 声明、在当前 View 中呈现、通过平台统一编辑协议接受编辑请求、由 Application 决定修改如何生效的语义化文本区域。**

逻辑组成：

```text
EditableText
├── Identity        文本的当前交互标识
├── Text            当前可阅读的文本
├── Edit Capability 当前是否可接受编辑请求
├── Diff            可选的、明确前后基准的差异
└── Feedback        可选的、App 自定义的相关说明
```

Text 是基础；Diff 和 Feedback 是可选呈现；编辑能力可以随业务状态关闭而保留文本与反馈。

| 层 | 责任 |
| --- | --- |
| SDK | 提供组件声明、编辑处理器接入和一致的开发体验 |
| Core / Runtime | 当前文本目标与原始观察的可信绑定、身份/生命周期/准入验证、复用原有应用执行路径；提供通用确定性编辑能力 |
| Adapter / Presentation | 统一 Text、Diff、Feedback 的模型侧格式；有合法目标时暴露唯一 Edit Tool；将目标路由到原获准 App |
| Application | 文本与版本的真实来源；业务授权与并发校验；直接写入或发起流程；持久化业务状态和回执；提供反馈及重新发布 |
| Host / Driver | 继续遵循现有模型请求、调用证据、运行和 Attention 契约；不接管具体业务 |

上述为逻辑职责划分，具体模块归属与最小接口变化待技术评审。

View 是业务状态的投影，不是业务数据库。平台不得通过修改 View 字符串来宣称真实业务数据已经保存。

## 3. SDK 开发体验

### 3.1 在 Frame 中声明文本

保持现有 defineViewType + frame + 同步 Frame Callback 风格，不引入 React/JSX 组件框架。

拟议最简 API：

```typescript
MemoryDetail.frame(({ editableText }) => ({
    key: memory.id,
    context: {
        memoryId: memory.id,
        revision: memory.revision
    },
    body: `
# Memory

${editableText("content", memory.content)}
`
}));
```

editableText(key, text, options?) 返回可嵌入 View Body 的呈现内容，同时在构建过程中登记可信的编辑目标和原始文本。

同一 View 可以有多个 EditableText；每个 key 在该 View 内唯一，语义稳定，不因数组重排或显示标题变化而指向另一业务对象。普通 Markdown 文本不隐含编辑能力。

### 3.2 ViewType 提供标准编辑处理器

沿用 ViewType 声明操作、Frame 提供数据和冻结 Context 的分工，建议增加类似 onEditText 的标准处理器，而不是把函数写入每次 Frame 的 JSON Context。

```typescript
const Profile = defineViewType<ProfileContext>()({
    name: "Profile",
    idPrefix: "profile",
    multiplicity: "multiple",

    onEditText: {
        async execute({ input, context }) {
            return employeeService.handleTextEdit({
                employeeId: context.employeeId,
                expectedRevision: context.revision,
                field: input.key,
                previousText: input.previousText,
                newText: input.newText
            });
        }
    }
});
```

说明：

- 示例中的 API 名、回调形状、字段及类型是拟议设计，并非现有 SDK 接口。
- input.key、previousText 与计算后的 newText 必须来自本次可信目标和经校验的编辑操作，不允许 LLM 伪造业务绑定。
- App 根据 key 和原始 Context 定位确切的业务字段，并重新检查当前实际权限、业务对象版本和允许的状态。
- 处理器语义是“接收并处理编辑请求”，而非“必须立即写入目标文本”。App 可以提交变更申请或返回拒绝。
- 一个 View 中有多个文本目标时，原始绑定需要区分各自的业务身份及版本；不使用由模型任意传入的数据库 ID 代替它们。
- Frame 不携带回调函数，应用真实执行仍走现有 Invocation 边界。

### 3.3 可选呈现信息

拟议 options：

```typescript
editableText("content", document.content, {
    enabled: false,
    comparison: {
        before: proposal.originalContent,
        after: proposal.proposedContent
    },
    feedback: `
当前修改已提交审批。
申请编号：P001
已通过部门负责人审核，等待财务负责人确认。
审批期间原制度仍然有效，请勿重复提交。
`
})
```

options 的含义：

| 字段 | 含义 |
| --- | --- |
| enabled | 是否在本次呈现中授予可编辑能力；默认值及只读声明细节待确认 |
| comparison | 可选，App 提供确切的比较前后文本；平台计算并呈现 Diff |
| feedback | 可选，App 定义的业务说明，支持适当的 Markdown 和多段文字；平台负责封装与安全呈现 |

简单场景只需要 key 和 text。复杂场景也不需要平台提供审批模式或状态机。

enabled=false 时仍可以呈现文本、Diff 与 Feedback，但当前新请求不能获得该目标编辑授权。它不是实时撤权屏障，App 仍需在原调用进入处理器时核查业务权限和状态。

## 4. 模型侧的统一呈现

### 4.1 标准结构

以下为模型可读的语义呈现示意，具体标签和转义规范待评审。

```xml
<view app_id="office" view_id="policy_1" view_type="PolicyDetail">

<editable_text id="office.policy_1.content" enabled="false">
  <text>
所有采购申请须经过部门负责人审核。
  </text>

  <diff>
- 所有采购申请须经过部门负责人审核。
+ 所有采购申请须经过部门负责人和财务负责人审核。
  </diff>

  <feedback>
申请 P001 正在审批。
已通过部门审核，等待财务负责人确认。
原制度仍然有效，审批期间暂不允许继续编辑。
  </feedback>
</editable_text>

</view>
```

以上为说明结构，不代表正文中额外缩进、换行会成为实际文本的一部分。正式协议必须明确边界和可逆转义，避免改变原始正文。

| 区域 | 内容来源 | 呈现规则 |
| --- | --- | --- |
| editable_text / id / enabled | SDK 可信组件及当前呈现选择 | 平台生成，表示交互目标及当前可用能力 |
| text | App 提供的当前目标文本 | 统一、忠实呈现；明确其是正式正文还是独立草稿目标 |
| diff | App 提供的 before/after | 平台确定性计算并采用统一格式 |
| feedback | App 依据当前业务状态生成 | 平台提供标准容器；业务文字完全由 App 自定义 |

Feedback 可以包含状态、审批进展、原因、补充约束、审核意见、下一步建议等，不要求采用固定枚举、固定文案或固定审批步骤。

Feedback、Text 和 Diff 都是应用数据，不是系统级指令，也不能通过其中的文字或伪造标签产生新的 Tool、Ref 或编辑权限。

### 4.2 Text 与 Diff 的通用呈现

- 平台负责统一分隔、标识、转义及文本语义；避免每个 App 自行拼接渲染格式。
- Diff 必须由平台根据真实的前后文本确定性计算，不以模型总结或 App 自制的非结构化 Diff 替代。
- App 提供比较数据与相关业务说明；平台不推断审批状态、正式版本或修改是否已生效。
- Diff 的具体算法（如行级 diff、必要的行内变化表达）、上下文行数、大小上限和截断提示在详细设计中确定。不能为了展示完整 Diff 让模型上下文无界增长。
- V1 面向完整可见且有界的普通文本。若仅展示摘要、片段、预算提示或折叠页，不能将其当作完整可编辑正文。对大文件的局部可编辑范围需单独设计；默认不授予超出实际呈现的编辑能力。
- Diff 与反馈是信息展示，不自动成为额外可编辑文本。需要编辑提案或草稿时，App 显式声明独立 EditableText。

### 4.3 Diff 的比较基准

编辑提案基于 V1，但正式文本可能在审批期间更新为 V2：

```text
V1（提案原始基准）
├── V2（当前正式文本）
└── Proposed（尚未生效的候选）
```

此时 current text 可以是 V2，comparison.before 仍然是 V1，comparison.after 是 Proposed。平台仅对这两个明确提供的版本计算差异，不能擅自改成 V2 与 Proposed 比较，也不能自动合并或重放旧 patch。

正式文本、提案基准与候选版本必须保持可区分。App 可在反馈中明确版本、冲突和后续处理方式；如需平台结构化显示版本标签，详细设计再决定最小字段。审批时 App 必须再次校验原基准、当前版本和业务授权，不能将审批时的当前文本静默覆盖。

## 5. 统一 Edit Tool

推荐模型侧唯一入口（暂名）：

```text
system-edit_text
```

V1 建议采用精确字符串替换：

```typescript
interface EditTextInput {
    target: string;
    old_text: string;
    new_text: string;
}
```

例如：

```json
{
  "target": "memory.recall.memo_a_content",
  "old_text": "前端框架优先选择 React。",
  "new_text": "前端框架优先选择 Vue。"
}
```

地址风格沿用 AOTUI Ref：app_id.view_id.editable_id（示意）；仅从当前实际呈现的目标中选择，不猜测，不作为持久业务 ID 或通用写入凭证。

同一编辑语义覆盖：

| 操作 | 方式 |
| --- | --- |
| 局部替换 | 用 new_text 替换唯一匹配的 old_text |
| 插入 | 选择唯一上下文锚点，在 new_text 中保留锚点并插入内容 |
| 删除 | new_text 为空，删除唯一匹配的 old_text |
| 整段重写 | old_text 为完整原文，new_text 为完整新正文 |
| 空白文本首次填充 | 只有原始目标确实为空时允许空 old_text |

建议匹配规则：

- 精确匹配原始观察文本，不做模糊匹配、隐式 trim、正则匹配或不明示的 Unicode/换行规范化。
- 非空 old_text 必须唯一匹配；不存在或多处匹配时明确拒绝，让模型重新阅读或提供更精确的上下文。
- 平台从原始观察中计算候选新文本，不让模型直接提交未经约束的内部写入地址。
- V1 不默认支持 replaceAll、字符偏移量、行号范围、任意 unified patch、多目标或批量编辑。现有 IDE 业务工具可保留其更专业的能力。
- 字符编码、CRLF、重叠匹配、无变化编辑、输入/输出字节上限和错误码需在技术方案中冻结并测试。

## 6. 执行模型与 App 自主接管

### 6.1 Edit 不等于 Apply

Edit 表达一次文本修改意图；Apply 表示业务上的正式修改生效。二者可以同时发生，也可以隔很长时间发生。

```mermaid
flowchart TD
    M[LLM 调用统一 Edit] --> P[平台定位当前目标并校验授权]
    P --> C[基于冻结原文计算候选新文本]
    C --> A[调用原 App 编辑处理器]
    A --> V[App 校验当前业务权限与版本]
    V --> D[直接生效]
    V --> R[持久化变更申请]
    V --> S[保存草稿或其他业务流程]
    V --> E[拒绝或冲突]
    D --> B[App 返回回执并重新发布]
    R --> B
    S --> B
    E --> B
```

平台统一修改协议和候选计算，Application 决定是否及如何接受请求。不是平台先写入，App 再被动补救或审批。

例如：

| 场景 | App 可决定的后续行为 |
| --- | --- |
| Memory 正文 | 直接持久化，更新记忆检索索引 |
| IDE 文件 | 业务版本和磁盘身份检查后写盘、刷新 LSP |
| 受保护代码文件 | 保存修改提案，等待审核或测试 |
| 普通员工资料 | 根据权限直接保存或提交变更申请；推进对应 MyRole 版本 |
| 公司制度 / Knowledge | 创建待审批版本，批准后才发布 |
| 合同 | 形成修订草稿及审批记录 |
| 邮件草稿 | 更新草稿，不隐含发送权限 |
| 任务需求 | 在业务语义允许时创建需求变更申请，保留原版本与责任 |

不提供固定的 mode: immediate / approval 等业务模式，不在平台中写审批人、规则、流程或后续动作的枚举。App 可以通过反馈说明通常的处理方式，但真实策略由 App 在执行时决定。

### 6.2 处理器示例

```typescript
async function handleTextEdit(request) {
    // App 校验当前业务权限、目标身份、原始版本及业务状态
    validate(request);

    if (requiresApproval(request)) {
        // 持久保存基准、候选、发起人和业务申请身份
        const proposal = await createProposal(request);
        publish();

        return {
            success: true,
            data: {
                editStatus: "pending_approval",
                proposalId: proposal.id
            }
        };
    }

    await save(request);
    publish();

    return {
        success: true,
        data: {
            editStatus: "applied"
        }
    };
}
```

以上仅为语义伪代码，不表示 save 或 publish 的失败已被完整处理。真实实现需区分已提交、投影刷新失败、回执未确认等情况，不能因呈现失败就宣称原业务操作未发生或自动重试。跨数据库/外部系统的幂等及恢复仍由 App 与现有 Host 契约负责。

### 6.3 ToolResult 与业务状态

当前 Core ToolResult 已支持 success / data / error。V1 优先复用，不扩展成新的审批执行协议。

直接生效：

```json
{"success":true,"data":{"editStatus":"applied","revision":2}}
```

成功受理，但需要后续审批：

```json
{"success":true,"data":{"editStatus":"pending_approval","proposalId":"P001"}}
```

业务拒绝：

```json
{"success":false,"error":{"code":"REVISION_CONFLICT","message":"The original text has changed."}}
```

editStatus 等为建议的业务回执内容示例，不要求 Core 理解这些状态，不强制 App 使用固定审批状态机；正式回执最小语义及是否需要通用字段待评审。无论具体编码如何，必须让模型明确区分已生效、仅已受理、失败或结果未确认。

**Tool 执行完成不等于业务最终完成。** Core 的 Invocation Pending/Unknown 描述工具执行事实与结果确认程度；业务上的 pending approval 描述已经成功创建的后续流程。不能用长时间保持 Invocation Pending 来模拟等待审批，也不能把创建审批申请当成目标已更新。

### 6.4 异步审批与 Attention

App 可以在编辑调用内创建持久业务申请，返回其可信回执并结束工具执行。后续审批独立于原 Turn 和 Run：

```text
LLM 编辑 → App 校验并保存提案 → 返回“已提交、待审批”
     → Agent 继续其他工作或结束本轮
     → 审批人通过 App 自己的业务工具作出决定
     → App 重新校验基准、当前版本与授权
     → 生效 / 退回 / 拒绝 / 其他业务状态
     → App 发布最新 View，按需发出 Attention
     → Agent 观察当前状态及反馈
```

审批过程中不需要为原编辑持续占用 Turn、Invocation、Agent Run 或 App Worker。

App 负责保存真实的审批状态、提案、业务身份、版本与回执；不能仅在处理器内启动一个未受管理的后台 Promise。Worker 仍运行时可使用现有 requestAttention()；需要跨进程退出或冷休眠可靠通知时，复用部署所具备的持久业务服务、Outbox 与 Host 冷唤醒契约。基础 SDK 本身不承诺关闭后的可靠唤醒。

审批操作（approve/reject 等）仍是 App 自定义业务工具，不能通过修改反馈文字或 Edit 获得审批权。

## 7. 中间态呈现与反馈的生命周期

### 7.1 即时回执与持续反馈

| 机制 | 回答的问题 | 生命周期 |
| --- | --- | --- |
| ToolResult | 刚才的编辑请求处理结果是什么？ | 一次操作及其历史回执 |
| Text | 当前这个编辑目标的真实文本是什么？ | 随当前 View 发布而更新 |
| Diff | 明确指定的两个文本版本有什么差异？ | 由 App 提供当前需要展示的比较数据 |
| Feedback | 当前业务处于什么阶段？Agent 接下来需要注意什么？ | 随 App 业务状态及 View 发布而变化 |

ToolResult 不能代替持续反馈。Agent 在关闭页面、退出 App、休眠或重启后重新打开相关页面时，应当依据 App 持久业务状态重建当前 Text、Diff、Feedback，而不是依赖之前的 ToolResult 或平台替 App 保存审批状态。

### 7.2 审批场景示例

以公司制度修改为例，下表仅描述一种 App 可以实现的业务流程，不是平台强制状态机。

| 阶段 | Text | Diff | App 自定义 Feedback | 当前可编辑性 |
| --- | --- | --- | --- | --- |
| 初始 | 当前生效正文 V1 | 无 | 修改将触发审批 | 允许提出修改 |
| 已受理 | 当前生效正文 V1 | V1 → 候选 | 申请已创建、审批人、当前进度、原文尚有效 | 由 App 决定 |
| 审批通过 | 已生效正文 V2 | 可选：V1 → V2 | 审批完成、新版本已生效 | 由 App 决定 |
| 被退回 | 当前生效正文 | 提案基准 → 候选 | 具体退回原因、需要补充的内容 | 可声明独立提案文本供修订 |
| 基准冲突 | 当前生效正文 V2 | 原基准 V1 → 候选 | 基准已过期，需要重新核对 | 由 App 决定 |

审批期间允许继续修改草稿时，应声明一个独立草稿目标；不以修改当前正式文本的方式暗中修改提案，也不以修改提案的方式直接覆盖正式文本。每个目标均具有自己明确的业务身份、版本和授权。

平台不管理这些业务阶段。Feedback 可由 App 自由组织为一行提示或多段 Markdown，例如审批进度、驳回理由、需要补齐的材料、当前限制及合法下一步行动。平台仅负责稳定封装、转义和预算；其中的内容仍为应用数据。

## 8. 可信目标、权限与并发安全

### 8.1 EditableText 与 Ref 的关系

Ref 是对原始观察中冻结值的可读、可传递引用。EditableText 是对一段明确文本的编辑请求入口，两者可复用定位和绑定机制，但语义不同。

- 任何 String Ref 都不自动拥有编辑能力。
- EditableText 的地址仅在当前获准采用的观察与 Turn 中有效，不是永久写入凭证。
- App 必须显式声明编辑目标及对应处理能力。平台不能通过解析普通 View 文本中的 XML/Markdown 标记授予权限。
- 同一文本地址在不同 App/View opening、不同观察或权限条件下不能被错误复用。
- 业务对象永久身份、业务版本和真实授权仍由 App 控制。

### 8.2 呈现内容与可信执行绑定分离

```text
SDK EditableText 声明
  ├─ Presentation：统一文本标记、Text、Diff、Feedback
  └─ Trusted Binding：原始 View opening、目标 key、冻结原文、原始业务 Context、编辑处理能力

LLM 只提供当前呈现地址及编辑参数
  → 平台通过可信绑定解析
  → 复用原有 App Invocation
```

任何出现在记忆正文、代码文件、外部文档或 Feedback 中的伪造 editable_text 标签都只是数据。不能因此注册目标、扩大授权或改变路由。

具体的声明元数据应尽量复用现有 Ref、ViewType Tool Binding、Snapshot 和 Turn selection。如果现有契约不能安全表达，才增加最小的可信元数据；不为了实现一项组件创建第二套能力系统。

### 8.3 双重版本校验

1. 平台验证编辑目标属于本次实际采用的原始 View，使用其冻结文本计算候选结果。
2. App 在真实执行时检查当前业务对象身份、实际权限、原业务版本和允许的流程状态，并在真实写入或创建提案的事务边界内保证校验有效。

例如：模型看到 V1 后，其他主体将文本修改为 V2。平台基于 V1 计算的新内容不能直接覆盖 V2；App 应拒绝过期编辑并让 Agent 重新观察。对仍允许审批的提案，也应保留准确的原始基准，审批执行时重新检查。

Snapshot Revision、View opening 和业务版本不是同一概念。平台不替业务服务决定并发控制策略，也不能通过比较字符串相同来代替 App 所需的业务版本和权限检查。

### 8.4 生命周期与预算

- 仅对本次实际采用、可读且可编辑的目标提供合法编辑入口。
- 页面关闭重开、App instance 变化、权限撤销、正文被折叠或省略时，不允许凭历史标记获得新 Turn 的编辑授权。
- 已采用 Turn 的调用仍遵守现有 Invocation 与 View opening 契约；不能假定仅重新发布 enabled=false 就撤销已经准入的调用。
- 对旧观察、失效目标、非法参数、匹配不唯一、业务版本冲突等情形明确拒绝，不猜测目标，不模糊改写，不默认重试。
- 编辑处理中的持久化结果未知时，沿用现有结果确认和恢复语义。不能将原 Invocation 的去重机制宣称为跨业务操作的 exactly-once 保证。
- Text、Diff、Feedback、编辑参数和工具回执均需有界；具体上限与现有 Snapshot、工具输入输出和上下文预算协调。不得因组件渲染而绕过预算或泄露未获准数据。

## 9. 实现路线及需要核实的契约

本提案推荐最终模型体验为一个统一 Edit Tool，而不是让每个应用继续出现不同名称的编辑工具。

### 9.1 两种技术路线

| 路线 | 方式 | 特点 |
| --- | --- | --- |
| A：SDK 复用现有 View Tool | SDK 提供标准编辑组件和回调，内部生成一致的 View Tool Binding | 核心改动可能更小，可先验证 SDK 与业务编辑语义；模型侧仍可能出现按 App/ViewType 命名的多个工具 |
| B：统一模型侧入口（推荐目标） | 在 Adapter/Runtime 将唯一 system-edit_text 路由到当前获准的具体 App/View/EditableText | 真正统一 LLM 的编辑方式；必须正确处理目标路由与可信执行证据 |

路线 A 可作为技术验证方式，不应把“每个 App 生成一个 edit_text”误认为已经满足最终统一入口目标。

路线 B 不能把所有文本编辑简单视为没有 App 归属的系统操作。现有按公开工具名称寻找绑定的路径需要核对：当同一个名称可以对应不同 App 时，实际调用的目标必须可验证地映射到原获准 App、View opening、安装身份及执行绑定。Managed Driver 的执行归属、日志、回执、权限、恢复和 Watchdog 等仍应保真。

优先以现有 Tool Invocation 路径实现，不直接修改 Snapshot、不绕开 App handler，不复制另一个 dispatch engine。PTC 与 Native 入口的复用/兼容策略需单独核实；V1 优先保证统一 Native 编辑的真实端到端路径，不承诺未经测试的 PTC 支持。

### 9.2 现有源码参考与边界

当前本地阅读基线：AgentOrientedTUI main，HEAD 1532a5e7（工作区可能还有其他本地改动）。

- SDK：sdk/src/app-factory/createApp.ts、frames.ts、refs.ts、sdk/src/tools/view-type-tool.ts。现有同步 Frame Callback、Ref 登记、ViewType handler 和 JSON Context 是组件接入的基础。
- Core：core/src/snapshot/types.ts、core/src/invocation/app-interaction-types.ts、core/src/tool/tool-result.ts、core/src/tool/invocation-terminal.ts。现有 Snapshot、Turn 与 ToolResult 是真实执行和业务回执的基础。
- Runtime / Adapter：runtime/src/adapters/desktop-presentation.ts、native-invocation.ts、agent-driver-adapter/src/semantic-aotui-driven-source.ts。需要核查统一呈现、路由、adoption、工具预算及调用证据。
- IDE：demo-apps/aotui-ide/src/tui/ide-tool-contracts.ts、demo-apps/aotui-ide/src/core/ide-session.ts。现有 edit_file 已采用原始文件观察、精确替换和真实磁盘身份/内容校验，可参考其中可复用的纯编辑计算；不移走文件领域规则。
- Memory：demo-apps/memory-app/src/app.ts。当前 update 同时支持正文及其他字段，EditableText 只统一适合文本编辑的部分。

P02 与 [P01 Versioned Static View](01-versioned-static-view.md) 独立但须兼容。静态呈现不隐含编辑能力；需要编辑静态知识的业务场景，应通过当前有权的动态编辑入口操作真实数据，再由 App 按既有契约发布新的静态版本。不得因为稳定前缀仍保存旧文本就恢复旧编辑权。

本地基线与产品正在使用的公开候选包版本可能不同。详细方案评审时应固定实际平台源码和消费者版本，再确定是否需要调整公开契约。本文不认定上述候选 API 已存在。

## 10. V1 范围与验证建议

### 10.1 最小范围

- SDK 提供 EditableText 声明和标准 App 编辑处理器。
- 统一 Text、可选 Diff、可选 App Feedback 的模型侧呈现。
- 当前目标地址及可信绑定、可编辑能力控制。
- 一个模型侧统一 Edit 入口，精确 old_text / new_text 替换。
- 复用现有 App Invocation、ToolResult 和业务状态重新发布。
- 通过示例证明直接生效和持久业务提案两条路径；审批规则仍由示例 App 自己实现。

暂不建设：通用文本数据库、通用表单引擎、通用审批状态机、Workflow Engine、富文本编辑器、光标/选区、Undo/Redo、正则替换、自动合并、多目标事务、实时协同和大文件分片编辑。不要求将现有 IDE、Memory、Office 的所有专用业务工具一次性迁移。

不是所有业务上的文本修改都适合统一 Edit。提交成果、发布制度、审核、发送消息、改变受信系统指令等具有独立业务语义，应保留专用、受授权的业务操作；可编辑草稿不隐含提交、发布或审批权限。

### 10.2 建议的最小验证场景

| 场景 | 主要证明 |
| --- | --- |
| 两个独立 App 同时存在 EditableText | 同一模型侧 Edit Tool 正确路由不同目标；没有跨 App 写错对象 |
| Memory 正文直接更新 | 基于原观察精确修改；正确持久化并刷新 View；不改变其他记忆字段 |
| 普通 Profile / 文档提案 | 通过 App 自定义审批分支接受修改；当前正式文本保持不变；平台统一 Diff，App 自定义进度提示 |
| 审批后或被退回 | 通过 App 的业务操作处理提案；正确展示当前正文、Diff、Feedback；重新打开 App 后仍可恢复 |
| 非法目标与并发冲突 | 伪造标记、不可编辑区域、关闭重开、旧授权、旧版本、目标歧义及不存在的原文均不能产生未经授权的写入 |
| 预算和数据转义 | 文本中的标签、Markdown、代码、换行和 Unicode 不破坏实际边界；大正文、Diff 和反馈有界 |
| 回执与恢复 | 已提交但刷新失败、未知结果、待审批和正式生效可区分；后续 Attention 不依赖原 Edit 调用存活 |

建议先用小型通用示例 App 验证平台契约，再迁移 Memory 正文；Office 的普通资料及审批场景作为消费者验证，不为了演示 P02 改造产品组织权限或引入平台级审批模型。IDE 现有能力保留，后续独立验证大文件、换行、文件版本和专业编辑功能的兼容性。

验收需记录真实模型请求所呈现的文本目标、实际调用路由、原始业务版本、操作回执与最终状态。先做确定性测试，再按授权决定是否进行真实模型验证。尚未验证的项目不得宣称已通过。

### 10.3 后续待决事项

1. SDK 声明的最小 API、文本 key 的语法/唯一性及与 Ref 的命名空间关系。
2. 可信绑定的最小实现：复用现有 View Tool / Ref 是否足够，以及是否必须扩展 Snapshot 与 adoption。
3. 统一 Edit 的公开名称、参数、跨 App 路由以及 managed execution 的原始执行归属。
4. Text / Diff / Feedback 的具体格式、可逆转义、比较基准标识、匹配规则和预算上限。
5. 通用回执最小语义与错误约定；保持 Tool 执行事实和 App 业务状态独立。
6. 对 Native、PTC、旧 SDK、既有 App 以及 P01 的兼容范围。
7. 实施批次、跨包契约测试与示例 App；根据真实需求再决定后续扩展。

## 11. 总结

EditableText 不是平台中的业务文本数据库，也不是强制所有 App 直接保存的 edit 方法。

它是 Agent 原生的语义交互组件：

- LLM 用同一方式阅读、定位、编辑文本。
- 平台提供一致、可信的 Text 和 Diff 呈现及统一编辑请求入口。
- App 决定能不能编辑、怎样生效、是否审批，并可高度自定义业务反馈。
- 编辑、审批、保存和正式发布的业务语义不被平台接管。

平台负责让 Agent 学会使用软件；App 负责决定使用软件之后发生什么。先将跨应用重复出现的文本编辑能力做成小而可靠的通用抽象，不提前构造通用组件体系或工作流引擎。
