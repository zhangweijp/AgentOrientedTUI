# IM00 · 工程基线、依赖与测试基准

归属 [D02](../02-implementation-plan.md) / [D01](../01-integration-acceptance.md)；G0。前置：Owner 批准实施计划。**未开始。**

## 目标
建立可复现、不会覆盖已有工作的开发基线；识别实际包版本、真实依赖与测试入口。任何尚未建立的功能必须明确标为 planned，不从冻结文档推断已实现。

## 工作分解

| ID | 具体任务 | 交付物 / 验收 |
| --- | --- | --- |
| IM00-01 | 记录 git HEAD、git status --short、git diff --stat、staged/untracked、实际文件与 diff hash；与现有改动负责人协调，明确保留/合并顺序；docs 冻结清单独立保存。 | 可复现基线记录，不 reset/stash/覆盖 34 个旧变更；新独立工作树建议基于明确审核后的 commit，不把未提交内容假定已经复制。 |
| IM00-02 | 核对每 package.json/lockfile、Node/Pnpm、exports、现有 tsconfig、repo contract scripts、release-local consumer profile；按 H01 真实兼容依赖图验证。 | 依赖矩阵：Core typebox 1.4.3、AI SDK 6.0.326、provider-utils 4.0.65 patch 等以实际 lock/consumer 解析为准；不强行把所有 Provider 内部依赖去重。当前 Node23.11.0 不是批准生产运行版本。 |
| IM00-03 | 选择受支持 Node LTS 候选及目标 ABI，检查 better-sqlite3 13.2.0 安装许可/本地原生构建、实际 SQLite 版本；最小 temp file/native worker 探针；不修改生产 DB。 | 原生模块和独立 Worker 可加载，若版本/安装审批不明，停止相关依赖；实际 Node/OS/FS/ABI 证据。H04 R02/T19 这里只作早期风险探针，正式门在 IM01/03。 |
| IM00-04 | 按 D02 已存在命令跑当前基线 repo contracts、包 build/test 和 Adapter integration；有失败区分旧缺陷、dirty 改动、工具环境。 | 每命令退出码、现有失败清单；不能改测试期望消红，不擅修 unrelated。可用 pnpm -C agent-driver exec vitest run。 |
| IM00-05 | 新 Host consumer package 骨架方案：super-agent-host/ 独立 package/lockfile，直接声明使用的公开包/peer、patch 与 Node 权限、build/test 脚本；新增针对 Host 的契约 scanner，不放松基础层。 | 最小可编译 skeleton（实际创建在实施）；仓库无需 pnpm-workspace.yaml；旧 host/ 不迁移。consumer 安装/解析证据。 |
| IM00-06 | 建立 D01 harness 规则：独立测试根、fake clock/deferred barriers、scripted provider、真实 Probe SDK App/Runtime、父启动器、证据收集与 cleanup。 | 至少一个真实子进程启动/退出探针和可控 barrier 自测；验证没有真实凭证/生产副作用，不用固定 sleep。 |
| IM00-07 | X01–X08 接口责任分配、推荐工作树/文件冲突策略、测试 ID 追踪、目标 Provider 候选与 Native-only 初始 allowlist。 | 接口评审记录，Owner 确认实施选择；未选 Provider 不承诺。 |

## 代码范围
现有 package scripts/README/AGENTS、scripts/check-repo-contracts.mjs / release-local.mjs / consumer-boundary.mjs 先读后用。候选新增 super-agent-host 基础配置和 test harness；不在 IM00 实现 Scheduler 或业务。现有 .agents/skill/contract 文档继续适用。

## 退出门 G0
可重放基线、所有现有失败明确归属；依赖图、原生 ABI/FS 风险可验证，实际构建与测试报告齐全；无未授权源码覆盖。若原始测试阻塞下游，先与原负责人最小修复并复核，不能带不可解释失败继续。IM01/IM02 可以在公共接口明确后分别工作，IM00 只登记现状，不声称计划生成即通过测试。
