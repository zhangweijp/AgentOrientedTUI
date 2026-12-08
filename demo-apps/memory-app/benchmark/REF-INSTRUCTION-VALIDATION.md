# AOTUI Ref 通用指令优化与 A/B 准备验证

日期：2026-12-07。状态：新默认指令已实现并构建；定向工程验证通过；真实 Nemotron A/B 尚未执行。

## 变更

- runtime/src/adapters/system-instruction.ts：新增通用 References 章节，先解释选择值而非重构对象，说明 label/path/type、完整裸地址、refSlots 的替换语义、单对象/多元素/整个集合三个真实输入示例、拒绝后的恢复及仅回答任务的停止条件。
- 不修改协议、Schema 生成规则、身份与权限校验、业务 App、Host 或消息 role。通用指令不直接点名可能没有被提供的 system tools；代码入口仍由自己的 bindings 与说明负责。
- runtime/src/adapters/desktop-presentation.test.ts：新增通用提示词示例与恢复指引断言，原通用指令不依赖未提供工具的约束继续通过。
- benchmark/ref-instruction-baseline.md：从真实旧模型请求原样提取，SHA-256=fc387c871fa83166084a9d58af136d676b08e923a7bc9a441f3e538574cb100b。
- benchmark/runner.mjs：复用现有指令覆盖机制，冻结每场指令并保存其原文、哈希和 App/平台/runner/题库/Provider 配置指纹。compare-ref-instructions.mjs 输出真实尝试、结果与比较限制。
- benchmark/.gitignore：排除本地 .env/.env.*（.env.example 例外）；本机现有普通 .env 文件权限限制为 0600。未读取密钥内容。

## 本地实际结果

| 项目 | 结果 |
| --- | --- |
| Runtime build | PASS |
| Runtime desktop-presentation.test.ts | 24/24 |
| Agent Driver Adapter semantic-aotui-driven-source.test.ts | 77/77 |
| Memory Runtime/Native/PTC/安装集成 | 8/8 |
| 旧指令 A 冒烟 | 23 请求、13/13 检查 |
| 新指令 B 冒烟 | 23 请求、13/13 检查 |

A/B 本地冒烟使用相同 App、平台构建、runner、题库及请求参数，实际 D 组每次模型请求都采用对应指令。两个本地 fixture HTTP 端口不同，属于冒烟而非正式模型对照。旧提示词 2774 UTF-8 bytes，新提示词 4256 bytes；增加 1482 bytes，不宣称减少 token。新 SHA-256=c96a5b0765d521ca387f00ea61797383339061fcca0d1b70a7d4d827159e9fd4。

证据（项目相对路径）：
- demo-apps/memory-app/.tmp/amb/smoke-sQ3Jof/results.json
- demo-apps/memory-app/.tmp/amb/smoke-R2TulV/results.json
- demo-apps/memory-app/.tmp/amb/ref-instruction-v2/（构建与测试日志）

真实旧版 run-sUKhi6：J03.1/.2 完成，J03.3 达轮次上限，J03.4 未运行；6 次错误 Native 选择，0 次带 refSlots 的选择。原运行缺少完整框架指纹，不能与新运行直接宣称严格受控。按 README 的新 A/B 指令运行两次，用相同构建与配置对照。单次结果不代表统计显著性。未使用用户 Key，未发起任何新外部模型请求，未花费免费额度。

仓库已有其他并行改动，本轮只编辑上述明确文件及 Benchmark 文档，不恢复或提交其他开发者的改动。
