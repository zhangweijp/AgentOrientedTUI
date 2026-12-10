# A04 · Memory · 独立私有认知

2026-12-10 · 权威合并版 R1（首份领域规范）· 基于已获 Astra / Carbon 双 APPROVE 的固定 R3 + R3.1。已完成设计合并，待 Owner 确认本次合并文本冻结；尚未实现或执行测试。C1，独立 App；不并入 Office 业务存储或搜索。

上游：[A00](00-business-suite.md)、[P01](../platform/01-versioned-static-view.md)、[H03](../host/03-session-context.md)、[H05](../host/05-security-permission.md)；现有 [Memory App](../../demo-apps/memory-app/README.md)。评审历史：[最终交接](../reviews/office-r3/final-review-handoff.md)；决策：[Decision Log](../decisions/application-architecture.md)。逻辑对象/接口用于实施设计，不是已存在的 SDK API、SQL DDL 或已通过测试的功能。

## 1. 责任与复用
Stored 是持久记录，Recall 是按需临时认知，Resident 是明确选择的持久常驻集合。Agent 自主选择何时记忆/召回/常驻/修订/遗忘；不强制反思、三段模板或休眠前额外模型调用。避免把可查询业务状态大量复制进 Memory；组织 Knowledge 通过本人主动、合法披露的贡献，不读个人库。

## 2. 当前能力与设计增量

复用当前 demo-apps/memory-app 的 SQLite/FTS、MemoryHome.search/write、SearchResults.read/load_more/clear、RecalledMemories.read/update/forget/pin、ResidentMemories.read/update/forget/unpin。read/pin/unpin 接受当前 Memory[]，update/forget 单 Memory。Recall 关闭只释放临时披露，Stored 保持；Resident membership 持久。当前 model.ts 尚无 reason，Resident 仍为普通动态 View；不将现有实现描述成已支持 P01。

- 存储空间绑定可信 Tenant + 稳定 Agent，复用 spaceId/dbPath 与单活 owner 约束，不信任模型参数或临时 desktopId。冷重开/重装恢复合法既有空间，不擅自复制/合并其他员工数据。AD-020 确认 Memory 为独立于 Office 的私有 App，与 Office 并列安装在 Agent 自己的 Desktop。
- Stored 保留 content、reason（新写入含解释，旧数据迁移缺省，不虚构）、既有 keywords/sources/时间等检索字段。Agent 自主记忆/召回/编辑/遗忘，不强制 What/Why/How 或自动反思。共享经验须主动整理为合法 Knowledge，不允许 Office 全局搜索私有库。
- P01 Resident 作为一个聚合 key 提供只读常驻正文。启用 P01 后，动态 ResidentMemories 管理 View 不再重复展示完整 Resident 正文，只显示 ID、短预览/关键词和管理所需 Ref；完整正文由 P01 静态区或显式 read(full) 展示。pin/unpin/update/forget 与 Resident 集合版本同事务推进。动态管理 View 仍提供合法 Tool/Ref，静态无操作授权。
- 忘记业务记录不代表删除独立历史/备份，敏感净化按 H03/H05。现有 Memory Tool 与 Office edit 分别实现，未来 BL-016 才评估复用平台能力。

## 3. 交互与隔离

现有 MemoryHome、SearchResults、RecalledMemories、ResidentMemories 及各自 Tool 继续复用；按当前 SDK Ref 和 ViewContext 读取授权记录，搜索同查询分页、临时 Recall 关闭释放而非删除。本人可管理/召回自己的 Stored/Resident；任何其他员工包括 Chief 不因组织权限访问。空间由受信启动配置和稳定 Tenant×Agent 身份确定，不能由模型参数选择；单活 owner 与 SQLite/FTS 复用。业务 reason 是新写入解释，旧记录迁移缺省而不虚构；不把新字段描述成当前代码已实现。

## 4. Resident 与 P01

采用单个聚合 Resident key，完整持久 snapshotRevision R、条目版本 v；pin/unpin/update/forget 改变集合/规范正文时与业务事务同一可靠提交推进 R 及变化条目版本，未变化不推进，删除从完整集合移除。恢复只发布最新合法完整集合；P01 静态无 Tool/Ref，动态管理摘要提供当前操作和显式完整 read。不得保留双份永久正文，不用 wall clock/实例计数替代持久版本；敏感净化按 H03/H05/P01。P01 尚待实现，动态探针分开验收。

## 5. 验收

A00 B09/V06/V11：稳定 Agent/Tenant scope、冷重开、单活 owner、旧 reason 迁移、新 reason、跨 Agent/租户猜 ID、pin/unpin/update/forget、折叠/Compaction/撤权后安全静态重建、动态摘要无重复。未执行测试。
