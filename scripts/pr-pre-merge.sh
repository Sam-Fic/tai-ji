#!/usr/bin/env bash
# pr-pre-merge.sh — pre-merge 工程验证一体化（taiji 适配版）
#
# 按顺序执行 typecheck → lint → test → build，任意一步失败立即退出。
# 覆盖四条代码线：extensions/ + packages/runtime + packages/renderer + packages/mobile-renderer
# （mobile-renderer 在列的根据：renderer 同构消费包，缺列时其类型/测试破坏要到构建或
# 合并后才暴露——v0.10.14 轮 U4 词表改名实例）。
#
# 三种模式（无参默认行为与旧版完全一致，向后兼容）:
#   bash scripts/pr-pre-merge.sh                          # 默认：typecheck(仅 extensions) + lint
#                                                         #        + 四线测试全跑
#   bash scripts/pr-pre-merge.sh --skip-tests             # static gate（流程阶段 1.1）：
#                                                         #   typecheck 九处 + lint；测试步全跳过，
#                                                         #   result 反映 typecheck + lint
#   bash scripts/pr-pre-merge.sh --test-result PASS|FAIL  # 终局 gate（流程阶段 3a）：
#                                                         #   typecheck 九处 + lint + test:runtime 实跑
#                                                         #   （无插桩；TAIJI_SKIP_REAL_PI=1 只跑 单测层，
#                                                         #   e2e 不在 PR/merge 承接）；test:extensions/renderer
#                                                         #   不执行，以注入值计入 result
#
#   --quiet 可与任一模式组合（只输出最终结果）
#
# 退出码:
#   0 = 全部通过
#   1 = 任意一步失败（输出失败步骤的 stderr 末 30 行；含 --test-result 注入 FAIL）
#   2 = 用法/环境错误（未知参数、--test-result 下 coverage.json 缺失或 base/headCommit 不一致）
#
# 环境变量:
#   PR_PRE_MERGE_SKIP_BUILD=1   跳过 build 步骤（Electron build 耗时较长）
#   PR_PRE_MERGE_QUIET=1        静默模式（只在结束时输出汇总）
#
# 凭证协议（G2-2 Head-Receipt，读写 SSOT = scripts/gate-receipts.mjs）:
#   接入步骤 = 全部 typecheck:*（default 模式 1 步，--skip-tests / --test-result 模式 10 步）
#   + lint，键与步骤名同 RECEIPT_GATE_SPECS 逐字一致。每步实跑前先验收据：同 HEAD / 工作
#   树干净 / mode=full / env 与输入指纹全等才复用——复用时该步不实跑，RESULTS 记
#   "PASS <步骤名> 0s (receipt reused)"；miss（无收据或任一要素不等）照跑，通过后写该步
#   收据。收据读写失败只在 stderr 出一行声，不改任何判定与退出码；脏树（含 untracked）
#   期间收据一律不写（gate-receipts D-dirty），全部步骤照跑。
#   复合收据：脚本整体 PASS 的收尾另写 pr-pre-merge（mode = 本次运行模式），供上层
#   workflow / pre-merge-check 消费；本脚本读侧不做整段跳过，仍逐步执行。

set -euo pipefail

QUIET="${PR_PRE_MERGE_QUIET:-0}"

usage() {
    cat >&2 <<'USAGE'
用法:
  bash scripts/pr-pre-merge.sh                          # 默认：typecheck(仅 extensions) + lint + 三线测试全跑
  bash scripts/pr-pre-merge.sh --skip-tests             # static gate：typecheck 九处 + lint，测试全跳过
  bash scripts/pr-pre-merge.sh --test-result PASS|FAIL  # 终局 gate：typecheck 九处 + lint + test:runtime 实跑，
                                                        # 其余测试线以注入值计入 result
通用参数: --quiet（只输出最终结果，等价 PR_PRE_MERGE_QUIET=1）
          --base <ref>（判定基点，默认 main：coverage 注入产物的口径校验 + changeset-check 的
          diff 口径都用它。PR base = 目标 dev 分支（DEV-WORKFLOW §3）——feature→dev 的 PR
          必须传，否则分支增量混入整条 dev 线未发布内容；dev→main 终局 PR 用默认 main）
USAGE
}

# ── 参数解析：模式（default / skip-tests / test-result）+ --quiet ──
MODE="default"
TEST_RESULT_INJECT=""
BASE="main"  # 注入值产物的 base 口径（与 coverage-gate.py --base 同一 ref 名文本比对）
while [[ $# -gt 0 ]]; do
    case "$1" in
        --quiet)
            QUIET=1
            ;;
        --base)
            [[ -n "${2:-}" ]] || { echo "ERROR: --base 需要一个 ref 名参数" >&2; usage; exit 2; }
            BASE="$2"
            # 只 shift 掉 value；flag 本身由循环底部公共 shift 消费（此处 shift 2 会
            # 在 --base 是末尾参数时多移一次，set -e 下静默 exit 1）
            shift
            ;;
        --skip-tests|--test-result)
            if [[ "$MODE" != "default" ]]; then
                echo "ERROR: --skip-tests 与 --test-result 互斥，只能指定一个" >&2
                usage
                exit 2
            fi
            if [[ "$1" == "--skip-tests" ]]; then
                MODE="skip-tests"
            else
                MODE="test-result"
                shift
                if [[ "${1:-}" != "PASS" && "${1:-}" != "FAIL" ]]; then
                    echo "ERROR: --test-result 需要注入值 PASS 或 FAIL（得到：${1:-<空>}）" >&2
                    usage
                    exit 2
                fi
                TEST_RESULT_INJECT="$1"
            fi
            ;;
        *)
            echo "ERROR: 未知参数: $1" >&2
            usage
            exit 2
            ;;
    esac
    shift
done

log() {
    [[ "$QUIET" == "1" ]] || echo "[pr-pre-merge] $*"
}

# 必须在 git 仓库根目录
GIT_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || { echo "Not a git repo" >&2; exit 2; })"
cd "$GIT_ROOT"

# 工具链自举：本脚本依赖 npm/npx/pnpm，而托管执行环境（workflow gate / CI runner）的
# PATH 常被削减到只剩 node。nvm / homebrew / 官方 pkg 三种 node 安装形态下 npm/npx/pnpm
# 均与 node 同目录，从 node 实际位置推导补齐；同时前置仓库 node_modules/.bin（与 npx
# 本地优先语义一致，tsc/vitest/eslint 直接走 workspace 依赖，行为无变化）。
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [[ -z "$NODE_BIN" ]]; then
    echo "ERROR: node not found in PATH —— pr-pre-merge.sh 依赖 node 工具链（npm/npx/pnpm 按其与 node 同目录的安装惯例推导）。" >&2
    echo "恢复：在 PATH 中提供 node（如 source nvm 初始化脚本或 export PATH=<node 安装目录>:$PATH）后重跑。" >&2
    exit 2
fi
# node 常以 symlink 暴露在 PATH（如 homebrew 链接 nvm 版本）而 npm/npx/pnpm 只在真实目录——
# 解析到真实路径再取目录；readlink -f 不可用（旧 BSD / 非 symlink）时原路径兜底。
NODE_BIN_REAL="$(readlink -f "$NODE_BIN" 2>/dev/null || echo "$NODE_BIN")"
export PATH="$(dirname "$NODE_BIN_REAL"):$GIT_ROOT/node_modules/.bin:$PATH"

# ── --test-result 前置校验（防注入值与 coverage 产物竞态）：
#    注入值来源是 coverage-gate 的测试判定，产物必须存在且针对同一 base + 当前 HEAD，
#    否则注入的是过期读数。不一致 → exit 2（工具错误），错误信息指向恢复动作。
if [[ "$MODE" == "test-result" ]]; then
    EXPECTED_BASE="$BASE"  # --base 可选参数（默认 main）；须与 coverage-gate.py 的 --base 同值
    # 产物目录解析（impl-spec §2.2）：新 pr-review 目录优先，缺产物时回退旧 .review/
    #（迁移过渡期 design.md §7 风险 2——coverage-gate 写方降级或在途分支只写旧目录）
    REVIEW_NEW="$(node "$GIT_ROOT/scripts/skill-data-dir.mjs" pr-review "$GIT_ROOT" 2>/dev/null || true)"
    COV_FILE=""
    if [[ -n "$REVIEW_NEW" && -f "$REVIEW_NEW/coverage.json" ]]; then
        COV_FILE="$REVIEW_NEW/coverage.json"
    elif [[ -f "$GIT_ROOT/.review/coverage.json" ]]; then
        COV_FILE="$GIT_ROOT/.review/coverage.json"
    fi
    if [[ -z "$COV_FILE" ]]; then
        echo "ERROR: --test-result 需要 coverage.json（新 pr-review 目录与 .review/ 均未找到，注入值缺少来源产物）。" >&2
        echo "恢复：先运行 python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base ${EXPECTED_BASE}，" >&2
        echo "再执行 bash scripts/pr-pre-merge.sh --test-result PASS|FAIL" >&2
        exit 2
    fi
    # base + headCommit 双锚一次读取
    COV_BASE="" COV_HEAD=""
    read -r COV_BASE COV_HEAD <<< "$(node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
process.stdout.write([typeof c.base === "string" ? c.base : "", typeof c.headCommit === "string" ? c.headCommit : ""].join(" "));
' "$COV_FILE" 2>/dev/null || true)"
    if [[ -z "$COV_BASE" ]]; then
        echo "ERROR: coverage.json（${COV_FILE}）缺少 base 字段（或 JSON 无效）——无法确认产物针对的 base，注入判定不可信。" >&2
        echo "恢复：先运行 python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base ${EXPECTED_BASE}，" >&2
        echo "再执行 bash scripts/pr-pre-merge.sh --test-result PASS|FAIL" >&2
        exit 2
    fi
    if [[ "$COV_BASE" != "$EXPECTED_BASE" ]]; then
        echo "ERROR: coverage.json（${COV_FILE}）的 base=\"$COV_BASE\" 与本次 base=\"$EXPECTED_BASE\" 不一致——产物过期（来自其他 base），注入判定不可信。" >&2
        echo "恢复二选一：① 产物过期 → 先运行 python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base ${EXPECTED_BASE}，再执行 bash scripts/pr-pre-merge.sh --test-result PASS|FAIL；" >&2
        echo "          ② \"$COV_BASE\" 才是本次正确口径（stacked PR）→ 改用 bash scripts/pr-pre-merge.sh --test-result PASS|FAIL --base ${COV_BASE} 重跑" >&2
        exit 2
    fi
    # head 锚（design.md §7 风险 3）：worktree 删除重建复用同一 project-slug，base 相同
    # ≠ 产物新鲜（同分支重开场景 base 不变）；headCommit 缺失（旧版脚本产出）视为不匹配
    EXPECTED_HEAD="$(git rev-parse HEAD)"
    if [[ -z "$COV_HEAD" ]]; then
        echo "ERROR: coverage.json（${COV_FILE}）缺少 headCommit 字段——产物由旧版脚本产出，无法确认针对的 HEAD（base 相同 ≠ 内容新鲜），注入判定不可信。" >&2
        echo "恢复：重跑 python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base ${EXPECTED_BASE}，再执行 bash scripts/pr-pre-merge.sh --test-result PASS|FAIL" >&2
        exit 2
    fi
    if [[ "$COV_HEAD" != "$EXPECTED_HEAD" ]]; then
        echo "ERROR: coverage.json（${COV_FILE}）的 headCommit=\"$COV_HEAD\" 与当前 HEAD=\"$EXPECTED_HEAD\" 不一致——产物过期（HEAD 已前移），注入判定不可信。" >&2
        echo "恢复：重跑 python3 .agents/skills/pr-cr-fix/scripts/coverage-gate.py --base ${EXPECTED_BASE}，再执行 bash scripts/pr-pre-merge.sh --test-result PASS|FAIL" >&2
        exit 2
    fi
fi

START=$(date +%s)
RESULTS=()

# ── 凭证协议（G2-2 Head-Receipt）helper ──
# 子收据 mode 恒 full（规格表：typecheck:* / lint 只在 full 档，与 quality-gates 写的同键
# 收据互通）；复合收据 pr-pre-merge 的 mode = 本次运行 $MODE，不走这两个 helper（收尾段
# 直调 CLI）。两条纪律（ADR-0190 / D-composite）：收据是复用优化通道不是判定依赖——读侧
# miss 照跑且静默（复跑是常态路径，不刷屏），写侧失败（含 D-dirty 脏树不落盘）只 stderr
# 一行声，一律不改门判定与退出码。两个 helper 不带 --json：判定只看退出码，捕获的输出
# 只用于 exit 2 时的人话提示（JSON 行与 stderr 人话行在合并流里顺序无契约）。
MODE_FOR_GATE="full"

receipt_check() {
    local gate="$1"; shift
    local rc=0 out
    out="$(node scripts/gate-receipts.mjs check --gate "$gate" --mode "${MODE_FOR_GATE}" "$@" 2>&1)" || rc=$?
    if [[ "$rc" -eq 0 ]]; then
        return 0
    fi
    if [[ "$rc" -eq 1 ]]; then
        return 1
    fi
    echo "收据检查工具错误，照跑（exit ${rc}）：$out" >&2
    return 1
}

receipt_write() {
    local gate="$1"; shift
    local rc=0 out
    out="$(node scripts/gate-receipts.mjs write --gate "$gate" --mode "${MODE_FOR_GATE}" "$@" 2>&1)" || rc=$?
    if [[ "$rc" -ne 0 ]]; then
        echo "收据未写（exit ${rc}）：$(printf '%s\n' "$out" | tail -n 1)" >&2
    fi
    return 0
}

run_step() {
    local name="$1"; shift
    # 凭证协议接入点：调用前 RECEIPT_GATE=<key> 则该步接协议（空/未设 = 不接，行为与
    # 旧版完全一致）。key 先收进局部变量并立即 unset 全局——失败 return 路径也不残留，
    # 防泄漏到下一个未接协议的步骤。
    local receipt_gate="${RECEIPT_GATE:-}"
    unset RECEIPT_GATE
    if [[ -n "$receipt_gate" ]] && receipt_check "$receipt_gate"; then
        RESULTS+=("PASS $name 0s (receipt reused)")
        log "  ↷ $name reused (receipt)"
        return 0
    fi
    log "▸ Step: $name"
    local step_start=$(date +%s)
    local exit_code=0
    local output_file
    output_file="$(mktemp -t pr-pre-merge.XXXXXX)"

    # 同时捕获 stdout+stderr；只对命令本身静默
    # [HISTORICAL] 非安静分支原裸写 `"$@" | tee` 后取 PIPESTATUS[0]：pipefail 下步骤
    # 失败时该管道直接触发 set -e 退出 shell，下方 FAIL 分支（✗ 日志 / last-30 dump /
    # marker FAIL 写入）是死代码——marker 失败时不更新（2026-08-22 --test-result 实测
    # 暴露：EXIT_CODE=1 但 marker 停留旧值）。改 `|| exit_code=$?` 进条件上下文，失败
    # 统一走 FAIL 判定，marker 必须反映终态（pr-cr-fix 精简设计 D4/S3）。成功路径零变化
    # （PIPESTATUS[0] 与管道状态同为 0）。
    if [[ "$QUIET" == "1" ]]; then
        "$@" >"$output_file" 2>&1 || exit_code=$?
    else
        "$@" 2>&1 | tee "$output_file" || exit_code=$?
    fi

    local step_end=$(date +%s)
    local elapsed=$((step_end - step_start))

    if [[ $exit_code -eq 0 ]]; then
        RESULTS+=("PASS $name ${elapsed}s")
        log "  ✓ $name passed in ${elapsed}s"
        # 写侧：实跑通过才写（SKIP / FAIL 不写，D-skip）；写失败只出声，判定与退出码不变
        if [[ -n "$receipt_gate" ]]; then
            receipt_write "$receipt_gate" --wall "$elapsed"
        fi
        rm -f "$output_file"
    else
        RESULTS+=("FAIL $name ${elapsed}s (exit=$exit_code)")
        log "  ✗ $name failed in ${elapsed}s (exit=$exit_code)"
        log "  --- last 30 lines of output ---"
        tail -30 "$output_file" >&2 || true
        log "  -------------------------------"
        snapshot_test_evidence "step:$name exit=$exit_code" "$output_file"
        rm -f "$output_file"
        write_result_marker "FAIL"
        return $exit_code
    fi
}

# 失败证据快照：任意步骤失败或注入 FAIL 时，把全仓 vitest junit 报告与失败步骤完整
# 输出复制进带时间戳的证据目录再退出。背景：v0.11.9 ui 包 CPU 并发偶发失败的用例名
# 因复跑覆盖 junit 而永久丢失——「先保 junit 再复跑」从 AI 行为约定改为脚本必然。
# junit 的 mtime 可能早于本次运行（typecheck/lint 失败时未重跑测试），以 manifest 所列
# mtime 判新旧。快照内部任何失败只 WARN，不改变主流程退出码与判定。
snapshot_test_evidence() {
    local reason="$1" step_output="${2:-}"
    local ev_root ev_dir ts f rel
    ts="$(date +%Y%m%d-%H%M%S)"
    ev_root="$(node "$GIT_ROOT/scripts/skill-data-dir.mjs" pre-merge-evidence "$GIT_ROOT" 2>/dev/null || true)"
    # 解析失败降级 /tmp（skill-data 目录机制不可用时不阻断主流程）
    [[ -n "$ev_root" ]] || ev_root="/tmp/pre-merge-evidence"
    ev_dir="$ev_root/$ts"
    if ! mkdir -p "$ev_dir/junit" 2>/dev/null; then
        log "  WARN: 证据快照目录创建失败（$ev_dir），跳过快照"
        return 0
    fi
    find "$GIT_ROOT" \( -name node_modules -o -name .git \) -prune -o \
        -type f -name 'vitest-junit.xml' -path '*/test-results/*' -print 2>/dev/null |
        while IFS= read -r f; do
            rel="${f#"$GIT_ROOT"/}"
            mkdir -p "$ev_dir/junit/$(dirname "$rel")"
            cp "$f" "$ev_dir/junit/$rel" 2>/dev/null || true
        done
    if [[ -n "$step_output" && -f "$step_output" ]]; then
        cp "$step_output" "$ev_dir/failed-step-output.log" 2>/dev/null || true
    fi
    {
        echo "reason: $reason"
        echo "time: $ts"
        echo "head: $(git rev-parse HEAD 2>/dev/null || true)"
        echo "junit files (含 mtime，判新旧用):"
        ( cd "$ev_dir/junit" && find . -type f -exec ls -l {} + 2>/dev/null || true )
    } > "$ev_dir/manifest.txt" 2>/dev/null || true
    log "  证据已快照: $ev_dir"
}

# 写入 stage gate marker 与 premerge-result.json（原子写，本脚本下方写入）。
# 消费方分工：pr-lifecycle workflow 读 premerge-result.json 结构化字段；pr-status.sh 读
# 文本 marker（result= 行 + headCommit 行——防「worktree 重建后陈旧 marker 判 ready」）。
# 双目录双写（新 pr-review 目录为主 + 旧 .review/ 同步）持续到 pr-status.sh 切 JSON 后收敛。
# changeset 摘要透传（全局，changeset-check 段填充）：premerge-result.json 的
# changeset 字段载体——pr-lifecycle 按 JSON 字段读取（不再从 stdout 子串触发）
CHANGESET_JSON_SUMMARY='null'

write_result_marker() {
    local result="$1"
    local review_new
    review_new="$(node "$GIT_ROOT/scripts/skill-data-dir.mjs" pr-review "$GIT_ROOT" 2>/dev/null || true)"
    mkdir -p .review
    [[ -n "$review_new" ]] && mkdir -p "$review_new"
    local ts head
    ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    head="$(git rev-parse HEAD 2>/dev/null || true)"
    local marker
    marker=$(cat <<MARKER
timestamp="$ts"
result="$result"
headCommit="$head"
MARKER
)
    printf '%s\n' "$marker" > .review/premerge-result
    if [[ -n "$review_new" ]]; then
        printf '%s\n' "$marker" > "$review_new/premerge-result"
    else
        echo "WARN: 新产物目录解析失败，marker 只写旧目录 .review/（pr-status.sh 切新目录后将读不到本 run 结果）" >&2
    fi
    # 结构化结果（2026-11-04 断言结构化改造）：pr-lifecycle 按 JSON 字段消费（原子写）。
    # 文本 marker 同步保留——pr-status.sh 仍按文本形态消费
    local json_tmp
    json_tmp=$(printf '{ "schemaVersion": 1, "result": "%s", "timestamp": "%s", "headCommit": "%s", "changeset": %s }\n' \
        "$result" "$ts" "$head" "${CHANGESET_JSON_SUMMARY:-null}")
    printf '%s\n' "$json_tmp" > .review/premerge-result.json.tmp && mv .review/premerge-result.json.tmp .review/premerge-result.json
    if [[ -n "$review_new" ]]; then
        printf '%s\n' "$json_tmp" > "$review_new/premerge-result.json.tmp" && mv "$review_new/premerge-result.json.tmp" "$review_new/premerge-result.json"
    fi
}

# ── Step 1: typecheck（extensions 独立 tsconfig + 项目层）
# extensions/ 有独立 tsconfig.json（noEmit），项目层暂无全局 typecheck script
# 默认模式仅 extensions（向后兼容）；--skip-tests / --test-result 扩展为九处
# （runtime / renderer 的 package.json 均声明 typecheck script：tsc / vue-tsc --noEmit；
#  renderer 测试 tsconfig 走 typecheck:test——默认 tsconfig exclude 掉测试文件，
#  测试桩与生产契约的漂移只有该 tsconfig 能编译期拦截）
RECEIPT_GATE="typecheck:extensions" run_step "typecheck:extensions" bash -c 'cd "$0" && npx tsc --noEmit' extensions
if [[ "$MODE" != "default" ]]; then
    RECEIPT_GATE="typecheck:runtime" run_step "typecheck:runtime" bash -c 'cd packages/runtime && pnpm run typecheck'
    RECEIPT_GATE="typecheck:renderer" run_step "typecheck:renderer" bash -c 'cd packages/renderer && pnpm run typecheck'
    # 测试 tsconfig（tsconfig.typecheck-test.json）：vitest 测试文件被默认 tsconfig 的 exclude
    # 挡在门外，只有此脚本纳入 include——测试桩与生产契约漂移的唯一编译期拦截点。
    RECEIPT_GATE="typecheck:renderer-tests" run_step "typecheck:renderer-tests" bash -c 'cd packages/renderer && pnpm run typecheck:test'
    RECEIPT_GATE="typecheck:mobile-renderer" run_step "typecheck:mobile-renderer" bash -c 'cd packages/mobile-renderer && pnpm run typecheck'
    # builtin taiji 插件（resources/plugins/<name>/index.ts + 装配 __tests__）：不在 pnpm
    # workspace、不被任何包级 tsconfig include、构建走 esbuild 只剥类型不查类型——本
    # tsconfig 是插件源码类型回归的唯一机器拦截点（v0.13.8 发布线 CI 实证：factory.ts
    # test.exclude 经 Record<string,unknown> 交叉解析成 unknown 只有此步能抓，9bb106ffb）。
    # 与 CI TypeCheck job builtin-plugins 步同命令同源（实测 ~5s）。
    RECEIPT_GATE="typecheck:builtin-plugins" run_step "typecheck:builtin-plugins" bash -c 'pnpm exec tsc -p resources/plugins'
    # 小包纯类型面三处（CI TypeCheck job 同命令同源；缺口候选收编 2026-12-05）：包间无
    # tsconfig include 关系——shared 最底层（20+ 包消费）、core 与 state-machine 的未被
    # 引用源文件此前零编译期信号（core 仅被 pre-commit vue-tsc 的 import 传递部分覆盖）。
    RECEIPT_GATE="typecheck:shared" run_step "typecheck:shared" bash -c 'pnpm --filter @taiji/shared run typecheck'
    RECEIPT_GATE="typecheck:core" run_step "typecheck:core" bash -c 'pnpm --filter @taiji/core run typecheck'
    RECEIPT_GATE="typecheck:state-machine" run_step "typecheck:state-machine" bash -c 'pnpm --filter @zhushanwen/state-machine run typecheck'
    # quota-fetchers 能力层包（runtime 与守望 CLI 两消费方）：独立包 tsconfig，
    # 与 CI TypeCheck - quota-fetchers 步同命令同源（2026-12-08 拆包接线）
    RECEIPT_GATE="typecheck:quota-fetchers" run_step "typecheck:quota-fetchers" bash -c 'pnpm --filter @taiji/quota-fetchers run typecheck'
fi

# ── Step 1.5: shared 模块准入检查（全仓模式 <1s，与 CI invariants shared-admission 同命令同源）
# v0.13.8 发布线实证的 CI-only 门：remote-link.ts 漏登记 purpose 只在 CI shared-admission
# 红（cba902350）——本步把该面收进 premerge 兜底；提交期触发式拦截在 pre-commit
# shared-admission 段（.githooks/install-hooks.sh 模板）。
run_step "shared-admission" node scripts/check-shared-module-admission.mjs

# ── Step 1.6: CI 门禁覆盖对账（D1）：ci.yml 确定性检查步 ↔ 本地执行面登记对账
# 防「CI 加门本地面不跟」的面差复发（v0.13.8 发布线 8 处 CI 失败中 5 个属该类）。
# 判定数据唯一登记处 = scripts/ci-gate-parity.json（local surfaces 锚点 / ci-only+理由），
# 双向差集 + 锚点失配即红；CI 侧等价拦截点 = invariants job 的 ci-gate-parity 步。
run_step "ci-gate-parity" node scripts/check-ci-gate-parity.mjs

# ── Step 2: lint（根 eslint 覆盖全局含 extensions）
RECEIPT_GATE="lint" run_step "lint" pnpm run lint

# ── Step 3: test（extensions + runtime + renderer 三条线；按模式取舍）
# [e2e 执行准则] PR/merge 门禁不跑 e2e：test:runtime 以 TAIJI_SKIP_REAL_PI=1 跑 单测层
#（与 CI test-runtime job 同口径）；真实 pi 等价性用例只在开发阶段按改动范围跑
#（清单由 tech-design e2e 影响面评估 + dev-flow 验收计划表圈定，SSOT = AGENTS.md「测试」节）
if [[ "$MODE" == "default" ]]; then
    # extensions 测试（pnpm -r --filter @zhushanwen/pi-* test = vitest run）
    run_step "test:extensions" pnpm extensions:test
    # runtime 测试（vitest config 在 packages/runtime/）
    run_step "test:runtime" bash -c 'cd packages/runtime && TAIJI_SKIP_REAL_PI=1 npx vitest run'
    # renderer 测试（vitest config 在 packages/renderer/，含 @ alias）
    run_step "test:renderer" bash -c 'cd packages/renderer && npx vitest run'
    # mobile-renderer 测试（renderer 同构消费包，词表/桥接 fixture 漂移拦截点）
    run_step "test:mobile-renderer" bash -c 'cd packages/mobile-renderer && npx vitest run'
    # state-machine 基础设施包测试（runtime/subagent-core/extension-protocol/goal 四消费方）：
    # 秒级套件，CI test-state-machine job 同命令（缺口候选收编 2026-12-05）
    run_step "test:state-machine" bash -c 'pnpm --filter @zhushanwen/state-machine run test'
    # quota-fetchers 能力层包测试（runtime 与守望 CLI 两消费方）：秒级套件，
    # CI test-quota-fetchers job 同命令（2026-12-08 拆包接线）
    run_step "test:quota-fetchers" bash -c 'pnpm --filter @taiji/quota-fetchers run test'
elif [[ "$MODE" == "test-result" ]]; then
    # extensions / renderer 线由 coverage-gate 承接（插桩口径），此处不重复执行，
    # 判定以注入值计入最终 result；runtime 线实跑——无插桩，TAIJI_SKIP_REAL_PI=1 跑
    # 单测层（e2e 执行准则：real-pi 不在 PR/merge 承接，开发阶段按改动范围跑）
    log "  ↷ test:extensions skipped（--test-result 注入: ${TEST_RESULT_INJECT}）"
    RESULTS+=("SKIP test:extensions 0s (injected=${TEST_RESULT_INJECT})")
    run_step "test:runtime" bash -c 'cd packages/runtime && TAIJI_SKIP_REAL_PI=1 npx vitest run'
    log "  ↷ test:renderer skipped（--test-result 注入: ${TEST_RESULT_INJECT}）"
    RESULTS+=("SKIP test:renderer 0s (injected=${TEST_RESULT_INJECT})")
else
    # --skip-tests：全部测试步跳过（阶段 1.1 static gate，测试由 coverage-gate 承接）
    log "  ↷ test:extensions skipped (--skip-tests)"
    RESULTS+=("SKIP test:extensions 0s (--skip-tests)")
    log "  ↷ test:runtime skipped (--skip-tests)"
    RESULTS+=("SKIP test:runtime 0s (--skip-tests)")
    log "  ↷ test:renderer skipped (--skip-tests)"
    RESULTS+=("SKIP test:renderer 0s (--skip-tests)")
fi

# ── Step 3.5: main 线单测（触发式，缺口候选收编 2026-12-05）─────────────────────
# coverage-gate 的 PKG_PREFIXES 不含 apps/electron → main 线测试此前只有 CI test-main
# job 一个执行点。本步在分支 diff（BASE...HEAD）触及 apps/electron 时实跑：默认模式与
# --test-result 模式（final-gates 链承接）均生效，--skip-tests 与其他测试步同语义跳过。
# 本地 mac 反而能覆盖 CI ubuntu 跑不了的 mac 专属用例（updater 真 hdiutil/DMG 段）。
main_line_touched() {
    [ -n "$(git diff --name-only "${BASE}...HEAD" -- apps/electron 2>/dev/null)" ]
}
if [[ "$MODE" != "skip-tests" ]] && main_line_touched; then
    run_step "test:main" bash -c 'pnpm --filter @taiji/electron run test:main'
elif [[ "$MODE" == "skip-tests" ]]; then
    log "  ↷ test:main skipped (--skip-tests)"
    RESULTS+=("SKIP test:main 0s (--skip-tests)")
else
    log "  ↷ test:main skipped（diff 未触及 apps/electron）"
    RESULTS+=("SKIP test:main 0s (apps/electron untouched)")
fi

# ── Step 4: build（可选，Electron build 耗时较长，默认跳过除非显式要求）
if [[ "${PR_PRE_MERGE_SKIP_BUILD:-1}" == "1" ]]; then
    log "  ↷ build skipped (PR_PRE_MERGE_SKIP_BUILD=1, default for Electron project)"
    RESULTS+=("SKIP build 0s")
else
    run_step "build" pnpm run build
fi

# ── Step 5: changeset 完整性检查
# 方向①（WARN 不阻断）：改了 extensions/ 发布包但无对应 changeset → 提醒（不发版的改动可忽略）
# 方向②（FAIL 阻断）：changeset 声明了 private/config.ignore 包——声明永不生效（纯 private 被
#   version 静默跳过残留、混合声明阻断 version），无条件扫描，脚本退出码 1
# [review-pipeline-redesign 决策 7] 判定逻辑唯一实装 = scripts/changeset-check.mjs；
# 本函数只做调用、文案行透传（--json 的 lines 字段，文案单源在该脚本）与 RESULTS 簿记。
check_changeset() {
    log "▸ Step: changeset check"
    local cs_json
    # --base 透传：stacked/base≠main 的 PR 按 PR base 举证（不透传则 WARN 混入 base 分支已有改动）
    CS_ARGS=(--json)
    [[ "$BASE" != "main" ]] && CS_ARGS+=(--base "$BASE")
    if ! cs_json="$(node scripts/changeset-check.mjs "${CS_ARGS[@]}")"; then
        log "  ✗ changeset-check 工具错误："
        log "  $cs_json"
        RESULTS+=("FAIL changeset-check 0s (tool error)")
        write_result_marker "FAIL"
        exit 2
    fi
    # 一次 node 调用渲染：首行 = "status changed_n missing_n unversionable_n" 元数据，其余行 = 文案行；
    # 同时把结构化摘要（status + missing 包清单）写入全局透传变量（premerge-result.json 载体）
    local rendered first_line rest line status changed_n missing_n unversionable_n
    CHANGESET_JSON_SUMMARY="$(node -e '
const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(JSON.stringify({ status: j.status, missing: j.missing }));
' <<< "$cs_json")"
    if ! rendered="$(node -e '
const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
console.log(j.status + " " + j.changed.length + " " + j.missing.length + " " + (j.unversionable ? j.unversionable.length : 0));
for (const l of j.lines) console.log(l);
' <<< "$cs_json")"; then
        log "  ✗ changeset-check 渲染失败（产物非 JSON）："
        log "  $cs_json"
        RESULTS+=("FAIL changeset-check 0s (unparseable)")
        write_result_marker "FAIL"
        exit 2
    fi
    first_line="${rendered%%$'\n'*}"
    rest=""
    [[ "$rendered" == *$'\n'* ]] && rest="${rendered#*$'\n'}"
    read -r status changed_n missing_n unversionable_n <<< "$first_line"
    if [ -n "$rest" ]; then
        while IFS= read -r line; do
            [ -z "$line" ] && continue
            log "  $line"
        done <<< "$rest"
    fi
    case "$status" in
        skip)
            RESULTS+=("SKIP changeset-check 0s (no main)")
            ;;
        pass)
            if [ "$changed_n" = "0" ]; then
                RESULTS+=("PASS changeset-check 0s (no ext changes)")
            else
                RESULTS+=("PASS changeset-check 0s (${changed_n} pkgs)")
            fi
            ;;
        warn)
            RESULTS+=("WARN changeset-check 0s (${missing_n} missing)")
            ;;
        fail)
            RESULTS+=("FAIL changeset-check 0s (${unversionable_n} unversionable)")
            write_result_marker "FAIL"
            exit 2
            ;;
        *)
            log "  ✗ changeset-check 输出不可解析：$cs_json"
            RESULTS+=("FAIL changeset-check 0s (unparseable)")
            write_result_marker "FAIL"
            exit 2
            ;;
    esac
}
check_changeset

END=$(date +%s)
TOTAL=$((END - START))

echo ""
echo "[pr-pre-merge] === SUMMARY (${TOTAL}s total) ==="
for r in "${RESULTS[@]}"; do
    echo "  $r"
done
# ── 终局 result 判定：注入 FAIL 即使实跑步全过也判 FAIL。
# （实跑步失败已在 run_step 内直接写 FAIL marker 并中止，不会到达此处）
FINAL_RESULT="PASS"
if [[ "$MODE" == "test-result" && "$TEST_RESULT_INJECT" == "FAIL" ]]; then
    FINAL_RESULT="FAIL"
fi

if [[ "$FINAL_RESULT" == "PASS" ]]; then
    echo "[pr-pre-merge] all checks passed ✓"
else
    snapshot_test_evidence "injected:test-result=FAIL（extensions/renderer 由 coverage-gate 判定，junit 为其实跑产物）" ""
    echo "[pr-pre-merge] FAILED ✗ —— 注入测试判定为 FAIL（test:extensions / test:renderer 未实跑，" >&2
    echo "判定继承自 coverage-gate；失败明细见 coverage.json 的 packages[].reason）" >&2
fi

write_result_marker "$FINAL_RESULT"

# ── 复合收据（G2-2 D-composite）：整体 PASS（exit 0 收尾路径）才写 pr-pre-merge 收据；
# 读侧（含本脚本）不做整段跳过——供上层 workflow / pre-merge-check 消费。写失败只
# stderr 一行声，不改退出码（ADR-0190）。--base-ref 必传（base 相关门）；主产物为
# 刚落盘的 premerge-result.json；--arg 固定三对（mode / skipBuild / testResult）——
# testResult 是 --test-result 注入值（其余模式空串），必须入签使同 head/env/coverage
# 下不同注入值互不可复用，未来读侧复用判定须传同一组。此处保留 --json：输出供上层
# 程序化消费（两个 helper 去掉 --json 是因为 helper 内判定只看退出码，捕获输出只用于人话提示）。
if [[ "$FINAL_RESULT" == "PASS" ]]; then
    if [[ "${PR_PRE_MERGE_SKIP_BUILD:-1}" == "1" ]]; then
        SKIP_BUILD_ARG=1
    else
        SKIP_BUILD_ARG=0
    fi
    REVIEW_DIR="$(node "$GIT_ROOT/scripts/skill-data-dir.mjs" pr-review "$GIT_ROOT" 2>/dev/null || true)"
    if [[ -z "$REVIEW_DIR" ]]; then
        echo "WARN: pr-review 产物目录解析失败，跳过 pr-pre-merge 复合收据写入（不影响判定）" >&2
    else
        COMPOSITE_RC=0
        COMPOSITE_OUT="$(node scripts/gate-receipts.mjs write --gate pr-pre-merge --mode "$MODE" \
            --arg "mode=$MODE" --arg "skipBuild=$SKIP_BUILD_ARG" --arg "testResult=$TEST_RESULT_INJECT" \
            --base-ref "$BASE" \
            --artifact "$REVIEW_DIR/premerge-result.json" \
            --wall "$TOTAL" --json 2>&1)" || COMPOSITE_RC=$?
        if [[ "$COMPOSITE_RC" -ne 0 ]]; then
            echo "收据未写（exit ${COMPOSITE_RC}）：$(printf '%s\n' "$COMPOSITE_OUT" | tail -n 1)" >&2
        fi
    fi
    exit 0
fi
exit 1
