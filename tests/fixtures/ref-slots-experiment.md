# Ref 实验复验

从 `experiment/ref-slots-20261204` 的干净工作树运行。比较基线 `e041e326b742`。使用 Node 24.15.0、pnpm 10.15.1、Python 3 和已有依赖的离线 pnpm store。构建、数据库和接收端记录均放在临时目录。

## 冻结包和 Planning

```sh
export COREPACK_ENABLE_AUTO_PIN=0
work=$(mktemp -d)
store=/absolute/path/to/pnpm/store
git worktree add --detach "$work/main" e041e326b742
node "$work/main/scripts/release-local.mjs" --out "$work/old" --offline --store-dir "$store"
node scripts/release-local.mjs --out "$work/new" --offline --store-dir "$store"

installed_host() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["scratch"] + "/host-first/consumers/host")' "$1/release-manifest.json"
}
old_host=$(installed_host "$work/old")
new_host=$(installed_host "$work/new")

build_planning() {
  name=$1
  revision=$2
  mkdir "$work/planning-$name"
  git archive "$revision" demo-apps/planning-app | tar -xf - -C "$work/planning-$name"
  app="$work/planning-$name/demo-apps/planning-app"
  python3 - "$app/package.json" "$work/$name/artifacts" <<'PY'
import json
from pathlib import Path
import sys

package, artifacts = map(Path, sys.argv[1:])
manifest = json.loads(package.read_text())
for name in ("sdk", "core"):
    archive, = artifacts.glob(f"aotui-{name}-*.tgz")
    manifest["pnpm"]["overrides"][f"@aotui/{name}"] = f"file:{archive}"
package.write_text(json.dumps(manifest, indent=2) + "\n")
PY
  corepack pnpm@10.15.1 --dir "$app" install --offline --no-frozen-lockfile --store-dir "$store"
  corepack pnpm@10.15.1 --dir "$app" install --offline --frozen-lockfile --store-dir "$store"
  corepack pnpm@10.15.1 --dir "$app" run build
}
build_planning old e041e326b742
build_planning new HEAD
old_planning="$work/planning-old/demo-apps/planning-app/dist/index.js"
new_planning="$work/planning-new/demo-apps/planning-app/dist/index.js"
```

每份 `release-manifest.json` 记录 Git 来源、输入 SHA-256、独立构建结果和离线安装结果。

## 本地验收

```sh
node tests/fixtures/verify-ref-slots-planning.mjs "$old_host" "$old_planning" --baseline > "$work/old-planning.json"
node tests/fixtures/verify-ref-slots-planning.mjs "$new_host" "$new_planning" > "$work/new-planning.json"
node tests/fixtures/verify-ref-slots-protocols.mjs "$old_host" "$new_host" > "$work/protocols.json"
python3 tests/fixtures/verify-turn-stdio.py "$new_host" --previous-stdio "$old_host" > "$work/stdio.json"
node tests/fixtures/verify-ref-slots-model-loopback.mjs "$old_host" "$old_planning" --baseline > "$work/old-loopback.json"
node tests/fixtures/verify-ref-slots-model-loopback.mjs "$new_host" "$new_planning" > "$work/new-loopback.json"
node "$work/main/tests/fixtures/verify-provider-modes.mjs" "$old_host" "$work/old-wire"
node tests/fixtures/verify-provider-modes.mjs "$new_host" "$work/new-wire"
```

Planning 按文件中的 SQLite 行核对写入。候选验证普通 ID、显式来源、Console 导入筛选和两种本地严格 Schema。协议矩阵分别验证 Worker、Python Command App、快照、Console 子进程和 Python Host stdio。提供方请求由实际编码器发给本地脚本，响应和用量由脚本提供。

## 真实模型复测

在同一提供方、端点、模型版本和 Schema 模式下交错运行基线和候选。通过环境提供 `AOTUI_REF_MODEL_PROVIDER`、`AOTUI_REF_MODEL_ID`、`AOTUI_REF_MODEL_KEY`。可用 `AOTUI_REF_MODEL_BASE_URL` 指定端点，严格模式设 `AOTUI_REF_MODEL_MODE=strict`。对照包含 Console 的方案时，选用在实际请求工具列表中保留 `run_code` 的模式。

```sh
node tests/fixtures/verify-ref-slots-planning.mjs "$old_host" "$old_planning" --baseline --live > "$work/old-model.json" 2> "$work/old-model.log"
node tests/fixtures/verify-ref-slots-planning.mjs "$new_host" "$new_planning" --live > "$work/new-model.json" 2> "$work/new-model.log"
```

每次运行使用独立初始数据库、相同任务提示、温度 0 和最多四轮。只有目标任务完成且其余业务行与起始状态一致时才算完成。报告记录每轮的工具结果、SQLite 变化、耗时、实际请求字节、HTTP 状态和可用的提供方 usage。HTTP 重试按请求另计。保留失败样本，按实际提供方模式统计尝试数和成功数。
