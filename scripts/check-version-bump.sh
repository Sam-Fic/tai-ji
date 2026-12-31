#!/bin/bash
# 校验代码版本与最新正式 release 一致
# Exit: 0 = 可以安全 bump, 1 = 版本不匹配 或 pi 协议契约测试失败（W25 接线，见下方 pi 段）
set -euo pipefail

# 仓库标识从 github remote 一手推导（本仓唯一远端，AGENTS.md git 规范）——不硬编码
# slug，仓库迁移/改名后脚本零改动；remote 缺失时 fail-fast 而非拼出空 --repo
# （管道尾 || true 不可省：set -e + pipefail 下 remote 缺失会使本赋值行静默退出，
#   且 git 报错已被 2>/dev/null 吞掉，下方 -z 守卫的显式报错分支将不可达）
REPO="$(git remote get-url github 2>/dev/null | sed -E 's#.*[:/]([^/]+/[^/.]+)(\.git)?/?$#\1#' || true)"
if [[ -z "$REPO" ]]; then
    echo "ERROR: 无法从 github remote 推导仓库标识——先确认 git remote get-url github 可用" >&2
    exit 2
fi
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WS_ROOT="${WS_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"

# 获取最新正式 release（排除 draft 和 prerelease）
# 只认 tai-ji 正式 release 命名空间 v<semver>：同仓库另有 pi-bolt-v<piVersion> 等
# 其它产品线的 GitHub Release（pi-bolt-base/bundled workflow 发布），它们同样是非
# draft/非 prerelease，不过滤会把 pi-bolt-v1.12.0 当成最新版本基线。
LATEST=$(gh release list --repo "$REPO" --limit 100 \
  --json tagName,isDraft,isPrerelease \
  | jq -r '.[] | select(.isDraft == false and .isPrerelease == false) | .tagName | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))' \
  | head -1)

if [ -z "$LATEST" ]; then
  # 仓库尚无任何正式 release（首次发布场景）：无跳版基线可比对，检查前提不成立，显式放行。
  # W25 对比同样依赖 v* ref 基线，一并跳过；pi 契约范围由 equivalence faux 层用例覆盖。
  echo "OK: 仓库尚无任何正式 release（首次发布），无跳版基线，放行。"
  echo "注意: W25 pi 依赖对比无 release 基线，跳过（契约范围由 equivalence faux 层覆盖）。"
  exit 0
fi

LATEST_VER="${LATEST#v}"
CURRENT_VER=$(node -p "require('${WS_ROOT}/package.json').version")

if [ "$LATEST_VER" != "$CURRENT_VER" ]; then
  echo "ERROR: 版本不匹配！"
  echo "  最新正式 release: v${LATEST_VER}"
  echo "  当前代码版本:     v${CURRENT_VER}"
  echo ""
  echo "当前代码版本必须等于最新正式 release 版本。"
  echo "Bump 后才能保证新版本 = ${LATEST_VER} + 1。"
  echo ""
  echo "如果当前代码版本已经大于最新 release，可能是："
  echo "  1. 有 draft/prerelease 占用了目标版本号"
  echo "  2. 已经手动 bump 过版本"
  echo "  3. 需要先还原到 ${LATEST_VER} 再重新 bump"
  exit 1
fi

# ── W25 接线（data-source-governance P4.3）：pi 依赖版本变更 → bump 前先跑协议契约测试 ──
# 检测待发布范围（v<LATEST_VER> tag → 当前工作区）内 @earendil-works/pi-coding-agent
# 依赖是否变更（实际声明在 root package.json devDependencies；同时覆盖
# packages/runtime/package.json，对齐 plan W25 对两处表述的兼容）。变更时先跑
# packages/runtime/src/__tests__/equivalence/equivalence-bundle.test.ts
# （RPC 命令范围 / 事件范围 / entry 面三断言 + entry_appended 不发射的 D5 固化），
# 红 = 上游协议漂移，先处理漂移再 bump，防事件语义漂移静默制造新分叉。
# 注意：契约测试 spawn 真实 pi（skip-if-no-pi 约定）——pi 缺席时 skip 放行并警告补跑。
pi_dep_at_ref() {
  git -C "$WS_ROOT" show "${1}:${2}" 2>/dev/null \
    | jq -r '.devDependencies["@earendil-works/pi-coding-agent"] // .dependencies["@earendil-works/pi-coding-agent"] // "-"' \
    || echo '-'
}
pi_dep_on_disk() {
  jq -r '.devDependencies["@earendil-works/pi-coding-agent"] // .dependencies["@earendil-works/pi-coding-agent"] // "-"' "$1" 2>/dev/null \
    || echo '-'
}

RELEASE_PI="$(pi_dep_at_ref "v${LATEST_VER}" package.json)|$(pi_dep_at_ref "v${LATEST_VER}" packages/runtime/package.json)"
CURRENT_PI="$(pi_dep_on_disk "${WS_ROOT}/package.json")|$(pi_dep_on_disk "${WS_ROOT}/packages/runtime/package.json")"

if [ "$RELEASE_PI" != "$CURRENT_PI" ]; then
  echo ""
  echo "检测到 pi 依赖版本变更（W25 契约测试接线）："
  echo "  v${LATEST_VER} release: ${RELEASE_PI}"
  echo "  当前工作区:             ${CURRENT_PI}"
  if ! command -v pi > /dev/null 2>&1; then
    echo "警告: pi 不在 PATH，契约测试将 skip（skipIf 约定）——请在有 pi 的环境补跑："
    echo "  cd packages/runtime && TAIJI_TEST_INTEGRATION=1 pnpm exec vitest run src/__tests__/equivalence/equivalence-bundle.test.ts"
  fi
  echo "运行 pi 协议契约测试（RPC 面 / 事件范围 / entry 面 + D5 固化）..."
  # 契约用例现役载体 = equivalence-bundle.test.ts（b1dedc0df 合并吸收 pi-protocol-contract.test.ts，
  # 块标记「← src/__tests__/equivalence/pi-protocol-contract.test.ts」）。
  # TAIJI_TEST_INTEGRATION=1 必带：等价面用例受集成测试门控（SSOT =
  # test-guard/integration-gate.ts）本地默认跳过——不带 env 时整文件 skip，bump 门静默放行。
  if ! (cd "${WS_ROOT}/packages/runtime" && TAIJI_TEST_INTEGRATION=1 pnpm exec vitest run src/__tests__/equivalence/equivalence-bundle.test.ts); then
    echo ""
    echo "ERROR: pi 协议契约测试失败——上游协议漂移，禁止直接 bump 发布。"
    echo "处置路径（data-source-governance W25）："
    echo "  1. 对照 packages/runtime/src/infra/pi/pi-protocol.ts（ADR-0037 真契约）定位漂移的事件/字段"
    echo "  2. entry_appended 断言红 = 上游补发射 → 触发 W21 预留的换源适配，勿静默改断言"
    echo "  3. 漂移处理完重跑本脚本: bash scripts/check-version-bump.sh"
    exit 1
  fi
  echo "OK: pi 协议契约测试通过。"
fi

echo "OK: 当前代码版本 (${CURRENT_VER}) == 最新正式 release (${LATEST_VER})"
echo "可以执行版本 bump。"
