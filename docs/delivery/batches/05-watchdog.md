# IM05 · H06 Watchdog V1：可信只读 ToolCall 异常观察

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G3 的 W01 一侧。前置 IM01 原 D/E/F Schema 与 IM02 真实 capture，正式集成依 IM03。权威 H06 R2、H04、H06 复审交接及 W01。未开始。

## 1. 目标与非目标
只从 H04 已提交可信真实事实发现连续重复无有效结果与重叠未决模式；结构化、有界报告、授权 Human Admin 只读查看。没有 LLM 判断、业务进度、Token/调用/金额额度、Governance Note、自动 pause/resume/retry 或新控制权限；不影响准入、D/F/G、工具回执。

## 2. 实施任务

### IM05-01 真实匹配与受限摘要
接 X03/X06。按实际稳定 Tool 路由、安装代际、receiver/mount/Context、effective args 匹配；publicToolName 只追溯。effective 与 raw_rejected 独立，后者只参与同模式 A；无可信目标/有效输入不猜 key，披露覆盖不足。验证 prepareViewTypeParameters/checkOperation/validateResolvedInput 实际边界，不能提前绕过 Ref/权限/执行。Host 私有有界 HMAC（键枚举/排序/编码/节点遍历预先限额），不构造超大完整字符串、不保存原敏感参数/摘要入普通报告；本地摘要异常转 unavailable，不吞真实 E/F 持久失败。密钥版本/轮换不混比较。

### IM05-02 历史切点与规则
基于不可复用 fact seq 与原可信时间，D 已有证据才在 D 观察，E/F 获证不回填 D；arm 不等于实际发送，重复通知/迟到事实不重复 operation。A：候选 3 个真实失败/拒绝非成功同 key/15 min，成功是序列屏障；B：至少两个不同 operation 在可证历史切点同 effective key 的未决重叠，不设 B 时间 TTL，不宣称外部重复效果。原 A 已迟到成功但 B 当时未决事实不被抹掉。accepted/unknown/单长期未决不被猜为失败。H04 可信时间异常冻结时间窗口判断，seq 只用于因果。

### IM05-03 Incident 持久化
复用唯一 Host 主连接，派生 episode/report/cursor，与原 operation/触发切点绑定，幂等事务提交。开放组、封口、最高历史级别、当前证据状态分开；quiet/成功可封口聚合但不核销旧 unknown。候选 128 完整成员/16 样本，16 不能用于结清判断；B 选真实 witness，不做无界两两组合。重复 D/E/F/同一 operation 跨请求 toolCallId 不重计；跨 floor 旧 B 已触发、迟到 E/F >floor 不得新开重复报告，无法证明原身份则标覆盖不足（H06 复审补充）。原大 payload 不作为观察保留依赖。

### IM05-04 有界消费与独立退出
H04 维护循环短同步小批（候选 32 事实头），实际索引行/字节/耗时/关联成员更新均限；批间 setImmediate 真实让出，游标只和可靠报告同事务推进，失效/不明读回。亚阈值跨重启可从索引恢复。观察软依赖有限 lag/lookback/报告成员与总字节（候选 10000 事实、16 MiB）；超过容量/毒丸/局部报告失败先有限重试，再由 H04 独立小事务记录 gap/floor、解除观察独占依赖，不需要报告表成功写；H04 硬恢复/历史/授权依赖不删。max(cursor,floor) 续读，不把 gap 冒充已扫描；区间保守合并，旧报告显示 incomplete；真实 DB FULL/IOERR/CORRUPT 或 gap 提交失败走 H04 fail-closed，不假称 Host 无影响。

### IM05-05 管理员查询与最坏成本
可信 Human Administrator 只读 API/CLI，授权分页、有界样本/覆盖范围与 excluded/unknown/as-of seq；游标追平且零报告不表示无异常。禁止 Agent/App/Helper/普通管理 App 读取或修改报告/控制。记录真实查询计划、主线程 worst-case（大 Ref/64 KiB 摘要限制、128 成员关联、10000 积压时实际 IPC/D/E/F 并发），实测并收紧参数；候选 30min quiet、30d 已结算封口报告保留。没有独立 DB connection、事件总线或长期读游标。

## 3. 交付与退出
Host 内部 watchdog 逻辑、原事实紧凑头索引/迁移与 H04 gap/floor、可信查询、可重复 replay harness。完整 W01-01–26 + H06 交接六组条件；特别跨 floor 迟到触发、防第17未展示未决误结清、毒丸局部与真实存储故障分流、时间异常。用真实主线程/SQLite/Runtime 活跃调用证据验证微批非阻塞。G3 W01 侧通过；未验证 PTC 不声称覆盖，W01 未通过不能宣布 Host V1 完整。未来自动治理另行评审。
