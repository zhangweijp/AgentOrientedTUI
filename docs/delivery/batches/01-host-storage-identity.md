# IM01 · Host 可靠数据空间、身份和持久事务

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G1 的 Host 一侧。前置 IM00；与 IM02 可并行，X01/X03/X06 先对齐。权威 H01/H04/H05 及阶段二 JC01–06；未开始。

## 模块与代码落点（候选）
新 super-agent-host/src/ 内 composition、persistence、registry、permission、recovery；同一主线程一个 Host SQLite 主连接，独立 sidecar 生命周期锁；不为每张表建三层 ORM，不复用 legacy host/src/db 的 sql.js 为可靠提交。借鉴 demo-apps/memory-app/src/storage/repository.ts（独立 App better-sqlite3）和 host/src/config/config.ts 锁经验但不直接照搬。可信管理/Attention transport 先定义同一认证入口，具体 wire 到 IM03。

## 工作分解

### IM01-01 · 数据空间 provision 与双锁
按 H04 §2 先显式可信 provision 新空间，space.identity 与 owner.lock.sqlite/host.sqlite 唯一配对、canonical root/dev/ino/nlink、安全文件权限、原子写/同步；中断不自动补建。已存在空间先可信退出/所有权检查、进程级占位、lstat/stat（无额外 DB fd），fileMustExist:true、锁库 DELETE/timeout 0/长 BEGIN IMMEDIATE，再主库 EXCLUSIVE 先于 WAL、FULL/foreign_keys、实际启动事务证明独占。禁止同进程额外打开两 inode/副本在线操作，不靠锁路径存在或 PID 猜测。主连接维护短同步语句、iterator 不跨 await。真实双进程/硬链接/替换/半初始化/同 PID 重入全部测 R01/R02/R18。

### IM01-02 · 持久模型与 schema migration
以 H04 §3 权威模型写明 DDL、唯一约束、外键、索引、schema version/migrations；至少分 Registry/安装/配置引用/Control/Workspace、Attention receipt+Pending 资格、Session/current pointer/continuation/history/checkpoint、host/resource run 与 journal operation/actual attempt/fact、持久计数/截止与 GC 依赖。表名可简化，不重复 Runner 状态或业务 Task。Agent id / desktopId 唯一不复用；install incarnation/grant 分离，普通冷开不换、重装/重新授权换相应绑定。不可复用全局持久 fact seq 与 publicationSeq 分离，不能仅用 timestamp/ROWID；H06 紧凑事实头、原 payload 与观察保护引用分离（X06）。迁移在独占无运行状态完成，失败不开新空库，实际重启校验。

### IM01-03 · 可信 Registry 与授权服务
可信配置定义 ModelProfile/AppDefinition、AgentDefinition、installation，Agent×App enabled/toolsEnabled/configRef 与安装代际；Human admin 入口受信且身份/目标授权明确。凭证用安全引用/校验材料，不进 Prompt/日志/命令行或普通 launchConfig；Helper credential 限目标 grant。普通 App 不获得 DB、系统控制或 Host 管理 proof。预置 Agent/安装、暂停/禁用/退役记录与真实 Run 分离；I 提交持久 gate 与待收敛，不等于实际关闭。默认禁 Agent 自主 create/未证明管理 profile，人工管理照常。确定性 ACL 负例与旧 grant 同名重装、跨主体 requestId、共享配置轮换。实际运行 gate 在 IM03。

### IM01-04 · A / B / I 与有界资格
A 先鉴权、目标/原 binding、同主体 requestId 幂等、已存在有效原 receipt 优先；新首次受理严格高于不可回退 cutoff，有限 W（候选 7d）/持久时钟校准；A commit 后才 ACK/通知。Pending 不 TTL 删除，关闭/暂停/容量/失权原因独立。B 原 epoch/资源/真实 phase 意图与技术机会预留；同责任同机会幂等扣记（JC05），提交不明不发许可。I 原动作/当前授权与 durable control/revoke 事务，恢复先 gate。对账不要求新通知。验证 R03–05/R13/R14/R21、T05/T07/K05。

### IM01-05 · C–H / J 的可靠事务接口
不在纯存储模块调用模型/Tool。C 保存本次真实请求/尝试 evidence、当前 source/profile/epoch，D 确切响应接受+coverage+全 intents+continuation，E 单次 arm 真实调用或 lifecycle phase，F-execution 原事实、F-delivery 完整预算后结果，G 完整合法组 publication，H 原结算/遗漏/恢复机会，J checkpoint/后继指针与保留依赖。所有关键事实同原事务（H04 §4.2），不得跨 await/外部 API；commit unknown 原键读回、停止新准入。不将 source observer 当提交证据。D/E/F 实际 hook 由 IM02，Host 连接 IM03；本批使用可控 fixture 验证每个事务 before/after 崩溃窗口与原操作关联，真实执行故障在 IM03。

### IM01-06 · 恢复与保留
可信启动器真实前任退出证据 + 两道锁 + host_runs 校验，恢复未决资源与控制；旧 command/custom 退出不可证则阻塞。重启不得全员唤醒，保留原 Pending/continuation/unknown；R19 GC 依赖及单调 cutoff，H06 软依赖可在后续独立 gap/floor 退出，不删 H04 硬保护。存储故障 gate 停止 A/C/E/I 新事实，关闭阶段无法 arm 时只有已验证 terminate-only/隔离，保留预启动 resource_run；不能用新空库/旧备份降水位。物理 WAL 维护与认知 J 区分。真实失败后读回未知记录，有限退避，管理员核查与修复出口。

## 交付物
SQL migrations、真实可失败事务 API 与测试；X01/X06 字段/原关联/事务和错误分类说明；可信配置/凭证接口（签发与撤权测试）；双锁/ABI/强退证据；新 Host package build/test gate。所有名称与物理索引在此批接口 review 确认。

## 验收
D01 H01/SEC 基础、R01–R05、R19/R20、H04 专项、K05 的纯事务/真实文件部分；R06–R18/R21 必须在 IM03 实际执行补齐。L2/L3 必用真实 DB、真实多进程与独立 Worker；未证明旧退出禁止自动接管。通过 G1 存储侧才可作为 Host 持久权威；不以 fake tx 验收跨层真实运行。
