# AMB-Small v1 初始验证

状态：可执行考核基础设施通过本地冒烟；真实模型成绩未生成。

- 题库：10 个旅途、40 道任务；31 个共同答案评分项。
- D 评分维度覆盖：{'M1': 12, 'M2': 17, 'M3': 9, 'M4': 3, 'M5': 12, 'M6': 6, 'M7': 5, 'M8': 4}。
- 脚本冒烟：4 组、16 任务、23 次实际 Driver 请求，12 条检查通过。
- 证据：`../.tmp/amb/smoke-GxUGY2/results.json`、`../.tmp/amb/final-smoke.log`。
- 独立评分器自检：PASS；拒绝将冒烟结果作为模型成绩：PASS。全量人工构造评分聚合与安全硬门优先级自检不作为模型成绩。
- 请求预算：首次低预算冒烟暴露缺失对照组的汇总异常；已修复。实际 2 次请求后停止、保存不完整结果、非零退出；见 `../.tmp/amb/budget-stop.log`、`../.tmp/amb/smoke-xdQPGj/results.json`。
- 固定合成检索诊断（单次样本，随机 UUID 同分排序可变化）：100 条、10 查询，Recall@5=0.95，Recall@10=1.00，MRR=0.825；见 `../.tmp/amb/retrieval-diagnostic.json`。这是存储检索诊断，不是 Agent 能力分。
- 计划模式：四组全量 160 项任务、每项最多 8 请求，最大计划请求数 1280。见 `../.tmp/amb/plan-all.json`。
- 未运行外部模型或独立 LLM Judge；未访问用户凭据或实际记忆库；未修改 Memory 业务、Host 或框架源码。
