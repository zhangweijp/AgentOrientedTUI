# IM08 · Memory C1：稳定 Agent 私有认知与 P01 Resident

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)。A04、P01 R2、AD-020 权威；IM04 静态契约稳定后可开发，正式验收依 IM03/04。C1 相对 E1/IM07 排期待 Owner 确认。未开始。

## 1. 代码与现有语义
复用 demo-apps/memory-app，当前 README、src/model.ts、src/storage/{config.ts,repository.ts}、src/service/memory-service.ts、src/app.ts、src/ui/{presentation.ts,schemas.ts}、test/service.test.ts、tests/agent-driver-adapter/memory-app.integration.test.ts。工作区已有 Memory 改动，IM00 先收口，不回滚当前语义。SQLite/FTS、spaceId/dbPath 与单活 owner 复用，独立于 Office 服务与 Host 主库。

## 2. 工作分解
- IM08-01：可信 Tenant × 稳定 Agent 空间绑定，安装冷重开/合法重装保留同空间；不让临时 desktopId 或模型参数切换 Tenant/Agent。可信 scope/config 与文件独占、迁移/错误恢复，两个员工/租户不能猜 ID 或误访问，其他 App/Chief 不自动获得私有内容。
- IM08-02：新增 Stored reason（新写入解释记忆价值，旧数据迁移缺省/未提供，不虚构）。保持 content/keywords/sources/time、既有 FTS/Search/Recall/Resident；无强制反思/自动写记忆或大规模复制任务。旧数据迁移原子、备份与版本可验证，未知旧 schema 不重建空库。实际理由字段/检索兼容做 schema review。
- IM08-03：保留现有 Tool 语义与渐进披露：MemoryHome.search/write、SearchResults.read/load_more/clear、RecalledMemories.read/update/forget/pin、ResidentMemories.read/update/forget/unpin；read/pin/unpin Memory[]，update/forget 单 Memory。Recall 关闭只释放临时披露，forget 是业务记录删除；pin/unpin 改 membership；真实保存后刷新，不自动关闭/静默截断。当前工具既有权限/版本和业务幂等约束验证。
- IM08-04：Resident 采用一个聚合 P01 key，规范正文稳定，持久集合 R/v 与业务数据/membership 的 change 同一事务推进（新/改/重加取 R，未变保留，删除完整集合移除）。更新/forget/pin/unpin 后同时发布完整当前 sidecar+动态 Frame；失败保留提交事实，修复显式最新 sidecar；不以 record revision、内存计数或墙钟替代。冷恢复/重装按可信新 incarnation 与原合法业务空间重新供给。
- IM08-05：P01 正式启用后 ResidentMemories 动态管理只摘要/关键词和当前合法 Ref，完整正文在 vstatic 或显式 read(full)，不双份永久正文；P01 无 Ref/Tool/系统授权，关闭 Recall 不删 Stored，普通 static 更新不唤醒。Host/Adapter collapsed、reset/compaction、撤权、安全后继与旧归档按 H03/H05，不把 forget 当敏感净化成功。
- IM08-06：单独测试与真实 Host 联验。pnpm -C demo-apps/memory-app build/test:run、Adapter memory integration、P01-15/V06/V11/B09；真实冷开、单活 owner、跨空间、旧记录迁移、版本冲突/失败发布、动态摘要、预算/净化；从独立 App 进行合成经验记忆与主动 Knowledge 贡献仅在 E1 启用时验证，不让 Office 全局 search 读 Memory。

## 3. 退出
C1 独立交付门：实际 P01 R/v 完整 sidecar、当前权限和恢复、真实隔离、reason 迁移、全部相关用例通过；若 C1 先交付，不得替代 C0 MyRole 或三 Agent gate。保留原 Tool 计数语义，BL-016 Native Editable Text 长期演进不阻塞，不强制合并 Office。
