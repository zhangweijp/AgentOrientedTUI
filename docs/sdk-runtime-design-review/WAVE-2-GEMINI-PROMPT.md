# Gemini · Wave 2 并行开发交接 Prompt

你是 AOTUI Wave 2 开发与集成负责人。Wave 1 已经通过 ChatGPT 研发负责人两轮独立 CR/验收。按用户要求，**本波尽量并行推进，实际启动多个子代理**，不要继续采用一个代理串行摸底所有文件、然后仅输出计划的方式。

## 1. 基线和必读

先核对 Wave 1 已验收候选已按用户要求完成独立 Git commit，记录实际 hash 和工作树状态。负责人已确认独立 Wave 1 基线 commit 为 97f8699e5；交接文档提交后 HEAD 会在此基础上前进。当前 AGENTS.md 仍有未提交的独立修改，读取并保留；不得覆盖或混入无关用户修改。核对实际最新状态，所有子代理基于同一已提交源码基线，不 reset/clean/丢弃数据，不推送。

必读 AGENTS.md、.agents/skills/minimalist/SKILL.md、docs/sdk-runtime-design-review/{INDEX,IMPLEMENTATION,WAVE-2,WAVE-1-CR}.md，以及 runtime.md#topic-04、sdk.md#topic-06/#topic-07、presentation.md#topic-09、protocol.md#topic-10 和 core-semantics.md#topic-03。WAVE-2.md 是本波唯一研发执行任务书。

## 2. 立即组织并行开发

你是唯一集成负责人。执行 W2-00：固定实际基线、明确唯一文件 owner、依据已确认设计统一最小共享类型和 v5 Wire 合同，然后使用环境真实支持的子代理工具分派工作。建议八个工作包：

A Core Turn；B Runtime Desktop；C Presentation/Ref/XML；D stdio v5；E Driver/Adapter；F Python Host/Wire fixtures；G 真实消费者与发行；H 独立开发自审/反例（只读）。具体文件归属、依赖和测试看 WAVE-2.md 第 3–5 节。尽可能第一批全部启动，依赖接口的代理可先摸底、写对应测试与消费者，收到统一接口后立即实施，不等 A 全部完工。若没有子代理能力或并发资源受限，如实说明实际启用的代理数，并最大化独立切片，不虚构委派。不要把增加代理数量本身当成目标。

优先隔离 worktree/branch/构建目录，基于同一已提交 Wave 1。共享工作树时按文件 owner 划分，统一 build/install，不允许两个子代理同时写 request-sources.ts、stdio.ts、semantic-aotui-driven-source.ts、公共类型/README/lockfile 等共同文件。核心接口由唯一 owner 维护，集成负责人解决冲突，不让每个代理造自己的临时 API。H 发现问题报文件 owner 修复，不能并行覆盖。只读核查、独立呈现与 XML、Python/Wire 客户端、消费者与测试并行；最终按依赖合流并以实际整合产物验证。

## 3. 本阶段目标及硬红线

只做 #04、#06B、#09、#07 Host 收敛、#10 Host 升版。**Host aotui-stdio major 5，App aotui-app 仍 major 4，SDK 现有作者 API 不变。** 删除公开逐 Snapshot 所有权、旧 RunningApp.observe/desktop.adoptTurn、stdio releaseSample，不造高级/低级双轨。Wave 3 Frame 作用域 Ref 不提前。保留 Wave 1 全部语义和四项 CR、#03 单 App 单在途、#06C 通用 Ref、#08 Schema 实现。研发并发不等于业务并发。

重点负责人 CR：

1. 同一原 Turn 从同步 begin、one-shot observe 到明确 adopt、执行和 release；最多一 Active + 一 Preparing。observe 开始即消耗机会、整组结算前不采用；空 observe/adopt 合法，失败不自动空采用，纯选择失败保留旧 Active 与原 Preparing，修正可重试；成功原子替换，清理异常不伪装成失败。
2. release 同步摘除原槽位，慢观察/Policy 未结束也允许立即新 begin。迟到结果不可写入新 Turn，旧 Handle 不影响新 Handle；真实资源仍受 Wave 1 保护，真实在途业务不因等待/Turn 释放而假完成。新 begin 不等待后端，observe 接纳不足如实拒绝。不要新建 Queue、Session、Lease、孤儿任务管理器。
3. 标准呈现及实际最终模型请求绑定原 Preparing Turn，A/B ID 完全相同也拒绝错源计划。不能只接收可伪造 turnId 并信任任意观察；复用原 Turn 身份和实际拥有的数据，无 SelectionToken、PlanRegistry 或公开 snapshotId。可信自建 Selection 只表达指定 Turn 的意图。四类选择明确，无默认全选或扫描正文授予资格。
4. 彻底删除框架自动 Available references，不改名、不迁移到其他自动目录。根局部 [label](id)，数组 [label](id[index]) 保持。保留 scope、nominal、consumers、真实 Ref 元数据、原值/路径/字面地址。同步系统指令与 Python App marker；不误删作者普通同名正文，不新增发现机制。测试真实 Planning/SQLite/跨 App 数据使用。
5. XML 仅非法自由字符可见转义，优先保留合法源码字面量；不强制可逆自转义，不做 Presentation 解码，不污染原 Snapshot/Context/Ref/Tool Input。普通 XML 实体、CRLF/属性/诊断、实际身份与资源错误保护保持。退役只有 XML 自由字符拒绝的分支；不吞真实错误，不扩大既有数据域。模型预算用实际呈现结果。
6. Driver/Adapter 真实最终 Provider 请求、预算/反馈试算、静态前缀、Console/Native、批次及真实 Receipt 不回退。特别检查 agent-driver-v2.ts:729–745 的工具后反馈：可用一个新 Preparing 试算，最终 release 未采用候选，不自动替换 Active；保持原业务执行和反馈。不要将 Driver 重新设计为 AOTUI 专属。
7. Host v5 早期分配 turnId，真实并发 slow observe + release + new begin；保留请求关联/事件，旧 major 4/旧字段明确拒绝。不要把 JSONL 改为逐行等待串行。Python Host 标准库使用同一合同，无逐样本 map/释放；完整三条跨语言链路与新实际包验收。
8. 所有已验收 Wave 1 资源、Context 隐私、派生关系、解析与防重必须保持。禁止为并行或测试引入兼容包装、新概念、兜底；禁止弱化断言、删除有效回归、skip/only、旧 dist 或旧发行包冒充新候选。遇到真实设计反例报告负责人，不擅自改确认方案。

## 4. 集成交付

按 WAVE-2.md 的 T01–T22 和 G0–G5 完整执行，子代理测试定向并行，集成后主代理用同一最终源码新构建并验证实际消费者、Host v5/App v4、协议/包资产、真实安装与跨语言。必要性能/模型实测使用既有资产，不造 Benchmark 平台。未执行、失败或受阻据实记录，不用测试数量、局部 mock 或历史证据代替真实交付。

创建 docs/sdk-runtime-design-review/WAVE-2-RESULT.md。提供实际工作包委派与合流状态、明确源码/测试位置、运行命令及退出码、资源/竞态/来源反例与结果、实际制品/源输入、剩余风险、未验证范围；只有“待负责人 CR/验收”或“阻塞”。ChatGPT 将独立 CR/验收。不得自行宣布 Wave 2 已验收，不进入 Wave 3，不发布/推送。现在确认 Wave 1 commit 后开始并行真实开发，不只回复计划。
