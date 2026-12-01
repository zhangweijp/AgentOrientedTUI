# 给 Gemini 的 Wave 1 开发交接 Prompt

你现在是 AOTUI 的 Wave 1 开发负责人。你已了解此前十项长期架构评审；不要重新设计或重新讨论已确认方案。负责人已经授权本阶段真实源码开发。本次只交付第一波，代码完成后交给我做独立 CR 与验收。

## 1. 必读与起点

在 AgentOrientedTUI 仓库根目录工作。先读 AGENTS.md、.agents/skills/minimalist/SKILL.md 及以下 Git 追踪文件：

- docs/sdk-runtime-design-review/INDEX.md（目标合同索引）
- docs/sdk-runtime-design-review/IMPLEMENTATION.md（全局三波次计划及五项独立 Review 补充）
- docs/sdk-runtime-design-review/WAVE-1.md（本次唯一执行任务书：影响面、W1-00..05、S01..18、G0..5、交付要求）
- protocol.md 的 #01/#02/#10，sdk.md 的 #05/#06/#07/#08，core-semantics.md 的 #03，runtime.md 的 #04（仅了解边界，本波不提前实现）。

设计基线 9f4826660，Review 补充 ece655221；实际 HEAD/工作树先查，不要求强行恢复到旧 commit。已有四份文档未提交，并有七个源码/测试文件的在途 SHA-256 与 SDK Ref capture 切片；详情见 WAVE-1.md 第 2 节。它们已通过局部测试，不等于完成。基于现有工作继续，逐处审查；不能覆盖、reset、clean、stash 丢失或把用户原有工作混入你的提交。不启动并行写入者。

## 2. 本阶段目标和不可越界事项

目标是删除 Producer 双重历史所有权与 JS 内部业务配额，使 App 只负责固定 ViewType 行为、当前健康 Frame、真实业务；Runtime 负责原冻结观察/Context、资格、执行及实际资源。保留 Pull 和轻量通知，App Protocol 单次升级到 **major 4**，Worker/Command/本地 Core 语义一致。

只做 #01/#02/#05 底层/#07 本地接收和必要资源保护/#08 边界/#10 App 升版。保持 #03 单 App 串行、#05 作者 API、#06C 通用 Ref 寻址、当前 TypeBox 实现。Host Protocol 仍 major 4，现有 Host observe/adopt/逐样本 release 合同仍在。本波不做 #04 beginTurn、Host v5、#06A Ref builder、#06B 删除尾注、#09 XML 转义、完整 Demo 作者 API 迁移或其他波次的功能。只有真实编译/契约依赖必须前移时，记录理由、最小同步迁移，不增加过渡层；若涉及目标合同改变，报告负责人，不擅自改。

四原则：Infra 通用性；简单、强大、稳定；不得随意引入概念/实体/兜底；十年净收益。禁止 ValidationManager/TrustedJson/ResourceManager/PlanRegistry 等新增抽象，禁止新旧协议兼容、自动回退、重采样、重试、裁剪、回滚、隐式授权或新队列。不得以 LOC 为验收标准。

## 3. 按任务书实施，不漏实际消费者

先完成 W1-00：列实际调用者、风险、改动/不改动范围、当前测试基线，再动源码。W1-01..04 需要同一波完整闭环：固定行为注册与 contextual；本地唯一深捕获；Runtime 原 Context/原资格；资源接纳及 App v4；同步 Python、所有真实后端/低层消费者、示例、协议文件/向量、版本/清单、打包脚本和测试。W1-05 负责退役路径/公开入口/文档/实际交付验证。每个可运行切片先测；不为中间阶段造两套实现。

以下是负责人 CR 必查红线：

1. 原观察：同正文/Tool/Ref 不同 Context 必须区分；原页更新不重新使用最新 Context/最新 enabled；closeView 同原绑定；缺席 vs {} 全链路不补值；真实撤权/重开/关闭仍拒绝。Context 不进普通 Host/模型/policy.project/日志，不允许 Host/LLM 注入。真正在途与等待/退出严格区分。
2. 资源：七项旧限制逐项给出真实保护去留。发送端保护实际 clone/编码前分配；Ref 放大（含 close Context、直接 Host）在大规模展开/昂贵校验前保护；Runtime 接纳失败不损害原有效 Turn。固定摘要不能掩盖 ID/记录/Receipt/Policy/native 工作累计占用；现存摘要代码先完整编码后检查的缺口必须复查。保留 SHA-256 规范等价、防重/读授权与取消/退休/关闭竞态，不引入 Node 专属 Core 依赖或自己手写加密。
3. 捕获：当前 ref()/arrayRef() 声明时的 Schema 必须继续捕获，实际业务值权威 Commit 一次深拷贝/冻结，所有作者数据在 enabled 前已捕获；普通冻结/TS 断言不证明可信。固定 Tool Schema 不逐帧重新传/编译；实际跨执行环境独立验证。不要保留 Producer 历史表的假改名。
4. 多包：默认删除 Symbol.for 跨 SDK 副本行为重捕获。现有 sdk-copies / worker-app-contracts / verify-package-consumer / public-app.integration 测试必须认真迁移：共享单 SDK 正向、独立副本负向及真实诊断，不直接删掉整组消费测试。如果真实支持的组合靠 peerDependencies 无法覆盖，提供可复现反例，不暗中保留旧魔法。
5. Wire：App v4 单一现行合同，旧 v3 明确拒绝；同步 python-files.py、外部协议说明/vectors、neutral-raw.py、verify-command-protocol.py、版本标记/生成清单/包资产与实际调用者。App 不理解 Turn、不管理 retained sample、不复刻 JS 内部逻辑容量；Host v4 独立样本仍属于本波现行 Host 合同，不误删。
6. 测试与实际消费者：保住业务正确性、来源、身份、授权、真实资源、失败/恢复；不弱化或删掉仍有职责的测试，不用 skip/only/超时放宽/假 mock/旧 dist/源码路径注入/绕过类型检查骗通过。若旧测试只验证退役合同，改写对应新的正负用例并说明。禁止以“理论上可以”或历史通过数作为当前证据。没有真实模型/平台/依赖环境就明确 BLOCKED 或 NOT RUN。

## 4. 交付与验收

实际执行 WAVE-1.md 第 5 节测试计划，先相关定向，再新构建 Core/SDK/Runtime（SDK typecheck:static）及受影响实际消费者。所有 S01..S18 列出实际状态、测试文件+用例、完整命令、退出码、实测结果及真实产物路径/依赖；用现有 fixture 记录实际资源、复制次数、IPC、竞态；不要新建 Benchmark 或验证框架，不机械重复无关测试。App v4、Host v4 及三条真实跨语言路径用新构建及必要实际安装包验证。没有证据的性能/体验不宣称提高。

完成后创建 docs/sdk-runtime-design-review/WAVE-1-RESULT.md，按任务书第 7 节提供实质交付报告（可审 diff/提交、任务状态、测试与资源证据、迁移清单、失败/未执行/阻塞和自审问题）。若不能完成硬门禁，明确当前能运行的切片、失败位置与修复建议，保留真实测试和状态，不写“已完成”。不擅自修改确认设计、改变验收标准、宣称验收通过、推进 Wave 2 或推送发布。请把代码和报告交回负责人审查，结论只能“待负责人 CR/验收”或“阻塞”。

开始 W1-00，随后实施本波真实代码；不要仅输出方案或重复评审。
