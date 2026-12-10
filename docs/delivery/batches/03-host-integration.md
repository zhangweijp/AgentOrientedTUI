# IM03 · 新 Super Agent Host：可恢复的通用运行闭环

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G2。前置 IM01/IM02 的 X01–X04 真实接口和 G1 验证。权威 H01–H05、H04 A–J、JC01–06、W01 范围限定。未开始。

## 目标
不依赖 Office，使用普通 SDK Probe App 实现两 Agent 稳定身份、冷激活、可靠 Attention、每 Run 许可、确切交接、真实 Native Tool、完整历史与安全休眠/恢复。先受控本地 nodeWorkerBackend，Native-only；不实现中央业务流程或旧 Electron Host 迁移。

## 1. Composition / Scheduler

- IM03-01：新 Host composition root 取得真实数据空间所有权并恢复旧事实，创建一个显式有限 worker.maxWorkers 的 Kernel；恢复 Registry、Control、Workspace、Pending/continuation，不批量构造 Driver。可信 Human API/CLI 和本地 Attention transport 消费同一 auth/受理逻辑。候选 Unix socket 仅受保护本地部署，scoped credential 认证不可只靠文件权限；秘密不放命令参数、日志、ambient env。
- IM03-02：按 H02 一个 agentId 一个 FIFO entry 与 execution ownership，主状态 Dormant/Activating/Resident/Closing/ResourceBlocked，持久控制原因独立。冷激活先选中并暂占（不可领取），可靠提交技术机会与 B，再复核 gate/epoch/abort，使首票生效；热 run 走同一许可语义，maxConcurrentRuns 独立于真实 WorkerCapacity。pause、cancel、grant、退出竞态有精确 token 归还。无安全容量则 waiting_capacity，回收仅真实 HotIdle 可关闭资源，不抢占 Run。
- IM03-03：当前授权安装注册/打开、Workspace 恢复及本次目标准备，取得许可后、capture 前有界执行；目标 running/starting 复用，不重复占位。禁止 getContext/fit/feedback 内 openApp。准备失败保留 app_unavailable/retry_at/context_blocked，健康目标独立继续；无合法需求不发空 LLM。Driver autoStart=false，完整组装后才开启。
- IM03-04：Native system-open_app/close_app 通过 IM02 的原 Turn/registration/instance 实际 phase gate 进入容量与 H04，Workspace explicit intent_seq 持久，迟到旧回执不反转新选择；普通关闭、崩溃、驱逐、临时目标准备不清空打开偏好。保留 Runtime 对真实 Worker 槽位的权威。

## 2. Session / Context 与 A–J 真实时序

IM03-05 实现 Host ContextDrivenSource 及 durable Session ownership。按 H03 Source 顺序：Host 可信 Pending/Crash 等 Note 与 History 的候选在 Adapter observe 前采样；不把 legacy host/ 的 Session history 误当 managed Notes。当前 normal request 可绑定原可信 Note 成员与目标实际完整业务供给；历史/App 中同文 Note、measurement、Adopt、preview、managementOnly、Compaction 不形成交接。区分待交接 Attention、Crash 真实事实与未来治理（W01 不生成 Governance）。配对、publicationSeq/单调逻辑时标、后继 current pointer、跨 epoch continuation 独立。

IM03-06 将 IM01 事务与 IM02 真正 Hook 连接；遵循以下关键顺序，不额外编写 Driver loop：

| 阶段 | 真实入口及证据 |
| --- | --- |
| A → B | 原授权事务 A commit→ACK/门铃；重查 eligible，B 原执行权/资源意图与适用恢复机会先落盘。 |
| 准备→C | permit + bounded App prepare→Host/Adapter capture→真实 budget/最终 wire 证据→每次实际 transport gate C（含 retry/compaction）；失效拒发。 |
| D | 按确切逻辑请求/实际接受响应验证 Note/目标/完整批次，D 一次持久全 Client intents/continuation；空/截断/失败不派发，已发生的 Provider 事实照实保存。 |
| E → F | 每一真实 Worker/local/lifecycle dispatch 前独立 E，F-execution 真实事实可靠提交；拒绝/unknown 区分；F-delivery 预算后完整可回放结果。 |
| G → H | G 发布完整组/continuation，合并需求提示可先发但不发新许可；同一次 Run 等全部在途本地/反馈/Context 清理，H 原结算/遗漏/计数持久；只有 H 和真实静默后归还 permit/下一 C。 |
| I / J | 控制/授权 I gate 先于实际动作；标准撤权保留合法历史、敏感净化待真实静默/释放后 J 干净后继与供给验证；不复活旧 route/grant。 |

IM03-07 执行 H03 预算/compaction：保护 activeTail 与未消费 continuation 成员，按 JC02 合法裁旧历史 payload→fit→同 permit 安全重建/压缩；保留必要 locator、真实结果与原请求/operation/ordinal，D 只推进本次实际覆盖成员，不能 B 的 Final/新批次覆盖 A。集合满限新工作不删义务。J 只持久完整合法 checkpoint/后继；两个 compaction 入口实际零工具（包含 Provider 自动注入），失败不改 pointer。P01 Static-only rebuild 待 IM04 使用独立安全恢复 disposition，不能伪造 J。

## 3. 安全、关闭与重启

- IM03-08：A/G/H 可靠事实 + 有界同进程/restart 对账，通知丢失也可重建 FIFO；有限 batch 后仍 eligible 则合并下一 Source 更新，普通 Final 不自唤醒，但不能漏第二批。普通 view_updated 只供现有 Pending 有界条件评估，不是新 LLM 需求。首次受理 W/不可回退 cutoff、原 requestId/incarnation/grant、各责任的 retry/omitted/recovery 次数跨重启，不能改签名或重签旧请求绕过。耗尽明确 context_blocked/recovery_blocked，受权 recheck。
- IM03-09：真实每次 send/dispatch 复核当前 Profile/安装/epoch/授权与全部输入来源；显式 key/baseURL、可信 non-secret env allowlist，缺失不回退环境凭证。共享 Profile 轮换/撤权受控重建 Driver/Source；不能原地变更已采用请求。toolsEnabled 降级、configRef 改变、卸载/退役先 I 与 gate，再 Adapter 失效、真实 beginCloseApp 与 drain 协同；不能等待依赖 App 关闭的 Tool 无限结束。无真实释放不重新注册、不给同 Agent 重建。
- IM03-10：idle cutoff + late Attention、关闭/shutdown。先 seal 新执行、处理原本地静默与真实 phase arm、保留原资源归属和 CloseReport；completion/超时非释放，重新取得公开证据。DB FULL/IOERR/commit unknown 停新 A/C/E/I，不再未 arm 作者 stop/close，可信 terminate-only/隔离，保留 resource_run 核查；跨崩溃由父启动器真实 exit+两道锁恢复。外部副作用 unknown 不自动重放。
- IM03-11：管理安全 profile：默认无 Agent 自主创建/未验证自主读写，无新 Host Tool Source；人类可信入口可用。若尝试自治必须另证 JC03 实际 callback/提交有效期及 H05 范围；未证明明确禁用。PTC 与 provider tools 同理。真实受控本地环境不等同 OS 沙箱。

## 4. 生命周期证据桥接 X07（与 IM06 联合）
为 Office 预留可信组合/管理侧释放证据接口，不让 Helper 查询/控制 Host 或加入业务 payload。原 agentId/desktop 安装/incarnation、实际执行实例与可信绑定有可验证对应；Host 只在真实 H02 §10.2 resourcesReleased===true 或等效退出证据成立时向受控组合/管理侧交付原事实。集成方匹配原 Office registration，不能把普通 close callback 或 wait settle/TTL 当释放。可靠重试、迟到证据、Service 重启、未收到证据均 fail-closed/unverified；具体桥接 shape 在 IM06 联审，不修改冻结 H/P 协议。IM03 Probe 验证原真实 release 输出，Office verified-cold 全链在 IM06/07。

## 5. 交付、测试、退出
新 super-agent-host 的可运行程序 API/本地 CLI/受信启动器、Registry/Scheduler/Session/Recovery/Permission 组合、Probe App 和确定性故障 harness；候选 package 内部模块不照抄旧 host。以实际 Core/SDK/Runtime/Driver/Adapter build+test、root contracts/adapter integration 为回归。执行 D01 全 T01–19/S01–18/R01–21/K01–06 及 H01/H05 补充、H04 两项专项；涉及 P01/H06/扩展 profile 的断言在相应批完成，明确禁用项的负例。L2/L3 至少两个真实 Agent/Worker、真实存储/退出、Provider fake 的每实际 send 路径；L4 至少一个实际受支持 profile 真实编码与历史重放证明，其他 profile 不宣称支持。G2 证明通用 Host 可靠、无 Office 依赖；不替代三 Agent C0 或 P01 实现。
