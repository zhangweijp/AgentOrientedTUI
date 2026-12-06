# 当软件的用户不止是人类 —— 为 AI Agent 设计软件

## 构建一个 AOTUI App

从 Notes 示例开始，在真实的 Worker 中运行应用。仓库内的 App Builder 技能同样覆盖共享工具与类型化 Ref。[SDK README](sdk/README.md) · [Runtime README](runtime/README.md) · [App Builder skill](.agents/skills/aotui-app-builder/SKILL.md)

> 实验性项目。这个仓库用于研究、原型验证和内部探索，尚未达到生产可用状态，不应直接用于生产环境。

过去几十年，主流的交互式软件大多默认了一件事：用户是人。

这个前提塑造了现代 GUI：一种围绕视觉注意力、指针输入和持续局部反馈而优化的界面。

一旦主要执行者从人变成 LLM 驱动的 Agent，问题就不再只是“模型会不会调用工具”，而变成了：**什么样的界面，才能让 Agent 读懂当前状态、操作真实对象，并在状态变化时始终跟得上？**

`AgentOrientedTUI` 是对这个问题的一种回答。

## 核心想法

`AgentOrientedTUI` 是一种面向 Agent 的界面和运行时模型。

它不是为了暴露更多命令，而是想让 Agent 直接工作在 runtime 维护的当前状态上：持续存在的 `View`、可稳定解析的对象引用，还有始终和当前状态对齐的动作集合。

一句话说：

> **AgentOrientedTUI 想做的，是让 Agent 不用再根据历史输出来猜当前世界，而是直接在当前状态上工作。**

这篇文章想说明四件事。

第一，追加式 transcript 不是维护当前工作状态的好办法。
第二，面向 Agent 的软件需要显式的 `View`、引用和与状态对齐的动作。
第三，这会把交互从“累积结果”改造成“维护当前世界”。
第四，这个模型很有前景，但会立刻碰到失效、并发和上下文管理这些工程约束。

## 为什么追加式结果流会失效

如果把问题粗暴地理解成“CLI 对 GUI”或者“Tool Call 对非 Tool Call”，很容易看偏。这个框架太粗。

更深的限制其实出现在一种很具体的执行模式里：**工具结果不断被追加进上下文，变成历史观测；而这份 transcript 又被拿来临时充当当前状态，但系统本身并没有为 Agent 维护一个持续存在的工作对象。**

文件是最简单的例子。

假设一个 Agent 正在处理 `file.txt`。

在 `t1`，它执行：

```bash
cat file.txt
```

这时，上下文里多了一份文件内容。

在 `t2`，这个文件被编辑了。

世界已经变了，但之前的结果没有变。`t1` 的输出还留在上下文里，是一段“历史上没错、但现在已经过时”的观测。

到了 `t3`，Agent 再次读取文件：

```bash
cat file.txt
```

这时，上下文里有了同一个文件的两份快照：一份是历史的，一份是当前的。

问题不在于哪一份是错的，而在于 runtime 仍然没有明确维护“哪一份才是当前工作状态”。

在受控场景里，runtime 有时可以只根据 Tool Call 本身去更新它维护的状态。但一旦出现外部修改、formatter 改写、partial failure 或异步 side effect，这个前提就会变得不可靠。

真正的问题是：下一步行动只能有一份快照作为依据，但系统并没有显式维护这个事实。它只是又追加了一次观测。于是 Agent 得自己推断：

- 哪份已经过时
- 哪份才是当前版本
- 下一步该以哪份为依据继续行动

问题不在于这些工具做不了事。它们当然能做事。问题在于，动作执行和状态维护被混成了一件事，但它们其实不是一回事。

短任务里，这种设计或许还能撑住。任务一长，它就会变成结构性问题：

- 上下文不断堆积陈旧观测
- 模型越来越多地把 token 和注意力花在状态对齐上
- “当前状态”不再是系统维护的对象，而变成模型脑内的一种推断

所以真正的问题，不是“模型能不能发命令”。

真正的问题是：

> **工作继续往前走时，到底谁来维护当前状态。**

## 一个更小但关键的转向：File View

如果问题不在命令，而在状态连贯性，一个自然的转向就是：别把每次读取都当成一份新结果，而是把它看成对一个活着的当前对象的访问。

`File View` 的意义就在这里。

在典型的结果导向流程里，`Read File` 往往意味着：

- 读一次文件
- 返回文件内容
- 把这份结果追加进上下文

而在 `AgentOrientedTUI` 里，`Read File` 可以是另一件事：

- 打开一个 `File View`
- 让这个 `File View` 成为上下文里的当前文件对象
- 后续动作围绕这个对象展开、更新或关闭

例如，在 `t1`，Runtime 可以把以下视图作为一条 User Message 加入上下文。

```xml
<view view_id="file_index" view_type="FileDetail" app_id="ide_demo" app_name="system_ide">
  path: src/index.ts
  language: typescript
  dirty: false
  visible_range: 120-180
  content: ...
  diff_against: HEAD
</view>
```

该视图呈现当前文件状态。原生 `Tools` 提供当前可用的 `ide_demo-FileDetail-edit_file` 等工具及其参数 Schema。

这也意味着，它不需要每次都暴露整份文件快照。按任务不同，一个文件视图可以按行寻址、按片段暴露、带 diff 语义，也可以天然支持 partial edits，而不是默认整文件替换。

在 `t2`，Agent 调用编辑工具并收到操作收据。App 更新文件状态，下一轮投影使用同一逻辑 View 的最新快照。

- `content` 变化
- `dirty` 变化
- `visible_range` 可以移动
- `diff_against` 可以更新
- 可用动作跟着变化

到了 `t3`，如果这个文件已经不再相关，Agent 关闭视图，这个对象就可以直接退出上下文。

这当然解决不了所有问题。真实文件工作会遇到大文件、分页、diff、局部编辑、formatter 改写、并发修改，这些都会让模型复杂得多。实际系统里，一个文件视图很可能要暴露行区间、git 驱动的 diff，或者只暴露和当前任务相关的局部片段，而不是默认整文件快照。但这并不会削弱这个模型，反而说明被维护的对象本来就比“返回一坨结果”丰富得多。

> **面向 Agent 的界面原语，不一定非得是“返回结果”，也可以是一个指向当前对象的活视图。**

## 这不是什么

这不是在反对 Tool Call。
这也不是想把 GUI 的每个像素都序列化成文本。
它更不要求 runtime 在任意时刻完整镜像整个应用状态。

更窄也更关键的主张是：Agent 应该工作在被维护、可执行、与当前世界对齐的视图上，而不是从不断累积的历史输出里反推当前世界。

## 一个完整的交互模型：微信与 `JY Chen`

文件只是最小例子。真实应用里的交互更复杂，因为它不只是读取状态，还涉及对象选择、对象身份、动作可用性，以及跨视图的状态转移。

以下是一个概念性的消息应用，采用现行工具呈现和 Ref 调用格式。 [SDK README 与可运行示例](sdk/README.md)

假设用户说：

> 给 `JY Chen` 发一句“你好”。

对人来说，这件事几乎没有困难：

- 看联系人列表
- 找到 `JY Chen`
- 打开对话
- 输入“你好”
- 点击发送

人表面上是在点头像和名字，底层其实是在选中一个联系人对象、进入正确的会话上下文、带上消息路由信息，再暴露出当前状态下允许的动作。

对于 text-first 的 LLM Agent，尤其是缺少稳定 GUI 抽象的那类系统，这座桥往往并不存在。它也许能调用工具，甚至能看到像素，但这并不会自动给它一个稳定、显式的对象身份、状态迁移和动作可用性模型。所以，如果软件真的要面向这类 Agent，可用的前提就是把 GUI 里原本隐式存在的机制重新显式化。

通常至少要有 4 个原语。

### 1. View

先看 `View`。系统要先给 Agent 一个当前状态的 `View`：

```xml
<view view_id="contacts" view_type="ContactList" app_id="wechat" app_name="wechat">
  ## 联系人

  [联系人列表](contacts)

  - [Wills Guo](contacts[0]) — 在线
  - [Emma Chen](contacts[1]) — 离开
  - [JY Chen](contacts[2]) — 在线
</view>
```

这个 View 展示当前联系人及其 Ref。可调用的工具及参数由本轮 `Tools` 提供。

### 2. Reference

关键不只是名字，而是这种类型化引用：

```md
[JY Chen](contacts[2])
```

`JY Chen` 是可读标签。

页内标记 `contacts[2]` 与外层 View 的 ID 组成裸地址 `wechat.contacts.contacts[2]`。Native 调用在业务参数内填写地址，再在 `refSlots` 标记该位置。Console 在 `imports` 中列出 `wechat.contacts.contacts`，直接使用 `refs.wechat.contacts.contacts[2]` 作为普通业务值。

这一步把“看见一个名字”变成了“绑定到一个真实对象”。

如果没有引用，Agent 即使知道应用里有什么，也很难稳定判断某个动作到底该作用在谁身上。

### 3. Tool

Agent 根据本轮 `Tools` 里 `wechat-ContactList-open_chat` 的参数说明，选择联系人并打开对话。联系人列表是单实例 ViewType，传入业务参数即可。

```json
{
  "tool": "wechat-ContactList-open_chat",
  "arguments": {
    "args": { "contact": "wechat.contacts.contacts[2]" },
    "refSlots": ["contact"]
  }
}
```

Runtime 从调用绑定的观察中解析联系人 Ref，App 打开对应会话，Tool 返回操作收据。

### 4. State Update

这次转移之后，runtime 再暴露一个新的当前视图：

```xml
<view view_id="chat_jy" view_type="ChatDetail" app_id="wechat" app_name="wechat">
  ## 与 JY Chen 的对话

  - [当前会话](current_chat)
</view>
```

这时，`Tools` 提供发送工具。`ChatDetail` 可以同时打开多个页面，Agent 把目标会话页面的 XML ID 写进 `view_id`：

```json
{
  "tool": "wechat-ChatDetail-send_message",
  "arguments": {
    "view_id": "chat_jy",
    "message": "你好！"
  }
}
```

重点不在于界面是文本的。

重点在于：对象选择、状态转移和动作可用性都被显式表达出来，而且始终和当前视图保持对齐。

这也是 Agent-Oriented Interface 真正有意思的地方。

在 GUI 里，指针隐藏了对象选择，按钮隐藏了动作入口，界面刷新隐藏了状态迁移。

而在面向 Agent 的界面里，这些职责都必须被明确表达：

- `View` 暴露当前世界
- `Reference` 绑定目标对象
- `Tool` 请求状态转移或执行动作
- App 更新业务状态，Runtime 将已提交状态呈现为新的 View 快照

这不是给 Tool Call 再套一层壳。

它是在用“被维护的当前状态”，而不是“不断累积的历史结果”来重新组织交互。

## 最低运行时契约

这套交互由 Runtime 和 App 共同保证。

- Runtime 从已采用轮次的原观察解析 Ref，并检查来源页和接收页资格。采用下一轮后，旧轮次的后续调用和 Ref 解析资格撤销。
- Tool 声明参数接受的业务类型，Runtime 校验解析后的值。
- Runtime 根据 App 已提交的状态更新或撤销当前投影。
- App 对外部修改和并发修改作业务校验，并报告冲突及恢复方式。
- 普通工具调用仅向当次等待者直接交付有界结果；等待先结束或响应丢失后，Runtime 不提供通用历史 `readReceipt` 点读，结果不确定时应观察当前 App 状态或业务记录，切勿盲目重试。

### 个人 Desktop 信任与执行隔离边界

AOTUI 为每个 Agent 构建**个人工作桌面**（类似员工使用分配给自己的工作电脑），四层职责严格正交：

- **部署者 / 可信 Host**：分配工作目录、获准 App 清单、业务身份、最小必要环境变量/凭据、网络、执行后端与部署配额；模型无法通过 `system-open_app` 改写登记的 `modulePath`、`command`、`backend` 或凭据。
- **Runtime（含 Core 语义机制）**：仅启动可信登记的 App，严格绑定指定后端（命名后端不可用时直接 Fail-Closed 拒绝，绝不静默降级为内置 Worker/Command），维护 Turn / opening / Ref / `toolsEnabled` 交互资格与有界流控，并凭真实退出事件归还容量。Runtime 不承担组织 RBAC、文件/网络代理、凭据库或沙箱 DSL。
- **OS / Execution Backend**：提供物理级身份、文件、网络、进程树与资源隔离。**逻辑 Desktop ID 不是 OS 安全边界**：内置 `nodeWorkerBackend` 为同进程 Worker 线程（默认获得 `process.env` 副本），内置 `localCommandBackend` 默认继承宿主 `process.env` 且仅承诺直接子进程与 stdio 通道退出（不冒充任意脱离进程组的子孙进程树已退出）。跨不互信 Agent 或运行不可信 App 时，应优先将整个个人桌面或目标 App 放入成熟 OS/容器/VM 并通过 `AppExecutionBackend` 接入。
- **App / 业务服务**：负责领域权限、版本冲突、活业务状态持久化及自建业务子进程（如 `TerminalApp`）清理。`toolsEnabled: false` 是安装级业务工具/关页资格硬限制，不等同 OS 文件只读。
- **默认 App Wire Profile 与窄部署边界**：默认 Wire Profile 下，单 App 原始入站 Frame 与展开后 Draft 均约束在 `10 MiB` 紧凑 UTF-8 / `200,000` 节点 / `128` 深度内，首帧 `viewTypes` 声明约束在 `2 MiB` / `20,000` 节点 / `32` 深度内，业务 `ToolResult` 约束在 `520 KiB`（与 PTC Console `544 KiB` 管道帧对称），空载 `SnapshotStore` 保持默认 `64 MiB`，独立非 wire 本地 Core 仍受其既有 `96 MiB approx / 2M 节点 / 160 深度` 分配护栏与 Store 自身额度约束（仅不受默认 wire 上限束缚）。另需区分 PTC Console 子调用入参保留更窄的本地拷贝护栏（累计键/字符串 UTF-8 载荷 `128 KiB`、`5,000` 节点、`32` 深度，独立于 `run_code` `24 KiB` 代码、`128 KiB` `imports`、`544 KiB` 结果管道及 Native `32 MiB approx` 入参），大值可通过 Native 工具的 `refSlots` 传递。若部署方显式调窄 `worker.commandMaxLineBytes`（默认 `16 MiB`，范围 `1 B ~ 64 MiB`），Command 通道有效单帧与派发上限同步收窄。

## 这套模型改变了什么

如果应用按这种方式组织，变化就不只是“交互更干净一点”，而是整个工作模型都会跟着变。

### 1. 充血模型

文件、联系人、会话、任务、搜索结果都不再只是短暂经过上下文的数据 payload，而更像带状态、带行为、带生命周期的工作对象。

### 2. 状态驱动的推进方式

系统推进的基本单位不再是“再追加一条结果”，而是“当前状态被更新”。这会自然减少歧义、重复和 stale context。

### 3. 次级影响

状态驱动的界面还会自然带出两个实践后果。

第一，Agent 的下一步不必只由下一句用户输入触发。文件变化、诊断信息、任务迁移和外部事件，都可以成为有意义的输入。

第二，App 可以与 GUI 或其他界面共用底层业务服务，而 TypeScript SDK 将面向 Agent 的工作页面表达为 Markdown、Ref 与 Tool。

## 一个最直接的约束

但这套模型也有一个躲不过去的现实约束。它不是边角问题，而是这套模型“概念上成立”和“工程上可落地”之间最直接的张力之一。

### KV Cache 失效

这种界面希望上下文里的工作状态始终保持最新。那就意味着：视图会更新，旧状态会被移除，某些上下文块会被替换，甚至被重排。

而现代模型服务基础设施往往偏好相反的东西：稳定的前缀，以及尽可能高的 KV Cache 复用率。

这种张力不会直接否定这套界面模型，但它确实构成了一个非常现实的系统约束。

### 并发与外部修改

文件、任务和应用对象都可能在 Agent 行动之外发生变化。App 负责刷新业务状态、检测冲突并提供恢复方式。Runtime 保证观察与调用的来源绑定。

### 视图预算与上下文压力

打开多个页面会增加模型输入。App 负责页面展示范围和分页，Host 对包含页面、Tools、历史和预留输出的完整模型请求做预算，并决定是否采用该轮候选。

如果 Agent-Oriented Interface 最终要从一种设计想法走向基础设施，它就必须正面面对这些约束。

## 仓库导览

这份 README 主要聚焦于界面模型本身。如果你想进一步了解仓库结构、架构分层、技术栈和本地开发流程，可以继续阅读 [GUIDE.md](./GUIDE.md)。
