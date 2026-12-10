# D01 附表 · 冻结验收用例索引

2026-12-10 · 实施准备。此表为 [D01](01-integration-acceptance.md) 的执行追踪索引，不替代冻结原文。[D02](02-implementation-plan.md) 负责任务划分。**所有状态均为 NOT_RUN。** 同一原 ID 可有多个真实测试子场景；表内负责批次是首责/联合回归安排，不允许忽略原断言。L0–L5 见 D01，实际证据记录在测试报告中。条件 profile 未启用时只记录已证明的禁用边界，不把条件测试记 PASS。混合 C0/C1/E1 用例须分别记录适用子断言。

## 1. 原编号矩阵（142 组）

下列场景与预期直接继承冻结文档，不重新编号、不以摘要替代其断言。最后一列指明负责批次/至少需要的验证层与范围。

### H02 §12 · 19 组

原文：[冻结契约](../host/02-scheduler-attention-lifecycle.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| T01 | 两 Agent 并行，同一 Agent 多次 trigger/Attention；maxConcurrentRuns=1/2；预期：同身份单 execution/Run；FIFO 安全边界轮转，等待者不持 Turn/许可，不超全局上限 | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T02 | HotIdle 释放许可；等待 permit 时新 update/explicit；pause/cancel/grant 竞态；暂停后 resume；预期：pending 在等待中不消费且保持 explicit；同批更新合并、未使用 token 幂等归还，resume 正常重新入队；无重复扣减/无冗余轮次 | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T03 | Debounce 武装期间 idle cutoff；持续高频合法更新；Final/Closing 前后新可靠与热 Attention；drain 退出与 update 竞争；预期：首信号 maxWait 内进入 FIFO（不保证立即获许可）；截止前取消休眠、截止后可靠 Pending 保留；旧资源释放后一次再调度，无最后一轮丢失 | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T04 | 正常 Final、Tool round、空 stop/截断/length/filter、响应提交失败及相同签名重试；预期：只有接受并提交的请求成为成功去重基线；有界显式重试不被误跳过，无待办/耗尽时关闭或有界回收 Resident，不盲重放已派发 Tool | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T05 | ACK/队列通知丢失、重复并发、重启；A/B 均先于激活到达、批次=1、首轮无 Tool 后无新外部事件；预期：可靠 Pending 可恢复；按主体幂等；A 交接后 Host 明确续跑 B，不能因 Final 不自唤醒而停滞 | IM03；L2/L3 |
| T06 | 第一次请求含 A 后溢出失败，重建 managementOnly 不含 A 后成功；recoveryHistory 偶然含 Note；独立 Compaction；未发/剔除/落盘失败；批次后新请求；预期：只提交产生该响应的实际请求 coverage；managementOnly/Compaction 零业务交接，A/新请求仍 Pending；异常响应/相同输入有界恢复或阻塞，不 busy-loop | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T07 | 旧 grant 的迟到首次请求；同一安装重新授权；同名卸载重装；授权与受理/投递竞争；预期：验证原 grant 与 incarnation，不用新凭证重签旧请求；拒绝旧首次/重复请求，独立有效目标不误伤 | IM03；L2/L3 |
| T08 | 冷/热 Attention 含 running X 和容量不足/启动失败 Y；目标自动打开；多次 getContext/fit/feedback；预期：预备在许可后、采样前一次有界执行；X 正常交接，Y 不进入业务 Note/coverage，waiting_capacity/app_unavailable 保留；无其他合法工作不发空 LLM，真实条件变化再调度 | IM03；L2/L3 |
| T09 | App 已打开后 Driver 构造 Source 订阅抛错；Desktop 创建已登记但返回失败；预期：部分资源逐项归属与回滚，已受理请求可追踪；未释放同 Agent 不重建，其他 Agent 可用真实释放容量 | IM03；L2/L3 |
| T10 | 热 Idle 占满 Worker；运行中动态 open 等容量/落盘时原 Turn 失效；并发同安装/已打开复用；容量预拒绝；预期：不超上限、只安全回收；等待后失效初始化次数为 0；running/starting 复用零新增预约；确定未派发的容量拒绝为可识别 rejected/failed（非 unknown），不自动重放 | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T11 | 显式 open/close 真实派发前失效、已启动后 Turn 才失效、关闭临时 appId 消失；自动休眠/驱逐/异常关闭；预期：预拒绝不改偏好；真实已启动/关闭意图与 receipt 不被事后失效覆盖；捕获原代际，真实 Run 与偏好分离，当前授权优先，不误删恢复清单 | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T12 | thinking closeToolTurn 立即返回；feedback release 首次失败随后空集合 release 成功；Adapter cleanup issues；Tool unknown 后原本地执行仍回调；响应/Tool 提交异常留旧 toolTurn；冻结 close report；预期：累积所有本地清理/交付事实；失败旧 turn 正确结算/清引用；不能因最后 Promise 成功或 unknown 误报静默；有新释放/隔离证据才归还许可/ownership，实际槽位可被其他 Agent 使用 | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T13 | 热 Idle/运行中撤权、慢 Tool 依赖 App 关闭才结束；Adapter.update；toolsEnabled/configRef 变化；resume/Watchdog 并发；预期：先 gate+持久控制，再 Adapter 失效并及时发起相关 beginCloseApp，与 drain 协同；确认真实释放后才重注册/准入，其他限制不清除 | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T14 | 共享 Profile 撤权/轮换、endpoint/model/Instruction 改变、Provider retry 与 env fallback；maxConcurrentRuns=1 的 Run 内 Compaction；预期：每次真实发送检查授权/版本与显式凭证；受控重建旧 Driver/Source；压缩复用当前许可，不自死锁、不交接业务 Pending | IM02→IM03；L1/L2/L3；涉及实际 Provider 的 L4 |
| T15 | 管理 App 只有长期实例凭证，无当次证明；旧/后台同参数 callback、租约重放、提交前撤权、既有管理 Agent 提权；预期：无可信当次真实派发绑定即拒绝；验证 v9 不兼容扩字段、或受控协议/无 wire 方案的真实证明；H05 目标权限/限额原子生效，不新增 Tool Source | IM02/03；L2/L3；未启用管理/PTC 须证明禁用；完整启用条件保留 |
| T16 | Host 崩溃有 pending/unknown、未完成撤权、正常休眠 Agent；外部旧执行器未验证退出；预期：控制先恢复，不全员唤醒；可靠 Crash Note/未决事实；未知旧资源阻止自动接管 | IM03；L2/L3 |
| T17 | 受控 PTC profile 的净化（如以后启用）；预期：旧 Console 值不可访问；未采用 reset/清理失败仍阻止准入；Native-only 首验独立 | IM02/03；L2/L3；未启用管理/PTC 须证明禁用；完整启用条件保留 |
| T18 | shutdown 与新受理、关闭失败并发；预期：不 ACK 未提交请求；已受理可恢复；真实资源释放与数据空间所有权顺序明确，不假报关闭 | IM03；L2/L3 |
| T19 | 多 Worker/独立 SQLite + Host 事务与强制退出；预期：继承 H01/D01 的实际原生模块稳定性验证；仅源码阅读不足以通过 | IM00/01/03；L2/L3 原生 ABI/真实文件及 Worker |

### H03 §11 · 18 组

原文：[冻结契约](../host/03-session-context.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| S01 | 冷休眠/重启/Driver 重建与普通 Compaction；预期：同一合法 Session/Agent 连续性，重新采用当前 Turn，不复活旧 grant；无需自动切 Session | IM02→IM03；L1/L2/L3 |
| S02 | 混合 Region、重复内容/时间；Q1 未发布、Q2 先结论、Q1 迟到结算；同 revision 热/冷；仅有已结算摘要；预期：Session 因果/观察顺序一致，迟到事实追加引用 Q1，不回插；稳定单调毫秒时标；摘要在 projection 前；不要求整份 Prompt 字节相等 | IM02→IM03；L1/L2/L3 |
| S03 | 跨请求同 ID；同一响应重复 ID/歧义 completed/孤立结果；部分批次与 Provider parts；Q1/Q2 assistant 内容/ID 完全同、结果不同；预期：跨请求正确配对；同批歧义新增本地派发=0、Note 不交接；反馈按关联追加/替换整组不删 Q1；保留真回执及明确 Host 恢复封口，不伪造成功 | IM02→IM03；L1/L2/L3 |
| S04 | 连续两次热/显式唤醒 Final；未完成批次的反馈采样、重复 getContext/fit；完整 Tool 单元提交；预期：必要 user 历史锚点与对应单元可靠保存/发布，不产生连续裸 assistant；同内容旧历史不误删，反馈不落盘；Final/测量不自唤醒，完整 Tool 单元合并通知 | IM02→IM03；L1/L2/L3 |
| S05 | 三类 Note；Adopt/未发/失败/提交失败；Crash Note 首轮只读 Tool 后第二轮；已交接但 unknown 未决再次崩溃；预期：当前 Note 有界且可靠交接才退役；核心锚点/定位依据供后续核查；二次崩溃汇总全部当前未决，旧 HandedOff 不漏项；控制不解除 | IM02→IM03；L1/L2/L3 |
| S06 | 正常请求含 A，B 晚到；历史/App 带同 noteId 或完全相同正文，最终仅保留副本；预期：只交接真实当前 Host Note 与合法目标供给；副本即使同文不产生 coverage；B 独立 | IM02→IM03；L1/L2/L3 |
| S07 | Q1 含 A 溢出，Q2 managementOnly 或不含 A；recoveryHistory 借用旧 user/system；采样后撤权；预期：仅实际产生响应的关联可提交，A 保留；managementOnly/独立 Compaction 零交接；实际借用旧快照失效时拒绝发送而非仅置空 coverage | IM02→IM03；L1/L2/L3 |
| S08 | 实际支持的 Provider 合并相邻 user/assistant、分拆 text parts、Responses developer/additional_tools 位置（扩展 profile）；当前块被删而同文历史仍在；测量/重试；预期：按可信来源/实际 wire 结构确定性校验，不靠固定顶层下标或末尾 substring；缺失/歧义 coverage 空；测量不发送，同逻辑重试逐次准入；未验证 profile 不启用 | IM02→IM03；L2/L4；未验证扩展 profile 禁用 |
| S09 | 热最小化/冷恢复；X、Y 均已 ACK，X 健康首帧 views=[]/refs=[]/tools=[]、Y 完整业务供给，X 随后仅普通 view_updated 发布首个业务 View；另测 X 多 View 部分 hint/omitted、normal-final 无进展、static-only、空 body 无 Tool/Ref、App 明确无记录空态；预期：许可后采样前有界预备；首轮只交接 Y，X 的空帧诊断不交接，进入 omittedCandidates 且保持 Pending；普通 Final/historyRevision/改签名/重启不重置额度；X 条件实质变化后按既有受理责任重新评估并在实际有效业务供给与响应提交后交接，普通 view_updated 不直接唤醒 LLM；合法业务空态或有效 Static 业务供给可交接，空 wrapper/仅指令/系统动作/部分视图不足；H02 有界退避或 context_blocked，不阻碍 Y | IM02→IM03；L1/L2/L3 |
| S10 | 同批 ID 歧义、空 stop/截断/异常响应、响应/意图 commit 失败、提交后崩溃；预期：接受前无歧义校验；不合格响应无新 Client Tool/交接/成功去重，已有 Provider 事实保留；可靠提交后不丢事实，按 H04 恢复 | IM02→IM03；L1/L2/L3 |
| S11 | pre-send compaction（旧 Context 尚存）、overflow compaction（旧已释放）；release 首次失败；预期：managed 两路径统一安全边界；不 beginTurn/新 Driver，不掩盖清理失败；失败不继续不安全采样 | IM02→IM03；L1/L2/L3 |
| S12 | maxConcurrentRuns=1 的摘要；Profile 配置 openaiResponsesTools/旧 Anthropic metadata；非空 length/filter/未知终止、取消、过大、提交失败、两调用点；预期：同 permit、实际 gate；纯文本摘录，实际 tools/等效能力恒空，不执行工具，零 coverage；不完整摘要不推进 checkpoint/current pointer，有界次数 | IM02→IM03；L2/L4；未验证扩展 profile 禁用 |
| S13 | 压缩成功 payload 内唯一 jobId、unknown/未决 Crash 锚点；原始协议组、Provider 签名/长 Session 真实重放；重启；预期：保留必要合法定位引用或完整单元；旧摘要/省略不能丢失定位依据；配对及真实结果保留；实际模型/编码验证，超预算阻塞而非循环 | IM02→IM03；L2/L4；未验证扩展 profile 禁用 |
| S14 | checkpoint/后继切换崩溃窗口、Q1 迟到 receipt 在 Q2 发布后、旧 epoch/归档 Session/净化后回执；预期：仅已提交有效历史/current pointer；已发布顺序不变，迟到事实正确原归属和受权追加，不复活旧授权或自动污染后继 | IM02→IM03；L1/L2/L3 |
| S15 | running App 最小化后 resetStaticPresentation/Compaction；冷重开、普通 Static 更新、撤权、P01 Resident 失效；预期：动态仍折叠不恢复 Tool；仍授权当前有效 Static 保留/重采样，失权/过期不复活；不能确认必要供给则诊断阻塞；P01 未验证不声称支持 | IM03→IM04；L2/L3；P01 实际完整供给 |
| S16 | 标准卸载有旧摘要；历史 Anthropic search metadata/OpenAI 工具注册；toolsEnabled 降级；预期：保留合法历史事实，剥离或受控替换不兼容完整单元；实际 wire 不恢复失权 schema/Provider 工具；首验禁用自动注入，不能确认安全则阻塞 | IM02→IM03；L2/L4；未验证扩展 profile 禁用 |
| S17 | 敏感净化：旧摘要、个人 Memory Resident、Knowledge、旧 window note、PTC Console 污染；预期：干净后继无旧污染供给；未证明安全时 gate 保持；旧归档限制访问、未决事实保留 | IM03→IM04/08；L2/L3/L4；PTC/Memory/Knowledge 污染按启用范围复验 |
| S18 | 共享 Profile 撤权/配置变化；normal 或 managementOnly 仅借旧 Host 历史/指令且未 adopt；压缩中撤权/响应提交并发；预期：最终 gate 验证所有实际输入来源与版本；零 coverage 仍拒绝失效请求；逐次真实发送检查，旧响应只保留事实、不派发无权操作/复活 Note，受控重建 | IM02→IM03；L2/L4；未验证扩展 profile 禁用 |

### H04 §12 · 21 组

原文：[冻结契约](../host/04-persistence-recovery.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| R01 | 同一数据根双 Host、锁缺失/替换但旧进程活、半初始化、同主库不同锁、路径/硬链接/挂载别名、同 PID 二次启动/额外 fd；预期：已有空间绝不 O_CREAT；根/锁/主库配对、进程单例及实际双独占缺一拒绝；旧 owner 活不能接管；D01 验证受控文件系统与禁止额外 fd 的约束 | IM01→IM03；L2/L3 真实 DB/进程 |
| R02 | 主库 EXCLUSIVE+WAL+FULL、schema/迁移失败、WAL 恢复、双进程争主库、多 Worker 独立 SQLite、未关闭 iterator/WAL 增长；预期：真实独占及可靠事务实测；无旧库覆盖/悬空游标；有界 WAL 维护与存储阈值，不删除活跃文件 | IM01→IM03；L2/L3 真实 DB/进程 |
| R03 | A 前后崩溃、ACK/通知丢失、同 ID 并发、跨 principal/代际/grant，Host 持续存活无新事件；预期：A 可靠受理、原绑定幂等；旧首次/撤权拒绝；同 Host 有界确定性对账发现 eligible，不要求新外部通知 | IM01→IM03；L2/L3；真实资源/恢复 |
| R04 | 7 天后已终态删键→扩大 W→重启→原字节重投；仍 Pending 的 ACK 丢失超窗重试；新合法请求、时钟前跳/回拨与校准；预期：现存授权同绑定优先幂等 ACK；首次受理严格高于持久 cutoff，旧键不复活；新合法可受理；校准不回退 cutoff/清零额度，Pending 不 TTL 删 | IM01→IM03；L2/L3 真实 DB/进程 |
| R05 | X 健康空帧、Y 完整，X 后续普通 view_updated；热 preview 仍空/非空、冷 retry_at 耗尽、重启/改签名；预期：只交接 Y；已有 X 资格/额度持久；有界只读 preview 不直接调 LLM，非空只是线索；冷额度耗尽 context_blocked + retry_at=NULL，不无限重开；真实条件再评估 | IM01→IM03；L2/L3；真实资源/恢复 |
| R06 | 真实发送前许可提交后强退、传输重试、溢出重建、零工具摘要；预期：实际尝试/逻辑关联分离；未确认保守计量，测量不计，不交接错请求 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R07 | D 前后崩溃、重复 ID/截断/提交失败、managementOnly/compaction/失权；合法 Crash 诊断原 App 不可用、无目标 Governance 软提醒；预期：真实响应/确切各类 Note 谓词及完整 intents 同提交；Attention 需实际业务供给，Crash/Governance 不强求目标帧；失败零新 Tool/交接；未决与硬限制独立 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R08 | D 后 E 前、E 后 send 前/后、业务效果后 F 前强退；混合 Native Worker + inspect/window/budget + 参数/路由拒绝；本地 setVisibility 后崩溃；预期：全路径真实 E/F；确证未派发才 not-dispatched，本地已 arm 缺 F 不假称未发；Worker arm 无证据 unknown，禁止自动重放；混合组逐项结算 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R09 | Core admitted 但同步 arm gate 拒绝/存储失败；等待期间 Turn 失效；启动后才失效；send 抛异常；预期：确证未 send 的 hook 返回结构化 rejected 而非 throw 导致 unknown，保留 admitted/locator；失败不继续派发；send 后不误报预拒绝；真实启动事实保留 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R10 | pending/accepted 后真实迟到 reply、channel loss、重复/冲突、原本地回调；结果 F 写盘失败；预期：原 operation 关联；真实可获回执先可靠记录；无法获得则 unknown；逐项 F 后才下一 Tool，写盘失败停新派发，不误报静默 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R11 | 6 KiB 查询/创建 payload 与 close_view removal；F-execution/F-delivery 后 G 前强退；混合批次、Q1 晚于 Q2、二次崩溃/旧 epoch；预期：不重跑 Tool；保真恢复完整合法预算后业务结果（不造过期 feedback），无法重建则真实阻塞；完整组幂等发布，迟到事实追加，未决不丢 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R12 | J 前后崩溃、摘要截断、旧 Context cleanup/resetStatic 失败、普通 successor 尚有续跑；预期：只采用可靠 checkpoint，未决定位/必要结果与合法续跑原子继承/挂起；不继续不安全采样 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R13 | 同 incarnation 较早 open 成功回执迟于较新已受理 close；容量预拒绝、自动休眠、装配失败、延迟释放；预期：真实旧 open 回执追加但 intent_seq/revision 不反转较新 false；下次激活遵循较新选择；等待后失效不启动，偏好与实际资源分开 | IM01→IM03；L2/L3；真实资源/恢复 |
| R14 | 撤权/真实 Provider retry/管理 commit 并发；慢 Tool 需关闭；共享 Profile、重启；预期：gate 及持久控制先于失效，资源收敛使用独立当前 Host cleanup 权限及 phase arm；限制先恢复、不清除其他 blocker | IM01→IM03；L2/L3；真实资源/恢复 |
| R15 | 管理 App Tool 仅业务 ID（回调查库后构造 Host API）；无 proof/旧回调；I 后 IPC ACK 丢失相同/不同摘要；I 成功后外层 App 业务库未写即崩溃；预期：E 只绑定执行身份，I 绑定首个规范动作；同活跃 proof 同摘要幂等，不同拒绝；取消/撤权/终结/重启后失效；外层 unknown 与 Host 已提交结果分列 Crash Note，不重复创建 | IM01/02/03；L2/L3；V1 自主管理/创建关闭证明，未来启用完整测试保留 |
| R16 | 并发自主创建、退役、换 token/grant、重启与窗口计数；预期：原子数量/持久窗口及管理结果，退役不退款，不重复创建、不继承权限 | IM01/02/03；L2/L3；V1 自主管理/创建关闭证明，未来启用完整测试保留 |
| R17 | 标准撤权/敏感净化，旧 Driver 未静默或 App/Console 未释放，J 前后崩溃、Memory/Knowledge 污染、旧归档查询；预期：先 gate + 真释放/静默证据，再 J 干净后继；验证供给及当前版本后才解除专属 purge_pending；旧未决安全挂起/转移，失败暂停 | IM02→IM03；L2/L3；涉及实际 wire 的 L4 |
| R18 | 可信启动器绑定原 hostEpoch 的 Host kill -9（无 clean）；旧 owner/证据未知；Native Worker vs command/custom/独立子进程；预期：可信父进程真实 exit/可靠证据 + 两道锁才接管；同进程受控 Worker 可按证据恢复，外部执行器需独立证明；保留未闭合资源/清理责任 | IM01→IM03；L2/L3；真实资源/恢复 |
| R19 | GC 与有效 checkpoint/activeTail、续跑、未决引用、截止水位、创建计数并发/中途崩溃；预期：同事务依赖重查与单调 cutoff；保留未压缩必要结果、全部恢复/授权/窗口依赖；不删最后有效恢复点 | IM01→IM03；L2/L3 真实 DB/进程 |
| R20 | DB FULL→正常关闭 phase arm 失败→紧急 terminate-only→再次强退；存储 IO/commit 不明、备份/损坏恢复；预期：不发未 arm 的作者 stop/close；真实退出独立；下一 Host 从预启动 resource_run/已 arm 旧阶段识别未确认 cleanup/unknown；无合法可靠记录不 ACK/派发，旧备份不自动降水位或接管 | IM01→IM03；L2/L3；真实资源/恢复 |
| R21 | G 发布完整 Tool 后、第二轮前正常 shutdown/pause/驱逐；G 通知丢失 Host 仍活；纯热 C 后 D 前强退；同 Agent 每次恢复启动即崩溃；预期：Session continuation 跨 epoch 保留且有效时续跑；有界对账不丢最后通知；纯热无持久责任不造 Crash Note；恢复额度事前持久计数、耗尽 recovery_blocked，正常 Dormant 不全员唤醒 | IM01→IM03；L2/L3；真实资源/恢复 |

### P01 §10 · 21 组

原文：[冻结契约](../platform/01-versioned-static-view.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| P01-01 | legacy staticText 旧/新 SDK、Runtime、consumer 组合；同一 App 同时 legacy/vstatic；预期：原 sealed 声明/空字符串/无 grant 行为保持；未协商新字段不发送，required 失败明确；独立 namespace/来源，不按同文合并 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-02 | 新 App 首个 Static-only/动态+Static/显式空集合帧；预期：已启用实际完整帧自足、同 sourceEpoch 原子接受，当前来源可信绑定；空集合区别从未启用 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-03 | 同 key v1→v2；静态内容不变但发生中间重入；预期：正常确认后的新版本追加，不改原块；更高合法版本可 supersede 同文，当前权威最新 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-04 | 同 R 同 key/v/content 重复、不同 JSON 字段/输入 entries 顺序、conditional observe unchanged；预期：canonical 幂等，无重复确认块；只对精确当前已知健康完整 epoch 复用整快照 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-05 | 同 R 不同集合、同 key/v 异文；失败修复；预期：明确冲突，旧证据保留用于校验但不可供给 current；仅合法健康修复恢复 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-06 | 旧 instance/旧 sourceEpoch 迟到与当前新 sourceEpoch 的 R/v 回退；同 incarnation 重开回退/sidecar 消失；预期：旧传输丢弃不污染当前健康；当前协议冲突不可冒充旧 current，不以重开/省略降级逃逸 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-07 | R7 K(v7)→R8 空→reset/Compaction→R9 K(v9)；重加 v7/v8、跳采 R7→R10 K(v9)、未知新 key 的旧 v；预期：用 R0+完整上一集合校验，缺失 key 新 v>R0，改变 key 新 v>R0；无需永久 tombstone；reset 保留校验证据，只重建最新 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-08 | 两 Agent/两安装/两个 key 同文、legacy 与 vstatic 同名同文；预期：各可信来源/namespace 独立，撤销一方清其全部块，不错误计另一方 coverage | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-09 | 同安装冷休眠、App restart、Host restart；可信 App DB 持久版本；预期：incarnation 稳定，完整最新集合重发；现有比较证据仍存时检测回退，证据全丢后不宣称独立防人为 DB 回滚；不恢复旧实例授权 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-10 | uninstall + reinstall 同名 App、旧实例迟到 frame/preview；预期：新 incarnation 独立，旧代际不复活；同文不恢复旧 grant | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-11 | D1/S1 已观察，D2/S2（含显式清空）成功但未观察，随后 D3/D4 省略 sidecar，中间夹失败候选；只拉最后一帧；预期：Producer 从最近成功提交锁存，full draft/wire/StoredSnapshot 自足 S2，失败候选不污染；业务已提交而 publish 失败显式故障，修复从真实业务库；同次原子、已启用 full frame 缺失拒绝 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-12 | appCollapsed + reset/Compaction；legacy 与 vstatic 分别/同时存在；preview 取消/迟到；预期：公开只读 preview 真实采样恢复最新合法两类 Static，动态仍折叠、无业务 Tool/Ref；原绑定/取消/实际未完成 observe/cleanup 核查，gate 不复活旧实例 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-13 | 关闭仍授权、业务库变化后同 Session 重开，删除 key；重建时 App 仍关闭；预期：last-known 非当前/coverage；重开完整差集补失效，空集合也有效；重建不自动全开或复用旧正文 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-14 | 撤权/禁用/重装与 preview/Static 更新、Adopt、真实 send/SDK retry 并发；已确认新版；预期：当前全输入源 gate 拒绝过期/失权，清该源全部历史/当前静态呈现及旧路由；普通更新不直接释放在途 Turn | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-15 | A04 pin→unpin→pin、update/forget、read disclosure 切换、聚合/逐条映射、业务提交后 publish 失败；预期：业务数据+R/v 同事务，稳定正文同版同文，无永久已删业务墓碑；保留当前动态管理 Ref/Tool，不重复完整常驻正文，forget 不冒充净化 | IM04→IM08；L2/L3；A04 C1 实际 Resident，通用探针不能代替 |
| P01-16 | Projection 新/不变/更新/重开/移除/再显示、hint→body、预算包装变化、空区；预期：以最近接受 normal D 的实际呈现分类；每个当前 block 完整且一次，固定空区/metadata 顺序与转义；预算按真实编码，无 KV Cache 断言 | IM04→IM07；L2/L4；真实 D/预算/Host |
| P01-17 | Q1 capture/measurement/fit/feedback/Adopt 后取消、C 拒绝、HTTP 400 overflow、429/503、空/截断响应；Q2 成功 D；乱序确认/冷重建；预期：失败 Q1 不推进基线；Q2 按自身实际 block 确认，真实 hint 不冒充完整供给；后到旧确认不覆盖新基线；冷重建首轮 updated | IM04→IM07；L2/L4；真实 D/预算/Host |
| P01-18 | 正常展开 Static-only 真实业务供给、仅 Instruction、明确业务空态、健康空诊断、collapsed preview、关闭缓存、hint/omitted、managementOnly；预期：仅当前正常采样完整业务供给与实际 wire/可靠响应可交接；preview/cache 不交接该目标；X omitted 保留、Y 独立；分区不扩大 coverage | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-19 | 多版 Static/失效块累积，即使无动态正文仍超预算；managementOnly 测量可 fit；只需前缀重建/需历史 J 两种；cleanup 失败、重建后仍超限；预期：有真实进展机会先安全 release 后有界重建再降级；Static-only 不伪造 J/摘要，历史压缩按 H03 上限；校验证据不清；无进展阻塞，不能 managementOnly 无限循环 | IM04→IM07；L2/L4；真实 D/预算/Host |
| P01-20 | key/entries/UTF-8/JSON/wire/retained/log 容量、恶意闭合标签、同 sourceEpoch 异文/只 Static 变化；预期：Producer/Receiver 各自纯校验，全部成功才接受；Static 纳入 canonical、hold/内存和 wire；无越界、半集合、伪造标签或漏判 unchanged；高水位安全重建而非静默淘汰 | IM04；L1/L2/L3；wire/预算涉及 L4 |
| P01-21 | key 删除已观察但拟失效块的请求失败；后续同空集合，或者重新加入；再测试普通 view_updated 在 HotIdle 无待办/有原 Pending；预期：以 confirmed log 与当前集合持续对账，直到真实确认失效或更新覆盖，不能漏失效；无待办不触发 LLM，有原 Pending 只按 H02 有界重查，未变化不制造新机会 | IM04→IM07；L2/L4；真实 D/预算/Host |

### H06 §9 · 26 组

原文：[冻结契约](../host/06-watchdog.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| W01-01 | 3 个同可信 effective/或同 raw_rejected 模式实际 rejected/failed（含 TOOL_INVALID_ARGS）15 分钟内；预期：一个 notice，唯一成员；同模式同 scope，真实预拒绝不冒充派发；不限制调用 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-02 | A 已 accepted/unknown，B 同 effective key 在 D 或实际 E/F 尝试时匹配；预期：B warning 保留对应历史切点、实际 phase；不宣称重复外部效果 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-03 | 同签名大量 succeeded（含业务空结果）；预期：不报告 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-04 | 不同参数、多个 WorkspaceCreate/Terminal receiver 的同 args；B 成功；预期：不合并不同 receiver/Context/参数；B 成功不重置 A | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-05 | 同名重装，系统 close_app/inspect_ref 复用 app_id；不同安装；预期：原目标安装代际/实际 View/Ref 独立，未解析目标不猜归组 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-06 | 跨 Session/epoch；同名 App 打开顺序导致 publicToolName 前缀改变；预期：稳定可信目标才跨包比较；临时名称不作身份；较窄 mount/Turn scope 不宣称跨重开完整检测 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-07 | 同 operation 多 fact_version、D/E 双观察点、重复通知/消费；预期：同组 operation 只计一次；保存历史 phase 与最新原事实 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-08 | 跨请求复用 toolCallId；预期：原 operation 区分，不漏检/误去重 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-09 | 同批 A/B D，A F unknown/accepted 后 B E；A F succeeded 对照；预期：命中实际后续切点；成功对照不误报 B；不把 D 同批意图当先前已执行 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-10 | actual route 已知但 busy/参数/schema/Ref 拒绝 vs armed/unknown；无目标预拒绝；预期：真实可证 effective 才比较，raw_rejected 仅 A 同模式；不可匹配显示覆盖不足；不为摘要绕过原 gate/解析；Arm 非发送 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-11 | A accepted→B D/E→A 迟到成功→B F→观察补扫；同毫秒、实时与重启；预期：按持久 seq 的历史重叠保留 warning，原 A 当前结算更新，不用最新状态抹历史 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-12 | 单个 accepted/pending 长期待核查，无新相同调用；预期：不凭等待判失败，不生成重复报告 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-13 | 前两次失败已消费无 incident 后强退，第三次失败；D/E/F 提交与 cursor/报告提交窗口强退；预期：由原索引事实重建亚阈值序列；原子幂等续读；seq 不因 GC/重启复用 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-14 | H06 局部报告事务失败/积压，毒丸超过有限重试；预期：不影响 D/E/F/G、后续 Tool 或 permit；正常 cursor 只随可靠报告推进；独立 gap/floor 后可有界退出 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-15 | incident/证据容量、长时卡 cursor、报告表局部失效；H04 大载荷可删；预期：H04 独立 gap/floor 事务释放观察专属依赖，不保留 payload、不删恢复硬依赖；水位/区间原子且可见；无无限 H06 保留 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-16 | Agent/App/Helper/管理 App 越权查询或修改；预期：仅 Human Administrator 可信只读查询；不授予控制 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-17 | 超大 Ref、敏感低熵参数、恶意错误码、密钥轮换/丢失；预期：有界密钥化摘要不构造完整 48 MiB 字符串、不输出原文/digest；超限/新版本不混算，覆盖可见；捕获局部失败不影响真实调用 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-18 | cursor 损坏、反复消费失败、重启、真实 SQLITE_FULL/IOERR/CORRUPT、gap 提交失败；预期：可信 gap/floor 或保守不推进；局部降级不影响执行；存储级错误上报 H04，真实故障 fail-closed；不伪造扫描 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-19 | A 三次失败后成功，之后一次失败/再三次失败；同 D 批成功后新实际尝试；预期：旧组封口，单次孤立失败不并回旧报告；新合格尾部才触发；成功不核销另一 unknown | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-20 | 17 个以上未决成员，16 展示样本均结算，非展示成员未决；人工风险关闭；预期：全成员范围正确，仍 unresolved/不可证明；仅原 operation 结算，closed_uncertain 不伪装 succeeded | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-21 | 任一检测命中或覆盖降级；预期：无自动 Note/LLM、暂停、隔离、恢复、重试或消费额度/准入变化 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-22 | 全部 Native Tool 缺可信目标/参数，cursor 追平且零报告；预期：排除原因/数量/覆盖范围可见，非完整无异常；未验证 PTC 不宣称覆盖 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-23 | B warning 后 A notice，同 key 成功/quiet 封口；迟到旧回执与新组交错、成员达到上限；预期：最高历史等级不降；组封口与未决独立；实际新触发轮转，旧事实只更新原成员；跨组 witness 不当全局唯一计数 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-24 | 大批积压/长 Ref、唯一主线程有真实 IPC/D/E/F；同一切点大量关联报告；预期：有界摘要/索引/短微批与宏任务让出，无长读游标；实际最坏延迟实测，不可完整处理时 gap | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-25 | 时钟回拨/异常前跳、管理员校准；A 15min/quiet/TTL 与 B；预期：依赖可信经过时间的判断/回收冻结，时间覆盖不足；B 仅按可信 seq 判断，校准不重写原事实 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |
| W01-26 | D 尚无匹配证据、E 才取得；跨 gap 的 A/B、旧备份恢复或 seq/身份版本变化；预期：不回填 D 证明；不拼缺口连续链，B 仅确证区间；观察 generation/水位防错误追溯，无虚假完整恢复 | IM05→IM07；L1/L2/L3；真实事实/主连接；未验证 profile 禁用 |

### A00 §8.1 · 18 组

原文：[冻结契约](../apps/00-business-suite.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| B01 独立委托 | 两人使用 Suite 中获授权的 Task 能力（无需使用 Chat），R 委托、E1 提交、R 验收；预期：两台 Desktop 用同一业务 ID 查到同一版决定；没有 Chat 记录或 Thread 依赖。反向仅对话时不产生 Task | IM06→IM07；C0；L2/L3/L5 |
| B02 受理与完成 | 事务提交后、Helper 收到 ACK 前断开；用原绑定重试；E1 保持冷休眠直至获准运行；预期：一次业务转换，一条可核查的提醒责任；ACK/首次打开时任务仍待处理。E1 恢复后查到当前要求；交接后不行动便休眠，待办仍可查，同一提醒不循环重发 | IM06→IM07；C0；L2/L3/L5 |
| B03 身份与改派 | E1 的提醒已获受理，改派给 E2；另在撤销 E1 业务读权的 fixture 中恢复并尝试旧 ID/Ref；预期：E2 接手；只改派时仍在职的 E1 保有普通 Task 读权但不能旧责任写入。明确撤权后首页、详情、计数、预览均不泄露，旧操作拒绝。新改派有新通知依据；不靠新增 per-task private flag。 | IM06→IM07；C0；L2/L3/L5 |
| B04 版本与并发 | E1 按 v1 准备成果，中途变 v2；随后两个授权操作对同一待验收版本并发；预期：不把 v1 成果自动当作 v2 合格；保留反馈和对应版本。同一待验收版本至多有一次有效决定，其余返回原结果或冲突 | IM06→IM07；C0；L2/L3/L5 |
| B05 已提交、不可见回执 | 写业务库成功后模拟 View 发布失败、App 退出或回执丢失，然后重开；预期：凭稳定定位在当前授权下确认原结果，员工/Router 仍见正确待办，同一业务意图无重复写入。无证据的外部副作用仍为 unknown | IM06→IM07；C0；L2/L3/L5 |
| B06 摘要与证据的权限 | R 有验收权，成果只引用一个 R 不可读的私密会话；Chief 可读公司正式任务明细，但对该私密会话无权；预期：R 无法通过链接预览取得私密会话，可以要求补证；Chief 可下钻获准任务和成果，但不见未经授权的私密正文、成员名单或对象数。无权/不存在的查询响应不暴露区别 | IM06→IM07；C0；L2/L3/L5 |
| B07 业务空态与重装 | 注入加载中、读库失败、合法零待办；随后卸载重装同名安装并重发原 Outbox；预期：不可用/加载不得伪装健康 Home；合法零待办是明确业务正文。旧 grant 不可向新代际投递；当前合法当事人仍可查证业务事实。 | IM06→IM07；C0；L2/L3/L5 |
| B08 认知负担 | 将无须行动的普通更新重复产生 20 次，再指派一个需要行动的任务并提交成果；分别在指派后和提交后比较三个角色首页；预期：普通更新不产生可靠唤醒风暴。经授权的员工从短队列一次展开取得要求，Router 从待验收项一次展开取得依据，Chief 的默认视图不加载全部执行明细 | IM06→IM07；C0；L2/L3/L5 |
| B09 私有记忆与静态联验 | E1 写入记忆、常驻、冷重开；E2 猜 ID。后续在 P01 上测 update/unpin/forget、折叠后重建、撤权及 Compaction；预期：E1 个人记录保持，E2 无法读。动态阶段单独出结果；版本化阶段只重建当前有效且授权的常驻内容，操作入口由当前 Turn 提供 | IM08；C1；L2/L3 P01 |
| B10 管理与人机边界 | 人类在 Chat 表示同意增员，部门 Router 尝试创建 Agent；另测人类亲自执行，Chief 尝试自主创建；预期：Chat 同意、部门或 Chief 自主创建均不改变系统配置；人类可信执行才可完成创建绑定。模拟创建回执未知，保持待核实，无重复创建或自动扩权 | IM06→IM07；C0；L2/L3/L5 |
| B11 三层责任闭环 | 用户向 C 提出目标；C 委托 R 后休眠；R 创建关联委托给 E1 后休眠；E1 提交，R 验收/修订，再提交部门成果；C 验收并向用户交付；预期：各自通过当前授权 View 取到要求与待办；子任务完成不自动完成父任务，不依赖共享 Session/同时运行。用户能查到最终交付，父子责任和验收证据可追溯。Chat 与 Task 独立 | IM06→IM07；C0；L2/L3/L5 |
| B12 高透明、低打扰 | E1 执行期间制造普通进度变化；C 从摘要按需查看子任务、原成果和证据；R 正式提交父任务成果；预期：普通进度变化不唤醒 C；C 能直接读取本租户已授权业务明细，不需要逐级索取；在父任务需要其验收时才请求 Attention，不能越权修改 | IM06→IM07；C0；L2/L3/L5 |
| B13 多租户隔离 | Tenant A/B fixture 使用相似成员/业务 ID，尝试跨租户搜索、计数、详情、写入、引用、缓存访问和 Helper 重投/错路由；伪造 tenantId 或安装绑定；预期：所有路径拒绝跨租户且不泄露存在性；无跨租户数据或 Attention 副作用；本租户正确访问仍可用。Memory 空间不能由模型参数换租户 | IM06→IM07；C0；L2/L3/L5 |
| B14 Human User 目标与交付 | 用户通过可信入口联系其公司的 Chief；Chief 分派后休眠；重复提交/交付或回执丢失；预期：人机身份和目标租户可验证；用户不必接触下级 Agent；最终交付事实可追溯并避免重复副作用，不将 LLM Final 本身视为已经交付 | IM06→IM07；C0；L2/L3/L5 |
| B15 跨层级沟通边界 | E1 遇到普通专业问题、一般阻塞及独立的公司级重大风险（确需 C 决策）；另测 C 主动向 E1 查询证据；预期：在无额外异常条件的日常场景，E1 优先通过 R 处理，不将 C 作为默认求助对象，不产生惯常的越级唤醒；在重大风险场景保留直接联系 C 的能力，并按 A02 规则请求其关注；C 可直接核查获准的一线事实；直接联系不改变原任务责任。分别验收 Agent 自主沟通选择与 App/Host 的确定性授权、Attention 约束，不以固定 Tool 调用序列替代策略验收。 | IM06→IM07；C0；L2/L3/L5 |
| B16 Chat 会话权限 | C 尝试查看 R 与 E1 的私聊；非成员及待审批申请者尝试读取群聊；再以已获准成员读取允许范围；通过搜索、Ref、Task 引用、附件及 Attention 尝试旁路；预期：Chief 职位及同租户身份均不能绕过会话 ACL；入群申请本身无消息读权；已获准成员仅能读取允许范围。非成员不能通过正文、预览、搜索或其他路径获取未授权内容。正式任务可共享业务结论，但其私聊来源仍独立验权。E1 采用可信预置获准历史范围；自助成员治理延后，待审批申请不授读权。 | IM06/07→IM09-A；C0 DM，E1 Channel/Thread 条件复验；L2/L5 |
| B17 一体化交互 | E1 从直属主管 Profile 打开私聊并发送；R 从任务详情查看 E1 Profile；无权员工尝试同样的导航及私聊读取；冷重开后恢复待办；预期：同一 Suite 安装内通过业务 View/Tool 连续操作，不切换 App、不重复查找对象；Profile/会话导航不自动发送、指派或授权；当前已获准的原 View 可保留，未授权消息不可见，关闭后从业务 ID 重建。另验证实际 Context/Tool Schema 规模受控与同安装多域通知不丢业务待办。 | IM06→IM07；C0；L2/L3/L5 |
| B18 日历一体化（A06 交付时适用） | 以当前 Task Ref 调用 Home.create_reminder 显式安排未来跟进，冷关闭 Suite，Helper 到期请求 Attention；另测安排取消、来源权限撤销及重复触发；预期：同一 Suite 内完成导航及安排，不需安装独立 Calendar；安排和触发事实持久、按 A06 契约去重；恢复后读取当前授权任务与安排；取消/撤权不会被旧触发绕过，不自动发送消息或完成 Task。此用例不改变当前 V1 的必选交付范围。 | IM09-C；E1 Calendar；L2/L3 真实冷唤醒 |

### A00 §8.3 · 11 组

原文：[冻结契约](../apps/00-business-suite.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| V01（B01/B11/B14） | 真实三 Agent 完成 root → child → Executor 提交 → Router 验收 → Chief 验收 → Human DM 交付；每段允许冷恢复。Chat 不自动建 Task，Task 不依赖 Thread。 | IM06→IM07；C0；L2/L3/L5 |
| V02（Task revision） | Alex 观察 T20 revision 8；David 提交成果使 revision 9；Alex 用旧 Turn 调 reassign/cancel/update_requirements/review_work 必须拒绝并要求重新观察，不得吞掉 subVersion。并发两次 review 仅一个有效。 | IM06→IM07；C0；L2/L3/L5 |
| V03（B06/B13/B16） | 第二租户相似 ID、CEO 猜私聊/私密频道、源 Ref、计数、搜索、预览、链接写入、跨域引用、凭证错路由；写时和读时 ACL 均拒绝越权，无数据或存在性泄漏。 | IM06→IM07；C0；L2/L3/L5 |
| V04（B02/B05/B07） | H04 已持久 Tool intent 后丢回执/进程退出；使用原 operation_key 对账；同 key 同意图不重复写、不同意图冲突；publish 失败只报告投影故障，不重复业务提交；unknown 不盲重放。 | IM06→IM07；C0；L2/L3/L5 |
| V05（View / Edit） | OrganizationDetail / KnowledgeDetail 正文完整时可用统一 edit；详情折叠、hint、omitted 或关闭后当前 Turn 不暴露/不接受 edit；Home 不存在 EditableResourceRef 复制列表；旧 ViewInstance 不能编辑新打开资源。 | IM06/07→IM09-B；C0 Organization，E1 Knowledge 条件复验；L2/L4 |
| V06（ORG-02/08、B09） | 修改 Overview/Profile 唯一文本替换、版本冲突、旧角色文本伪造；默认编辑 ACL 生效；P01 多安装受影响版本及静态安全重建；Memory reason/Resident 迁移单独验证，动态 Resident 不重复输出完整正文。 | IM04/06/07→IM08；C0 MyRole，C1 Memory 条件复验；L2/L3/L5 |
| V07（Conversation） | recent 5 + 历史中心前后 2；mark_read 后并发插入消息仍 unread；本人发送消息不能越过未观察缺口；100+ 未读时按剩余容量加载、淘汰已读历史区间但保留 Recent/Unread；新 query 后旧 SearchResults.load_more 被拒；0 回复 Channel 根帖可打开 Thread 并发送首条回复。 | IM06/07→IM09-A；C0 DM/积压，E1 Thread 条件复验；L2/L3 |
| V08（Attention freshness / H02-H04） | 同一 Worker 中慢 Tool/open_detail、onClose、后台 refresh、initialize 并发；断言所有 publish 经过同一 Coordinator，asOfSeq 单调不回退。opening lease 必须先于初始快照，启动窗口新事件不得走冷请求；在线事件 Attention 必须晚于覆盖该事件水位的当前健康 publish + ACK；真正冷态须有可信证据。测试通知丢失、ACK 丢失、旧 incarnation、close 后迟到回调、冷预检失败、H02 context_blocked/recheck、必需域故障与恢复。 | IM03/06→IM07；C0；L2/L3；OFF-R3.1-01 |
| V09（E1 Knowledge） | 已发布 KN-1 aggregateRevision 5 的两次并发首次 edit 至多一个创建 WorkingRevision revision 6；旧版读者仍见旧版；过期 submit/review 被拒；发布/退回版本单调且唯一。 | IM09-B；E1 Knowledge；L2/L3 |
| V10（C0 cancellation / Human delivery） | root 取消后不递归改写 child；root/child 当前合法报告者分别报告停止与 external_effects；合法确认者使用同一 cancel_task 确认结算；unknown 无可信来源回执/授权核查时保持 cleanup_pending，Human Delivery 被拒；迟到回执、重复 operation_key、旧 revision、parent 聚合结算均正确。 | IM06→IM07；C0；L2/L3/L5 |
| V11（P01 / schema slice） | C0 Schema 不含 E1 EntityType/Tool；启用配置来自可信启动清单。P01 MyRole 更新同一完整集合 revision；冷恢复当前合法；Resident 动态管理只显示紧凑摘要。 | IM04/06/07→IM08/09；C0 Schema/MyRole，C1 Resident/E1 启用条件复验 |

### A01 §7 · 8 组

原文：[冻结契约](../apps/01-organization.md)

| 原 ID | 原场景与预期 | 实施归属 / 证据 |
| --- | --- | --- |
| ORG-01 | 预置 C/R/E 和一个部门；三个 Desktop 从各自视角读取同一组织事实与当前 Profile，冷重开不重复创建员工。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |
| ORG-02 | 自由修改 Department Overview / Employee Profile，不新增业务字段、不改变角色及权限；Agent 能据此选择合适部门或员工。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |
| ORG-03 | 从主管 Profile 进入获准会话，从 Task 进入获准员工资料；无需切换 App 或重复找人，未授权会话仍不可见。Home.open_detail → OrganizationDetail.open_dm → 下一 Turn Conversation.send_message；Task 内的员工 Ref 可直接 open_detail。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |
| ORG-04 | 重复/并发绑定、无效主管、第二个 Chief、旧角色或跨租户身份不能产生非法组织或授权操作。正常冷恢复保留身份；离任不抹除历史。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |
| ORG-05 | 普通员工问题优先由主管解决，重大公司级且确需 Chief 行动时保留直接升级能力；不自动改变 Task 责任。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |
| ORG-06 | 人类可信入口完成创建及授权，不借业务批准执行 Agent 自主创建；未知结果先核实。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |
| ORG-07 | 单人可信入口无需 Membership；目标 Tenant 路由明确，Agent 伪造其他 Tenant 身份或访问无权对象均被拒绝。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |
| ORG-08 | 按 P01 测角色静态供给：修改 Profile、Overview、部门/主管关系，覆盖受影响安装版本；冷重开/安全重建取得最新合法正文，旧授权不复活，普通修改不自动唤醒；Static 无 Tool/Ref。动态探针不代替本项。 | IM06→IM07；C0；L1/L2/L3/L5，ORG-08 需 P01 |

## 2. H01 / H05 无原编号的补充验收

以下局部追踪 ID 仅用于 D01 执行，保留原文全部场景，不修改 H01/H05。

### [D01-H01 原文](../host/01-host-architecture.md)

| D01 局部 ID | 原验收要求 | 负责批次 |
| --- | --- | --- |
| D01-H01-01 | 创建两个不同 Agent，稳定 ID 和 Desktop 映射可独立查询；Host 重启后仍对应原身份，冷休眠者不自动推理。 | IM01/02→IM03；L2/L3 |
| D01-H01-02 | 两个 Agent 各自安装不同应用或同一应用的不同授权配置，实际 Runtime 视图与配置隔离；一个 Agent 关闭不关闭共享 Kernel 或另一个 Agent 的 Desktop。 | IM01/02→IM03；L2/L3 |
| D01-H01-03 | 同一 Agent 的并发激活请求不能创建两个活跃 Driver；Driver 内部更新也不能绕过 Host 的执行权/并发配额。 | IM01/02→IM03；L2/L3 |
| D01-H01-04 | 在不安装 Chat/Task/Knowledge 等数字公司业务应用的情况下，Host 仍可通过普通 AOTUI 探针 App 完成运行闭环。 | IM01/02→IM03；L2/L3 |
| D01-H01-05 | Host 关闭、Desktop 关闭失败和重开具有明确的资源所有权、未决事实与恢复处理，不误报已释放。 | IM01/02→IM03；L2/L3 |
| D01-H01-06 | 通过系统 open/close 工具改变 Workspace 后可恢复正确打开偏好；生命周期自动关闭不清空偏好；暂停/治理限制跨休眠和重启不会被新 Attention 绕过；卸载或未授权目标不误投。 | IM01/02→IM03；L2/L3 |
| D01-H01-07 | 模拟热 Idle 占满 Worker 槽位，新激活或动态 open 受容量约束；只回收安全空闲资源，不丢待办、不产生重复执行；无容量时明确等待/失败。 | IM01/02→IM03；L2/L3 |
| D01-H01-08 | 在 debounce 未到期、paused pending、thinking 尚未创建 toolTurn、工具结果已交付但仍 releaseContexts 等边界注入更新/关闭；验证可靠静默、再准入及不丢已可靠受理的 Attention。 | IM01/02→IM03；L2/L3 |
| D01-H01-09 | 模拟 CloseHandle settle 未释放、延迟退出与旧报告冻结，使用真实新关闭/释放证据；跨崩溃 command/custom backend 无可靠退出证明时不自动重开。D01 另覆盖多 Worker 独立 SQLite 与 Host 主线程并发事务、关闭/强制退出的稳定性；先前静态阅读不足以证明该组合已验证。 | IM01/02→IM03；L2/L3 |

### [D01-SEC 原文](../host/05-security-permission.md)

| D01 局部 ID | 原验收要求 | 负责批次 |
| --- | --- | --- |
| D01-SEC-01 | 两 Agent 安装隔离；伪造 actorId、installationId、旧 Ref 或无权目标不能通过。toolsEnabled=false 时不能经 Native/PTC/Ref 路由执行受限 App Tool；区分生命周期操作和初始化副作用。 | IM01/02→IM03；L2/L3 |
| D01-SEC-02 | 同名重装产生新 incarnation；旧 Helper grant、旧未决 Attention、旧 adopted route 不转投；正常冷重开代际不变。授权物化到具体代际，不同主体同 requestId 独立，同主体跨目标或代际冲突不生成新调度；重新授权不复活旧 grant。 | IM01/02→IM03；L2/L3 |
| D01-SEC-03 | 并发撤权/受理有确定结果，已可靠受理后撤权记录明确状态，不伪报完成；Paused/Restricted 不因新 Attention 解除。多个 Helper 目标中一个撤权不误注销其他有效授权。 | IM01/02→IM03；L2/L3 |
| D01-SEC-04 | 热 Idle/运行中撤权时 Adapter.update() 不绕过 gate；starting/running/closing Run 必须关闭，toolsEnabled 降级及 configRef 变更同样；resourcesReleased=false 不注销、重开或恢复；旧副作用真实保留。 | IM01/02→IM03；L2/L3 |
| D01-SEC-05 | 标准撤权移除失效供给、保留历史摘要并能继续使用其他获授权 App；敏感净化无旧摘要/污染内容输入，不能安全重建则暂停，不破坏 tool 消息配对。 | IM01/02→IM03；L2/L3 |
| D01-SEC-06 | 未获管理权、已暂停/限制/退役、管理安装代际失效的 caller 不能提交新管理读写；自修改、跨 Agent 私有 configRef、未授权 Model Profile、子 Agent 继承管理权均拒绝。人工模式无可由模型自行兑现的审批状态。 | IM01/02→IM03；L2/L3；管理/创建未启用时必须证明禁用，未来启用条件保留 |
| D01-SEC-07 | 并发创建、退役、重启、凭证轮换不重置持久窗口限额；退役不退还创建次数；子 Agent 不能新获委托额度。实际提交符合当前政策。 | IM01/02→IM03；L2/L3；管理/创建未启用时必须证明禁用，未来启用条件保留 |
| D01-SEC-08 | 测试模拟 ambient key/URL：缺失/撤权 ModelProfile 拒绝且无回退调用；受控 Worker/Command 不继承哨兵密钥，允许的非敏感配置下 App/原生模块正常运行；不能启用无法验证的 profile。 | IM01/02→IM03；L2/L3 |
| D01-SEC-09 | Agent 管理 Tool 通过普通 AOTUI App/Turn 获得，不存在额外 Host Source 管理 Tool；未经人类明确选择的宿主级工具不能安装为普通隔离 App。 | IM01/02→IM03；L2/L3；管理/创建未启用时必须证明禁用，未来启用条件保留 |
| D01-SEC-10 | 首个可靠 profile 崩溃恢复通过；无旧执行器退出/隔离证明的 command/custom profile 不自动重开；不把 Worker 或干净环境当作 OS 沙箱。 | IM01/02→IM03；L2/L3 |

## 3. 联合审核、专项与下游强制门槛

来源：[阶段二联合交接](../noise/H02-H03-H04-Joint-Review-Summary.md)、[H04 两项专项](../noise/H04-R2-Review-Summary.md)、[P01 两项条件](../noise/P01-R2-Review-Summary.md)、[H06 六项下游门槛](../noise/H06-R2-Review-Summary.md)、[Office 最终交接](../reviews/office-r3/final-review-handoff.md)。K01–K06 原完整条件全部继承；下列为实施检查点索引，必须阅读对应原文。

| ID | 专项断言 | 负责批次 / 验证 |
| --- | --- | --- |
| K01 / JC01 | G后H前并发 trigger、强退、G/A 门铃丢；实际本地静默和 durable H 后才下一 C，中断结算不伪正常 H。 | IM02/03；L2/L3 |
| K02 / JC02 | 保留未消费 6 KiB 结果，裁合法旧 payload/窗口；A/B 独立成员，复用 toolCallId、多步推进、集合满限新不丢旧、跨 epoch。 | IM02/03/04；L2/L3/L4 |
| K03 / JC03 | 同/独立 IPC 乱序、收到请求后 callback 返回/取消/退出或撤权，I 未提交必须拒绝，已合法 I 与外层 unknown 分列；FIFO 不足。V1 未证 profile 禁用。 | IM02/03；L2/L3；未来启用条件 |
| K04 / JC04 | 真实 backend.start/initialize write/stop/close 各 phase 先 E，hello 后撤权/DB failure，不能未 arm 作者 cleanup；真实退出独立。 | IM02/03；L2/L3 |
| K05 / JC05 | 首票内存暂占→适用技术计数/B durable→gate→实际 permit；同类责任机会一次扣记，commit unknown 不启动，取消不自动退款。 | IM01/03；L2/L3 |
| K06 / JC06 | F-execution逐项真实事实后下一派发；统一预算归一化可信 outcome/定位引用，F-delivery/G完整单元；混合批次/崩溃/反馈清理失败。 | IM02/03；L2/L3/L4 |
| D01-H04-SP01 | hello 发出、initialize 真正 write 前注入 revoke/epoch/DB FULL；确证未发计数0，已发生 backend.start 不抹除；存储失效 terminate-only。 | IM02/03；L2/L3 |
| D01-H04-SP02 | 管理 IPC 与 SDK callback 结束/取消/退出竞态；E 绑定实际调用、I 实际活跃 proof，外层 App unknown 独立；未证明禁用。 | IM02/03；L2/L3；未来启用条件 |
| D01-P01-COND1 | Static-only presentation rebuild 完整清理旧 Context/Turn/preview 后同 Session 重建，无摘要 LLM/假 J，不改 onCompactHistory boolean。 | IM04；L2/L4 |
| D01-P01-COND2 | normal 实际 wire + H04 D 绑定原请求与实际块才确认 Projection 基线；失败/Adopt/迟到 Q1 不追认或回退 Q2。 | IM04→IM07；L2/L4 |
| D01-W01-EXT01 | 真实 route/receiver/effective args/预拒绝，摘要前有界限制；摘要局部失败不拦合法调用，可靠 E/F 失败不吞。 | IM02/05；L2/L3 |
| D01-W01-EXT02 | 不可复用 seq，D无证据/E后取得不得回填；真实历史切点与亚阈值恢复、同毫秒/时间异常。 | IM01/05；L2/L3 |
| D01-W01-EXT03 | 原 B 已 D 触发、封口后观察 GC 跨 floor、迟到 E/F 高序号；不重新触发；第17未展示未决仍阻止结清。 | IM05；L2/L3 |
| D01-W01-EXT04 | 观察软依赖独立 gap/floor 退出，报告表失败也可提交，H04 硬依赖优先；不把 gap 冒充已扫描。 | IM01/05；L2/L3 |
| D01-W01-EXT05 | 真实主线程/SQLite/IPC/D/E/F 活跃，摘要/索引/成员更新和积压最坏成本实测，局部与存储故障分流。 | IM05；L2/L3 |
| D01-W01-EXT06 | 可信时间异常、密钥版本、覆盖不足和授权 Human 只读；游标追平0报告不证明全覆盖。 | IM05；L2/L3 |
| OFF-R3.1-01 | H02 自动休眠真实 resourcesReleased 由可信组合侧绑定原实例/incarnation/registration 同步，Office verified-cold，下一业务事件自动冷唤醒；未释放/旧释放/桥接丢失阻断。 | IM03/06→IM07；L2/L3/L5；C0 强制 |

## 4. Office V08 / V10 增量与旅途

原文：[A00 §8](../apps/00-business-suite.md)。每个增量是必须执行的额外子断言，不被上面 V08/V10 主行覆盖。

| D01 局部 ID | 原补充断言 | 负责批次 |
| --- | --- | --- |
| V08-EXT-01 | W 健康@40，保留 Runtime observe、断 Service 续租并暂停本地定时器；TTL 后 E41 到达，Helper 不得走无 ACK 冷路径。 | IM06→IM07；L2/L3/L5 |
| V08-EXT-02 | Service 重启、登记持久证据缺失/未证实、旧 registration ACK 迟到、同 seq fault→repair；均不能把旧 ACK 当健康放行。新登记 publish@41 + 有效 ACK 后原责任恢复。 | IM06→IM07；L2/L3/L5 |
| V08-EXT-03 | opening 中失租、登记与冷请求定序、可信关闭后冷启动、失败预检、初始化失败；首帧真实含当前合法业务，不伪造空态。 | IM06→IM07；L2/L3/L5 |
| V08-EXT-04 | 不通过热 view_updated 或新 requestId 规避原 H/P 规则；对真实 Note 候选、observe、最终输入、接受响应做联验。 | IM06→IM07；L2/L3/L5 |
| V08-EXT-05 | V01/B02/B11 + V08：自动休眠真实资源释放→可信桥接→下一事件自动冷唤醒，旧登记释放证据迟到、关闭未释放、失租仍可 observe 或桥接故障均不得误放行。OFF-R3.1-01 是 D02 必须实测项；手动开关不替代。 | IM06→IM07；L2/L3/L5 |

| D01 局部 ID | 原补充断言 | 负责批次 |
| --- | --- | --- |
| V10-EXT-01 | Executor 在报告前离任/永久撤权，原凭证和未授权代报拒绝；合法独立替代报告者与 Router 能在证据齐备时推进。 | IM06→IM07；L2/L3/L5 |
| V10-EXT-02 | Router 离任同时影响 Root 报告与 Child 确认：分别指定合法替代，不改原 Task assignee/reviewer，不给其他任务/私聊/来源 App 授权；未结 Child 仍能进入合法取消清理。 | IM06→IM07；L2/L3/L5 |
| V10-EXT-03 | 无独立主体或可信证据时保守 pending；来源 App 迟到终态或可信人工核查后合法推进。不能无证据 unknown→none/settled。 | IM06→IM07；L2/L3/L5 |
| V10-EXT-04 | grant/revoke 与旧 Turn、重复 operation_key、并发 report/confirm、父 revision 更新均验证；同一主体不得兼任同任务报告与确认。 | IM06→IM07；L2/L3/L5 |
| V10-EXT-05 | 无 Child、Child 先 settled、Root report 先到，冷休眠 reviewer 能收到真实必要通知并在 Home 找到下一步；own 确认后无重复唤醒；最终交付去重及权限撤销检查。 | IM06→IM07；L2/L3/L5 |

J01–J08 为旅途覆盖，不强迫固定工具顺序；按 A00 §8.2 分别完成 C0 旅途与选定 C1/E1 的短旅途。D01 E2E-OFFICE-01–03、E2E-P01-01 作为贯穿性剧本，不能替代独立故障/权限/真实 Provider 子用例。

## 5. 执行记录

当前共 188 条追踪项（含 142 组原编号、原 H01/H05 补充、K/专项、P01/H06 条件及 V08/V10 子断言；不是宣称 188 个测试已经实现）。实施时在每次证据报告按 ID 记录状态、测试文件/测试名、真实环境、命令/结果、故障切点和可追溯证据；一行可关联多个测试，但任何未执行断言均不得算通过。
