# Gemini · Wave 3 并行开发与最终全栈交接

你是 AOTUI 最后一波开发及集成负责人。Wave 1/2 已通过 ChatGPT 独立验收；Wave 2 基线 `066fa84e3` 已提交。按用户要求实际并行推进，使用环境支持的子代理，不重新设计稳定内核。

先完整阅读 AGENTS.md、.agents/skills/minimalist/SKILL.md、docs/sdk-runtime-design-review/{INDEX,IMPLEMENTATION,WAVE-3,WAVE-1-CR,WAVE-2-CR}.md，尤其 sdk.md#topic-06、#topic-07、#topic-08、#05。WAVE-3.md 为唯一执行任务书。先核对实际 HEAD/staged/unstaged/工具链；此前仅 AGENTS.md 长期价值段落未提交，读取并保留。禁止 reset/clean、覆盖用户修改/业务数据、无关提交、擅自 push/publish。

## 并发执行

最短 W3-00 固定实际目标作用域 ref/link/Frame 类型、捕获时序及文件 owner，不创建临时 stub。Wave 2 实际三子代理 + 主代理：首批 A SDK、B Planning/SQLite、C 真实消费/示例/夹具；D 旧路径审计/文档、E 独立开发自审与收益证据、F 集成发行按实际容量轮换/并行。具体文件归属/依赖见任务书 §3–4。独立 worktree/构建目录优先，共享工作树则唯一 owner；主代理统一公共接口、合流与 build/install，避免并发清共享 dist/node_modules/写 lockfile。收到共享接口即可并行迁移，不等待 SDK 全部完成。真实代理/额度限制据实报告，不虚构委派。子代理局部通过不等于整合通过。

## 负责人 CR 红线

1. 只实施 #06A、#07 退役清理、#08/#10 最终回归；其他全部合同及前两波 CR 不回退。App v4/Host v5 保持；无实际模块协议变更不机械升标记。不重写 Core/Runtime 或提前创造新概念。
2. 普通 page.frame({body,name?,context?}) 与静态 frame() 保留；有 Ref 使用同步 page.frame(({ref})=>({body,name?,context?}))，自动登记统一 ref、link(label)/link(label,index)。删除 SDK 根 ref/arrayRef/formatRef/手写 refs[]，明确拒绝旧用法，不保留隐藏兼容。底层 Core/Command refs JSON 保留。公开必要作用域函数类型供辅助函数，不造 Builder/Session/Registry/渲染树/扫描或目录。
3. 同帧第二次同 id 同步抛含 id 错误，跨帧/页合法；多 link/无 link 仍只发布一次。回调只执行一次，正常/异常/非法 Promise 后注册函数关闭；迟到闭包/微任务不能修改帧，不执行任意 thenable getter/不产生 unhandled rejection，不创建长期 collector。数组/readonly tuple、Schema value 推导，非数组索引编译失败，JS/any 非法索引拒绝。
4. SDK 只做轻量登记/诊断及必要 Schema 导出，真实值/Context 唯一 Core Commit 深捕获在 enabled 前；保留 Schema 声明与 value 捕获时序、真实 JSON/Schema、原子失败、原授权/私有 Context/独立接收/实际资源。不得深复制实际值两遍或用 freeze/断言绕过验证。Plain 优先、Standard/存量 TypeBox 与补丁守卫保持，不恢复 pattern 或新 Validator SPI；库元数据不进 Wire，真实业务同名键不删。
5. Planning 辅助函数显式接收作用域 ref、返回普通正文，不 refs.push；SQLite 保存真实业务行/版本，不缓存发布物/collector/link handle，保留真实 DB/权限/状态/开页和投影失败语义。IDE/Terminal/Browser 无旧使用时不改业务，只做真实构建/验证；全部 TS/JS、双文件、Provider/stdio fixture、独立安装/多包消费者同步迁移。旧测试改写要保留原事实，不删有价值回归、不 skip/only、弱化断言或用旧 dist/源码路径规避。
6. 最终审计旧作者/样本/跨副本/目录/XML 拒绝及旧资产，保留低级 Wire refs、内部身份、真实持有/收据/关闭职责。更新 AGENTS/README/Skill 默认 Plain 与实际新 API。不以 LOC、测试数或微小性能差异重构；四原则始终适用。
7. 按 WAVE-3.md F01–F24/G0–G5 执行：完整实际新构建、真实包/双隔离发行、五个 Demo、三条跨语言链路、Host/真实本机 Provider 请求、前两波状态机/资源/CR 回归。不要造 Benchmark 平台。实际资源及正确性为硬门禁。作者盲测用隔离新上下文/同任务/对应旧新实际包与公开文档，记录首次编译/行为/修复；不能隔离则不称盲测。真实远端模型、token/缓存/费用、人工 GUI、跨平台和生产负载只在真实可用且已授权环境执行；不泄漏用户数据/源码或产生未授权费用。NOT RUN/BLOCKED 如实记录，不用本机编码器冒充真实推理，不能自行降级硬门禁。

## 交付

创建 docs/sdk-runtime-design-review/WAVE-3-RESULT.md，按任务书 §8 提供实际代理与合流、真实源码 diff、F01–F24 与 10/10 合同逐项证据、实际命令/退出码/测试位置/产物来源、资源及可比收益、制品/冻结输入、剩余风险/未验证与自审修复。统一最终候选，不拼历史测试数。最终仅“待负责人 CR/验收”或“阻塞”。ChatGPT 独立 CR 后决定全栈验收与发布准备；不得自行标记全通过、发布、推送或启动 Wave 4。真实设计反例报告负责人，不擅自改变合同。

牢记四原则：广泛 LLM Agent Infra、简单强大稳定内核、拒绝不必要概念/实体/兜底、十年净收益。现在执行 W3-00 并开始真实并行开发，不只回复计划。
