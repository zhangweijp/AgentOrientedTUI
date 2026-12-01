# SDK 作者合同、Ref 与 Schema

按评审优先级排序。此处记录已确认的目标设计或保持现状的决定；现行接口以实际 SDK 为准。

<a id="topic-06"></a>

## #06 · P1 · Ref 声明、发布、呈现与参数寻址

**状态：已确认；06A/06B 未实施、未验证，06C 保持现状、待合同回归验证。**
**决定：06A 方案 C（Frame 作用域声明，SDK Breaking Change）；06B 简化局部标记并彻底删除自动引用目录（负责人最新修订）；06C 方案 A（保留现有通用 Ref 传参）。**
**基线：`main@5a15b383c`。依赖 [#01、#02](protocol.md)、[#04](runtime.md#topic-04)，保持 [#05](#topic-05) 的 Context 作者合同。**

### 共同目标与必须保留的语义

Ref 是从原有效 Turn 选取只读 JSON 数据的原语，同时支持对象选择（如从任务列表选中真实业务对象）与跨 App 无预先约定的数据传递（如 Browser 的 public 正文传给 IDE 普通字符串参数）。不是数据库全局 ID、永久地址、业务授权凭证或新对象存储。Runtime 校验原发布来源、scope、实际消费者授权、原接收身份、必要的名义类型和最终业务结构；App 仍复核当前业务对象、版本及权限。

保留 private/protected/public、原观察冻结值、整值/数组元素/对象字段路径、独立的 refType/itemType、refParam 对真实已发布来源的要求、获准原 Ref 数据在源 App/页关闭后按现有 Turn 合同处理，以及 #02 的实际展开资源保护。禁止将作者便利或呈现标记变成新授权来源。以下三个子议题独立决定，不捆绑修改 Core 引用原语。

### 06A · SDK 作者合同：Frame 作用域声明（方案 C）

#### 问题与根因

当前作者用 ref()/arrayRef() 声明数据，formatRef() 生成局部标记，再手工将 PublishedRef 对象放入 Frame 的 refs 数组。Planning 的复杂列表辅助函数需要 refs.push() 来同步正文标记与发布集合；遗漏注册即可生成看似存在但未实际发布的引用。这是多处维护同一事实的结构性风险，尚无真实 Agent 错误频率统计。arrayRef() 本质是 ref() 加数组校验，Core 并没有另一套 ArrayRef 执行模型。

证据：[SDK Ref 作者入口](../../sdk/src/app-factory/refs.ts)、[Frame 构建和捕获](../../sdk/src/app-factory/createApp.ts)、[Planning 列表](../../demo-apps/planning-app/src/tui/PlanListView.ts)、[Planning 详情](../../demo-apps/planning-app/src/tui/PlanDetailView.ts)、[SQLite Work Items](../../demo-apps/sqlite-work-items/src/index.ts)、[双文件示例](../../sdk/examples/files/author-plain.ts)。

| 备选方案 | 设计 | 结论 |
| --- | --- | --- |
| A | 保留 ref/arrayRef/formatRef/refs 数组 | 不选；独立发布集合需手工同步 |
| B | 保留 refs 数组，作者直接构造局部 Markdown | 不选；没有解决漏注册，并增加手工转义 |
| C | frame 同步回调中的 ref 自动注册，返回局部 link 方法 | 已确认；从正式作者路径消除手工发布列表，保持 Markdown |
| D | JSX、结构化 Markdown、内容树 | 不选；没有必要重建渲染系统 |

#### 已确认目标合同

- 普通无 Ref 页面继续 `page.frame({ body, name?, context? })`，Context 按 #05 仍为必填或缺席，静态页保持原 frame()。有 Ref 页面通过 `page.frame(({ ref }) => ({ body, name?, context? }))` 同步构建；ref(id, value, options) 注册到当前唯一 Frame 的临时集合，返回可生成 Markdown 局部标记的轻量作者侧值。二者生成同一个 Frame 合同，不是两套执行或所有权模型。
- 统一普通与数组 Ref 的作者入口为作用域内 ref()；删除 SDK 根入口的独立 ref/arrayRef/formatRef 以及作者手写 refs[] 的发布方式，不长期保留双轨。保留底层 Frame 的实际 refs 数据结构、纯 JSON Schema 与值、scope/refType/itemType，外部 Command App 不需要实现 TS 回调或 link 方法。仍可只声明 Ref、不在正文内联；删除自动目录后，App 通过业务正文表达希望 Agent 发现的引用，已知地址的合法用法及 Host 元数据不受影响；一个声明可生成多个标记且不重复注册或复制值。根/元素引用的 label 由作者提供。
- **补充一：同帧重名 fail-fast。** 同一次 frame 回调中第二次注册相同本地 Ref ID，必须立即同步抛出明确含 ID 的错误，不覆盖首个注册、不默默合并。不同 View 或不同次 Frame 的同名本地 Ref 按原作用域正常处理。构建失败或提交失败不安装部分 Frame、不推进错误的打开身份；本次临时收集不污染下一帧。保留接收端对不合法/重复底层 Ref 的独立校验。
- **补充二：作用域逃逸保护。** 注册函数只在该次同步 frame 回调的实际执行期间有效，回调正常返回、抛错或返回不允许的 Promise/异步结果时立即关闭该作用域；任何以后通过闭包、微任务或其他方式调用原 ref 注册函数都明确报错，不能修改已经构建的 Frame 或下次 Frame。注册集合仅属于本次 Frame，不挂在 ViewHandle/App 长期状态上。无需新增公开 Builder/Session/Registry；作用域检查不是异步渲染机制。生成的 Markdown 字符串仍是普通数据，不承诺追踪作者手写或缓存的所有标记。
- **补充三：数组索引类型约束与组合。** 返回值的 `link(label)` 适用于所有 Ref；`link(label, index)` 仅对编译期可确认的数组 Ref 开放（保留 readonly array/tuple 与 Schema/实际值推导能力）。非数组传 index 必须在 TS 编译期失败；JS、类型断言及宽泛类型仍由运行时检查实际数组、整数索引及存在的元素，明确拒绝非法索引。导出作用域 ref 函数类型供辅助函数显式接收，避免依赖外部闭包维护数组；具体类型名在实施时确定。不能为此引入复杂类型系统、强制类型断言或丢失原 Schema 对值的类型检查。
- 继续保持现有同步完整 Commit、真实 JSON 数据复制/冻结、Schema 与值校验，及 #01 的固定行为/私有 Context 合同。不得仅凭生成标记判定引用真实有效；原始 Markdown 不解析为发布声明。作者应基于同次业务数据生成正文和 Ref，SDK 不尝试猜测任意字符串或可变业务数据的语义。

#### 理想态与示意（非当前 API）

```ts
page.frame(({ ref }) => {
    const items = ref('tasks', tasks, {
        scope: 'private',
        itemType: 'Task',
        schema: TaskListSchema,
    });
    return {
        body: tasks.map((task, index) =>
            '- ' + items.link(task.title, index)
        ).join('\n'),
    };
});
```

同一声明自动归入本次 Frame；根引用可用 items.link('全部任务')。复杂页面可把 ref 作为类型明确的入参传给纯辅助函数；迁移 Planning、SQLite 等真实作者，保留可组合性。不得将回调保存为长期 render 或运行时隐式重执行。此项收益为候选架构的预期，尚未实现或盲测。

### 06B · 模型呈现：仅保留局部标记，删除自动引用目录

#### 问题、方案与根因

当前 formatRef 根标记类似 `[当前计划](private plan: Plan)`，数组元素类似 `[任务](tasks[0])`；Runtime 又根据实际选择附加 Available references，包含 scope、完整地址、根类型或结构、itemType。根标记重复元数据，而多实例 View 最终 view_id 在 Commit 时才分配。强制作者在正文内写完整地址会迫使提前分配身份或进行二次渲染/字符串替换。大量数组元素重复完整共同前缀可能增加 Token，不是已经测得的节省。现有 View XML 已提供 app_id、view_id，正文局部标记足以表达完整地址所需的其余部分。

证据：[View Message](../../runtime/src/adapters/view-message.ts)、[Desktop Presentation](../../runtime/src/adapters/desktop-presentation.ts)、[默认模型指令](../../runtime/src/adapters/system-instruction.ts)、[SDK Frame Handle](../../sdk/src/app-factory/createApp.ts)。

| 备选方案 | 结论 |
| --- | --- |
| 保持现有根标记和尾注 | 不选；重复元数据 |
| 内联完整地址并删除尾注 | 不选；身份分配耦合、数组前缀重复 |
| 简化根/元素局部标记、保留统一真实目录 | 曾确认，后经负责人明确修订废弃；XML 身份与局部标记已足以构造完整地址，无需再列举 |
| 简化局部标记、彻底删除自动尾注 | 最终确认；不保留 Available references，也不改名为 Refs 或移到其他自动生成的目录 |
| 扫描或重写正文推导引用 | 不选；增加 DSL/渲染职责，可能形成错误授权 |

#### 已确认目标合同与理想态

正文保留普通 Markdown，根标记统一为 `[当前计划](plan)`，元素为 `[任务](tasks[0])`，label 按既有必要转义规则处理。标准 View 呈现不再追加任何自动生成的引用目录；不把原目录重命名、移到别处或引入新的发现工具/元数据尾注作为补偿。Agent 根据当前 View XML 的 app_id、view_id 与正文中的本地 Ref ID/路径，使用 #06C 已确认的完整 $ref.app_id.view_id.ref_id 地址。同步更新现有模型指令、SDK/Runtime 使用文档及示例，取消对 Available references 的依赖。示意：

```xml
<view app_id="planning" view_id="detail" view_type="PlanDetail" app_name="Planning">
- [实现 Runtime](tasks[1])
</view>
```

对应完整地址为 `$ref.planning.detail.tasks[1]`。不在正文内重复长全局前缀，不提前分配 View ID，不扫描或重写任意 Markdown，不做二次渲染，不新增渲染树或寻址规则。

删除的是模型 View 消息中的自动目录，不是底层 Ref 声明、scope/refType/itemType/valueSchema、冻结值、Host 的只读 Ref 元数据及其显式选取、消费者授权或实际解析检查。保留现有 inspect_ref 的 Schema/获准 public 值读取及 Console 已有数据传递能力，不为此新建发现机制。取消目录后，不承诺 Agent 可从 View 自动发现正文未表达的 Ref；App 作者在业务相关的位置通过局部标记或必要的普通 Markdown 说明表达希望 Agent 使用的数据，在有需要时说明用途、范围及类型。不要求所有 Ref 都生成 link，已知地址的合法用法仍按原合同处理。没有自动展示 scope/类型的重复尾注是这一减法的明确取舍，实际模型准确率与 Token 以对照测试验证。

正文标记只辅助 Agent 关联对象，不承载授权；完整地址也不是权限凭证。#04 的明确实际选取及原 Turn 资格、原 App/页身份、scope 和消费者约束不变。Host 依据真实观察与策略选取实际请求的 Ref，不以正文入选或存在某字符串自动扩大资格；不因取消目录放松选择，也不扫描正文反向推导授权。未授权、折叠、过滤、撤权或未采用的标记必须仍按原合同拒绝。App 自己编写的业务内容不被框架删除；标准呈现不自动附加原目录或替代目录。

### 06C · 参数寻址：保留现有通用 Ref 传参合同（方案 A）

#### 问题与根因

现行普通具名参数及直接数组元素同时可接字面值或以 $ref. 开头的完整地址；通过多一个 $ 区分原始字面字符串，嵌套 JSON 不递归解释。模型 Schema 呈现需要兼容地址备选、const/enum/default 字面转义等逻辑。确有复杂度，但普通 string/object 等兼容参数可直接接受来自其他 App 的获准数据，是基础设施组合能力，而非必须预先声明某一 App/业务名义类型的专用接口。

证据：[Ref 地址规范](../../core/REF-ADDRESS.md)、[Ref 路径](../../core/src/tool/ref-path.ts)、[参数解析](../../core/src/tool/snapshot-value-arguments.ts)、[模型 Schema 投影](../../runtime/src/adapters/tool-projection.ts)、[跨语言 Ref 向量](../../core/src/tool/ref-conformance-vectors.json)。

| 备选方案 | 结论 |
| --- | --- |
| A 保留现有 $ref. 与 $$ref. 转义 | 已确认；兼容现有普通参数及 refParam，保留紧凑调用结构 |
| B 仅 refParam 可解析引用 | 不选；普通工具不再自动消费兼容数据，损害无预先约定的跨 App 组合 |
| C 特殊 JSON 对象表示引用 | 不选；任意业务对象仍可能与保留形状冲突，需额外规则与 Schema 扩展 |
| D 独立 refArguments 绑定 | 不选；增加参数路径、冲突、数组位置、最终校验与调用表达。把原必填输入移到绑定字段会与原 required 冲突；简单地放宽为可选会削弱约束，若保留准确约束则需要额外联合/条件或适配机制并验证 Provider 兼容性。不是断言所有 Provider 必然不能表达，亦未实测准确率变化 |

**已确认目标合同：** 保留原 $ref.app_id.view_id.ref_id 地址及既有路径语法、普通槽位的字面/引用双用、直接数组元素解析、逐一转义和非递归嵌套语义；保留 refParam 的名义来源要求及最终业务 Schema 校验。普通工具仍可接收兼容 public Ref，而不用预先知道来源 App。Native Tool、Console、inspect_ref、直接 Host 调用按既有语义一致。非法引用或类型/资格不匹配明确拒绝，不自动当字面量、不重试其他解析模式、不用最新 Snapshot 兜底。现有资源/地址防护在 #02/#07 按真实必要性复核，不借本议题新增或冻结人为容量配额。

### 共同验收条件（尚未执行）

| 场景 | 必须满足 |
| --- | --- |
| 普通与静态 View、Context | 原无 Ref 简洁写法及 #05 类型保证保持 |
| 一次声明多个标记 / 无内联标记 | Ref 仅发布一次；根与元素可选择；无内联标记仍可发布，已知地址按授权使用；正文未表达的 Ref 不承诺自动发现 |
| 同帧重名 | 第二次声明立即同步报错、无静默覆盖；跨页/跨帧合法同名不受误伤 |
| 作用域逃逸 | 正常返回、抛错、非法异步返回后旧 ref 注册函数均失效；迟到调用不污染新帧 |
| 构建/Commit 失败 | 无部分安装、无残留临时 Ref、原身份及实际业务事实按原合同处理 |
| 类型与索引 | 数组/readonly tuple 可 link(label,index)，非数组编译期报错；JS/越界/非法索引运行时拒绝；导出 ref 函数类型可供辅助函数组合且保留 Schema 推导 |
| 局部标记与无目录呈现 | 根/元素标记保持简洁；无自动 Available references/Refs 或移位替代目录；Agent 由原 View XML 身份与局部标记构造完整地址；特殊 label 正确转义；不扫描/重写正文 |
| 未授权 / 折叠 / 撤权 | 标记或地址不能恢复未获准资格；明确实际 Turn 选择、scope/消费者规则及真实身份不削弱，不因取消目录自动扩权 |
| 跨 App 普通参数 | 兼容 string/object/array 等数据不需预先约定来源类型；最终 Schema/业务权限准确 |
| refParam 与路径 | 名义类型、根/元素、子路径、顺序、重复、可选缺席、字面 $ref./$$ref.、嵌套 JSON 按既有规范回归 |
| 原 Turn 与来源关闭 | 原冻结值、实际接收身份、真实授权和在途执行保持；#02 展开放大受真实资源保护 |
| SDK/外部 App/Host 迁移 | SDK 单一作者入口；底层 JSON Ref 合同不要求 TS builder；Native/Console/stdio 等按原语义；系统指令与文档不再依赖 Available references |
| Agent 作者与使用盲测 | 对照真实 Planning/SQLite/双文件 App 的首次正确编译与行为、漏注册/修复成本；模型地址准确率、任务成功率及实际 Token，不凭代码行数或主观外观宣称收益 |

本轮仅确认设计，未实施 SDK Breaking Change 或呈现优化，未重新运行合同测试、类型探针、消费者迁移和 Agent 盲测。[#07](#topic-07) 已确认随 #01/#02/#04/#06 迁移收敛校验职责；本地唯一权威深捕获在 Core Producer，不假定所有防御代码都可以删除。

---

<a id="topic-07"></a>

## #07 · P1 · 重复校验与防御性复杂度

**状态：已确认；作为 #01/#02/#04/#06 实施的统一收敛准则，未实施、未验证。**
**决定：方案 C（按真实所有权及权威边界收敛校验），不单独立项大重构；附本地唯一权威捕获及跨 SDK 副本重捕获默认删除两项约束。**
**基线：`main@5a15b383c`。依赖 [#01、#02](protocol.md)、[#03](core-semantics.md#topic-03)、[#04](runtime.md#topic-04)、[#06](#topic-06)。**

### 问题与根因

现行本地 Ref 发布链中 SDK capturePublication/createRefCapture 已复制并校验实际值，Core commitAppFrame 又复制 Ref，capturePreparedSnapshot 再捕获完整内部 Snapshot 并编译/校验 Ref Schema 与值。Runtime 接收回复已经通过 captureExecutionReply 捕获 JSON，frameData 仍再遍历通用 JSON，内部 Snapshot 接纳再次捕获和校验。固定 Tool Schema 现有部分缓存，但仍有展开、复制和内容比对。部分重复来自即将废弃的逐帧行为绑定、逻辑容量及逐样本所有权合同，不应先优化旧架构。

证据：[SDK Ref 捕获](../../sdk/src/app-factory/refs.ts)、[SDK Frame](../../sdk/src/app-factory/createApp.ts)、[SDK ViewType](../../sdk/src/tools/view-type-tool.ts)、[Ref Capture](../../core/src/snapshot/ref-capture.ts)、[Producer Commit](../../core/src/projection/coordinator.ts)、[Snapshot 校验](../../core/src/snapshot/validate-snapshot.ts)、[Tool Schema 编译](../../core/src/tool/tool-parameters.ts)、[执行消息捕获](../../runtime/src/adapters/worker-message-capture.ts)、[Runtime Receiver](../../runtime/src/adapters/snapshot/receiver.ts)、[调用受理](../../core/src/invocation/app-interaction.ts)、[重入/非法数据测试](../../core/src/projection/phase1-contract.test.ts)。

根因是同一事实在多个内部处理阶段重复建立保证，而非使用某个 JS 原语本身有错。不可变数据的静态合法性可以被继承；可变化状态的时效性不能被继承。实际跨执行环境、不同所有者或新的外部输入仍需独立验证。trusted App/Host 不是 hostile-JS 沙箱，也不代表可跳过数据/身份/授权合同。长期收益来自删除失去职责的路径、复用所有者已拥有的数据，并保持必要保证；不凭 LOC 或 if/WeakMap 数量判断。

### 备选方案

| 方案 | 设计 | 结论 |
| --- | --- | --- |
| A | 保持当前层层检查 | 不选为长期方向；有明确重复处理路径，但未验证每处删除安全性 |
| B | Core 全面信任 SDK 或 TypeScript 类型 | 不选；绕过低层入口、外部 App、自定义后端与运行时数据合同 |
| C | 每个事实在权威边界验证，内部复用已捕获数据，动态事实按需复查 | 已确认；随实际架构迁移同步清理 |
| D | ValidationManager、TrustedDataRegistry 等通用认证平台 | 不选；增加无独立业务价值的抽象及认证状态 |

### 已确认收敛准则

- 优先随 #01 固定 ViewType 行为、#02 去人为业务配额、#04 统一 Turn、#06A 作用域 Ref 删除原机制所需防御，不提前独立重构将消失的路径。#03 单在途及 #05 类型作者合同不削弱。
- 保留权威外部入口对纯数据、字段结构、getter/隐藏属性、循环、稀疏数组、JSON 语义、Schema、真实身份与来源的必要校验。不能因 trusted 作者或 TS 类型放弃。已由同一所有者捕获、验证且不可变的内部数据不再无意义地反复遍历、深复制或重验。普通 Object.freeze、Object.isFrozen、类型断言、外部自报“已验证”均不是权威捕获证明。
- **补充一：本地唯一权威深捕获归 Core Producer（落点 A）。** #06A 的 frame 作用域 ref() 仅负责注册与轻量作者诊断（ID/同帧重名、scope/必要声明形状、link 索引及作用域失效）；不预先深复制/深冻结实际业务值，不在 SDK 重复执行实际 Ref Schema 验证。Core Producer 的 commitAppFrame 或随 #01 收敛后的等价唯一完整提交入口，负责捕获本次实际完整 Frame 的原始作者数据、必要 JSON/Schema 校验、深复制与冻结。目标是每份实际 Ref/Context 数据在本地提交的同一权威路径仅深拷贝一次，复用自有不可变结果安装，不在 SDK→Core→本地 Snapshot 的内部路径重复全量捕获。Schema 编译/规范化、实际值约束验证及必要引用关系/资源检查仍需执行，不将“一次深拷贝”曲解为任意 Schema 都只能访问数据一次；不为追求单遍代码结构手写替代通用 Schema 验证器。Ref Schema 的实际输入及值须在权威边界一致捕获；不得因延迟到 Commit 而让原已提交的数据被后续修改。捕获所有待提交业务数据后才调用 enabled 等外部回调，保留重入保护、原子安装和真实失败恢复。不同执行环境的接收方独立捕获，不能把本地一次拷贝解释为全系统零拷贝。
- 固定 ViewType/Tool Schema 在实际注册或首次接收声明时建立结构保证及编译结果；后续 Frame 仅提交实例数据、当次资格与 Context，关联原固定声明，不重复传输/展开/编译不变的定义。Ref 可逐帧提供变化的 Schema/值，必须校验实际声明和值；不信任作者提供的缓存身份。复用现有不可变编译结果和简单调用关系，不增设 Schema Registry。
- 跨真实执行环境由 Runtime 权威接收入口独立校验通道、协议身份、JSON 与语义，覆盖 Node Worker、Command、自定义后端及所有受支持低层入口。已捕获的 JSON 树后续可直接进行独立的 Frame/声明/身份语义检查，不再重建同一 JSON 保证；不同实际资源限制仍各自保护，不把 #02 的配额删除变成无界分配。
- 保留外部调用参数、原 Turn/Ref 来源和消费者授权、业务 Schema 与实际业务校验的独立职责。异步授权、可重入外部回调、App 关闭/重开、Turn 退休、等待结束等改变时效性的边界，须在实际派发/安装前复核当前资格、原打开身份、单在途、防重及生命周期；不把此类复查视为静态重复。#01 禁止重跑最新 enabled 替换原资格仍有效。
- **补充二：默认删除跨 SDK 副本重捕获。** 随 #01 固定行为注册，默认删除 `Symbol.for('@aotui/sdk/view-type')` 的同版本多副本行为/活闭包重捕获分支；优先由可组合 App 包的 peerDependencies 与包解析/安装约束共享匹配的 SDK 实例。peerDependencies 本身不保证任意部署只有一个物理副本；须通过实际多包安装/导入测试验证。只有受支持真实消费者证明该方式不能覆盖必要组合需求时，才重新评审最小支持，不自动恢复旧魔法路径。不据此一刀切删除所有 Symbol/WeakMap；真实框架身份、必要编译复用和实际模块边界错误识别可保留。
- 删除已退役协议特有清理责任（如非法回复提取身份仅用于释放 Producer 历史 Sample 的路径），但保持真实请求关联、等待结算、诊断、通道/退出及资源保护。不能把错误或未知结果伪装为成功，不新增回退、自动重试或备用执行路径。
- 不引入通用 ValidationManager、TrustedDataRegistry、TrustedJson/ValidatedObject 公共包装、通用认证缓存、SchemaValidationPipeline 或 Validator DSL。优先通过删除无用状态、收敛现有内部调用关系与简单复用解决。

### 理想态

SDK 同步 Frame 表达及轻量作者诊断 → Core Producer 一次权威捕获/验证、在冻结数据上计算当次资格并原子提交 → Transport 保护真实消息 → Runtime 独立接收、验证及拥有原观察 → 内部复用已拥有的不变数据 → Invocation 检查真实授权、参数与派发时效 → App 验证当前业务事实。必要深捕获按实际所有者边界发生，不在同一所有者的内部链路重复执行。固定行为注册及真实资源生命周期自然收敛，不建立通用校验框架。

### 验收条件（尚未执行）

| 场景 | 必须证明 |
| --- | --- |
| #01/#02/#04/#06 迁移 | 无已退役路径的防御残留，不提前优化废弃结构，不新增兼容双轨 |
| 本地大 Ref/Context | SDK 不深复制业务值；唯一 Core Producer 深捕获、实际值校验与冻结，后续内部不再全量复制/重验；以实际调用/分配测量证明 |
| 固定 Tool Schema 多次提交 | 注册/首次接收建立保证，后续 Frame 不重复编译/传输不变定义；Ref 变化仍正确校验 |
| 作者数据后续修改、getter、循环、非 JSON | 已提交观察不变；必要入口拒绝非法值，避免意外 getter 副作用；不把普通冻结或 TS 当作认证 |
| enabled、Builder 或 Policy 重入 | 捕获同源数据，失败不安装部分 Frame、不推进错误身份；无错误派发 |
| 所有后端非法消息 | 独立拒绝不合法 JSON/声明/来源/身份，不能绕过权威接收入口 |
| Host 伪造选择/Ref 来源/身份 | 不产生新资格；#04/#06 授权与普通字面量语义不弱化 |
| 异步授权后及派发前 | Turn 退休、App/页面重开、并发 Busy、超时等变化按真实时效拒绝；不使用最新 Context/资格兜底 |
| 防重、真实收据与释放 | 原调用不重复执行；等待结束与实际终结区分；关闭/迟到资源按合同处理 |
| SDK 多包消费 | 实际 peerDependencies 与安装解析组合测试；默认移除跨副本重捕获；若有不能覆盖的真实必要场景回到评审 |
| 对照测量 | 本地 JSON 深拷贝次数、实际 Schema 验证/编译、峰值内存、Commit/Observe 延迟及完整合同回归；不按 LOC、WeakMap、if 计数证明收益 |

本轮只确认收敛准则与两个补充约束。已静态追踪相关路径和测试定义，未实施迁移、未运行完整回归/性能测试。具体删除清单随实际迁移确定，不承诺所有检查均可移除。[#08](#topic-08) 已确认标准合同与第三方依赖边界。

---

<a id="topic-08"></a>

## #08 · P1 · JSON Schema 规范及第三方依赖边界

**状态：已确认；保持当前验证实现和受支持子集，明确防债与退出条件；后续依赖清理未实施，完整合同回归未执行。**
**决定：方案 D（标准公共合同 + 有限子集 + 可替换实现），现阶段保留方案 A 的 TypeBox 实现，附三项防债约束。**
**基线：`main@5a15b383c`。依赖 [#01/#02](protocol.md)、[#06](#topic-06)、[#07](#topic-07)。不改变 [#05](#topic-05) 的 Context 合同。**

### 问题、根因与证据

作者声明、Core 实际业务 Schema、Host/Adapter 模型侧 Tool Schema 各有独立职责。#06C 通用 Ref 传递要求区分模型生成的地址与最终业务值；不能简单合并两层 Schema。真正长期风险是让第三方库内部实现成为跨语言或永久作者合同，而不是使用第三方库本身。

Core 当前依赖并 bundle TypeBox 1.4.3，补丁修复 minLength 32 位左移溢出，构建前运行 verify-typebox.mjs。已实际验证当前安装版本通过此守卫。SDK schema-export.ts 维护 TYPEBOX_KINDS、隐藏 ~ 元数据、旧 Tuple 转换等逻辑，schema-types.ts 还有作者类型推导特化。IDE、Terminal、Planning、Lite Browser、SQLite Work Items 等实际 App 使用 TypeBox；当前安装的 1.4.3 普通 Type.Object 样本没有 ~standard 导出，Tuple 仍使用 items 数组/additionalItems，不能假设直接删除适配不影响消费者。

证据：[Core 依赖](../../core/package.json)、[补丁](../../core/patches/typebox-1.4.3.patch)、[回归守卫](../../core/scripts/verify-typebox.mjs)、[Core Schema](../../core/src/tool/tool-parameters.ts)、[SDK 导出](../../sdk/src/tools/schema-export.ts)、[SDK 类型推导](../../sdk/src/tools/schema-types.ts)、[refParam](../../sdk/src/tools/view-type-tool.ts)、[独立合同向量](../../core/src/tool/schema-contract-vectors.json)（17 个 Tool Schema、18 个 Value Schema）、[SDK 导出测试](../../sdk/src/tools/schema-export.test.ts)、[模型 Schema 投影](../../runtime/src/adapters/tool-projection.ts)、[Provider 能力检查](../../agent-driver-v2/src/core/provider-tool-schema.ts)。

### 备选方案

| 方案 | 设计 | 结论 |
| --- | --- | --- |
| A | 原样保留 TypeBox 与特化适配作为长期策略 | 不选为永久策略；当前实现暂保留 |
| B | 立即换成熟 Validator 并删除 TypeBox 特化 | 不选；未证明替换收益和无损迁移 |
| C | 自己实现完整 JSON Schema 或参数 DSL | 不选；超出内核职责，扩大长期维护负担 |
| D | 标准合同、有限子集、依靠独立测试保证可替换 | 已确认；现阶段保留 A 的验证实现，不新增 SPI |

### 已确认合同与三项防债边界

- 跨语言合同采用 JSON Schema 2020-12 的明确受支持子集及现有 Ref 约束，不宣称实现全部标准，不创建专用参数语言。保留现有基本类型、properties/required、布尔 additionalProperties、items/固定元组、enum/const/anyOf 及已支持的字符串、数组、数值范围。Tool 根是具名参数对象，缺省 additionalProperties:false 是 AOTUI 的作者约定，不是标准默认。缺席与 null 区分，不自动填充 default，不做业务值转换。不支持的关键字明确拒绝，不静默丢弃；有真实共同需求才逐项扩展。
- **补充一：停止扩大 TypeBox 作者耦合。** SDK README、公开核心示例、Agent Builder Skill 默认 Plain JSON Schema（TS 可用 as const 保留推导），其次 Standard JSON Schema v1 输入导出 draft-2020-12，再次现有 TypeBox 便利（维护期）。不为新示例新增 TypeBox 依赖或专用适配；存量消费者现阶段继续可用，不强制无证据的大迁移。第三方 transform/refinement 等未导出的业务检查归 App。
- **补充二：Wire 与作者内部技巧严格分离。** 跨语言 Schema 合同仅包含上述受支持标准关键字与两项显式扩展 `x-aotui-ref-kind`、`x-aotui-ref-value`（refParam 的真实名义来源及解析后值约束）。~kind、~optional、~readonly、~unsafe 等作者库类型见证/元数据在 SDK 导出边界消化，不进入 Core 公共 Schema 或 App/Host Wire；Standard JSON Schema 接口对象本身也不进入 Wire。注意这是 Schema 节点元数据的规则，不是删除业务 JSON 任意 ~ 前缀键：properties 中合法的业务字段名以及 const/enum/default 的字面值必须原样保留。保留 refParam 名义来源与最终值校验，禁止将 ~unsafe 当作公共标记。
- **补充三：明确 TypeBox 作者适配退出条件。** 当上游原生提供实际可用的 Standard JSON Schema v1 输入导出，且必要的现有声明、可选字段、嵌套/元组及 refParam 组合通过真实消费者和合同回归；或存量 App 已迁移到 Plain/Standard、不再依赖特化，则直接删除 TYPEBOX_KINDS、库特有隐藏元数据解析、旧 Tuple 转换及无职责的类型技巧，不保留兼容双轨。仅出现接口名不证明无损退出条件已满足。这是 SDK 作者适配的退出条件，不自动要求同时替换 Core Validator。
- Core 暂保留经过验证的 TypeBox 实现、必要补丁及构建守卫。升级/替换、移除补丁前须验证独立合同向量、Unicode 长度溢出及受支持语义。库内部对象、错误类型及版本不得变为协议。可替换不等于提前新增公共 Validator SPI、SchemaManager、Schema Registry 或插件机制，不自己实现完整 Validator。
- 继续不支持 pattern 等任意正则执行关键字，短正则也可能严重回溯。不引入正则分析器、超时 Worker、调度器或正则 DSL。App 按业务需要实现安全格式校验；不禁止普通业务字段名 pattern。复杂组合、外部 Schema 加载等按实际需求评审，不提前纳入。
- 保留实际业务 Schema 与模型生成 Schema 的独立职责：#06C 普通兼容 Ref、refParam、字面转义、原接收页及最终业务校验不削弱。Provider/strict 编码能力由 Host/Adapter 检查实际请求，明确报告不兼容，不静默删除业务规则、不把缺席改成 null、不自动降级或为未实际提供的能力扩大 Turn 资格。Core 不永久固化单 Provider 的限制。
- 当前 24 深度/5,000 节点/64 KiB 等 Schema 限制按 #02/#07 审查；保留真实解析、编译及验证资源保护，不固化人为公共业务配额或盲目删除实际保护。不新增 Schema Budget Manager，固定 Tool 声明在注册/首次接收时建立保证，不逐 Frame 重编译。

### 理想态

App 选择 Plain JSON Schema 或标准可导出库 → SDK 输出规范 JSON → Core/Runtime 使用经过合同验证的实现校验业务 Schema → Host 按真实 Ref 和 Provider 合同生成模型 Schema、采用实际选择 → Runtime 校验解析后的业务参数。作者库和内部 Validator 可以演进而不改变跨语言合同。

### 验收条件（完整验收尚未执行）

| 场景 | 必须证明 |
| --- | --- |
| 新作者和示例 | Plain 为默认范式，类型推导及实际行为正确，不新增 TypeBox 作者依赖 |
| Standard JSON Schema | 实际导出输入方言、约束准确，无库内部回调进入 Wire |
| 现有 TypeBox 消费者 | optional/readonly、Tuple、refParam、根/元素及嵌套语义不静默丢失 |
| 跨语言 Schema | 仅规范支持关键字及两项显式 Ref 扩展，无作者元数据泄漏；保留真实业务键和值 |
| Validator 升级/替换 | 独立 Tool/Value 向量、长度溢出/Unicode、缺席/null、危险键与合法/非法值回归 |
| 不支持关键字 | 明确定位诊断，不忽略 pattern 等约束，不误伤业务同名键 |
| Ref 与 Provider | 真实来源、名义与最终 Schema 不削弱；模型编码差异不改变业务合同或扩大原资格 |
| 实际资源保护 | 解析/编译/验证有真实资源保护；随 #02/#07 消除无职责的重复核算 |
| SDK 特化退出 | 上游标准导出实际可用或必要消费者迁移；类型、运行、协议回归后删除旧特化，无双轨 |

本轮确认策略和三项防债边界。已执行当前 TypeBox 补丁守卫及最小作者库形状检查；没有运行完整 Schema 回归、替代实现比较或真实消费者迁移。不宣称依赖清理已经完成。[#09](presentation.md#topic-09) 已确认 Presentation 字符域边界。

---

<a id="topic-05"></a>

## #05 · P2 · ViewType Context 声明与类型推导

**状态：已确认，保持现有 SDK 作者 API；无 SDK Breaking Change；完整合同验收尚未执行。**
**决定：方案 A，不为消除双括号引入新类型机制；附两项补充约束。**
**基线：`main@5a15b383c`。与 [#01](protocol.md#topic-01) 联动。**

### 问题与根因

当前 `defineViewType<Context>()({...})` 通过两阶段泛型调用显式指定 Context 类型，再推导各 Tool 的 Input Schema 和 ViewType multiplicity。无 Context 的页面使用 `defineViewType({...})`。零参数调用还建立现有运行时 contextual 标记，TypeScript 泛型本身会被擦除。问题是作者语法有轻微摩擦，而非 Context 缺乏运行时 Schema。

证据：[ViewType 类型及捕获](../../sdk/src/tools/view-type-tool.ts)、[Frame Context 校验](../../sdk/src/app-factory/createApp.ts)、[Core JSON Context 捕获](../../core/src/tool/view-owned-tools.ts)、[作者签名类型探针](../../sdk/type-tests/v3-author-signatures.probe.ts)、[双文件示例](../../sdk/examples/files/author-plain.ts)、[IDE Tool 声明](../../demo-apps/aotui-ide/src/tui/ide-tool-contracts.ts)。

已在独立临时目录使用项目现有 TypeScript 7.0.2 完成最小 strict compile-only 实验：一次调用显式指定首个泛型会采用后续默认类型而非继续推导；两阶段调用及显式类型见证均能保留该最小示例的推导。不是完整 SDK 类型测试，也未进行 Agent 作者盲测。

长期判断：现有语法在真实 App 中使用，无证据表明显著损害 Agent 作者成功率。不能为减少一对括号增加 Schema、类型见证、跨语言校验或复杂泛型系统。Context 是 App 自产的私有执行依据，不是 Agent 输入。Tool Input Schema 才是面对外部业务参数的交互合同。

### 备选方案

| 方案 | 设计 | 结论 |
| --- | --- | --- |
| A | 保持双阶段 Context 声明及普通单阶段声明 | 已确认；无新增概念、保持类型推导及运行时存在性区分 |
| B | contextSchema 推导 | 不选；新增独立 Schema 合同、校验时机、跨语言及第三方库兼容责任，没有实际需求 |
| C | context: {} as FileContext 或类型见证 helper | 不选；虚假值容易被误读成默认值，helper 又增加公共 API |
| D | 从 handler 参数反向推导 | 不选；Context 归属不明确、多 handler 可能冲突，擦除后无法可靠表达 contextual |
| E | withContext 命名入口 | 不选；仍是双阶段，新增表面积无已证收益 |

### 已确认合同与理想态

- 保留有 Context 的 `defineViewType<Context>()({...})` 与无 Context 的 `defineViewType({...})`，以及原有 staticText 声明。Context、每个 Tool Input、multiplicity、enabled、execute、onClose 的推导与深只读保证不削弱。Frame 只提供当前实例实际数据，固定行为归 ViewType。
- 不新增 contextSchema、虚假默认 Context、类型见证 helper、withContext 或独立类型系统。编译期类型不能替代实际纯 JSON 对象的复制、冻结和校验；作者保证业务结构，Runtime 保持原数据与来源。若简单类型约束确能改善诊断，可依据证据评审；不为静态完美判断 JSON 堆叠递归泛型。
- **补充一：** #01 的固定普通 ViewType 协议声明正式携带 `contextual: boolean`。true 表示每次 Frame 及其 Invocation（含 closeView）必须提供 JSON 对象，{} 合法；false 表示 context 字段必须缺席。静态页无 Context，不另造标记语义。Runtime 和执行端校验存在性、JSON 与来源；不验证额外业务 Context Schema，也不将 Context 暴露给模型。Node Worker 与 Python Command 遵循同一语义。此项随 #01 迁移，不属于新的作者 API。
- **补充二：** SDK README 并排展示两种声明及对应 Frame，明确有 Context 的调用需要中间 `()`，不要求 Agent 了解类型推导原理。保持现有 `createView().frame()` 的漏传/多传 Context 诊断清晰，明确指出需要提供或不接受 context；不新增兜底或静默补 {}。仅补文档，不改源码。
- 以实际 Agent 作者盲测评价后续优化：首次正确编译、实际行为、Context 错误与修复成本。无明确长期收益不改公共作者合同。

理想态：作者声明一次普通 TS Context 类型，共享 handler 自动取得各自冻结的正确类型与独立 Input 类型；无 Context 的页面无需声明任何占位对象。底层只传真实数据与 Context 有无合同，不把作者语言的类型系统扩散到协议。

### 验收条件（完整验收尚未执行）

| 场景 | 必须证明 |
| --- | --- |
| 两种作者入口 | 当前 TS 使用方式保持；有 Context 的声明与 Frame 必填，无 Context 拒绝多传 |
| 多 Tool 与 close-only | 各 Input、Context、enabled、execute、onClose 独立正确推导，深只读 |
| 非 JSON Context | 明确拒绝，不被 TS 断言绕过；不构建新 Schema 合同 |
| #01 跨语言迁移 | 普通 ViewType contextual 标记固定，Frame/Invocation/closeView 缺席与 {} 严格区分，无隐式补值 |
| 作者说明及诊断 | README 并排示例，漏写调用形式及漏/多传 context 可定位修复 |
| Agent 作者体验 | 同任务盲测对照现状；未实测不声称成功率提高 |

本轮仅确认设计及补充 README 示例；未实施 #01 协议迁移，未修改 SDK 源码，未重新执行完整类型测试或真实 Agent 盲测。本分类按优先级排序；[#06](#topic-06) 已确认。
