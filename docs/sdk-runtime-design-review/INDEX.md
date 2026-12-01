# AOTUI SDK / Runtime 长期架构评审索引

> 源码评审基线：`main@5a15b383c`。**10/10 设计决策已确认，评审正式收官。** 本目录是本次架构升级目标合同的权威设计记录，不是当前实现的 API 说明。现行合同仍以 [AGENTS.md](../../AGENTS.md)、SDK / Runtime README 和实际实现为准；已确认设计在实施时同步迁移相关合同。旧轮设计保留在 Git 历史（参见 `47a1c0480`、`9649df5a3`），不覆盖、不恢复旧文档。

## 评审原则

以 AOTUI 能成为 LLM Agent 领域通用 Infra 为目标，坚持简单、强大、稳定的内核。以十年为尺度审视职责、真实共性、长期收益与代价、最小模型和可复现证据；参见 [AGENTS.md](../../AGENTS.md)。以职责、真实共性、长期净收益、最小模型及可复现证据作决策；保持现状也是有效结论。

逐项讨论：源码事实与根因 → 长期影响 → 含保持现状的备选方案 → 理想态与边界 → 推荐及风险 → 验收 → 负责人确认。优先级是评审优先级，不等于实际缺陷严重度或实施顺序。未确认议题不得当作已批准的重构任务。

状态：待评审、讨论中、已确认、已实现、已验证、暂缓、保持现状。已确认仅代表目标设计获准，不代表源码已改造或收益已实测。

## 分类文档

| 类别 | 文档 |
| --- | --- |
| 协议、Producer 与 Runtime 边界 | [protocol.md](protocol.md) |
| Core 交互语义 | [core-semantics.md](core-semantics.md) |
| Runtime 集成与所有权 | [runtime.md](runtime.md) |
| SDK 作者合同、Ref 与 Schema | [sdk.md](sdk.md) |
| 模型呈现边界 | [presentation.md](presentation.md) |

每个分类文档内部按优先级排序，议题使用固定编号。详细设计仅记录在对应分类文档，Index 不重复正文。实施依赖、阶段门禁与最终验收见 [IMPLEMENTATION.md](IMPLEMENTATION.md)。目标合同变更必须先回到相应设计记录，不依赖聊天记忆或隐式兼容。

## 议题总览

| 编号 | 分类 | 优先级 | 状态 | 议题 / 位置 |
| --- | --- | --- | --- | --- |
| 01 | Protocol / Core | P0 | 已确认（Wave 1 已实施、已验收） | [历史观察、Context 与 ViewType 行为所有权](protocol.md#topic-01) |
| 02 | Protocol | P0 | 已确认（Wave 1 已实施、已验收） | [跨语言容量核算与内部数据结构泄漏：方案 E](protocol.md#topic-02) |
| 03 | Core | P1 | 已确认（保持现状；待验证） | [单 App 串行与并发模型：方案 B](core-semantics.md#topic-03) |
| 04 | Runtime | P1 | 已确认（Wave 2 已实施、已验收） | [Host API 与样本资源所有权：方案 E](runtime.md#topic-04) |
| 06 | SDK / Ref | P1 | 已确认（06B 已通过 Wave 2 工程验收，远端模型待最终验证；06A 属 Wave 3；06C 保持现状） | [Ref 声明、发布、呈现及参数寻址：06A C / 06B 删除自动目录 / 06C A](sdk.md#topic-06) |
| 07 | SDK / Core | P1 | 已确认（Wave 1 本地捕获/接收、Wave 2 Host 收敛已验收；最终残留清理属 Wave 3） | [重复校验与防御性复杂度：方案 C](sdk.md#topic-07) |
| 08 | Core / SDK | P1 | 已确认（保留实现；待验证） | [JSON Schema 规范及第三方依赖边界：方案 D](sdk.md#topic-08) |
| 09 | Presentation | P1 | 已确认（Wave 2 已实施、已验收） | [XML 与真实业务数据的表达能力：方案 E](presentation.md#topic-09) |
| 05 | SDK | P2 | 已确认（保持现状；待验证） | [ViewType Context 声明与类型推导：方案 A](sdk.md#topic-05) |
| 10 | Protocol | P2 | 已确认（App v4 / Host v5 已验收；最终发行验证属 Wave 3） | [非 TypeScript Host 接入与 Node 依赖边界：方案 D](protocol.md#topic-10) |

## 依赖与实施入口

- #01 确认方案 C + Pull，含四项补充边界；#02 确认方案 E（废弃统一公共逻辑容量核算），含七项限制去留及三项强制边界。
- #03 确认方案 B：保持单 App 单在途及 Host 批次调度，附长任务与第三方 Host 文档约束，无 Core Breaking Change。#04 确认方案 E：Turn 统一所有权、One-shot 观察、同步释放 Preparing 槽位、失败修正后采用与空 Turn。#07 确认方案 C，随 #01/#02/#04/#06 实施收敛校验；Core Producer 唯一本地深捕获，跨 SDK 副本重捕获默认删除。#05 确认方案 A：保持 Context 作者 API，底层 contextual 随 #01 统一，README 补充示例。#06 已确认三项分项决策：Frame 作用域 Ref 声明、简化局部标记并删除自动 Available references/Refs 目录（最新修订）、保留现有通用参数寻址。#08 确认标准公共合同、有限子集与可替换实现；附 Plain 优先、Wire 元数据边界及 TypeBox 退出条件。#09 确认方案 E：XML 非法自由字符可见转义，优先保留合法字面量，不强制严格可逆自转义；退役自由文本 XML 拒绝路径。#10 确认方案 D：Node 参考 Runtime、平台无关 Core、App/Host 独立协议；App major 4 / Host major 5 各一次干净升版，两份 Python 参考实现与 Wire 向量同步迁移；十项设计基线纳入 Git。
- 评审全部完成。实施遵循 [IMPLEMENTATION.md](IMPLEMENTATION.md) 的三波次依赖与统一验收计划。Wave 1 已通过负责人独立验收并形成独立 Git 基线，四项 CR 已关闭。App v4 与现行 Host v4 验证通过，Host v5 属于 Wave 2。详见 [Wave 1 开发交付报告](WAVE-1-RESULT.md) 与 [负责人最终复验](WAVE-1-CR.md)。
- Wave 1 已提交独立验收基线 `97f8699e5`；下一阶段由 Gemini 主代理协调并行工作包，参见 [Wave 2 并行任务书](WAVE-2.md) 与 [开发交接 Prompt](WAVE-2-GEMINI-PROMPT.md)。Wave 2 已完成开发及负责人独立验收，详见 [开发交付](WAVE-2-RESULT.md) 与 [独立 CR/验收](WAVE-2-CR.md)。下一步先独立提交已验收候选，再准备 Wave 3。未宣称最终全栈发行验收完成。
- Wave 2 已形成独立验收 Git 基线 `066fa84e3`。Wave 3 待实施及最终负责人验收，参见 [Wave 3 并行任务书](WAVE-3.md) 与 [开发交接 Prompt](WAVE-3-GEMINI-PROMPT.md)；实际远端模型、作者盲测及其它未验证范围仍需据实处置。
