# H04 — Persistence / Recovery

- 状态：R2 复审候选稿。Astra R1 REQUEST CHANGES（3 P1、3 P2），Carbon R1 APPROVE WITH CONDITIONS（4 P1、3 P2、1 P3），均无 P0；合并处置 C01–C10 见 §14。待独立复审及 Owner 确认；阶段二仍须 H02/H03/H04 联合审核。
- 上游：[Architecture Baseline](../AOTUI-Super-Agent-Architecture-Baseline.md) §4–9、[H01 R2](01-host-architecture.md)、[H02 R2](02-scheduler-attention-lifecycle.md)、[H03 R3](03-session-context.md)、[H05 R2](05-security-permission.md) 及各自复审交接（[H01](../noise/H01-R2-Review-Summary.md)、[H02](../noise/H02-R2-Review-Summary.md)、[H03](../noise/H03-R3-Review-Summary.md)、[H05](../noise/H05-R2-Review-Summary.md)）。Owner 在 H03 APPROVE 后要求开始 H04，据此确认 H03 冻结；原稿不改。
- 源码基线：HEAD `342953d6cc2bc2af409852355e27395e985501e4`；已定向核实 Host DB/配置锁、Memory/Planning 存储、Core Invocation/Turn、Runtime AppManager/WorkerHost/CloseReport/transport、Driver/Adapter；R2 补核 nativeResult/windowTransition、真实 stop/close 与 SDK 作者回调、preview、v9 capabilities 协商、Tool 结果封装及 SQLite 官方文件锁文档。工作区已有 34 个已跟踪文件未提交变更（+247/-119）；本轮未运行测试。
- 本篇定义 Host 权威持久事实、事务、执行记录、崩溃恢复及保留清理；H02 负责实际运行，H03 负责认知历史投影，H05 负责授权政策，业务 App 负责业务一致性。以下表名、字段、接口、数值为 R2 候选设计，不声称已有实现。

## 1. 目标、边界与核心不变量

**Persistence 保存可恢复的真实事实；Recovery 恢复运行及认知责任，不重新执行历史。** 单 Host 本地 monolith，不建立全量事件溯源系统、分布式事务协调器、业务 Task Engine、逐 Token 日志或 App 数据库镜像。

1. 一个 Host 数据空间一个实际所有者；持久状态不证明进程存活或资源释放。认知 permit、Runtime Worker 容量仍分别由 H02/Runtime 管理。
2. 受理 ACK、有效配置/授权变更、可靠认知交接、真实副作用前的意图与派发许可、完整历史发布、checkpoint/current Session 切换均有明确可靠提交点；未提交不报告成功。
3. 真实操作可能发生在 Host 事务之外；不声称跨 SQLite、App、Provider、第三方 API 的 exactly-once。崩溃后没有回执，不能自动认定未派发。仅证明确未跨派发屏障，或可信外部证据确认未执行，才允许标记未派发/未执行。
4. App 的业务持久化与业务幂等由 App 负责；Helper 负责未获可靠 ACK 的 Outbox/重试。Host 只承诺已受理责任、当前授权下的调度及已掌握执行事实。接受异步 Job 不等于完成，不扫描各 App 数据库作统一恢复。
5. 保留事实与恢复必要引用；不从模型自然语言推断实际结果。已发布认知历史不可回插/覆盖，压缩仅替换有效输入版本。未决执行、受理责任、当前检查点及防重放约束优先于 TTL。
6. 存储不可用时 fail-closed，允许安全止损/终止资源但不继续新业务派发；不能用内存 fallback 假装可靠运行。安全恢复能力不足时报告限制。

## 2. 选择存储与数据空间所有权

### 2.1 复用现有经验而不迁移旧 Host

| 已核实源码 | 对 H04 的启示 |
| --- | --- |
| host/src/db/index.ts | 旧 Electron Host 使用 sql.js 内存 DB + export/writeFileSync，不是新 Host 的可靠提交屏障，不覆盖旧 chat.sqlite。 |
| host/src/config/config.ts 的 lockTuiConfig | 已有 SQLite sidecar + timeout:0、BEGIN IMMEDIATE 持锁至 close 的模式，但默认可新建空锁文件，不能直接复用为长期数据空间独占。 |
| demo-apps/memory-app/src/storage/repository.ts | better-sqlite3 13.2.0、foreign_keys=ON、EXCLUSIVE、DELETE、synchronous=FULL、事务、spaceId/schema version；可借鉴真实连接独占和版本校验，不能把该独立 App 经验当作新 Host 组合已验证。 |
| demo-apps/planning-app/src/db/index.ts | sql.js 业务库与 node:sqlite sidecar 协调；不是跨 Host/App 的原子事务。 |
| host/src/db/stored-message.ts | JSON 消息/Provider metadata 保存及 Tool schema 验证经验；不直接把聊天消息表当执行日志。 |

**R2 选择：一个权威 SQLite 主库 + 独立生命周期锁，并在主库连接本身持有独占锁。** 首验采用仓库已有 better-sqlite3 13.2.0 候选版本，主线程短同步事务，不引入 ORM/数据库服务、不依赖旧 Host 包。主库 WAL + synchronous=FULL + foreign_keys=ON + locking_mode=EXCLUSIVE；独立锁库 DELETE journal、timeout=0、长 BEGIN IMMEDIATE。必须在第一次 WAL 访问之前设置 EXCLUSIVE，并经实际读写/启动事务确认独占建立、pragma 实际生效和冲突时 fail-closed；仅设置 pragma 不等于已取得实际文件锁。在线访问/备份只走主连接。D01 验证所用 SQLite 版本、Node ABI、本地文件系统、WAL EXCLUSIVE、实际多进程冲突与 Worker 独立业务库。SQLite 官方文档说明 WAL 独占及 POSIX 文件别名/关闭文件描述符风险：[WAL §8](https://www.sqlite.org/wal.html)、[locking_mode](https://www.sqlite.org/pragma.html#pragma_locking_mode)、[文件锁与 unlink/rename](https://www.sqlite.org/howtocorrupt.html)。这些是设计依据，不是项目测试结果。

建议目录：

```text
host-data/
  space.identity     # 可信一次性初始化的空间与文件配对记录
  owner.lock.sqlite  # 有 spaceId / pairId 的独立协调库
  host.sqlite        # Host 权威数据（WAL sidecar 由 SQLite 管理）
  ipc/               # 受保护本地入口
  apps/ ...          # 独立 App 业务空间，非 Host 主库
```

私有目录 0700，DB/sidecar 0600 与可信 umask；仅支持经验证本地文件系统与可信部署用户，拒绝未经证明的硬链接、symlink、路径别名/挂载转换。同 OS UID 并非安全沙箱，不能承诺防御可任意篡改受信文件或恶意打开锁 inode 的代码。凭证按 H05 保存引用/校验材料，禁止明文 token/key、Authorization header 与完整 Prompt 落日志；不把 Host DB/锁/IPC 管理路径或句柄交给 App。

### 2.2 初始化配对、所有权锁与启动/退出

**初始化不是每次启动的自动建库。** 可信管理员/启动器显式 provision 新空间（全新根目录，原子排他创建；禁止用已有或状态不明的目录当新空间），生成唯一 spaceId/pairId，创建锁库和主库并写入彼此配对标识。完成后可靠写入初始化配对记录 space.identity，绑定该数据空间、canonical 根及两文件实际文件身份（dev/ino、必要 nlink；以受支持平台的精确文件身份为准），校验两库标识一致、schema 完整。候选实现采用同目录原子写入、文件与必要目录同步；初始化中断或身份记录缺失不得在常规启动时自动补建/覆盖。初始化/文件迁移涉及多个文件，不伪称 SQLite 可跨文件原子初始化；只有完整校验成功的空间才可启动。已初始化空间的重建、离线备份还原、身份/inode 改变须经显式授权离线流程，证明旧所有者/执行器安全并重新绑定，不能自动自愈为新空库。

启动的必要顺序：

1. 先通过可信启动配置确定已有空间及其初始化配对记录，使用不打开 DB 文件描述符的 lstat/stat 核对根目录、锁和主库：普通文件、非软链接、两文件 nlink=1、实际 dev/ino 与初始化记录一致；禁止通过另一个锁文件控制同一主库或主库别名。发现任一缺失、替换、半初始化、仅存 WAL/SHM、标识不一致或不支持的挂载/文件系统，停止自动接管。已有空间即使锁路径不存在也禁止 O_CREAT。
2. 只允许 Host 主线程的唯一 Composition Root 持有空间连接。进程内先按空间/根与两文件身份建立进程级单例/初始化占位，防止异步并发、重复 start、模块重复加载；未取得占位前不得打开第二连接/任何该 inode 的文件描述符。Worker 不得启动 Host 或访问这些文件。POSIX 记录锁有同进程其他 fd close 导致释放的风险（SQLite 同一库实例可能内部协调，但不依赖这种防护覆盖原生文件读取、node:sqlite/多 SQLite 实例）；禁止同 PID 对两文件作 raw open/read/close、另开连接探测、文件拷贝备份；健康核查用 lstat 与当前唯一连接，不跨线程打开。不能把每个 Worker 的 JS 内存 Map 当作进程级排他。
3. 既有锁库使用 fileMustExist:true 打开（固定 DELETE，timeout=0），BEGIN IMMEDIATE 成功后在同一连接检查锁库的 spaceId/pairId，并用无额外 fd 的文件身份检查确认未被替换；持有此事务和连接到 Host 关闭。再以 fileMustExist:true 打开主库，先设置 EXCLUSIVE 再首次 WAL 访问，建立并确认实际主库独占（真实启动事务，冲突拒绝），核对主库标识/配对、开前后文件身份、schema/version/foreign_keys/journal/sync 与一致性。主库不能独占时即使 sidecar 成功也拒绝启动；两道实际锁是互补防线，不允许依赖任一丢失后继续运行。不能因主库 lstat 正常就忽略旧锁 inode 丢失。
4. 启动器对前任真实生命周期的核查是步骤 1–3 打开既有库之前的前置条件（§9.2）；两道锁取得后再与主库 host_runs 核对原归属。首个实际 admission 之前可靠登记新的 hostEpoch 与可信启动 identity，恢复旧控制/资源/操作。常态实际准入与有界健康核查检查空间身份/所有权有效性；异常立 gate、禁止新事务/派发并安全收敛，不主动换锁续跑。身份检查不能使任意外部 unlink/replace 的 TOCTOU 风险消失，可信部署必须禁止在线替换、删除、迁移、直接读取活跃 DB 文件；本方案不声称抵御恶意同 UID 破坏。所有维护工具须遵守相同独占/离线协议。
5. shutdown 停止新的受理/派发，完成必要持久事实及旧执行包的真实 drain/关闭，永久 seal 旧 Host 入口/所有后续业务访问；在安全闭合证明可靠记录后关闭主库和 IPC，最后释放锁库及进程内所有权。正常释锁证明旧协调者不可继续执行，不以单独的 clean flag 代替；首验建议受控启动器在原进程实际退出后才启动继任。失败/未知时不主动释锁让第二 Host 接管；强退后由可信启动证据与两道锁共同核查，不从锁成功推断旧外部执行器退出。

D01/R01/R18：缺失/替换/半初始化/别名（含硬链接及同主库不同锁）、同 PID 重入与禁止额外 fd 的约束、双进程冲突、真实强退后无需 clean 标记的受控恢复、旧进程仍活锁替换时不能接管。R02 验证主库独占、WAL 与各 Worker 独立数据库的实测组合。查询只使用短同步读取并关闭/耗尽迭代器，不跨 await 持有读事务、游标或快照；物理 WAL checkpoint 有界维护见 §10，不能与 H03 认知 checkpoint 混淆。版本未知/迁移失败不建空库；schema migration 在独占、无活跃执行时原子完成。首验耐久范围为受控本地文件系统及实际故障验收，不承诺任意硬件断电/损坏/网络文件系统。

## 3. 权威持久模型（逻辑 Schema）

采用少量直接 SQL repository/事务函数。按职责列逻辑表组，不要求每个字段/JSON 都拆表；表名和字段为首版候选，主键、唯一性及依赖关系必须保留。所有可序列化内容有 schemaVersion/形状校验、大小界限；ID opaque/nonreused。数值序号使用 SQLite INTEGER 安全范围并检查溢出。ID/版本不能依赖系统时钟唯一性。避免 JSON 全表扫描驱动调度；可运行/未决/保留依赖有索引。

### 3.1 Registry、配置、授权与控制

| 逻辑表 | 关键字段 / 约束 |
| --- | --- |
| host_meta / host_runs | singleton space_id、pair_id、schema_version、不可回退的 dedup_gc_cutoff_ms、可信时间参考；host_epoch PK、可信启动/进程身份及退出证据引用、start_at、shutdown/close 事实、deployment_profile；历史 shutdown 状态不是存活证明 |
| agents | agent_id PK、desktop_id UNIQUE、name、instructions、model_profile_id、enabled、retired_at、config_revision；永久非复用身份，退役不自动删业务数据 |
| app_definitions / model_profiles / config_bindings | definition_id/可信代码来源及版本、可用 profile/非敏感配置、credential_ref/credential_revision、配置作用域与目标绑定；来源不可被普通 Agent 改为任意路径/endpoint；必要记录保留被引用版本 |
| installations | incarnation_id PK、agent_id、installation_id、app_definition_id、config_ref、enabled、tools_enabled、revision、uninstalled_at；对未卸载行 UNIQUE(agent_id,installation_id)；重装新 incarnation，历史不可投到新安装 |
| workspace_preferences | (agent_id,incarnation_id) UNIQUE、desired_open、revision/last_applied_intent_seq、单调显式 intent_seq 分配依据、来源 operation_id；当前合法代际内按显式意图顺序条件更新，非实际 running 真相 |
| operational_control | agent_id PK、control_revision、admin_pause、watchdog restriction、资源/恢复/存储/撤权等独立 blocker 的事实或引用；独立限制不能被 resume 一次清空 |
| grants / principals | 稳定 caller_principal_id、grant_id PK、用途（Helper/管理等）、原 agent/install/incarnation/scope、有效状态、授权范围/版本、可信 credential verifier/ref、revoked_at；旧 grant 不复活，scope 不能通配未来代际 |
| control_changes | change_id PK、受影响目标及版本、policy kind、requested config/授权事实、revoke/cleanup/purge 未完成阶段及证据引用、终结时间；控制持久事实与收敛过程分离 |
| management_ops / creation_events | 管理 App operation_id UNIQUE、canonical_action_digest、真实 Host 提交结果及绑定版本（外层 App Tool receipt 独立）；人工入口可信幂等身份；创建事件绑定稳定人类授权范围及 Host 窗口，不因退役/新 grant/凭证轮换重置 |
| audit | 最小管理员/Agent/Helper 操作事实、拒绝类别、作用域、版本/时间；有界聚合重复拒绝，不能替代真实控制变更及鉴权 |

H01/H05 对非复用身份、稳定 Agent/Memory 数据空间、模型/安装/配置授权关系的要求是硬约束；不创建第二套组织角色/业务 ACL 表。配置引用中的 secret 通过可信 resolver 解密/获取，不在普通 App/模型可访问区；密钥与实际 endpoint 都显式解析，禁用环境回退。具体凭证存储受部署可信边界约束；随机高熵本地 scope token 可只存安全校验摘要，轮换仍与原 grant 的语义区分。

### 3.2 可靠通知与认知历史

| 逻辑表 | 关键字段 / 约束 |
| --- | --- |
| attention_requests | attention_id PK；UNIQUE(caller_principal_id,request_id)；agent_id、installation_id、incarnation_id、grant_id、immutable issued_at_ms、canonical_request_digest、accepted_at；Pending/HandedOff/TerminalRejected、终结依据；当前 blocked_reason、retry_at、attempt counters/eligibility_version；ack 记录同一行 |
| note_versions | note_id/fact_version PK、agent_id、kind（Crash/Governance；Attention 的成员可直接取 attention_requests）、来源事实引用、可披露范围、交接状态/关联；immutable membership。无需复制所有业务内容或再造消息队列 |
| sessions / current_sessions | session_id PK、agent_id、previous_session_id、current/archived、history_revision、active_checkpoint_id、last_publication_seq/last_logical_ms；current_sessions.agent_id UNIQUE 且指向同 owner 的 current Session；选择一种 current 权威表示，状态列不成为第二指针；当前认知 continuation_id/state（awaiting_results/followup_pending/blocked/idle）、来源已接受请求/发布单元及实际恢复资格引用，与 execution_epoch 生命周期独立，见 §7.1 |
| requests | request_correlation PK、host_epoch/execution_epoch/run_id、agent/session/revision、purpose business/compaction、mode normal/managementOnly、input_digest、控制/配置版本、最终 evidence refs、响应接受状态；唯一归属，不按签名 dedup 逻辑请求 |
| request_attempts / request_coverage | (request_correlation,attempt_ordinal) UNIQUE；实际发送预屏障、观察到的发送/终止/错误事实、时间/计数；确切候选与已验证 coverage/omitted 集合（按请求、Note 版本和原成员身份），不可取其他请求并集 |
| responses | request_correlation UNIQUE、合法/异常/未接受分类、有序 response parts、finish、可信 Provider 已发生事实、必要 user anchor、内容版本/摘要；只已接受行可生成待派发 intents 或可回放历史 |
| interaction_units / checkpoints | unit_id、session_id、publication_seq UNIQUE within session、持久单调毫秒时间、关联请求或原对账事实、完整消息单元/引用、settled 前缀标记；checkpoint_id、base_revision、覆盖原发布范围、有效投影（替换/摘要及保留单元引用）、未决依赖、配置/授权证据；原子切换有效 checkpoint |
| recovery_items | 可核查未决事实 id、agent/session/原 operation 或 resource_run、真实状态、当前合法稳定业务定位引用、处理/核查证据与版本、未解决/已可靠结算；不是业务 Task 或模型自报状态。按 Agent 持久 recovery_episode_id/attempt_count/进展证据与 blocker 引用跨 hostEpoch 熔断（可放 operational_control 的恢复事实，不另设调度权威） |

候选合并原则：requests/response、coverage/成员、note 可用外键关联或有界 JSON，必须能原子校验成员、去重、查询实际未完成事实。已终结/已交接的行仍可能被防重放或历史/审计依赖保留；不级联删除未决记录。H03 的可回放历史发布引用同一已提交响应/结果事实或其明确有效投影，不再保存一套独立、可相互矛盾的完整聊天日志。

### 3.3 Execution Journal 与真实资源证据

| 逻辑表 | 关键字段 / 约束 |
| --- | --- |
| execution_epochs | epoch PK、host_epoch、agent_id、启动/中断/关闭事实及实际 Run 来源/责任引用；仅资源/执行事实，不持有 Session 续跑权威，闭合 epoch 不清除 continuation；不是实时执行包/permit 表 |
| resource_runs | resource_run_id PK、epoch、agent/install/incarnation、可信 backend/profile/config_revision、Runtime registrationId/appId/instanceId（取得后附加）、预启动意图、可重复生命周期/紧急终止 profile 证明、backend.start/initialize/open/stop/close 等实际许可/结算关联、释放/清理证据与未确认原因；启动前即建立未确认清理责任基线 |
| operations | operation_id PK、原 agent/session/epoch、requestCorrelation（外部/内部生命周期可为空）、call_ordinal/toolCallId/publicToolName、类型与派发阶段（Native Worker、Native local、system lifecycle、管理操作等）、原目标代际/显式 intent_seq、可信参数/必要业务引用或其受限引用、实际路由绑定证据、意图/派发屏障状态及时间；业务 Tool UNIQUE(request_correlation,call_ordinal)，接受屏障验证同批配对唯一 |
| operation_facts | operation_id + fact_version UNIQUE、实际 Runtime locator(desktopId,appId,instanceId,turnId,invocationId) 或可信本地调用绑定；实际 dispatch/receipt/local result/预拒绝/unknown/恢复封口/迟到结算、来源/证据/时间；保留未压缩完整模型结果或可无损确定性重建的材料（§6.3 F），真实回执与 Host 合成结算分离；幂等、冲突阻塞 |
| run_settlements | epoch/run_id UNIQUE、结算分类、未完成原因、实际持久事实引用、全部本地清理问题/后续证明、需要恢复的认知责任；已持久记录不是“实际释放”的替代 |

可以将 operation 的当前摘要状态与事实行在同一事务更新，旧事实不覆盖；不是所有内存信号都写流水，不要求重放事件重建全库。真实 Runtime locator 只是关联，不是跨重启可调用路由。resource_runs 在启动副作用前就有行，即使之后未取得 appId/instanceId 或整个执行包构造失败，仍能标记未确认；每 Agent 的实际 ownership 唯一性由 H02 与 Host 锁保障，持久记录用于恢复/阻塞而非盲目分配新运行权。

### 3.4 不持久化为权威的数据

Ready Queue/permit/Driver pending/debounce、实时 Runtime Turn/Ref grant/Tool closure/Worker 内存、Adapter staticMessages/stableOrder、Projection 全量、每 Token delta、App 业务数据库镜像、普通 SDK requestAttention 热信号不是可靠状态源。可记录有界诊断但不以其恢复授权或业务结果。实际布局及 Static 只按 H03/P01 当前可验证供给重建。

## 4. 事务边界与故障语义

### 4.1 短事务 + 最终 gate

采用一个 Host 进程内协调边界（主线程短同步决策段 + SQLite 事务）给控制与 admission 确定性顺序。所有写操作从可信内部接口进入，不把 db 对象/任意 SQL 给 App。SQLite 事务只包含确定性短读取/校验/写入，不跨 await、网络、LLM、App 启动、关闭或人工交互；不持锁等待其他认知 permit。H02 的可等待准备在事务外完成，实际派发前再次核对当前版本/权限/取消及原 Turn。短事务完成与实际调用间不可有重新进入控制变更的 await；若真实 send/执行入口还有异步准备，移动/复核到该入口。持久化 gate 只能拒绝后续操作，不能追回已经跨越派发边界的外部效果。

建议内部接口形状（不是公共 Tool/API）：

```ts
acceptAttention(auth, boundRequest): CommittedAck | Rejected
acceptModelResponse(evidence, response): CommittedBatch | NotAccepted
armDispatch(operationId, currentBinding): DispatchAuthorization | Rejected
recordExecutionFact(operationId, trustedFact): CommitResult
publishCompleteUnit(batchId): CommitResult
commitCheckpoint(candidate, expectedRevision): CommitResult
commitControlChange(auth, mutation): CommitResult
```

每项事务的前置校验/版本/幂等标识及返回数据由各上游权威提供；不新增一个可被模型自行调用的 Persistence Tool。COMMIT 可靠完成才生成 ACK/交接/新 dispatch 许可/有效历史指针；先入库再发内存通知（通知可丢但事实可重查）。在存储失败、commit 返回异常或无法确认是否提交时，不能猜测成功/失败：关闭相关新 admission，使用原幂等键在可信存储恢复后重新读回判定；不生成新 ID 重试同一操作、不重放副作用。回滚确定后可报告未提交/可重试错误。存储异常的后续收敛见 §9.5。

### 4.2 事务清单

| 事务 | 同时提交的相关事实 | 提交后才允许 |
| --- | --- | --- |
| A 可靠 Attention 受理 | 当前 grant/目标/控制校验、幂等/限额、Pending 及可重建调度责任 | ACK、通知 Scheduler |
| B 激活/资源启动意图 | 当前 epoch/配置/授权、准备启动记录与可恢复责任 | 对相应当前合法资源真实启动（另有最终 dispatch gate） |
| C 实际模型发送许可 | 当前控制/Profile/输入源、逻辑请求 evidence/coverage、尝试及 H06 计量 | 对该已验证编码实际 send |
| D 响应接受 | 同批无歧义完整响应、按类型确切合法 Note 交接、必要锚点、Provider 已发生事实、全部 Client Tool intents（ordinal/callId/publicName）及当前 Session continuation；Final 无 Client 批次可同时发布 | 可靠认知交接；按当前 Turn 和逐调用 gate 派发 |
| E 单次真实派发 | 当前原调用/目标、持久 intent、授权/配置/epoch、实际本地或 Worker 派发许可；生命周期各可能副作用阶段独立许可 | 真实 Tool（含本地读/窗口操作）/ lifecycle / 管理调用（§6、§8） |
| F 结果记录 | 每项真实 receipt/本地结果/预拒绝/unknown、必要业务定位引用、归属及可重建完整模型结果；F-delivery 封装完整预算后消息 | 安全交付/下一 Tool；完整可回放批次才可发布 |
| G 历史发布 | 已可靠接受且完整合法组、publicationSeq/逻辑时标、history_revision、Session continuation 的待续跑/终结事实 | H03 History Source 可见；Tool 完整组一次更新 |
| H 结算及遗漏资格 | 当前 Run 结算、omittedCandidates 与有界计数、Session continuation 阻塞/恢复资格、跨重启尝试及未解决/安全清理事实 | H02 重查续跑资格及安全许可归还/关闭（仍须真实静默证据） |
| I 配置/授权/控制 | 原授权校验、当前控制版本、变更与持久待收敛记录、相关失效/限额/管理结果 | 实施变更/关闭；不等于收敛已完成 |
| J Checkpoint / 后继 | 当前版本/净化授权、完整候选与依赖、有效指针、必要归档/当前 Session 切换 | 新有效历史采样，安全重建；满足 GC 条件后才删除 |

不同事务之间不要求全局原子（外部操作不可能同一 SQLite 事务）；但每个表中列出的相关事实不能拆成先 ACK/交接/派发、后写其权威依据的独立写入。细节见后文。


## 5. Attention：ACK、去重、遗漏和重启

### 5.1 可靠受理与有限重试契约

沿用 H02/H05 的本地受控 IPC（Unix domain socket 候选）及同一受理函数；有界报文/随机 scoped credential 鉴权，稳定 principal 来自可信认证。管理员签发时提供原目标安装/代际/grant 绑定；Helper 在业务 Outbox 固定原绑定。合法同 grant 凭证轮换不改变原请求；撤权后新 grant 不能自动重签旧请求。

候选有限首次受理/可靠重试窗口 W=7 天（可配置）、有限 skew 容许量。保留 R1 的规范化、不可变 ID 语义，例如 requestId 采用版本化无歧义编码 `<grant-id>:<issued-ms>:<opaque-random-id>`，或等价将生成时间与原授权不可变绑定到去重身份的编码。显式 issuedAtMs 字段可作为解码值传输，但须与原 requestId 一致；不能仅用可变独立字段+已被 GC 删除的 digest 声称同一 requestId 的时间不可改。相同 ID 不得换 grant/时间/目标；ID 不是凭证。可信 Helper 仍可能故意构造新的 ID，Host 无业务语义不能识别任意同业务的新通知，靠授权、限额和业务 Outbox 约束。

**事务 A 校验顺序：** 先认证并复核当前物化 grant、agent/installation/incarnation、enabled/非退役等允许条件，校验请求结构与不可变原绑定 → 优先以 (callerPrincipal,requestId) 查现存记录 → 同原目标/语义/grant/生成时间的已受理记录，返回同一可靠 ACK（含已有状态、按当前授权允许披露），即使超过 W 或当前新请求容量已满；绑定冲突明确拒绝，不重复扣额度。不要求 Helper 切换查询 API。只有不存在记录时才判断首次受理时间窗与容量、插入 Pending。撤权后即使记录存在也不得泄露旧 receipt。管理员 pause/Watchdog/资源阻塞不等于禁用；在限额内合法请求可可靠等待。已受理 Pending 永不因 W 到期终结/删除。

**去重清理与首次受理共用单调持久下界。** 在 host_meta 保存 dedup_gc_cutoff_ms（或等价稳定空间水位）。使用可信 Host 时间 T、当前 W/skew；候选首次受理需 issuedMs > max(dedup_gc_cutoff_ms, T - W - skew)，且 issuedMs <= T + skew。所有等号边界固定按同一公式，超出即明确 expired；拒绝不新建 Pending。GC 只允许删除已终态、无依赖且 issuedMs <= cutoff 的去重记录；在同一短事务中先以可信时间窗/保留策略计算可安全淘汰的界限、只向前推进 cutoff，再删满足条件的记录。已受理但未终态/依赖仍在的旧行保留并可按上述幂等查验返回 ACK；cutoff 限制首次受理而非已受理查询。任何 W/skew 扩大、时钟回拨、重启均不能降低 cutoff；例如第 8 天删旧 7 天记录，第 9 天扩为 30 天，原字节重投仍因 issuedMs <= cutoff 被拒绝，新生成合法请求仍可受理。恢复旧备份可能回退 cutoff，依 §9.5 禁止直接自动接管旧授权，必须恢复可验证水位或使所有受影响旧授权失效。管理入口的外部请求幂等窗口采用同等不可变标识及单调失效下界（按相应作用域），不影响逐调用证明的在线有效性。

可信时间异常时冻结时间敏感清理/首次时间窗判断及治理窗口放宽，保留已受理事实；不以异常大幅前跳直接推进高水位/cutoff 或释放限制。允许仅 Human Administrator 经可信入口、审计及核查执行时间参考/高水位的受控校准；不能回退 dedup_gc_cutoff_ms、删除未决或清零创建/Watchdog 已消耗计数（窗口重建仍需保守证据）。若已错误推进 cutoff，不能为可用性悄悄回退；旧/新请求在下界以内保持拒绝，按授权离线风险处置。H06 确定治理时间策略，创建窗口由 H05 人类管理政策决定。

```text
Helper durable outbox (immutable binding)
 -> authenticate/current authority -> existing request?
    existing exact match: return committed ACK
    new: validate window + durable cutoff + capacity -> transaction A
 -> COMMIT -> ACK + coalesced scheduler notification
```

ACK 前断线不推断未受理；提交后通知丢失由 §9.4 的有界确定性对账恢复（同 Host 存活也适用），重启按 Pending 恢复。首次拒绝/过期不生成受理责任；业务是否确需新通知由 App 真实状态/显式补偿决定，不自动把旧 ID 改时间、换 grant 或重放。拒绝审计有界聚合，权限检查不跳过。W 是有限首次受理/去重契约，不承诺任意长离线首次通知可接纳，也不是已受理责任 TTL。

### 5.2 Pending 的调度资格与持久限额

保留 H02 Pending/HandedOff/TerminalRejected；Pending 带 reason（ready/needs preparation/waiting_capacity/app_unavailable/retry_at/context_blocked/control_blocked 等）、持久 attempt counters、next retry_at、最后可信条件证据/版本。Ready Queue 是派生事实，不持久 Processing 宣称正在运行。每次实际准备/窗口预算恢复/技术重试前原子保留有限额度；确证未使用可按策略归还，崩溃不明保守消耗，不能只在失败回调计数。

H03 coverage/omittedCandidates 精确关联本次候选成员/版本；D/H 先可靠更新覆盖及遗漏资格/退避，H02 才重查 eligible。尚未结算不能凭旧 ready 快照重复安排；新到达成员独立。普通 Final/historyRevision/签名变化、重复提示、单纯重启/微小窗口往返均不重置同一待办额度。实质条件变化允许重查而非无条件清零，独立新事件不自动复活旧阻塞。实际准备后无合法工作不发 LLM。

**H03 R3 的空首帧核查：** X 已 ACK、健康 observe 但 views/refs/tools 全空，Y 完整业务供给，首轮只交接 Y；X 进入 omittedCandidates、保持 Pending。热包仍合法运行时，普通 view_updated 仅标记该已有责任的可呈现条件可能变化；可复用公开 RunningApp.preview()（worker-host.ts 先 request('observe')，再 interaction.preview，非纯内存读取）做受限纯代码核查。只在当前授权/epoch/实例匹配、无冲突采样或关闭、受控 profile 的只读 observe 契约成立时执行；合并信号、限制诊断频率/在途次数，不进入 Driver/业务 Turn，不调用 LLM。仍为空不消耗该 Pending 的认知恢复机会，但诊断本身有界；非空或 body 变化只是重新评估线索（preview 不包含完整 adopted Ref/Tool/最终 wire 证据），不能直接认定业务供给/交接。H02 获许可后实际准备/采样仍须按 H03 完整验证。

冷包无实时信号时，未耗尽的技术恢复机会以持久 retry_at 触发有界预备/核查（尝试在启动前记账，复用 H02 permit/ownership/capacity），仍无实际合法工作不发送模型请求；达到上限转 context_blocked 且 retry_at=NULL，停止定时重开。可信配置/授权/可呈现条件实质变化或授权管理员显式核查可重新评估，新的合法 Attention 有独立责任；不能自动重置旧额度。view_updated 不直接触发 LLM、不为无 Pending Agent 新建责任、不要求 App 重发原 Attention。合法业务空态和实际 Static 业务供给按 H03 R3，而非仅看非空 XML wrapper。

## 6. Execution Journal：从真实模型请求到副作用与历史发布

### 6.1 实际模型发送与响应接受

复用 H02/H03 managed 扩展、LLMClient.guard(send)（实际编码、Provider 重写、tool check、预算、真实发送）。当前 beforeRequest/admit 只执行一次、onModelRequest 是观察，不能代替每次 transport gate。H03 sidecar 给出可信 inputDigest、requestCorrelation、确切 coverage/omittedCandidates 与实际输入来源/版本；诊断/measurement/fit 不登记已发送。相同验证输入的传输重试复用逻辑关联、attemptOrdinal 独立；溢出重建新逻辑请求。独立 Compaction 零业务 coverage、真实零工具。

事务 C 在每次真实 send 前（所有异步准备完成、最终授权/控制/配置/全输入源版本检查）可靠记录实际发送许可与证据、尝试及 H06 计量；提交后不跨可重入 await 即真实 send。已许可但崩溃未知仅表示可能发送，不伪造发送成功；真实 send 必计量、无法排除发送保守占用额度，确证未发/纯测量不计。SDK retry 再经 gate。真实请求关联与是否产生持久认知恢复责任是不同概念：C 记录工作来源/已有责任引用，单凭纯热提示的未完成 C 不新建持久认知待办（§9.3）。

事务 D 在**真实返回的完整可接受响应且同批 ID 无歧义**边界：
- 确认 response 属于产生它的 requestCorrelation/实际 attempt，禁止跨 Run/请求并集；最终输入和响应接受时的授权校验与撤权原子排序。跨请求同 toolCallId 合法，同响应歧义在 completed/filter/Map/Set 隐去前拒绝，不派发新 Client Tool。真实 profile 不支持的协议形态拒绝启用。
- **Note 交接采用三类独立谓词（H03 §5.2、§6）：** Attention 必须是实际 normal 请求中当前有效原 grant/代际的确切成员，Note 与完整合法目标业务观察/交互供给均经最终 wire 证明（健康空首帧、仅诊断/指令/目录、部分折叠不足）。Crash Note 必须对应当前合法恢复事实版本、实际可披露的核心事实/必要定位与真实 Note 来源；已撤权或未能恢复的目标可有安全诊断，不强制该目标当前存在业务帧；无法安全表达必要事实则阻塞。Governance Note 校验当前真实软提醒/事实版本、可披露内容与实际输入，不要求目标 App。三类均须实际发送、可信对应可接受响应、当前授权及可靠同提交才退役；按 H03，managementOnly/独立 Compaction 不交接当前临时 Note，业务 coverage 恒空。Crash 交接不结算 unknown，Governance 交接不解除限制。未覆盖/无效成员保留原责任或按当前撤权明确终结，绝不靠文本同名匹配。
- 原子保存完整有序响应、可信 finish/Provider 事实、必要 user anchor、全部 Client Tool intents（operationId + call_ordinal + 原 toolCallId + publicToolName）、确切交接成员及 Session continuation（§7.1）。正常合法 Final 可 D+G 一次提交；有待执行 Tool 时保存 awaiting_results 责任。只有 COMMIT 后才形成可靠 HandedOff、成功输入去重基线及新 Client Tool 许可条件；不依赖 onAssistantMessage void/早期 finish observer。接受失败、空/截断/歧义/失权响应不交接、不派发、不推进成功基线，已发生 Provider 事实不能消失；首验 Native-only 禁用未验证的 Provider/SDK 自执行工具/历史注册注入。
- 已接受响应不等于 Tool 已完成或业务成功。未发布批次含 anchor 整体排除于普通 History Source；反馈采样按确切 requestCorrelation 临时合并真实当前结果，不按内容删旧历史（H03 C03）。旧 epoch/Session 迟到响应只归原记录并可靠对账，不借旧授权进入新 gate。若已交接但后续未完成，由 Session continuation/执行事实恢复，不能将 HandedOff 重置 Pending 来重放原响应。

### 6.2 两道屏障：意图与每次真实执行

**保留 write-ahead intent + per-dispatch arm，不做全量事件溯源。** arm 仅表示 Host 可靠允许对应一次真实执行，既不是 Core admitted，也不是 App 已执行。D 保存整批 intents，E 在每个实际执行/可能副作用的阶段前提交；不允许同一 operation/phase 重复 arm 获得第二次执行权。外部/自动 lifecycle 同理。

| 权威事实 | 含义与恢复 |
| --- | --- |
| intent（未 arm） | 已可靠记录且无合法真实执行路径；仅在该 profile 全路径 E 覆盖已验证、没有绕过/未记录执行可能时，可确认未派发；不自动执行旧意图 |
| armed | 可能已跨真实执行边界（含本地系统 Tool/生命周期子阶段）；无后续可靠证据为结果 unknown，不推断未发 |
| admitted / pending | 可信受理/仍在途；取消或等待结束不证明终态，也不自动是持久 Job |
| rejected / failed / succeeded | 真实拒绝/执行事实，注明阶段、admitted 与来源；failed 不保证零外部副作用 |
| unknown | 已执行或无法排除执行、结局未确认；保留必要事实，禁止盲重试；区分仅本地易失结果未知和可能外部副作用 |
| reconciled | 取得真实后续回执/可核查业务证据/有权人工处置；追加结算，原事实保留 |

**全路径 E/F 是冻结门槛（R2 选择本地实际执行也 arm）。** operationId 及原响应调用 ordinal/callId/publicToolName 来自可信 D；Driver/Adapter/Runtime 以实际捕获路由与原 locator 传递关联，不靠模型参数、自报 ID 或 Tool 名推断。一个 Tool 的不同真实阶段可用该 operation 的唯一 phase 子记录（不增业务 Task）；预派发拒绝和未执行分支不 arm，但 F 必须可靠结算。只允许受控 Native profile 通过实际路径覆盖后运行。

| 真实路径 | 最小派发/结算边界 |
| --- | --- |
| Driver executeToolCalls | H02 可等待接受屏障；为每一原 call 建可信关联，当前 gate 失效/无 Source/参数错误/未派发等分支都生成 F 事实，不只等待最后的 onToolResult；实际执行后逐项可靠保存再继续下一调用。 |
| Runtime standard-invocation / lifecycle | 保留原 Turn/RunningApp/CloseHandle、真实 route/registration/instance；容量/落盘等待后重查。真实 open/close/closeView 派发前 E（预拒绝走 F）；原意图及实际启动/关闭事实不能被事后 Turn 失效覆盖。 |
| Core app-interaction → WorkerHost.invoke | Core 解析 effectiveArgs/Ref、复核 current Turn、安装内存 admission marker 后直接调用 ExecutionBinding.execute，中间现有路径无 await；worker-host 有 turnId/invocationId/source/effectiveArgs/transport.send。建议真实同步 hook 在 send 前校验 Host 已绑定 operationId 与实际 (desktopId,turnId,invocationId,instanceId) 和有效目标、取消/控制/epoch，提交 E。若需在 Core 最终 admission 提供通用原调用证明则最小扩展，不向 Core 加 SQLite/Host 依赖；真实 dispatch 前不得重新跨可重入 await。 |
| Native local Tool | system-inspect_ref/read_window_budget 真实读取入口、fold/expand 等 windowTransition 在 Adapter nativeResult/setVisibility 真实变更前（现有 Runtime 仅返回 transition），执行当前授权/Turn/windowRevision 复核并 E；实际本地结果走 F。窗口布局保持易失，崩溃后可重新构建，但 arm 后缺 F 只能说本地结果/变更是否发生未知，不能因无 Worker send 标成 not-dispatched；不虚构外部业务效果。 |
| 自动/显式 App lifecycle | resource_run 及阶段意图在 backend.start 之前（模块加载也可能有副作用）；backend.start、后续 initialize/open 及 stop/close（作者/取消回调可能写外部）在各自真实入口前有相应 E phase，不能用一次较早 arm 允许后续失权步骤；真实复用 running/starting 不再次启动。Runtime 内部失败自动 beginClose 也受相同真实 stop/close gate，不能绕过。紧急止损例外见 §9.5，仅允许受控隔离/终止，不无记录调用作者清理。 |

Core 已 admitted 而真实 Worker send 前 gate 拒绝须保留该 admitted 与可信未派发事实；同步 arm hook 发现拒绝、DB FULL/commit 不明且**确知尚未 send**，在 handler 内捕获失败并返回结构化 {status:'rejected', issue:...} 的 ExecutionFact（真实效果未派发），不得抛普通异常让 Core.execute 的 catch 映射 unknown。无授权不发 packet。DB 不可用时同时立 storage gate，不能把这个返回当 F 已可靠提交；待可信读回/补记才可继续。若已经尝试 send 或无法排除已发，保留 unknown；不可把 send 后异常也包装为未派发拒绝。Adapter/Driver 以可信阶段与实际 evidence 区分 rejected/failed/unknown，不凭任意字符串推断。预拒绝的非 Worker 分支也须 F（存储失败则停止本轮新派发）。崩溃时若 E 可能已提交、只有内存“未发”证据丢失，仍保守 unknown。

只读 observe/preview/测量必须满足受控 App 的无业务写入采样契约；初始化/open 是经验证可重复的环境恢复，不重放业务意图；有独立外部效果的生命周期须 App 明确幂等/核查能力和 Host arm 证据。不能以非 Tool 名称绕过执行屏障。系统取消/止损不授权新业务派发。

### 6.3 F 真实执行事实、模型结果保真与本地静默

现有 Core InvokeResult 为 admitted:false 拒绝或带 locator 的 Receipt/Pending/ReceiptUnavailable；Turn release 会退休 admission marker，首次 delivery 不保证最终结果。WorkerHost.finishBusiness 可获得真实 reply，closedChannel 后不再处理部分消息；Core.reportUnknown 可能早于执行结束。Adapter 还把 pending 映射为 accepted、包装 system-close_view 的 removal、生成本地 inspect/window/budget 结果等；WorkerHost 没有模型公开 toolName 或原始 callId。**不能只靠 Worker receipt 或批末 onToolResult 重建完整合法模型结果，也没有通用跨重启旧 Turn receipt 查询 API。**

F 仍是一类结果事务，允许分两次短可靠提交（不是新增持久引擎）：
- **F-execution：** 对真实 Worker 回复/实际 admission/预拒绝/pending/unavailable/channel loss/close report、实际 local result 与 Driver 未派发分支，按已可信关联的 operationId + 原事件/版本幂等保存原真实事实。真实 Runtime hook 在丢弃 business owner/交付结果前提交可取得的证据；本地/预拒绝路径由 Adapter/Driver 的逐项结果屏障补齐。捕获重复、后到、冲突区分；冲突保留并阻塞，不伪造成功；无法取得 late receipt 就保留未知。每个 D 意图都有独立 F 路径（包括 system-inspect_ref/read_window_budget、windowTransition、参数/路由/取消拒绝）。Driver 在当前调用完成交付或明确未决结算并可靠记录后才继续下一调用。早期 Runtime F 同时保存可确定性重建模型结果的实际 envelope/归属与必要转换依据（publicName、callId、实际 outcome、error.code、必要 data、removal 语义等）；不能只存成功码或不可读引用。存储/归属失败不发下一 Tool，收敛实际在途及已知事实。
- **F-delivery：** Driver/Adapter 复用现有 createToolMessage/toolOutput、attachTrustedToolOutcomes 和 applyToolResultBudget/单 result 预算的纯归一化/裁剪规则（必要时公开最小通用 helper，不在 Host 复制另一套 JSON 语义）。每项保存该正常路径会交给模型的**完整合法有界结果 part**或足以无损确定性重建它的同等持久内容；默认 MAX_MODEL_TOOL_RESULT_BYTES=32 KiB 单 result，inspect_ref 等实际更严格边界仍有效。保留真实 payload 在该预算内的内容、可信 outcome、完整 error.code、必要 Console facts（启用时）及 system-close_view removal 包装，不把未压缩 activeTail 默认替换为 payload omitted。批末组装含合法 feedback 的完整 ToolModelMessage，先可靠保存完整规范化结果/parts 后才 G 发布；反馈测量中的临时结果不是已发布历史。若在 F-execution 后、F-delivery 前崩溃，优先按已保存的原结果和同一纯转换规则重建完整有界业务结果，不重跑 Tool；未生成或过期的易失 window_budget/report_id 不伪造、可明确省略，正常与恢复后的有效业务返回值/状态必须一致，不要求整份诊断字节相同。若只有部分证据无法安全重建，则保留真实已知事实/必要 payload，明确未完成或不可回放原因，按 H03 恢复封口/Crash Note，不能假称完整等价结果。若预算下连必要事实也无法合法呈现，阻塞而非截掉关键事实伪造完整组。

在后续可靠 J 压缩/合法净化前保留尚未压缩 activeTail 所需结果，F 和 G 的间隙不得按 TTL/只存状态删除；当前请求内可依 H03 合法预算裁剪，但持久恢复基线仍需完整有界模型结果及必要独立业务定位引用。正常查询返回的 6 KiB 数据、创建返回的新记录内容等未超过规定预算时，崩溃 F 后 G 前不得永久丢失其正文。必要 jobId/recordId 由 App 明确回执或可信核查提供，不解析任意自然语言。只保存当前合法、可序列化、受限且必要的内容/可信引用，不把秘密或所有展开 Ref 无限制落盘；若安全策略/大小限制不能提供必要结果或可核查引用，应在实际 profile/操作允许边界约束并明确阻塞，不能宣称完整恢复。F-delivery 与 F-execution 分离不允许同一事实两套相互矛盾的权威；G 仅发布已有合法、完整结果。

Core pending/accepted 不自动证明业务 Job 已独立持久；只有 App 有明确 Job/Outbox/后续通知契约且本地实际静默、必要事实可靠记录才可独立等待。Promise.race 返回 unknown 后仍跟踪原本地执行/回调与累计清理证据；终止旧包 permit 仍须永久 seal、完整静默及可靠事实，实例栅栏等真实 resourcesReleased。迟到真回执更新原执行事实，不覆盖已发布旧历史，不自行授予执行权。

### 6.4 崩溃窗口判定表

| 注入点 | 重启可确定的事实 | 处理 |
| --- | --- | --- |
| A 受理事务前/中未提交 | 无可靠 ACK（若 commit 未知先读回） | Helper 原 ID 重试 |
| A 已提交，ACK/通知尚未发 | Pending 已存在 | 同 ID 受权幂等 ACK；重建调度 |
| C 发送许可已提交，无接受响应 | 可能已发送/计量，不交接 Note | 有真实持久 Pending/continuation/未决事实才按原责任有界恢复；纯热提示、D 前中断且无其他责任仅记 aborted_before_response，不单凭 C 唤醒 |
| 收到模型响应，D 未提交 | 未可靠交接/未合法派发 Client Tool；Provider 事实可能已发生 | 保留已有真实责任/实际未知事实；首验纯热且无副作用/未决不造新待办，不假造已接受响应 |
| D 已提交，某 Tool 尚为 intent | 该 Tool 确无合法派发路径（仅在屏障覆盖已验证时） | 恢复封口 not-dispatched，Agent 依据当前事实决定新操作 |
| E arm 已提交、真实 send 或 local 执行前/后退出而无 F | 无法从数据库证明未执行 | unknown（本地易失结果与外部效果分别标注），禁止自动重放 |
| 已派发，业务 DB/外部 API 已改，receipt 未提交 | unknown；外部效果可能发生 | App 持久业务证据/授权核查，Crash Note |
| F-execution / F-delivery 后、G 前退出 | 真实结果及完整有界模型输出或可确定性重建材料 | 按 §6.3 保真重建完整组（易失反馈明确省略）、必要恢复封口；不再次 Tool，不默认丢 payload |
| G 发布已提交，通知丢失（Host 存活或重启） | 已发布历史与 Session continuation 持久存在 | 有界确定性对账重新协调 H02，pause/关闭旧 epoch 不清除责任 |
| J checkpoint 提交前/后退出 | 最后已提交有效指针明确 | 读有效 checkpoint；不删除必要旧事实/续跑责任或复活旧供给 |
| DB FULL 后 terminate-only、尚无新日志又强退 | 预先已提交 resource_run 与各 phase arm/真实 receipt | 保留未确认清理/未知旧动作，核对实际退出；不凭缺新日志断言清理完成 |

不使用旧 intent 或原 toolCallId 自动执行 Tool。恢复后的 LLM 在新 Turn 下可根据可信 Crash Note/实际业务状态选择核查、继续、补偿或升级；是否可安全再次执行由 App 业务契约/Agent 决策及当前授权，不由 Host 判定 unknown 为“可以重试”。

## 7. 完整历史发布、Checkpoint 与未决记录

### 7.1 响应接受、发布与 Session 续跑责任

D 保存合法响应/必要 user anchor/coverage/意图；有 Client Tool 时将本次当前认知链的 continuation 可靠置为 awaiting_results（绑定 continuationId/原请求、Session）。未完成组整体不进入普通 History Source。F 按 §6.3 保存每项真实事实与完整有界模型结果；G 在完整合法组可用后，原子分配 publicationSeq/稳定单调毫秒 timestamp（max(now,last+1)，同一组顺序分配）、history_revision 和单元引用，并将同一 continuation 置为 followup_pending，记录所需完整组/恢复输入。G 后才一次合并 History Source 更新。若崩溃在 F/G 之间，从可靠事实以原关联重建或恢复封口，不重跑旧 Tool。缺失安全回放依据时不伪造组，保留恢复责任。

**continuation 是 Session 当前认知责任，不属于 execution_epoch。** 每 Agent 当前 Session 只维护当前认知链及必要来源引用；H02 仍是唯一调度权威。新的已接受 Tool 批次续用当前合法链或开始一个真实新链，不能因重新激活/更换 Driver/hostEpoch/historyRevision 分配新链来逃逸恢复额度。正常 Final 可 D+G 同提交；只有该责任真实进入本次有效续跑输入且合法正常 Final 已接受/发布，才结算相应 continuation（idle）；若响应没有有效呈现所需续跑事实（例如管理模式省略关键历史），不凭任意 Final 消除责任，H 有界恢复/blocked。未决外部执行/受理 Attention/独立控制状态仍分别保留。
- pause、Host shutdown、热包驱逐、冷休眠、execution_epoch 正常闭合均**不清除** awaiting_results/followup_pending/blocked。实际待续跑资格在控制恢复、容量/上下文条件允许时由 H02 重新评估；G 提交后即使 Source 通知丢失（含同 Host 持续存活、无新外部事件），也能按 §9.4 的持久责任对账续跑。
- H 的非正常/额度耗尽结算保存 blocked 及原责任、原因/重查条件，不伪装 idle 或业务完成。普通同 Session checkpoint 保留 continuation；普通 successor 在 J 原子迁移合法仍需的续跑/恢复事实；敏感净化不得继承污染历史/旧授权，不能安全迁移则可靠挂起并保持控制，显式处置而非悄悄清除原责任（§8.3）。所有迟到结算按原关联核对，不把旧 epoch 回调当新工作完成。

恢复封口按 H03 §2.2：原 assistant 合法、唯一 ID/完整配对时保留真实已完成调用及有界 payload，对确证未 arm/未派发补明确 Host recovery rejected/not-dispatched；已 arm 无法排除执行或结果不明补明确 Host recovery unknown（不盲重试），保留相关未决事项。本地易失结果未知不等于外部业务副作用；真实 accepted Job 与 Host 恢复结算来源明确，不冒充 App 回执。损坏/歧义/Provider 不兼容或不能安全构建完整组时扣留整个组，Crash Note 保留实际已知与未知事实、必要定位引用。协议组完整不等于业务完成。

迟到真实结算归原 operation/session/epoch，G 发布后不改旧组。若 Q2 先发布、Q1 此后结算，在当前允许历史追加引用 Q1 的已结算对账事实（原执行时间独立），不回插、不伪造新 Tool。旧归档/净化 Session 回执只归原记录；提供给当前 Session 需重新授权、独立安全恢复交接。publicationSeq/逻辑时标同事务分配，保持热/冷 Session 相对顺序。settled 标记仅可信投影元数据，在 wire 前剥离。普通 Final 不自行发 Source 更新，其他真实合格责任按 H02 续跑。

### 7.2 认知 checkpoint

Session 有有效 checkpoint + 后续完整发布单元，最小可恢复历史从它读取。普通追加不改前缀；压缩按 H03 生成候选 checkpoint（确定性 payload 缩减/可选有界文本摘要、覆盖范围、保留尾部、必要未决定位引用、控制/配置版本）。旧 Context 已安全释放，压缩复用当前 permit、真实零工具 gate；不在数据库事务内请求 LLM。

事务 J 验证 session/current pointer、expected history revision、epoch、控制/授权版本、覆盖范围完整且必要未决事实仍可恢复；候选摘要仅在可信正常完整终止、真实零工具且合法受限文本时接受，截断/取消/不合格/权限变化不推进。原子写新 checkpoint 及有效指针；旧源未被改变或删除，之后重置当前合法 Static/rebuild（H03/P01）并重新采样。若提交成功但 reset/重建失败，保留最新可靠 checkpoint 与控制栅栏；不退回未经授权的旧供给。提交前崩溃仅旧有效 checkpoint 可用；不扫描孤立摘要自动选最新时间戳。普通 Compaction 默认同 Session，保留其 continuation；普通后继的归档/current 切换、合法仍需的续跑/恢复责任与必要继承在同一事务；不能安全继承则明确挂起/处置，绝不加载旧 Turn/grant。

### 7.3 独立的未决恢复责任

未决记录不是新 Task Engine。其状态来自 operation_facts、真实 App Job 契约/业务证据或有权管理员核查：已知未派发、已完成、accepted pending、unknown 等可组合；未解决事项持久保留必要合法定位引用（如 jobId/业务 ID、原安装/授权域与 operationId），不依赖完整 Prompt 或自然语言摘要。模型提出结论不是自动解决 unknown 的可靠证据；只有可信新回执/业务可核查结果或授权人工明确处置（例如接受未知风险并停止追查，标注不确定）才推进记录，保留原事实。A00 各 App 定义本业务可提供的可靠引用/幂等/查询方式；Host 不实现统一业务检查器。

Crash Note 是 H03 认知呈现，绑定恢复事件/事实版本及有限成员。按 §6.1 的 Crash 独立交接谓词验证当前可披露事实与实际 Note，不要求已撤权/不可用目标拥有业务帧；若无法安全表达必要事实则阻塞。收到合格响应并可靠交接后旧 Note 不反复发，但未决事项不随 Note 退役、压缩或 Session 轮转删除。二次崩溃从全量当前未解决记录（含已交接旧 Crash Note 的事项）形成新恢复版本；若仍获授权且需当前 App 供给，H02 预备相应合法目标。无法安全披露的敏感事实保持暂停/人工核查，不把旧摘要搬进干净 Session。


## 8. 权限、管理提交与撤权事务

### 8.1 逐调用管理证明：E 绑定执行，I 绑定管理动作

保持正式受控协议扩展的选择。现行 v9 invoke 严格字段白名单，Runtime InvocationContext 的 turnId/invocationId 尚未透传作者回调；本轮核实 SDK handshake、Runtime external-app-protocol 已有 hello/capabilities/requires 协商（当前 supported 包含 attention），可优先用这一能力协商机制扩展管理调用 metadata，但协议/transport/SDK 双方的严格校验和真实回调接口都须正式更新及验证，不直接给旧 packet 加字段或声称现有 v9 已支持。普通 App 兼容；管理 App 未协商/未验证安全当次证明则禁用自主入口，人工可信管理仍可用。D02 决定最终 capability 名、类型、版本/兼容发布，不新建 Host Tool Source。

**E 只绑定真实执行身份与当前授权范围，不解析 Organization 等业务 schema。** 在实际管理 App Tool 派发的可信 hook，Host 生成高熵（候选 256-bit random）、短期、不可复用 invocationCapability，绑定 operationId、callerAgentId、hostEpoch、executionEpoch、installationId/incarnation、management grant、appId/instanceId、turnId/invocationId、实际可信管理安装/执行身份。即使业务 Tool input 只是 hireRequestId，Host 无需知道 App 怎样查自己的业务库或形成 createAgent 参数。proof 经已协商的本次执行 metadata 传到真实 SDK 回调，不放模型参数、View、业务结果、长期 launchConfig 或日志；回调专用，不全局暴露。token 只在当前真实调用活跃期间有效；持久只存校验摘要/身份与消费事实，不存活 bearer secret。长期实例 IPC 凭证和当次 proof 共同核验，实际执行链路不能由模型自报。

**I 首次受权管理调用才绑定规范化 Host 动作。** 管理 App 在实际 callback 内按自身业务规则构造 Host 管理 API 的动作/目标/参数，Host 按自身 canonical 管理 API schema（不是 App View Tool schema）验证当前 caller/grant/控制、目标当前权限/配置及实际调用仍在途且未取消/失效。V1 一次真实 Tool 调用至多一个受权 Host 管理操作；在事务 I 内以 operation_id UNIQUE 原子绑定 canonical_action_digest、当前权限、精确动作与实际 committed_result（写操作与 mutation/创建计数同提交）。不得在 E 硬编码业务参数到 Host 管理动作的映射。对于同一当前活跃 proof：
- 首次合法提交：原子绑定/消费动作资格并写结果；未提交不声称消费成功。
- 同一调用中 IPC ACK 丢失：再次检查真实活跃关联、当前授权/目标与披露范围，若已有同 operationId 且 canonical_action_digest 相同，返回原已提交结果，不重复变更、不重复计创建额度；不同动作/参数拒绝（不是重新授予一次）。幂等查询不以“已消费”无条件拒绝，也不绕过撤权。
- 实际 callback 完成/真实终结（不能只等 F 记录）、取消、撤权、控制/epoch/实例变化或过期后立即吊销；旧 proof 即使参数相同也不得借新回调或重启提交/查询。后续对账由独立当前有权主体查询可靠管理事实，不复活旧 proof。

区分 management_ops 结果与外层 App Tool 结果：Host I 已成功不证明管理 App 自己的业务事务/回调成功（§8.2、§9.3）。A01 验证同调用的重复 ACK、不同摘要、旧后台回调、同参数新调用、实例重装、真实回调结束后重放及提交前 revoke；可信管理 App 不可保存/转发 proof 给其他任务。H05 的可信本地边界不承诺抵御完全被控制的可信 App 代码，且自主管理未通过实际验收不得启用。

### 8.2 原子管理提交、配额与配置变化

事务 I 在实际 Host 管理提交点复核权限和当前目标：人类政策规定禁用/人工/授权自主；禁止自主自修改、委托绕过、创建 Agent 自动继承管理能力、改硬限额、签发/变更授权、任意 code path/endpoint/configRef。依 H05 复审交接保守规则：影响已有管理 Agent 行为/能力的 Instruction、Profile、管理安装等配置变更由人类管理员执行，不设计权限包含关系引擎。目标普通资料更新仍须授权；提交时重新检查目标当前管理权限，防止检查后被授高权导致间接提权。Memory 私有空间按稳定 Agent 绑定，不能借新安装/Session 挂载别人的数据。

自主创建 Agent 在同一事务验证当前未退役数量上限、稳定人类授权范围创建窗口及全 Host 创建窗口、可信 Profile/初始安装模板/权限范围、当前调用幂等性；生成不可复用 agentId/desktopId，提交定义、合法初始安装和 creation event、管理结果。退役不退款，同一实际已提交操作重试不重复创建/计数；换 token、新 grant、重启不能重置稳定政策范围的窗口。人类管理硬配置的授权与窗口如何改变须显式审计；H06 不承担创建计数。

人类可信入口与 Agent 管理入口共享同一实际事务，不使用预生成审批票据或 LLM “已批准”文本。外部管理员 API 也需可信身份、有限幂等窗口和作用域。对于 Host 自己能在同一 SQLite 内完成的管理操作（例如创建/改定义），management_ops 的实际 Host 结果与定义/限额原子化。**外层 App Tool 回执丢失时仍为 unknown（retryable:false）**：Organization App 可能在 I 后、自己业务库写入前崩溃；Host 只知道例如 agent_9 已创建，不知道员工档案/汇报关系是否已写或回调是否成功。恢复以原 operationId 关联这两层事实，Crash Note 在当前合法披露范围内附 Host 已提交结果与外层未知，指导 A01 业务对账，绝不重复 createAgent/伪造外层成功。Host 内部无外层 App 回调的直接管理操作才可凭本库真实提交结果结算自身操作。对需要 Runtime 收敛的管理操作只报告“控制已生效/资源收敛待完成”的阶段性结果，不能把提交配置当作 App 已关闭。

### 8.3 撤权及敏感净化的持久收敛

H02/H05 已确定 gate 先于 Adapter 更新、必须真实释放旧相关实例。H04 选择一个短协调边界：在事务 I 前先建立受影响 Agent 的临时拒绝栅栏（不允许任何新 admission）；在事务中重查管理员/当前调用授权，可靠提交 control_revision、grant/配置/安装变更、待收敛 control_change 与相关责任状态，提交后保持持久栅栏。事务失败且确认未提交时，只能按已验证旧控制安全回退临时栅栏或继续保持限制；commit 不明禁止继续，新 Host 读回恢复。不能先改内存权限再异步写库并放行请求。

- 失效 Helper grant、禁止/卸载目标的 Pending 按原绑定可靠终结或阻塞，不转投新 incarnation/grant；保存原因，非业务成功。共享 Model Profile 撤权或凭证/endpoint/model/instructions 变化：关联所有受影响 Agent 的控制/配置版本和待重建记录，真实模型发送与重试均复核；未受影响合法 profile 不误伤。
- commit 后执行 Adapter.setAppEnabled(false)、取消等待/阻断新 Tool/管理调用；及时 beginCloseApp 受影响 starting/running/closing 实例，与完整 Driver drain 协同，不先无限等待依赖 App 关闭的 Tool。记录真实 CloseReport、unresolvedInvocations、全部清理失败/未确认事实；只有实际 resourcesReleased 及旧执行安全静默后注销/重注册。旧 report settled/timeout、业务 close callback 返回失败或后一次空 release 成功均不是释放证明。
- 显式 open/close 在真实路由/原实例授权后、异步准备/派发前可靠保存原代际与单调显式 intent_seq（同 Agent/installation incarnation 的明确意图顺序）。当前 gate 复核原意图未被已受理的较新显式选择取代，再真正派发；旧意图不能在等待后反向启动。Workspace 事务只依据真实成功 open 或已明确受理 close 意图，按当前合法安装/配置/控制及 intent_seq > last_applied_intent_seq 条件更新 desired_open 与来源/版本；预拒绝不改变偏好，未知保留原偏好与待核查事实，存在影响恢复的未确认较新选择时先对账而非擅自覆盖。例：较早 open 的成功回执迟于较新已受理 close，追加真实 open 结果但不能把 desired_open 由 false 反转为 true（即使 incarnation 相同）。实际资源、关闭 pending 与偏好分开；故障 app_closed 不是显式关闭证据，自动恢复/驱逐/休眠不改显式偏好；当前撤权/卸载代际优先。
- 标准撤权：保留原合法历史/摘要，剔除失效当前/Static/Tool/Ref/Attention 与历史工具注册可能恢复的失权能力；H03/P01 重建当前合法供给。敏感净化：control_changes 保存 purge_pending 与供给范围/验证事实，先 gate，确认旧 Driver 永久 seal/完整本地静默、受影响实例真实 resourcesReleased、旧 Console（如启用）真实退出或可证明等效隔离，才允许事务 J 归档旧 Session 并切换干净 successor；不继承旧历史/摘要。旧归档受权限制，原未决事实/continuation 只能经当前安全披露核查提供或可靠挂起，不能自动消失。J 前及解除 purge_pending 前均核查当前版本、Memory Resident/Knowledge 等潜在污染供给、旧窗口备注、历史 Provider 元数据与 Console；必要的禁用/隔离/审查须已有证据，重启先恢复控制。J 提交不等于完成净化；若供给无法验证，继续保持 gate，不得因新 Session 指针已切换而恢复推理。
- 收敛完成事务只在真实释放/静默、当前控制/配置、必要净化/供给与持久事实均验证后推进相应 control_change 完成、解除其专属 blocker；不解除 adminPaused、Watchdog、其他资源限制，不自动唤醒无工作 Agent。中途崩溃必须恢复尚未收敛的栅栏再允许激活。

## 9. 两级恢复与生命周期对账

### 9.1 系统恢复启动顺序

```text
Verify provisioned space + predecessor lifecycle evidence
  -> acquire paired owner lock AND main DB exclusive connection
  -> validate database, bind new hostEpoch to trusted launch
  -> load Registry + grants/config + all persisted control fences
  -> classify old epochs/resources/phase arms/operations
  -> reconcile receipts, unknowns, pending control changes
  -> restore valid checkpoint/history + Session continuation + recovery items
  -> rebuild eligible Ready Queue / bounded deterministic rechecks
  -> enable permitted IPC + Scheduler admission
  -> activate only eligible agents; fresh Turn/Context
```

不恢复旧 Runtime object、Turn、Ref/Tool grant 或历史 permit/Worker 计数。旧 Host 生命周期证据与两道锁的检查在任何会改变既有空间的启动/迁移/恢复动作之前完成（§2.2、§9.2）；不能先创建第二执行包再核对。控制/待收敛栅栏必须先于任何激活。确定性恢复处理数据、资源、可回放历史和待办；H02 负责实际调度，H03 负责认知输入。局部未知执行器/恢复阻塞只限制相关 Agent/安装；全局所有权/存储不可信则禁止整个 Host admission。

### 9.2 资源归属、真实退出与可信启动证据

resource_run 在 backend.start 之前持久登记原 agent/epoch/安装代际、可信部署/profile、可重复 lifecycle 约束及潜在清理责任；即使实际启动后崩溃未取得 appId/instanceId 或 Driver 构造失败，也有原归属。backend.start、initialize/open、stop/close 的实际 phase E/结果和真实释放分别记账。部分装配按 H01/H02 回滚；createDesktop 已登记但未返回时在同一 ownership 下核查原 ID，不盲建第二包。Runtime WorkerCapacity reserve/release 是实际硬上限；DB 不是可恢复的容量计数器。close 保存真实报告与累计清理问题；frozen CloseHandle 后续释放须新报告/真实证据，不从 settled/timeout/末次空 release 推断。终止旧包归还认知 permit 需要永久 seal 与完整本地静默、必要事实可靠交付；ownership 仍待实际资源释放，其他 Agent 只使用真实已释放容量。

**首验自动接管的具体证据路径（R2）：** 受控本地 Native-only、同进程 Node Worker、可信 App 无未受管独立子进程。使用现有部署方可实现的最小可信启动器（例如独立父进程用 child_process.spawn 启动 Host 子进程并持有其真实生命周期，不是 App/Helper 监管器）。在允许子 Host 打开既有 DB 前，由启动器在独立可信部署记录中固定 spaceId/pairId、一次 hostEpoch/launchId 与真实子进程生命周期绑定；先可靠登记待启动身份，随后绑定实际子进程，子进程只有得到匹配可信启动确认才可取得空间/进入 admission。不能凭子 Host 自报 PID/时间戳创建退出证据。启动器本身须单一可信控制入口，记录写入具有实际可靠提交/原子更新语义；不依赖崩溃 Host 的主库继续可写。半完成启动记录/未知子进程不得自动另起一个。

- 正常退出：Host 先永久 seal/完整收敛、可靠保存关闭事实、关主库和 IPC、最后释锁；这是安全闭合协议的证据，不仅是 clean=true。首验启动器仍等待对应真实子进程退出后允许新 Host。正常关闭且仍有 Session 待续跑，不妨碍资源安全闭合。
- 强退：同一可信启动器观察到该具体子进程的 OS 实际退出/回收（Node ChildProcess 的 exit 事实，而非 IPC close、stdin EOF、kill 请求返回），以原 launchId/hostEpoch 可靠保存退出证据，再授权继任启动。即使旧主库没有 clean 标记，也能据此、初始化配对与两道独占锁进行受控恢复。若启动器自身中断且没有可靠退出证据，须取得经验证的平台原进程生命周期证据（绑定进程出生身份/启动代际，不能只看 PID）或授权人工离线核查；未证实则不自动接管。首验只承诺经过 D01 验证的具体证据路径，暂不实现通用跨平台进程识别器。证据不可持久化时 fail-closed。
- 证明原 Host 实际死亡只覆盖其同进程 Node Worker 的执行资源，并以已验证的可信部署约束为前提；已发出的远程请求/业务写入仍需独立对账。原生 Worker App 可以自行 spawn，不能仅凭 backend 字符串宣布自动恢复安全。Host 运行中仍须真实 Worker exit/close 证据。
- command/custom backend 或独立子进程须单独取得原执行器身份绑定的实际退出或可验证等效资源/写入隔离证据。Host 退出/锁释放、PID 消失/复用、stdin EOF 或 deadline 都不足以证明这些外部执行器结束；先恢复局部 blocker，未确认不自动重开/重注册。独立 Helper 不受 Host 监管，只走 grant/Outbox；不盲 kill PID 或接管共享业务库。

空间身份/锁异常时不能因启动器证实某旧进程死亡就忽略 inode 配对；也不能因两道锁成功就跳过旧生命周期证明。主库状态不明、两库之一缺失/被换或旧进程仍可能写入时拒绝自动接管（§2.2）。D01 真实覆盖旧进程活着锁路径被替换与旧进程已被回收但没有 clean 标记的对照。

### 9.3 真实事实、Session 责任与认知恢复

系统按已提交事实处理，不执行旧意图：

- 仅 intent、无 arm 且全部实际路径可靠覆盖时可证明未派发；合法协议组按 H03 恢复封口，仍不自动执行旧 Tool。已 arm/已 admitted/pending 无结果，保留 unknown/未决；本地读/窗口结果未知与可能外部副作用分开标注。只依据可信 App 回执/业务核查或授权人工证据推进，不假定旧 Turn receipt 可查。
- resource_run 记录已开始或可能开始且无完整安全收敛证据时，保留资源/清理未确认及关联 phase 的核查责任。紧急止损后即使新日志写不进 DB，下一 Host 仍从**预启动已提交记录**及实际 stop/close arm/receipt 推导哪些生命周期结果未知、哪些清理未确认。不可用新 clean 标记覆盖原未决事实（§9.5）。
- 已有可靠 F 但尚未 G：纯代码保真重建完整结果/封口或保留不能回放原因，不再次 Tool。Host management_ops 已提交但外层 App Tool 无真实回执：保持外层 unknown 并在合法 Crash Note 中附关联 Host 实际结果（§8.2），不能以 Host 创建成功断言 Organization App 业务库已提交。
- 已可靠接受 D/交接 Attention 但后续 Tool/认知未完成时，保留 HandedOff 与 Session continuation、必要未决事实；已发布 G 的 followup_pending 也跨正常 shutdown/pause/热包回收。即使所有 Attention 已 HandedOff、所有 Tool 均已真实成功、旧 execution_epoch 正常闭合，第二轮认知责任仍可恢复；不重放旧 ACK/Tool。
- **恢复唤醒只依据真正持久责任：** 当前合法 Pending、Session continuation（含 D 已接受未完成 G）、需认知核查的实际未决执行/恢复事实、或明确需协调的未收敛 control_changes。控制/资源的纯确定性核查不等于 LLM 需求。正常无责任 Dormant 不唤醒。纯 SDK 热提示/仅内存 explicit（非可靠受理）触发的 Run，C 记录后、D 接受前崩溃，若无原持久责任、无已 arm/可能副作用或其他未决事实，在已验证无 Provider 自执行的首验 profile 中只记录 aborted_before_response/实际尝试计量，不新造空洞 Crash Note 或唤醒 Agent。实际资源释放核查仍独立执行。有受理/continuation 或真实未决时保留原责任及恢复额度。不能因纯热信号被记录在诊断日志里就升级为可靠 Attention。

**跨 Host epoch 有界恢复熔断：** H02 的技术恢复/阻塞策略在 H04 按 Agent 持久保存 recovery_episode_id、attempt_count、实质结算进展证据及 blocker。对由原持久责任驱动的崩溃恢复激活/重新执行机会，在获得相应实际许可、构造资源或启动恢复 Run 之前以短事务预留一次有界恢复额度（同一机会不重复扣；未使用只有可信证据时可按策略归还，崩溃未知保守消耗）。新 hostEpoch、execution_epoch、Note 重建、同一责任重试、普通 Final/historyRevision/签名改变均不重置额度。原恢复事项真正可靠解决/责任按合法证据结算后才结束该 episode；管理员显式核查/修复可审计授权新的有限机会，不能只因无关新事件清除原 blocker。持续恢复崩溃或无实质进展耗尽有限上限时，在下一次启动/激活前持久置 recovery_blocked，保留所有原 Pending/continuation/未决引用，通知有权管理员，其他健康 Agent 可继续。具体有限上限由部署配置/验收确定，不构建额外模型频率 Watchdog；它是 H02/H04 的确定性恢复安全边界。D01 需真实注入同一 Agent 每次恢复均强退的毒丸场景，不能仅靠失败回调计数。

**认知恢复：** 对当前真正需认知恢复的事项，H04 从全部未决记录及真实中断责任生成有界 Crash Note 来源版本（已知结果、未派发、未知、资源/目标、当前合法定位引用）；H03 按实际投影/历史锚点交接，H02 在当前授权和目标准备就绪时调度。旧 Note HandedOff 不代表事项解决；二次崩溃重新汇总全部当前未决（含旧已交接事项）。LLM 通过最新合法 App Views 核查、继续、补偿或升级；Host 不自行推断业务结果，不注入旧 Ref/Tool。不可安全披露或无法证明旧执行器安全则保持对应 blocker。Crash 诊断可按 §6.1 无业务帧交接，不能绕过真实目标能力限制。

### 9.4 运行结算、通知丢失与正常关闭

每次实际 Run 开始前只可靠登记其真实来源、已有持久责任引用及必要 Run/尝试证据；纯热提示仍 best-effort，不借运行日志创建恢复业务待办。D/F/G/H 依据实际接受、结果、完整组和遗漏资格更新原 Session continuation/未决记录；正常资源 epoch 闭合不是认知链完成。正常 Host shutdown 可以有待续跑的持久工作，clean shutdown 只表示受理停止、资源/本地执行和必要事实已安全收敛，不表示 Agent 已收到 Final 或业务完成；正常冷休眠仍遵循 H02 的正常 Final+空闲或安全异常/阻塞回收。若未实际静默/释放或持久记录不明，不得声称安全闭合。关闭时保留 Workspace；旧 epoch 回调只归原事实。

**丢通知时的同进程确定性对账：** A、G、H、控制解阻及其他责任提交后的内存通知仅是加速提示。Scheduler 复用现有调度循环及有界、可恢复的时间/条件重查，以索引分页/公平轮转的短代码对账周期检查当前真实 eligible Pending、followup_pending、到期 retry_at 与可处理的恢复责任；扫描频率/批量有限且能最终覆盖仍 eligible 的责任，尤其 Host 持续活着却没有新外部事件的情况。对当前 epoch/授权和 Driver work snapshot 复核：已经安排/等待/运行的合并，不创建第二 Run/permit；若确有未安排后续需求，按 H02 通过现有 Host Source 发一次合并更新或将 Dormant 加入 FIFO。awaiting_results/活跃在途、context_blocked、未到退避、其他 blocker 不因扫描反复唤醒；F 已提交 G 未发布可做纯代码可靠对账。先提交遗漏/资格及计数、再按事实调度。禁止将周期对账变为逐 Agent 定时模型巡检或无界冷启动。失败的通知无需新的业务请求才恢复。

shutdown 与受理事务线性化，未 ACK 的新请求明确拒绝/可重试，已 ACK 的责任保存。关闭报告和真实未决事实可靠提交后关闭存储/IPC、最后释锁（§2.2）。若释放发生但记录失败，新 Host 按原未确认保守核查；不靠 clean flag 跳过扫描未闭合操作、资源、控制与 Session continuation。

### 9.5 存储失败、紧急止损与离线恢复

IO/FULL/CORRUPT/commit 不明、所有权/文件身份异常时 fail-closed：阻止新 ACK、实际模型/Tool/管理派发、普通业务 lifecycle 与 GC；保留已知事实，不删除未决腾空间。真实已返回结果写盘失败，只能保留有限内存证据、可信恢复后按原键补记，内存不构成持久 receipt，崩溃后仍按 arm/现存事实保守恢复。超限停止/隔离，向授权管理员报告。

**无法可靠提交 E 时的紧急止损路径（R2 首验选择）：** 禁止使用普通 beginClose 默认发送 stop→close 的作者清理路径作为无 Arm 的降级操作。已核实 WorkerHost.closeAttempt 会实际 request('stop')、request('close')，SDK close() 会调用作者 lifecycle.close；stop/取消回调也可能触发效果。正常撤权/关闭允许经当前可信 Host 资源收敛权限（与被撤销的普通业务 grant 分开）和真实 phase E 记录进行必要 stop/close；但存储失效或真实 phase gate 不能可靠提交时，即使早先 beginClose 已受理，也不得再发下一作者回调控制包。首个可靠 Native Worker profile 只允许经验证的**terminate-only / 隔离止损**：先封住 Host/Runtime 新业务派发，以真实可控 backend 终止执行器而不再派发作者 stop/close/业务回调；现有公开 close 默认行为不足，需最小受控 Runtime 紧急终止路径/真实 control send hook，覆盖内部启动失败自动关闭，不暴露任意 backend handle 给 App。终止可能使未落盘业务/cleanup 未完成，不假称业务成功或干净关闭；已在途/已 arm 的旧动作仍可能有外部效果。无可验证 terminate-only/隔离能力的 profile 不纳入可靠紧急自动关闭；保持 gate 并由可信部署/管理员处置。不能用抛异常后默认 close 再执行未记账回调。

下一 Host 即使读不到任何紧急操作新日志，也有启动前已提交的 resource_run 基线、生命周期 phase arms/receipts 与旧 owner/退出证据：未闭合资源记录生成真实清理/资源未确认责任；已 arm stop/close 无结果则相应作者回调可能产生效果、按 unknown 核查；确证全路径 E 已验证且未 arm 的新作者 cleanup 不假称已执行，仍保留未完成清理/其他在途效果的风险。若 profile 无法证明无未记账回调，保守保留可能未记账 cleanup 的恢复核查责任并禁止自动重开，不能仅扫描 operations 表而遗漏 resource_runs。紧急终止与真实退出/完整 drain 仍须证据，不以 timeout/取消推断安全。D01 注入 DB FULL 后紧急终止再强退，验证真实作者回调计数、主库能读到的旧基线/arm 及新 Host 对账，不要求失效库成功写新日志。

恢复存储后在独占锁/暂停 admission 下按原幂等键读回 commit 不明、核对控制、实际结果及未决资源；不因一次写入成功自动解 gate。损坏库只经授权离线恢复/备份，不自动用空库替换空间。在线备份只使用经验证主连接 SQLite 一致性 backup；停机备份须完整恢复 SQLite WAL 语义和空间元数据，不在同 PID raw open/close 活跃库/锁。离线还原旧备份可能丢失之后的 ACK、授权、dedup cutoff、创建/治理额度、未决效果，须明确风险对账、维持已知不可回退失效下界或撤销并重新签发受影响旧授权、保守恢复限制及验证旧执行器安全，并按 §2.2 显式重建配对身份；不可直接自动接管。未能恢复必要防重放/未决证据时保持限制，不承诺磁盘损坏后无损恢复。

## 10. Retention / GC：可恢复性先于 TTL

区分三个概念：H03 InputBudget 只控制当次模型输入；Compaction 创建新有效认知历史；H04 GC 清理不再有依赖的持久数据。**任何时间限制都不能覆盖未决责任或当前有效恢复点。** V1 不建立复杂引用计数服务；使用 SQL 外键/显式依赖查询和短事务批处理，在同一所有者下由可信配置触发有界维护，无 LLM。

| 数据 | 可清理条件 / 默认建议 |
| --- | --- |
| 已终态 Attention receipt / 去重键 | 仅已终态且无依赖、issuedMs <= 持久 dedup_gc_cutoff_ms 才删；推进 cutoff 与删键同事务（§5.1），W/skew 扩大/时钟校准不回退。可先留最小 tombstone；既有受权记录优先幂等 ACK，仍 Pending 永不按时间删。 |
| 已交接 Note、旧版本及被撤权记录 | 当前责任/原执行关联不再依赖且达到可信审计保留期；不得删除仍用于防重放的原 grant/成员归属；持久授权 revocation/非复用身份证据至少覆盖其可引用/验证期限。 |
| 终态执行与 Provider 请求/结果 payload | 已完整发布且有可靠替代 checkpoint/投影、未压缩 activeTail/续跑所需结果已不依赖原记录、必要未决定位引用及审计依赖均安全，保留期结束才可删。F→G 中间/当前完整有界模型结果不因 TTL 降为仅状态；合法压缩后不保证原细节可还原。 |
| 当前 checkpoint / 历史尾部 / 未决执行 | 禁止直接 TTL 删除；新的可靠 checkpoint 且依赖安全转移才可清理旧历史。Session continuation、恢复 episode/额度、unknown/pending、必要完整结果/业务定位引用、未完成净化/撤权/资源清理证据受保护。 |
| 归档 Session、退役 Agent、旧安装 | 受管理员保留/访问策略；未决调用、旧授权防复活和非复用身份仍保留最小证据。归档不自动向新 Session 可见，不自动删除 App 业务数据/Memory。 |
| 创建/Watchdog 计数、管理幂等 | 保留当前策略窗口及防重放/审计依赖；不因退役/重启/凭证轮换/历史压缩归零。创建窗口由 H05 人类管理政策/事务 I 决定，H06 只决定模型请求计量窗口与治理；当前 invocation proof 仍活跃时不得删其原动作摘要/结果。 |
| 普通诊断/重复拒绝 audit | 有界聚合/轮转；不得跳过鉴权、可靠控制变化或必要证据。 |

R2 保留候选默认配置（待实测及 Owner 选择）：可靠请求 W=7 天；已解决且无依赖的详细请求/执行诊断 30 天、普通审计 90 天；Session/原始历史按可信容量与保留策略压缩/清理，不强制固定天数删除；以上只是上限/下限策略的候选参数，未决与有效依赖规则优先。管理操作的幂等查询窗口与 requestId 不可变绑定同样需要过期拒绝机制；不能 GC 后把同一旧 proof 当新授权。Watchdog/创建窗口长度由对应策略决定。

实施采用有界批次：选取候选 → 删除事务内重新核对有效 checkpoint、Session continuation、原 Note/操作/资源及未决/授权/审计依赖、可信时间与 cutoff → 同事务推进必要单调失效下界、删除或保留 tombstone → 提交。崩溃可重做，不跨外部 I/O。无安全替代时保留原数据并受理限流；预留恢复/控制容量，超过阈值拒绝新受理/推理，不能 ACK 后丢旧 Pending。所有主库查询不留悬空 iterator/读事务/快照跨 await；仅唯一主连接在无活跃游标/事务的受控空闲窗口执行有界 WAL checkpoint（候选 PASSIVE 观测、必要时 wal_checkpoint(TRUNCATE)，有限 busy/耗时策略与实际文件大小/返回状态检查），不因存在维护任务无限等待，无法安全收敛先限制新工作而非删除 WAL。VACUUM 等影响文件/空间身份的操作须按 §2.2 受控维护、重新核验配对，必要时离线；禁止在线删/换 WAL、主库、锁文件或复制活跃库。SQLite 自动 checkpoint/大小配置不是硬盘增长绝对保证；D01 验证长读/未关闭游标防护、实际 WAL 增长及空间不足行为。

敏感净化限制旧归档访问、停止未来供给，不等于物理擦除 WAL/备份/外部 Provider 数据。删除请求/保留冲突由有权管理员与业务 App 处理，不能为删除而破坏未决副作用证据或伪造“已完全忘记”。Host 历史 GC 不删除业务对象。

## 11. 阶段二联合契约与最小扩展清单

| 权威 | 本篇要求的边界 |
| --- | --- |
| H01 Host | 初始化配对+sidecar/主库双独占、可信启动/退出证据、稳定身份/Workspace/运行包所有权、真实 Worker 容量；独立外部执行器退出不由 Host 锁证明 |
| H02 Scheduler | 真实 admission/permit/关闭栅栏；A/G/H 与 Session continuation 持久事实和 Ready Queue 分离，同进程丢通知有界对账；持久恢复熔断/遗漏/退避先提交再续跑；完整本地静默/资源释放独立，存储故障 terminate-only，不重置独立限制 |
| H03 Session | 三类独立 Note 交接谓词/实际输入和响应关联，空帧不交接；D 接受、逐项 E/F 与 G 完整发布，activeTail 结果保真、append-only 历史、锚点/续跑责任、未决引用与 J |
| H05 Security | 实时 auth、原 grant/代际及不可回退去重截止；E 可信调用身份与 I 动作首次绑定/幂等结果，外层 App Tool 事实独立；配置/创建限额原子提交，撤权先 gate 后真实收敛，净化 J 在旧资源静默/释放之后，显式凭证/endpoint |
| H06 Watchdog | 真实发送尝试 admission 事务 C 的唯一频率规则入口；持久限制与软 Note 交接分离；不统计创建额度为治理规则 |
| P01 / A04 | 当前授权的最新有效 Static、动态折叠独立、稳定 Memory 数据身份、敏感净化供给隔离；业务持久化独立 |
| A00/A01/各 App | 持久业务状态/幂等/Outbox/必要定位引用、管理调用真实绑定；Host 不自动重放业务操作、不统一业务数据库 |
| D01/D02 | 实际故障注入、跨包最小通用 API/协议、native SQLite 与多 Worker、Provider profile 支持矩阵及实现/发布顺序 |

H04 所需新增能力集中在已审的 Driver managed run/关联/接受/真实 send/清理及逐项 F/模型结果封装复用、Runtime/Adapter 已绑定 lifecycle/业务及 Native local Tool 的真实 E/F hook 与 terminate-only、正式协商的管理逐调用 proof、Host 内部 SQL 事务；各基础包不依赖新 Host 或 SQLite，不暴露私有 map/raw DB。P01 的静态协议与独立 Projection unchanged/updated 呈现分区仍各自设计，不能改变可靠 coverage/授权。首版不同时实现所有后端/Provider/Profile；D02 分阶段验证，未完成可靠屏障的路径不启用。关于真实 Runtime 结果捕获、历史分组及 Host 事务的具体签名可在联合审核中收敛；若需违反已冻结不变量必须明确变更、Owner 决策并重新评审，不能静默覆盖。

## 12. D01 验收矩阵（H04 必须继承）

H01/H05 交接、H02 T01–T19、H03 S01–S18 均保留；以下为 H04 专项。故障注入应使用独立子进程/真实 SQLite 持久文件、实际 Runtime 探针 App、fake Provider、可控时钟及 kill/断链/存储故障，不把正常退出代替强制崩溃测试。所有用例尚未运行。

| 编号 | 故障 / 场景 | 必须成立 |
| --- | --- | --- |
| R01 | 同一数据根双 Host、锁缺失/替换但旧进程活、半初始化、同主库不同锁、路径/硬链接/挂载别名、同 PID 二次启动/额外 fd | 已有空间绝不 O_CREAT；根/锁/主库配对、进程单例及实际双独占缺一拒绝；旧 owner 活不能接管；D01 验证受控文件系统与禁止额外 fd 的约束 |
| R02 | 主库 EXCLUSIVE+WAL+FULL、schema/迁移失败、WAL 恢复、双进程争主库、多 Worker 独立 SQLite、未关闭 iterator/WAL 增长 | 真实独占及可靠事务实测；无旧库覆盖/悬空游标；有界 WAL 维护与存储阈值，不删除活跃文件 |
| R03 | A 前后崩溃、ACK/通知丢失、同 ID 并发、跨 principal/代际/grant，Host 持续存活无新事件 | A 可靠受理、原绑定幂等；旧首次/撤权拒绝；同 Host 有界确定性对账发现 eligible，不要求新外部通知 |
| R04 | 7 天后已终态删键→扩大 W→重启→原字节重投；仍 Pending 的 ACK 丢失超窗重试；新合法请求、时钟前跳/回拨与校准 | 现存授权同绑定优先幂等 ACK；首次受理严格高于持久 cutoff，旧键不复活；新合法可受理；校准不回退 cutoff/清零额度，Pending 不 TTL 删 |
| R05 | X 健康空帧、Y 完整，X 后续普通 view_updated；热 preview 仍空/非空、冷 retry_at 耗尽、重启/改签名 | 只交接 Y；已有 X 资格/额度持久；有界只读 preview 不直接调 LLM，非空只是线索；冷额度耗尽 context_blocked + retry_at=NULL，不无限重开；真实条件再评估 |
| R06 | 真实发送前许可提交后强退、传输重试、溢出重建、零工具摘要 | 实际尝试/逻辑关联分离；未确认保守计量，测量不计，不交接错请求 |
| R07 | D 前后崩溃、重复 ID/截断/提交失败、managementOnly/compaction/失权；合法 Crash 诊断原 App 不可用、无目标 Governance 软提醒 | 真实响应/确切各类 Note 谓词及完整 intents 同提交；Attention 需实际业务供给，Crash/Governance 不强求目标帧；失败零新 Tool/交接；未决与硬限制独立 |
| R08 | D 后 E 前、E 后 send 前/后、业务效果后 F 前强退；混合 Native Worker + inspect/window/budget + 参数/路由拒绝；本地 setVisibility 后崩溃 | 全路径真实 E/F；确证未派发才 not-dispatched，本地已 arm 缺 F 不假称未发；Worker arm 无证据 unknown，禁止自动重放；混合组逐项结算 |
| R09 | Core admitted 但同步 arm gate 拒绝/存储失败；等待期间 Turn 失效；启动后才失效；send 抛异常 | 确证未 send 的 hook 返回结构化 rejected 而非 throw 导致 unknown，保留 admitted/locator；失败不继续派发；send 后不误报预拒绝；真实启动事实保留 |
| R10 | pending/accepted 后真实迟到 reply、channel loss、重复/冲突、原本地回调；结果 F 写盘失败 | 原 operation 关联；真实可获回执先可靠记录；无法获得则 unknown；逐项 F 后才下一 Tool，写盘失败停新派发，不误报静默 |
| R11 | 6 KiB 查询/创建 payload 与 close_view removal；F-execution/F-delivery 后 G 前强退；混合批次、Q1 晚于 Q2、二次崩溃/旧 epoch | 不重跑 Tool；保真恢复完整合法预算后业务结果（不造过期 feedback），无法重建则真实阻塞；完整组幂等发布，迟到事实追加，未决不丢 |
| R12 | J 前后崩溃、摘要截断、旧 Context cleanup/resetStatic 失败、普通 successor 尚有续跑 | 只采用可靠 checkpoint，未决定位/必要结果与合法续跑原子继承/挂起；不继续不安全采样 |
| R13 | 同 incarnation 较早 open 成功回执迟于较新已受理 close；容量预拒绝、自动休眠、装配失败、延迟释放 | 真实旧 open 回执追加但 intent_seq/revision 不反转较新 false；下次激活遵循较新选择；等待后失效不启动，偏好与实际资源分开 |
| R14 | 撤权/真实 Provider retry/管理 commit 并发；慢 Tool 需关闭；共享 Profile、重启 | gate 及持久控制先于失效，资源收敛使用独立当前 Host cleanup 权限及 phase arm；限制先恢复、不清除其他 blocker |
| R15 | 管理 App Tool 仅业务 ID（回调查库后构造 Host API）；无 proof/旧回调；I 后 IPC ACK 丢失相同/不同摘要；I 成功后外层 App 业务库未写即崩溃 | E 只绑定执行身份，I 绑定首个规范动作；同活跃 proof 同摘要幂等，不同拒绝；取消/撤权/终结/重启后失效；外层 unknown 与 Host 已提交结果分列 Crash Note，不重复创建 |
| R16 | 并发自主创建、退役、换 token/grant、重启与窗口计数 | 原子数量/持久窗口及管理结果，退役不退款，不重复创建、不继承权限 |
| R17 | 标准撤权/敏感净化，旧 Driver 未静默或 App/Console 未释放，J 前后崩溃、Memory/Knowledge 污染、旧归档查询 | 先 gate + 真释放/静默证据，再 J 干净后继；验证供给及当前版本后才解除专属 purge_pending；旧未决安全挂起/转移，失败暂停 |
| R18 | 可信启动器绑定原 hostEpoch 的 Host kill -9（无 clean）；旧 owner/证据未知；Native Worker vs command/custom/独立子进程 | 可信父进程真实 exit/可靠证据 + 两道锁才接管；同进程受控 Worker 可按证据恢复，外部执行器需独立证明；保留未闭合资源/清理责任 |
| R19 | GC 与有效 checkpoint/activeTail、续跑、未决引用、截止水位、创建计数并发/中途崩溃 | 同事务依赖重查与单调 cutoff；保留未压缩必要结果、全部恢复/授权/窗口依赖；不删最后有效恢复点 |
| R20 | DB FULL→正常关闭 phase arm 失败→紧急 terminate-only→再次强退；存储 IO/commit 不明、备份/损坏恢复 | 不发未 arm 的作者 stop/close；真实退出独立；下一 Host 从预启动 resource_run/已 arm 旧阶段识别未确认 cleanup/unknown；无合法可靠记录不 ACK/派发，旧备份不自动降水位或接管 |
| R21 | G 发布完整 Tool 后、第二轮前正常 shutdown/pause/驱逐；G 通知丢失 Host 仍活；纯热 C 后 D 前强退；同 Agent 每次恢复启动即崩溃 | Session continuation 跨 epoch 保留且有效时续跑；有界对账不丢最后通知；纯热无持久责任不造 Crash Note；恢复额度事前持久计数、耗尽 recovery_blocked，正常 Dormant 不全员唤醒 |

## 13. R2 提交 Reviewer 的重点取舍

1. 单 SQLite 主库（FULL WAL + EXCLUSIVE）、独立配对 sidecar 长锁及可信启动器证据：是否在明确部署边界下可实现真实独占及强退后的安全接管？核对初始化半完成、替换 inode、同 PID fd、主库独占、退出证据及存储故障。
2. 意图与逐次真实 dispatch arm、模型真实发送尝试、receipt 路径的最小通用 hook：能否完整覆盖 Native Tool、system lifecycle、自动装配、管理提交，尤其真实 Runtime 回执可能迟到/丢失时不作虚假承诺？审查所有崩溃窗口与不重放语义。
3. ACK、有限去重窗口/原 grant、遗漏资格及重试计数、响应接受与完整历史发布双边界：是否与 H02/H03 一致？需要调整时给出最小持久契约与故障验收。
4. 逐调用管理证明采用受控正式协议扩展的候选取舍、原子管理/创建限额、撤权/净化持久收敛：是否满足 H05 且不过度建造 IAM/审批系统？
5. 两级恢复、Checkpoint、迟到事实、未决引用及 GC：是否能可靠恢复认知而不重复业务执行、避免无限历史增长？区分必须修订与可留给 D01/D02/P01/H06 的实现细节。

本稿为 H04 R2，已处理双 Reviewer R1 问题，尚未通过复审；H01/H02/H03/H05 冻结原稿不变。H04 单篇通过后还需 H02/H03/H04 联合一致性审核。建议重点核查真实 dispatch/receipt、锁与崩溃恢复、去重有效期、管理逐调用协议和控制/持久提交的实现可行性；R2 数值与 schema 仍需 Owner/Reviewer 收敛。本次仅修订 H04 与索引，不修改源码、安装依赖或运行测试。

## 14. 双 Reviewer R1 审核处置与复审门槛

R1 原稿 412 行，SHA-256 `133e65048bad68d6dfec66e0f331f6dd7265141cff94de824cd1454eb5ac031e`。Astra REQUEST CHANGES：3 P1、3 P2；Carbon APPROVE WITH CONDITIONS：4 P1、3 P2、1 P3。均无 P0，均认可单库独占、短事务 A–J、write-ahead intent + per-dispatch arm、D/G 双边界、Code/Agent 两级恢复与禁止盲目重放。R2 合并裁定如下，不代表独立复审已通过。

| 合并项 | 来源 | Architect 裁定及验收 |
| --- | --- | --- |
| C01 空间配对与真实独占/退出 | Astra P1-1；Carbon P1-1 | 接受。§2/§3.1/§9.1–9.2：显式初始化/双库配对，已有 fileMustExist，主库 EXCLUSIVE 在首次 WAL 访问前、真实持锁，进程级防重入/无额外 fd；可信启动器的具体父子生命周期强退证据，不以 clean/PID/锁代替，R01/R02/R18。 |
| C02 去重窗口与时钟 | Astra P1-2；Carbon P2-1/P3-1 | 接受，保留原 ID 不可变时间/授权绑定，不仅靠可变字段。§5.1/§10：授权后先查既有记录，首次受理受单调持久 cutoff，推进与 GC 同事务；扩窗/校准不回退，不清零计数，R04/R19。 |
| C03 存储失效与紧急 cleanup | Astra P1-3 | 接受，首验选 terminate-only/隔离而非无 Arm 作者 cleanup。§6.2/§9.2/§9.5：真实 stop/close phase gate 覆盖内部关闭；预启动 resource_run 与旧阶段事实保留未确认清理，R18/R20。 |
| C04 全路径 E/F 与 activeTail 保真 | Carbon P1-2；Astra P2（Native 窗口操作） | 接受问题，选择本地实际执行也 arm。§3.3/§6/§7.1：D 保存 publicToolName/ID/ordinal，逐项 F-execution、F-delivery 复用合法结果转换/预算、无损有界业务结果，预拒绝结构化返回不吞成 unknown，local 变更/读也过 E，R08–R11。 |
| C05 真实管理 proof 与外层事实 | Carbon P1-3 | 接受。§8.1–8.2/§9.3：E 只绑定真实执行身份，v9 hello 协商候选扩展；I 首次绑定 canonical action，当前同调用同摘要幂等、不同拒绝；外层 unknown 与 Host 已提交结果独立，R15/R16。 |
| C06 Session 续跑/恢复熔断/同进程丢通知 | Carbon P1-4；Astra 联合验收 | 接受。§3/§6.1/§7/§9.3–9.4：continuation 独立 epoch，纯热 D 前无真实责任不造待办，事前计数跨重启有界恢复，A/G 通知丢失也能确定性重查，R03/R21。 |
| C07 空首帧确定性核查 | Carbon P2-2 | 接受且收紧。§5.2：preview 实际 observe 仅在当前授权/无冲突/只读契约下有界核查；非空仅线索；冷态 retry_at 耗尽置 context_blocked，不无限重开/刷新旧额度，R05。 |
| C08 Workspace 迟到顺序 | Astra P2（同安装代际迟到结果） | 接受。§3.1/§8.3：单调显式 intent_seq/last_applied 条件更新，旧真实结果仍记账，不能反转较新选择，R13。 |
| C09 Note 独立交接条件 | Astra P2（事务 D） | 接受。§6.1/§7.3：Attention 真业务供给；Crash/Governance 当前可披露事实、实际 Note 和响应，无目标帧不妨碍合法诊断/治理通知，三者交接不消除原独立事实，R07。 |
| C10 净化先释放与 WAL 维护 | Carbon P2-3 | 接受。§2/§8.3/§10：旧 Driver/实例/Console 安全收敛后 J、供给证据再解 gate；无悬空读/游标、受控有界 WAL checkpoint 及空间保护，R02/R17/R19。 |

阶段二联合审核必须在同一 requestCorrelation/attempt/operationId、continuationId 与控制版本上穿刺 A→B→C→D→逐次 E/F→G→H→续跑/关闭，以及 I→真实 drain/释放→J→供给验证→解除对应栅栏。核对 H02/H03/H04 的最小通用扩展唯一性与实际调用链、真实资源/认知责任权威分离、漏通知同进程对账；P01、H06、A00/A01、D01/D02 保留各自明确归属。实际 SQLite/平台锁、可信启动退出证据、真实 dispatch/receipt 与 terminate-only、协议协商和 Provider 编码/恢复仍待实现验收，未验证 profile fail-closed。四篇冻结原稿保持字节不变，HEAD 342953d6，原有 34 个跟踪文件未提交变更保持不动；R2 只修订 H04 与索引，未修改源码、安装依赖或运行测试。
