# 模型呈现边界

按评审优先级排列。本文记录已确认的目标设计，不是当前实现说明。

<a id="topic-09"></a>

## #09 · P1 · XML 与真实业务数据的表达能力

**状态：已确认；Presentation 层局部改造，未实施、未完成合同回归。**
**决定：方案 E，保留 XML + Markdown，对 XML 1.0 无法直接表达的自由文本字符做可见转义；不强制严格可逆自转义，优先保留合法源码字面量。**
**基线：`main@5a15b383c`。依赖 [#02](protocol.md#topic-02)、[#04](runtime.md#topic-04)、[#06](sdk.md#topic-06)、[#07](sdk.md#topic-07)。**

### 问题、根因与证据

Core 的实际业务字符串域与 XML 1.0 文本字符域不完全相同。当前 view-message.ts 的 assertXmlText 对正文、自由展示属性等遇到不可表达字符抛 XmlPresentationError/AOTUI_XML_UNSUPPORTED；Desktop 目录、折叠备注等也有相同限制。一个 NUL 或 ESC 可使已健康提交的业务数据无法呈现，并导致准备请求失败，而不是 App 的真实状态或执行合同非法。根因是将呈现外壳限制反向施加到业务数据。

证据：[View Message](../../runtime/src/adapters/view-message.ts)、[View Message 测试](../../runtime/src/adapters/view-message.test.ts)、[Desktop Presentation](../../runtime/src/adapters/desktop-presentation.ts)、[Desktop Presentation 测试](../../runtime/src/adapters/desktop-presentation.test.ts)、[Driver Adapter](../../agent-driver-adapter/src/semantic-aotui-driven-source.ts)、[Core JSON 捕获](../../core/src/snapshot/json.ts)。

已在独立最小实验中实际调用当前 renderer，验证普通 XML 实体、CRLF 与 Unicode 保持正常；NUL、ESC、U+FFFE/U+FFFF、孤立高/低 UTF-16 surrogate 均被拒绝。XML 数字引用与 CDATA 不能表达 NUL。曾测试候选可逆文本编码：17 个代表性 XML 文本/属性案例、65,536 个独立 UTF-16 code unit、289 个拼接组合往返通过。该实验仅证明候选可行，不是完整项目/模型测试，亦不证明需要严格可逆自转义。

### 备选方案

| 方案 | 设计 | 结论 |
| --- | --- | --- |
| A | 保持现状，拒绝整个呈现 | 不选；健康业务数据受呈现字符域限制 |
| B | 删除特殊字符或替换为 U+FFFD | 不选；静默丢失或混淆业务内容 |
| C | XML 1.1 或 CDATA | 不选；仍无法覆盖所有实际字符串，例如 NUL |
| D | 整体 Base64/JSON 编码正文 | 不选；破坏普通 Markdown 的直接可读性 |
| E | 仅必要字符可见文本转义 | 已确认；保留 XML 外壳、Markdown 及真实业务数据 |
| F | 更换整个 View 呈现协议 | 不选；范围远超问题，无必要 |

### 已确认目标合同

- View 正文仍为原 Markdown 的模型侧投影，由现有 Presentation 入口生成有效 XML 1.0 外壳。对已通过真实业务/传输边界的自由文本，XML 1.0 无法直接表达的字符使用明确可见的文本表示（如实际 NUL 表示为字面 `\\u{0000}`，ESC 表示为 `\\u{001b}`）。不删字符、不替换为模糊占位、不因一个控制字符拒绝整页或整个健康请求。普通合法 Unicode、Markdown、CR/LF/CRLF、前后空白继续按既有 XML 转义及边界约定呈现。保留 &、尖括号、属性引号、CR 等必要 XML 编码，不允许业务文本伪造框架标签。
- **负责人补充修正：不强制严格可逆自转义。** 优先采用单向可见转义，只处理实际 XML 非法字符，正常合法字面量原样保留（仍做必要 XML 实体转义）。例如 IDE 源码中的字面 `const ESC = '\\u{001b}';` 不默认改写为含 `\\u{005c}` 的拼写，避免 Agent 复制 old_string 时匹配失败。严格可逆自转义与普通单向可见转义是实施期备选细节；优先后者，只有真实需要可逆的消费者和模型/精确编辑测试证明净收益时才选择前者，不预先冻结具体拼写或增加解码机制。LLM View 是单向呈现，不是精确业务传输。不能宣称单向可见转义无歧义或可无损还原，实际控制字符与同拼写字面量可能在模型侧看起来相同；精确值通过既有 Ref/真实数据路径传递。App 的精确编辑匹配仍基于真实源码；不自动把模型生成的转义字面量变成控制字符，也不增加失败后替换/重试。
- 转义只属于 Presentation。Core Snapshot、原冻结 Context/Ref、业务 Schema、实际 Tool Input/Result 及 Wire 的 JSON 数据不因 XML 表示而修改；Ref 解析得到原值，Tool 普通字符串不隐式执行 Presentation 解码（#06C 原有 Ref 地址转义合同不变）。不扩大原协议可接受的数据域，孤立 surrogate 等仅在实际现有边界已接纳时做展示，不新增跨语言非法 Unicode 支持。真实二进制文件仍由 App 处理，不新增二进制 View。
- 一致处理所有实际进入 XML 的自由文本：普通/静态 View body、App 展示名称、description/whatItIs/whenToUse、折叠备注、目录与诊断展示文本等。路由 ID、来源身份、结构字段仍按既有严格合同校验，不通过转义把非法身份变成合法身份。不扩大日志或诊断的实际授权/数据披露范围。不恢复 #06B 已确认删除的自动引用目录。
- **自由文本 XML 拒绝分支退役。** 经上述确定性可见转义，已接纳的自由字符串不再因 XML 字符域产生 XmlPresentationError/AOTUI_XML_UNSUPPORTED。实施时追踪所有实际调用者，删除仅为此类自由文本异常而存在的 throw/catch、断言、导出及测试预期；不新增 fallback 或特殊页。若存在其他有独立职责的身份、真实资源、编码/传输或协议结构错误，仍如实处理，不能吞掉或伪装成成功。具体代码删除按实际迁移验证。
- Host 仍对最终实际模型请求计量 token/资源，考虑转义及 XML 实体实际扩展，不把原始字节数假装为模型输入。准备与采用沿 #04 原 Turn 语义；不因呈现改变真实业务状态或自动授予 Ref/Tool。

### 理想态

App 发布健康 Frame（可含日志、文件中的特殊字符）→ Runtime 保存原冻结值 → Presentation 将必要字符表示为可读文字、正常编码 XML → LLM 阅读 Markdown；精确 Ref/Invocation 使用原冻结值，不经过呈现编码。优先保证正常合法源码不被额外改写；无自动尾注、无新的内容树、编码协商、解码消费者、Fallback Manager 或新业务配额。

### 验收条件（尚未执行）

| 场景 | 必须证明 |
| --- | --- |
| 普通 Markdown、真实 XML 片段 | XML 结构安全，合法正文仅有既有必要实体转义，保持源码、空白和 Unicode |
| 实际 NUL、ESC、其他不合法 XML 字符 | 可见表达，生成有效 XML；健康页及同请求其他页正常呈现 |
| 合法转义字面量 | 默认不改变原始反斜杠及字面拼写；IDE old_string 匹配真实代码；如另选严格可逆方案须有实际收益证据 |
| 文本/属性、CRLF、实体、CDATA 结束符 | 无框架标签注入、重复 XML 解码或换行损失；自由字段统一规则 |
| 原数据与引用 | Snapshot/Context/Ref/Tool Input 原值不变；不隐式解码，不自动重试、替换或猜测输入 |
| 身份与外部数据域 | 非法身份仍拒绝；不扩大现有 JSON/Wire 字符值域 |
| 自由文本异常退役 | 不再抛出原 XML 字符域异常；清理旧路径及依赖，不吞其他真实故障 |
| Host/模型请求 | 按实际呈现字节/token 计量；仍保持真实选择及资格；#06B 不生成目录 |
| 实际消费者 | IDE/Terminal、标准 Host/stdio 呈现、真实预览消费者与模型回归；验证合法字面量、特殊字符辨识、精确数据传递及实际预算 |

本轮仅确认设计及实现期取舍，未修改 renderer、错误类型、协议或测试源码。已完成前述最小实验，未运行完整集成、精确编辑及模型测试。[#10](protocol.md#topic-10) 已确认跨语言与协议版本边界。
