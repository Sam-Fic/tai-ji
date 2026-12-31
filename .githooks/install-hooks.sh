#!/bin/bash
# Git Hooks 安装脚本
#
# 用法: cd .githooks && ./install-hooks.sh
# 或通过 npm prepare 自动执行

set -e

# 颜色输出
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

# 获取项目根目录
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

echo -e "${BLUE}======================================${NC}"
echo -e "${BLUE}Git Hooks 安装脚本${NC}"
echo -e "${BLUE}======================================${NC}"
echo ""

# Handle both regular repo (.git dir) and worktree (.git file)
# [HISTORICAL] bare repo + worktree 模式下，git 读 hook 从 commondir（即 .bare/）的 hooks，
# 不是 per-worktree 的 git-dir。曾用 --git-dir 导致 hook 写到 worktree 局部目录，git 根本不读，
# 整个项目的 pre-commit 静默失效（2026-06-20 v3 重建审查发现）。改用 --git-common-dir。
# [2026-09-11 独立 hooks 改造] 共享 commondir/hooks 的代价暴露：任一 worktree 重装 hooks
# 即覆盖全部 worktree，版本错位的分支被不属于它的检查拦死（实测 14:50 extensions worktree
# 的 C-pi-14 段覆盖后，renderer 分支含 packages/ 的 commit 全部被 208 处存量字面量拦下）。
# 现改为 per-worktree 独立 hooks：extensions.worktreeConfig=true +
# core.hooksPath(--worktree) 指向本 worktree 的 git-dir/hooks——worktree 级配置优先于
# commondir 共享副本，各 worktree 各自安装互不覆盖。hooksPath 必须绝对路径（相对路径
# 按 CWD 解析不可靠）。
IS_WORKTREE=false
if [ -f "$PROJECT_ROOT/.git" ]; then
    # worktree 模式（.git 是文件）→ 本 worktree 独立 hooks
    IS_WORKTREE=true
    git -C "$PROJECT_ROOT" config extensions.worktreeConfig true
    # [2026-09-11] 手动开启 extensions.worktreeConfig 时 git 不会代写 core.bare——
    # worktree 会继承共享 config 的 core.bare=true，被当成 bare 仓库（status/show-toplevel
    # 报 "must be run in a work tree"）。显式置 false，幂等。
    git -C "$PROJECT_ROOT" config --worktree core.bare false
    GIT_DIR=$(git -C "$PROJECT_ROOT" rev-parse --absolute-git-dir)
    GIT_HOOKS_DIR="$GIT_DIR/hooks"
elif [ -d "$PROJECT_ROOT/.git" ]; then
    GIT_HOOKS_DIR="$PROJECT_ROOT/.git/hooks"
else
    echo -e "${RED}[ERROR] 未在 Git 仓库中${NC}"
    exit 1
fi

mkdir -p "$GIT_HOOKS_DIR"

# 生成 pre-commit hook
echo -e "${BLUE}[INFO] 安装 pre-commit hook...${NC}"

# [F5] 原子写：先写同目录临时文件，成功后 mv 到目标。禁止 cat > 直接截断目标——
# pre-commit 执行中内部跑 pnpm install → prepare → 本脚本重写「正在被执行的」钩子
# 文件时，truncate 使 bash 读偏移失步，脚本片段被当命令执行（假语法错误中止
# commit，2026-09-10 实发一次）。mktemp 同目录保证同一文件系统、rename 原子：
# 执行中的 bash 要么看到完整旧文件要么完整新文件，truncate 永不发生在目标路径上。
# 写入/chmod 失败由 EXIT trap 清理临时文件，随 set -e 以原退出码失败（既有语义不变）。
PRE_COMMIT_TMP=$(mktemp "$GIT_HOOKS_DIR/pre-commit.tmp.XXXXXX")
trap 'rm -f "$PRE_COMMIT_TMP"' EXIT
cat > "$PRE_COMMIT_TMP" << 'HOOK_EOF'
#!/bin/bash
# Git pre-commit hook: 代码质量检查
#
# 原则：无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。
# SKIP_* 环境变量仅为经明确批准的紧急逃生口，不应作为常规手段。

set -e

# ── [HISTORICAL] 自保护：先复制自身再 exec ──────────────────────────────────
# bare repo + worktree 布局下 pre-commit 是**共享单槽**资源（<bare>/hooks/pre-commit）：
# 任何 worktree 的 `pnpm install`（prepare → install-hooks.sh）都会按**该分支的模板**重写
# 它。若重写恰好发生在某个正在执行的 hook 中间，bash 按字节偏移懒读脚本会读到错位内容，
# 报出与真实代码无关的随机错误（2026-09-11 实测：`line 871: syntax error near unexpected
# token 'then'`、`line 140: cho: command not found`；同一 commit 重试时两次命中，三个不同
# 字节数 65100/66987/67901 对应三个 worktree 的模板，且每份单独 `bash -n` 均通过）。
# 复制成私有副本再 exec，运行中的字节流不再受后续重写影响；副本退出时自删。
if [ "${TAIJI_PRE_COMMIT_REEXEC:-0}" != "1" ]; then
    _taiji_self_copy="$(mktemp -t taiji-pre-commit.XXXXXX)"
    cp "$0" "$_taiji_self_copy"
    TAIJI_PRE_COMMIT_REEXEC=1 exec bash "$_taiji_self_copy" "$@"
fi
trap 'rm -f "$0"' EXIT

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

PROJECT_ROOT="$(git rev-parse --show-toplevel)"
cd "$PROJECT_ROOT"

# ============================================================================
# [skills-symlink-guard 第 0 段] .agents 实体 symlink 三分支判定（D5）
#   .agents 实体已迁 workspace 根（<workspace>/.agents），各 worktree 以 symlink
#   共享同一实体（脱离 git 跟踪，设计 cross-worktree-skill-sync.md）。本段只做
#   部署形态检查与缺失自愈，不做内容检查：
#   ① symlink 且实体可达且指向 workspace 实体 → 跳过（常态）；
#   ② .agents 缺失且父目录下实体存在 → 幂等补建 symlink（误删自愈；
#      父目录下无实体的场所——如 /tmp 下 fallow 临时 worktree——天然不命中，
#      静默放行，与该类 worktree「无本地 .agents」的常态一致）；
#   ③ 其余形态（检出未迁移 ref/tag 被 git 写回的真实目录、手工副本、悬空
#      symlink、指错目标）→ 停手报错，按 bisect/detached 或常态分派指引，
#      不做自动替换（自动替换会静默复活旧副本）。
# ============================================================================
SKILL_PROJECT_ROOT_P="$(cd "$PROJECT_ROOT" && pwd -P)"
SKILL_WS_ROOT="$(dirname "$SKILL_PROJECT_ROOT_P")"
SKILL_ENTITY="$SKILL_WS_ROOT/.agents"
SKILL_LINK="$PROJECT_ROOT/.agents"

if [ -L "$SKILL_LINK" ]; then
    if [ ! -d "$SKILL_LINK/" ]; then
        echo -e "${RED}[ERROR] .agents symlink 悬空——实体（$SKILL_ENTITY）丢失或不可达${NC}"
        echo -e "${YELLOW}[FIX] 从快照还原：git archive refs/skills-snapshot | tar -x -C \"$SKILL_WS_ROOT\"${NC}"
        echo -e "${YELLOW}      远端恢复：git fetch github refs/skills-snapshot:refs/skills-snapshot 后重试；详见 docs/TROUBLESHOOTING.md${NC}"
        exit 1
    fi
    SKILL_RESOLVED="$(cd "$SKILL_LINK" && pwd -P)"
    if [ "$SKILL_RESOLVED" != "$SKILL_ENTITY" ]; then
        echo -e "${RED}[ERROR] .agents symlink 指向 $SKILL_RESOLVED，期望 $SKILL_ENTITY${NC}"
        echo -e "${YELLOW}[FIX] 确认目标后重建：rm .agents && ln -sfn ../.agents .agents${NC}"
        exit 1
    fi
elif [ ! -e "$SKILL_LINK" ]; then
    if [ -d "$SKILL_ENTITY" ] && [ ! -L "$SKILL_ENTITY" ]; then
        ln -sfn ../.agents "$SKILL_LINK"
        echo -e "${GREEN}[OK] 已自动补建 .agents → 实体 symlink（自愈）${NC}"
    fi
    # 父目录下无实体（fallow 等临时场所）：无本地 .agents 属常态，静默放行
else
    SKILL_REF_STATE="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    echo -e "${RED}[ERROR] .agents 不是指向 workspace 实体的 symlink（实态：$([ -L "$SKILL_LINK" ] && echo "symlink→$(readlink "$SKILL_LINK")" || echo "真实目录/其他"))${NC}"
    if [ "$SKILL_REF_STATE" = "HEAD" ] || [ -z "$SKILL_REF_STATE" ]; then
        echo -e "${YELLOW}[FIX] bisect/detached 态：该目录与被测代码无关，直接重建后继续——rm -rf .agents && ln -sfn ../.agents .agents${NC}"
    else
        echo -e "${YELLOW}[FIX] 本分支检出的是迁移前的 .agents 跟踪内容：合并迁移 commit（git merge dev-0.10.5 或含迁移 commit 的集成分支）；确认目录可丢弃则 rm -rf .agents 后重跑 commit（symlink 将自动补建）${NC}"
    fi
    exit 1
fi

print_section() {
    echo ""
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${BLUE}$1${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
}

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

# 一键跳过
if [ "$SKIP_ALL_CHECKS" = "1" ]; then
    echo -e "${YELLOW}[WARN] 已跳过所有检查 (SKIP_ALL_CHECKS=1)${NC}"
    exit 0
fi

# ============================================================================
# [main 直提交守卫] 分支模型机器化（DEV-WORKFLOW.md §1/§6）：main 只经 GitHub PR
#   合并与发布流程的版本 bump 推进，本地直接内容提交一律拦截。事故形态（2026-10-25）：
#   dev-merge-gates 的 committer agent 把一轮分支审查修复误提交进 main worktree，
#   把 main 从 e8b7bafbe 推到 94ea75386（事后 reset 恢复）——提示词级"提交前核实
#   worktree"依赖 agent 遵守，此处改为确定性拦截。发布流程的三处 main 提交显式设
#   TAIJI_ALLOW_MAIN_COMMIT=1 绕过（merge skill 阶段 4 / 4N.4 / 6.5.2 与
#   prerelease-test.sh）；本地 merge commit 不拦（人工显式操作）。分支探测失败
#   放行（|| true + 空串不等于 main）——守卫不制造新故障。
# ============================================================================
MAIN_GUARD_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
if [ "$MAIN_GUARD_BRANCH" = "main" ] && [ -z "$TAIJI_ALLOW_MAIN_COMMIT" ] && [ ! -f "$(git rev-parse --git-path MERGE_HEAD)" ]; then
    echo -e "${RED}[ERROR] 禁止直接向 main 提交（当前分支 = main，且非 merge commit、未设 TAIJI_ALLOW_MAIN_COMMIT）${NC}"
    echo -e "${YELLOW}[FIX] main 只通过 GitHub PR 合并与发布流程版本 bump 推进（DEV-WORKFLOW.md §6）。确认是发布流程（merge skill 阶段 4 / 4N.4 / 6.5.2 或 prerelease-test.sh）→ 设 TAIJI_ALLOW_MAIN_COMMIT=1 后重试；否则 → cd 到目标 feat / dev worktree 再提交（agent workflow 误落 main 的典型形态）${NC}"
    exit 1
fi

# 获取变更文件
STAGED_FILES=$(git diff --cached --name-only --diff-filter=ACMR)
# [type-gate-coverage 2026-10-15] 前端域 = renderer + ui + mobile-renderer + core 四包。
# 既有盲区 = ui/mobile 的**测试文件**：renderer 默认 tsconfig 排除测试（typecheck-test
# 变体只含 renderer 自己的测试），ui src 虽经 renderer include 传递覆盖，但 ui 测试文件
# （如 UserBubble.test 的 EditComposerProps 契约漂移 9 错存量）无任何编译期信号，
# mobile 全包同理。ESLint 与 vue-tsc 两段同源本变量，随之扩大范围。
# core 纳入：staged core 文件此前不触发任何门禁段——ESLint 段按根 flat config 的
# core 规则块直查，vue-tsc 段经 renderer/ui/mobile import 传递覆盖 core 被引用源码
#（未被引用文件的兜底 = CI typecheck job 的 TypeCheck - core 全量步）。
# extension-protocol 纳入：跨层契约包（system-notices 登记表等被 20+ 扩展与 runtime 三层
# import），其 src 的 .ts 此前不在任何 pre-commit 路径集里——ESLint 段的缩进/规则回归
# 只能在 CI 或全仓 lint 才暴露。
FRONTEND_FILES=$(echo "$STAGED_FILES" | grep -E "^packages/(renderer|ui|mobile-renderer|core|extension-protocol)/src/" || true)
EXTENSION_FILES=$(echo "$STAGED_FILES" | grep -E "^extensions/.*\.ts$" | grep -vE "__tests__|\.test\.|/workflows/|/examples/|\.d\.ts$" || true)

# ============================================================================
# 0. pnpm store 布局检查（翻转地雷：zsw 引擎 HOME 覆盖 × pnpm HOME 相对 store）
#    后续 validate-runtime-bundle → verify-* e2e 的自含 install 撞上翻转布局会以
#    ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY 硬崩，先拦下给出指引。
# ============================================================================
if ! bash .githooks/check_pnpm_store_layout.sh; then
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi

# ============================================================================
# 0.5 gitignored 产物目录入库拦截（.tmp/ 等工作流产物 force-add 防再犯）
#    全局 AGENTS.md「提交策略」：agent 工作流产物目录禁入 git——gitignore 只对
#    untracked 生效，force-add 一次即永久跟踪、随 merge 传播（2026-09 实测多个
#    session 把 .tmp/dev-flow 流程产物 add -f 入库）。check-ignore 纯规则匹配不看
#    跟踪态，已跟踪的 ignored 文件再次修改同样拦截。
# ============================================================================
if [ -n "$STAGED_FILES" ]; then
    IGNORED_STAGED=""
    while IFS= read -r _ignored_f; do
        [ -z "$_ignored_f" ] && continue
        # --no-index 必须：add -f 后文件已入 index，默认模式查 index 对已跟踪文件
        # 不报 ignored（实测 git 2.52），恰好漏掉 force-add 这一最关键拦截场景
        if git check-ignore -q --no-index "$_ignored_f" 2>/dev/null; then
            IGNORED_STAGED="${IGNORED_STAGED}${_ignored_f}"$'\n'
        fi
    done <<EOF
$STAGED_FILES
EOF
    if [ -n "$IGNORED_STAGED" ]; then
        print_section "[gitignored 产物目录入库拦截]"
        echo -e "${RED}[ERROR] 以下 staged 文件命中 .gitignore（工作流产物目录禁入 git）:${NC}"
        printf '%s' "$IGNORED_STAGED" | sed 's/^/  - /'
        echo -e "${YELLOW}[FIX] 撤出暂存区: git restore --staged <文件>${NC}"
        echo -e "${YELLOW}[FIX] 已被历史 commit 跟踪时: git rm -r --cached <路径>（文件留盘，解除跟踪）${NC}"
        echo -e "${YELLOW}[FIX] 确属合理入库: 在 .gitignore 加 ! 例外条目并注释理由${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 0.6 changeset 声明包合法性检查（private/ignore 包声明即拦截）
#     @taiji/* 等 private 包不发 npm，changeset 声明永不生效：纯 private 声明被
#     changeset version 静默跳过（文件永久残留，v0.11.9 发布前人工盘点才发现），
#     与发布包混合声明则阻断 version。判定语义与 changesets shouldSkipPackage 对齐
#     （private ∨ config.ignore），唯一判定源 = scripts/changeset-versionable.mjs
#     （Gate-1a.5 反方向检查同源）。按 R1 惯例不设独立 SKIP 开关，走 SKIP_ALL_CHECKS。
# ============================================================================
CHANGESET_STAGED=$(echo "$STAGED_FILES" | grep -E "^\.changeset/[^/]+\.md$" | grep -vE "^\.changeset/(README\.md|config\.json)$" || true)
if [ -n "$CHANGESET_STAGED" ]; then
    echo -e "${BLUE}[INFO] 运行 changeset 声明包合法性检查...${NC}"
    if [ ! -f ".githooks/check_changeset_packages.mjs" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 .githooks/check_changeset_packages.mjs${NC}"
    else
        # shellcheck disable=SC2086 —— 文件路径无空格（.changeset/<random>.md），词切分即列表
        if ! node .githooks/check_changeset_packages.mjs $CHANGESET_STAGED; then
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
fi

# ============================================================================
# 0.7 测试盲等形态检查（CPU 并发时序偶发防再发）
#     「sleep 固定毫秒后断言异步效果」在 CPU 忙时事件循环延迟吃掉余量，断言先于
#     条件成立执行 → 「单跑绿、并发挂」偶发假红（v0.11.9 ui 包偶发失败的根因
#     形态；2026-10-20 全仓清理 16 处后加机器防线防再发）。判定唯一源 =
#     .githooks/check-test-blind-wait.mjs（豁免登记表 BLIND_WAIT_EXEMPT 同文件）。
#     按 R1 惯例不设独立 SKIP 开关，走 SKIP_ALL_CHECKS。
# ============================================================================
# 预筛取消（F6'.1 / P2-14）：shell 侧旧正则 /\.(test|spec)\.tsx?$/ 漏 .mjs/.cjs/.js
# 系后缀，新后缀测试文件命中不了即绕过本检查。staged 清单全量传给检查器，检查器
# 按测试文件判定常量自筛非测试文件；有参形态只扫传入文件，STAGED_FILES 为空时不调
# （检查器无参形态 = 全仓扫描，非 hook 语义）。
if [ -n "$STAGED_FILES" ]; then
    echo -e "${BLUE}[INFO] 运行测试盲等形态检查...${NC}"
    # shellcheck disable=SC2086 —— 仓内路径无空格，词切分即文件列表
    if ! node .githooks/check-test-blind-wait.mjs $STAGED_FILES; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 0.8 EdgeFade 渐焦遮罩消费范围门禁（2026-10-21 用户裁决）
#     EdgeFade（顶缘渐焦：blur+沉色+容器 mask）仅对话流及同族场景可用——唯一挂载点
#     MessageStream.vue（drawer subagent / 旁路提问 / workflow agent 经其复用）；
#     列表 / 面板 / 文件树等一律禁止。判定唯一源 =
#     .githooks/check_edge_fade_scope.mjs（白名单 ALLOWLIST 同文件）。
#     按 R1 惯例不设独立 SKIP 开关，走 SKIP_ALL_CHECKS。
# ============================================================================
EDGE_FADE_STAGED=$(echo "$STAGED_FILES" | grep -E "^packages/.*\.(vue|tsx?)$" || true)
if [ -n "$EDGE_FADE_STAGED" ]; then
    echo -e "${BLUE}[INFO] 运行 EdgeFade 消费范围检查...${NC}"
    if ! node .githooks/check_edge_fade_scope.mjs $EDGE_FADE_STAGED; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 0.9 mock 工厂求值环检查（coverage 饿死根治防再发，2026-12-11 通道 2 批次）
#     vi.mock 工厂回调体内经 registry import 的本地模块，其（传递）模块顶层 import 命中
#     本文件 vi.mock 的模块 id → 工厂求值与模块求值互等，vitest fork runner 级确定性挂死
#     （2026-12-10 实测 rpc-server-bundle 在 coverage-gate 全收集形态挂死，修复 5acfa83f5；
#     判定语义 = 按 vitest 实际求值次序模拟：工厂体内重入 mid-eval 本地模块即红，工厂
#     callstack 自导入旁路形态（rpc-client-bundle 现行形态）与 importActual/importOriginal
#     spread 修复形态零误报）。另拦环②：被工厂导入 helper 的模块顶层副作用。
#     判定唯一源 = scripts/check-mock-cycle.mjs（RULE1_EXEMPT / RULE2_EXEMPT 白名单同文件）。
#     staged 清单全量传给检查器（测试文件直扫；staged helper 反查引用它的测试文件——
#     37516c62e 只改 helper 的回归路径由反向链覆盖）。按 R1 惯例不设独立 SKIP 开关，
#     走 SKIP_ALL_CHECKS。
# ============================================================================
if [ -n "$STAGED_FILES" ]; then
    echo -e "${BLUE}[INFO] 运行 mock 工厂求值环检查...${NC}"
    # shellcheck disable=SC2086 —— 仓内路径无空格，词切分即文件列表
    if ! node scripts/check-mock-cycle.mjs $STAGED_FILES; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 0.10 跨 realm 敏感判型检查（renderer vmThreads 池防再发，2026-12-25）
#     renderer 默认档 vitest 池 = vmThreads：每测试文件新 VM 上下文，内建类按文件各一份；
#     happy-dom FileReader 等宿主侧构造的产物对 VM 内建类 instanceof 恒 false（forks /
#     threads 单 realm 永不暴露，试点红集 5 用例出自 buf instanceof ArrayBuffer）。
#     判定唯一源 = .githooks/check-realm-type-checks.mjs（敏感词表与 ALLOWLIST 同文件）：
#     packages/renderer/src 与 packages/ui/src 源码 + 测试对 ArrayBuffer / TypedArray 族 /
#     File / Blob / ImageData / MessagePort / ReadableStream 等写 instanceof 即红，改法 =
#     Object.prototype.toString 判型。规则全文 = docs/testing/test-duration-optimization.md
#     「vm 池（vmThreads）与 realm 规则」节。全仓接入前实测 1261 文件 0 命中。
#     预筛按路径前缀（无后缀猜测），传入清单再经检查器按前缀自筛。按 R1 惯例不设独立
#     SKIP 开关，走 SKIP_ALL_CHECKS。
# ============================================================================
REALM_TYPE_STAGED=$(echo "$STAGED_FILES" | grep -E "^packages/(renderer|ui)/src/" || true)
if [ -n "$REALM_TYPE_STAGED" ]; then
    echo -e "${BLUE}[INFO] 运行跨 realm 敏感判型检查...${NC}"
    if [ ! -f ".githooks/check-realm-type-checks.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到检查脚本 .githooks/check-realm-type-checks.mjs${NC}"
        exit 1
    fi
    # shellcheck disable=SC2086 —— 仓内路径无空格，词切分即文件列表
    if ! node .githooks/check-realm-type-checks.mjs $REALM_TYPE_STAGED; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# ui-slim shim 符号对账（renderer 测试侧裸 '@taiji/ui' 瘦入口的缺口拦截）
#   vite ssr 转译下「import 了 shim 未导出的符号」是静默 undefined（非 import 期报错），
#   缺口只能靠本检查拦。触发面 = renderer/ui 的 src（消费方可能新增裸入口 import）、
#   shim 本体、renderer vitest.config.ts（alias 接线）。按 R1 惯例不设独立 SKIP 开关。
# ============================================================================
UI_SLIM_STAGED=$(echo "$STAGED_FILES" | grep -E "^packages/renderer/src/|^packages/ui/src/|^packages/renderer/vitest\.config\.ts$|^scripts/check-ui-slim-symbols\.mjs$" || true)
if [ -n "$UI_SLIM_STAGED" ]; then
    echo -e "${BLUE}[INFO] 运行 ui-slim shim 符号对账检查...${NC}"
    if ! node scripts/check-ui-slim-symbols.mjs; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 1. 前端 ESLint 检查
# ============================================================================

if [ -n "$FRONTEND_FILES" ]; then
    print_section "[前端 ESLint 检查]"

    if [ "$SKIP_FRONTEND_LINT" != "1" ]; then
        echo -e "${BLUE}[INFO] 运行 ESLint 检查...${NC}"

        # 后缀含 .tsx（tsconfig.typecheck-test.json 纳入的 *.test.tsx）；纯 .ts 测试与 __tests__/**
        # 下的 .ts 已被 taste-lint/base.mjs 的全局 ignores 排除（**/*.test.ts / **/*.spec.ts /
        # **/__tests__/**/*.ts，均 .ts 形态）——ESLint 对它们是空跑（每个文件仍付解析成本），这里
        # 直接剔除；.tsx 测试与 .vue 测试壳组件不在 ignores 内，保留检查
        CHANGED_VUE_TS=$(echo "$FRONTEND_FILES" | grep -E "\.(vue|tsx?)$" | grep -vE '(/__tests__/.*\.ts$|\.(test|spec)\.[jt]s$)' || true)

        if [ -n "$CHANGED_VUE_TS" ]; then
            ESLINT_FILES=$(echo "$CHANGED_VUE_TS" | tr '\n' ' ')

            # 自动修复
            npx eslint --fix $ESLINT_FILES 2>/dev/null || true

            # 重新检查。if ! 形态：set -e 下 `VAR=$(cmd)` 非零退出会先于 EXIT=$? 捕获
            # 终止脚本（诊断输出随变量一起丢失，实测 eslint 失败 exit 2 零输出）；
            # if ! 把非零退出限制在条件表达式内，输出可见、失败分支可达。
            if ! ESLINT_OUTPUT=$(npx eslint --max-warnings=0 --no-warn-ignored $ESLINT_FILES 2>&1); then
                echo -e "${RED}[ERROR] ESLint 检查失败:${NC}"
                echo "$ESLINT_OUTPUT"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi

            # 自动添加修复后的文件（与 FRONTEND_FILES 同域：core 文件同样会被 --fix 改写，
            # 漏登记会令提交内容停留在修复前版本而检查按修复后版本通过；extension-protocol
            # 同域同理）
            FIXED_FILES=$(git diff --cached --name-only --diff-filter=M | grep -E "^packages/(renderer|ui|mobile-renderer|core|extension-protocol)/src/" || true)
            if [ -n "$FIXED_FILES" ]; then
                echo -e "${BLUE}[INFO] ESLint 自动修复了以下文件:${NC}"
                echo "$FIXED_FILES" | sed 's/^/  - /'
                git add $FIXED_FILES
            fi

            echo -e "${GREEN}[OK] ESLint 检查通过${NC}"
        else
            echo -e "${GREEN}[OK] 无 .vue/.ts 文件变更${NC}"
        fi
    else
        echo -e "${YELLOW}[SKIP] ESLint 检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2. 前端类型检查（按包路由，与 CI 等价）
#    曾是：5 包任一 .vue/.ts 变动 → 跑 renderer 全量 + renderer 测试 tsconfig + ui + mobile 四处
#    全量 vue-tsc（core / extension-protocol 反而不跑）。实测改单个 renderer 单测要付 4 处
#    全量类型检查（25–45s），其中 3 处与改动包无关。现按 staged 路径所属包路由，且生产码与
#    测试码分流（与 tsconfig.exclude / typecheck-test.json 的 include 口径同源）：
#      renderer 生产码 → vue-tsc 全量；renderer 测试码 → tsconfig.typecheck-test.json
#      ui 叶子测试 → ui vue-tsc（include "src" 含测试）；ui 非叶子 __tests__/ helper → 连带
#        renderer 测试 tsconfig（renderer 测试跨包导入 ui 的 __tests__/helpers）
#      mobile-renderer / core / extension-protocol → 各自 typecheck 脚本
#      生产码→跨包消费方方向同样不连带（dmg-r2-2 取舍登记）：core/ui 等包生产码改 API
#        破坏 renderer/mobile-renderer 的类型错误不进 pre-commit，由 pre-merge
#        quality-gates typecheck 门（dev-merge 四处 + extensions）与 PR CI 兜底；ui 非叶子
#        __tests__/ helper 连带 renderer 测试 tsconfig 是唯一登记的测试侧特例（上方既有条目）。
#    测试文件判定用单源 TEST_FILE_RE（test-file-patterns.mjs）的 shell 等价形态；4 处手抄
#      镜像（本段两处 + RUNTIME_SRC_TEST_RE + i18n 触发段）由
#      scripts/__tests__/test-file-patterns.test.mjs 机器对账，演进劈叉即红。
# ============================================================================

if [ -n "$FRONTEND_FILES" ] && [ "$SKIP_TYPE_CHECK" != "1" ]; then
    FRONTEND_CODE_FILES=$(echo "$FRONTEND_FILES" | grep -vE '(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$)' || true)
    FRONTEND_TEST_FILES=$(echo "$FRONTEND_FILES" | grep -E '(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$)' || true)
    NEED_TYPECHECK_RENDERER=0
    NEED_TYPECHECK_RENDERER_TEST=0
    NEED_TYPECHECK_UI=0
    NEED_TYPECHECK_MOBILE=0
    NEED_TYPECHECK_CORE=0
    NEED_TYPECHECK_EXT_PROTO=0
    if echo "$FRONTEND_CODE_FILES" | grep -q "^packages/renderer/src/"; then NEED_TYPECHECK_RENDERER=1; fi
    if echo "$FRONTEND_TEST_FILES" | grep -q "^packages/renderer/src/"; then NEED_TYPECHECK_RENDERER_TEST=1; fi
    if echo "$FRONTEND_CODE_FILES" | grep -q "^packages/ui/src/"; then NEED_TYPECHECK_UI=1; fi
    if echo "$FRONTEND_TEST_FILES" | grep -q "^packages/ui/src/"; then
        NEED_TYPECHECK_UI=1
        # ui 的共享 __tests__/ helper 被 renderer 测试跨包导入（chat-stream-mount.ts 等）：改它连带核 renderer 测试类型
        if echo "$FRONTEND_TEST_FILES" | grep -q "^packages/ui/src/.*/__tests__/"; then NEED_TYPECHECK_RENDERER_TEST=1; fi
    fi
    if echo "$FRONTEND_FILES" | grep -q "^packages/mobile-renderer/src/"; then NEED_TYPECHECK_MOBILE=1; fi
    if echo "$FRONTEND_FILES" | grep -q "^packages/core/src/"; then NEED_TYPECHECK_CORE=1; fi
    if echo "$FRONTEND_FILES" | grep -q "^packages/extension-protocol/src/"; then NEED_TYPECHECK_EXT_PROTO=1; fi

    if [ $NEED_TYPECHECK_RENDERER -eq 1 ] || [ $NEED_TYPECHECK_RENDERER_TEST -eq 1 ] || [ $NEED_TYPECHECK_UI -eq 1 ] || [ $NEED_TYPECHECK_MOBILE -eq 1 ] || [ $NEED_TYPECHECK_CORE -eq 1 ] || [ $NEED_TYPECHECK_EXT_PROTO -eq 1 ]; then
        print_section "[前端类型检查（按包路由）]"
    fi
    if [ $NEED_TYPECHECK_RENDERER -eq 1 ]; then
        echo -e "${BLUE}[INFO] renderer 生产码变更 → vue-tsc 全量...${NC}"
        if ! (cd packages/renderer && npx vue-tsc --noEmit 2>&1); then
            echo -e "${RED}[ERROR] renderer vue-tsc 类型检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] renderer 类型检查通过${NC}"
    fi
    if [ $NEED_TYPECHECK_RENDERER_TEST -eq 1 ]; then
        # 测试 tsconfig（tsconfig.typecheck-test.json）：vitest 测试文件被默认 tsconfig 的 exclude
        # 挡在门外，只有此处纳入 include——测试桩与生产契约漂移的唯一编译期拦截点
        echo -e "${BLUE}[INFO] renderer 测试码变更 → tsconfig.typecheck-test.json...${NC}"
        if ! (cd packages/renderer && npx vue-tsc --noEmit -p tsconfig.typecheck-test.json 2>&1); then
            echo -e "${RED}[ERROR] renderer 测试类型检查失败（测试桩与生产契约漂移）${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] renderer 测试类型检查通过${NC}"
    fi
    if [ $NEED_TYPECHECK_UI -eq 1 ]; then
        # ui 默认 tsconfig include "src"（测试天然含内，无需 renderer 式 typecheck-test 变体）；实测 ~5s（warm）
        echo -e "${BLUE}[INFO] ui 变更 → vue-tsc...${NC}"
        if ! (cd packages/ui && npx vue-tsc --noEmit 2>&1); then
            echo -e "${RED}[ERROR] packages/ui vue-tsc 类型检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] packages/ui 类型检查通过${NC}"
    fi
    if [ $NEED_TYPECHECK_MOBILE -eq 1 ]; then
        echo -e "${BLUE}[INFO] mobile-renderer 变更 → vue-tsc...${NC}"
        if ! (cd packages/mobile-renderer && npx vue-tsc --noEmit 2>&1); then
            echo -e "${RED}[ERROR] packages/mobile-renderer vue-tsc 类型检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] packages/mobile-renderer 类型检查通过${NC}"
    fi
    if [ $NEED_TYPECHECK_CORE -eq 1 ]; then
        echo -e "${BLUE}[INFO] core 变更 → tsc --noEmit（tsconfig include src）...${NC}"
        if ! pnpm --filter @taiji/core run typecheck 2>&1; then
            echo -e "${RED}[ERROR] packages/core 类型检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] packages/core 类型检查通过${NC}"
    fi
    if [ $NEED_TYPECHECK_EXT_PROTO -eq 1 ]; then
        echo -e "${BLUE}[INFO] extension-protocol 变更 → tsc --noEmit（tsconfig include src）...${NC}"
        if ! pnpm --filter @zhushanwen/extension-protocol run typecheck 2>&1; then
            echo -e "${RED}[ERROR] packages/extension-protocol 类型检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] packages/extension-protocol 类型检查通过${NC}"
    fi
fi

# ============================================================================
# 2b. pi extensions ESLint + tsc 类型检查
#    extensions 是无构建的 TS 源码（pi 运行时加载），用 extensions/tsconfig.json
#    + eslint.config.mjs 的 extensions/ override 块检查。
#    ESLint 只拦 error（--quiet），warning 是迁入时已有的技术债标记（no-magic-numbers
#    等，源项目基线即 warn），不阻断提交。
# ============================================================================

if [ -n "$EXTENSION_FILES" ]; then
    print_section "[pi extensions ESLint + 类型检查]"

    if [ "$SKIP_EXTENSION_LINT" != "1" ]; then
        ESLINT_EXT_FILES=$(echo "$EXTENSION_FILES" | tr '\n' ' ')
        echo -e "${BLUE}[INFO] 运行 ESLint 检查（仅拦 error）...${NC}"
        # if ! 形态：同前端 ESLint 段——set -e 下 `VAR=$(cmd)` 失败即退出吞诊断输出
        if ! ESLINT_EXT_OUTPUT=$(npx eslint --quiet --no-warn-ignored $ESLINT_EXT_FILES 2>&1); then
            echo -e "${RED}[ERROR] extensions ESLint 检查失败:${NC}"
            echo "$ESLINT_EXT_OUTPUT"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] extensions ESLint 检查通过（warning 为技术债标记，不阻断）${NC}"

        echo -e "${BLUE}[INFO] 运行 tsc 类型检查（extensions 全量）...${NC}"
        if ! (cd extensions && npx tsc --noEmit 2>&1); then
            echo ""
            echo -e "${RED}[ERROR] extensions tsc 类型检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] extensions tsc 类型检查通过${NC}"
    else
        echo -e "${YELLOW}[SKIP] extensions 检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2c. pi extensions manifest & convention 检查
#    迁自旧 pi 扩展仓（已废弃，见 git 历史与 AGENTS.md）的 pre-commit，针对已迁移的 extensions/ 包：
#      (1) 禁止废弃 namespace @mariozechner/pi-*（Pi SDK 已重命名为 @earendil-works/pi-*）
#      (2) 禁止 extensions 代码用 console.log/info（会泄漏到 TUI，见 STANDARDS.md §10）
#      (3) pi manifest + package.json 深度检查（保 pi.extensions/type/keyword/
#          peerDependencies/包名/files 字段完整）
#    仅在 staged extensions/ 文件变更时触发，与 2b 共用 SKIP_EXTENSION_LINT 跳过开关。
# ============================================================================

# [HISTORICAL] 原一层模式 ^extensions/[^/]+/package\.json$ 在 2026-08-22 目录分组
# （taiji/universal）后恒空匹配——纯 package.json 变更（版本 bump / pi manifest / role
# 字段）静默跳过本段检查。改为结构无关的两段式：任意分组两段深 + 排除 shared/
# （共享库无 pi manifest，通配两层会误报）——新增分组时本模式零维护，不再依赖
# 与目录结构同步的组名清单（清单式写法正是当年恒空匹配 bug 的形态）。
EXTENSION_PKG_FILES=$(echo "$STAGED_FILES" | grep -E "^extensions/[^/]+/[^/]+/package\.json$" | grep -v "^extensions/shared/" || true)

if [ -n "$EXTENSION_FILES" ] || [ -n "$EXTENSION_PKG_FILES" ]; then
    print_section "[pi extensions manifest & convention 检查]"

    if [ "$SKIP_EXTENSION_LINT" != "1" ]; then

        # ── (1) 废弃 namespace 检查：staged extensions .ts + package.json ──
        echo -e "${BLUE}[INFO] 检查废弃 namespace @mariozechner/pi-*...${NC}"
        NS_SCAN_TARGETS=""
        for f in $EXTENSION_FILES $EXTENSION_PKG_FILES; do
            NS_SCAN_TARGETS="$NS_SCAN_TARGETS $f"
        done
        NS_HITS=""
        for f in $NS_SCAN_TARGETS; do
            [ -z "$f" ] && continue
            [ -f "$f" ] || continue
            hit=$(grep -nE '@mariozechner/pi-' "$f" 2>/dev/null || true)
            if [ -n "$hit" ]; then
                while IFS= read -r line; do
                    NS_HITS="${NS_HITS}  ${f}:${line}\n"
                done <<< "$hit"
            fi
        done
        if [ -n "$NS_HITS" ]; then
            echo -e "${RED}[ERROR] 发现废弃 namespace @mariozechner/pi-*（应改用 @earendil-works/pi-*）:${NC}"
            echo -e "$NS_HITS"
            echo -e "${YELLOW}[FIX] find extensions -type f \\( -name '*.ts' -o -name '*.json' \\) -exec sed -i '' 's|@mariozechner/pi-|@earendil-works/pi-|g' {} +${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] namespace 检查通过（无 @mariozechner/pi-* 引用）${NC}"

        # ── (2) console.log/info 禁止检查（extensions/**/*.ts，排除 .d.ts/test）──
        echo -e "${BLUE}[INFO] 检查 extensions 代码 console.log/info...${NC}"
        CONSOLE_VIOLATIONS=""
        for f in $EXTENSION_FILES; do
            [ -z "$f" ] && continue
            [ -f "$f" ] || continue
            hits=$(grep -nE 'console\.(log|info)\(' "$f" 2>/dev/null || true)
            if [ -n "$hits" ]; then
                while IFS= read -r line; do
                    CONSOLE_VIOLATIONS="${CONSOLE_VIOLATIONS}  ${f}:${line}\n"
                done <<< "$hits"
            fi
        done
        if [ -n "$CONSOLE_VIOLATIONS" ]; then
            echo -e "${RED}[ERROR] extensions 中禁止使用 console.log/info（会泄漏到 TUI）:${NC}"
            echo -e "$CONSOLE_VIOLATIONS"
            echo -e "${YELLOW}[FIX] 用户可见消息 → ctx.ui.notify；内部诊断 → console.warn/error('[ext] ...')；不可恢复错误 → throw${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] console.log/info 检查通过${NC}"

        # ── (3) pi manifest + package.json 深度检查（仅 staged extensions/*/package.json）──
        if [ -n "$EXTENSION_PKG_FILES" ]; then
            echo -e "${BLUE}[INFO] 检查 pi manifest + package.json 字段完整性...${NC}"
            MANIFEST_FAIL=0
            while IFS= read -r pkg_json; do
                [ -z "$pkg_json" ] && continue
                [ -f "$pkg_json" ] || continue
                pkg_dir=$(dirname "$pkg_json")
                pkg_name_short=$(basename "$pkg_dir")

                # 跳过 private 包
                is_private=$(python3 -c "import json; print(json.load(open('$pkg_json')).get('private', False))" 2>/dev/null || echo "False")
                [ "$is_private" = "True" ] && continue

                # 检查 pi.extensions 字段（值须为 ["./index.ts"]，入口文件须存在）
                pi_result=$(python3 -c "
import json, os
d=json.load(open('$pkg_json'))
exts=d.get('pi',{}).get('extensions',[])
if exts != ['./index.ts']:
    print('BAD_VALUE:' + repr(exts)); exit(0)
entry=os.path.join('$pkg_dir', 'index.ts')
if not os.path.isfile(entry):
    print('MISSING_ENTRY:./index.ts'); exit(0)
print('OK')
" 2>/dev/null || echo "PARSE_ERROR")
                case "$pi_result" in
                    OK) ;;
                    BAD_VALUE:*)
                        echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: pi.extensions 值非 [\"./index.ts\"]（${pi_result#BAD_VALUE:}）"
                        MANIFEST_FAIL=1 ;;
                    MISSING_ENTRY:*)
                        echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: pi.extensions 入口 ./index.ts 不存在"
                        MANIFEST_FAIL=1 ;;
                    *)
                        echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: package.json 解析失败或缺少 pi.extensions"
                        echo -e "         ${YELLOW}修复：添加 \"pi\": { \"extensions\": [\"./index.ts\"] }${NC}"
                        MANIFEST_FAIL=1 ;;
                esac

                # 检查 type: module
                has_type_module=$(python3 -c "import json; print(json.load(open('$pkg_json')).get('type') == 'module')" 2>/dev/null || echo "False")
                [ "$has_type_module" != "True" ] && {
                    echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: 缺少 \"type\": \"module\""
                    MANIFEST_FAIL=1
                }

                # 检查 pi-package keyword
                has_kw=$(python3 -c "import json; print('pi-package' in json.load(open('$pkg_json')).get('keywords',[]))" 2>/dev/null || echo "False")
                [ "$has_kw" != "True" ] && {
                    echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: keywords 缺少 \"pi-package\""
                    MANIFEST_FAIL=1
                }

                # 检查包名格式 @zhushanwen/pi-*
                pkg_name=$(python3 -c "import json; print(json.load(open('$pkg_json')).get('name',''))" 2>/dev/null || echo "")
                case "$pkg_name" in
                    @zhushanwen/pi-*) ;;
                    *)
                        echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: 包名 '$pkg_name' 不符合 @zhushanwen/pi-* 格式"
                        MANIFEST_FAIL=1 ;;
                esac

                # 检查 peerDependencies 含 @earendil-works/pi-coding-agent（且不含旧 namespace）
                peer_result=$(python3 -c "
import json
d=json.load(open('$pkg_json'))
peers=d.get('peerDependencies',{})
if '@mariozechner/pi-coding-agent' in peers:
    print('LEGACY')
elif '@earendil-works/pi-coding-agent' not in peers:
    print('MISSING')
else:
    print('OK')
" 2>/dev/null || echo "MISSING")
                case "$peer_result" in
                    OK) ;;
                    LEGACY)
                        echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: peerDependencies 用旧 namespace @mariozechner/pi-coding-agent"
                        MANIFEST_FAIL=1 ;;
                    *)
                        echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: peerDependencies 缺少 @earendil-works/pi-coding-agent"
                        MANIFEST_FAIL=1 ;;
                esac

                # 检查 files 字段包含入口 ./index.ts
                files_result=$(python3 -c "
import json
d=json.load(open('$pkg_json'))
files=d.get('files',[])
matched=any('index.ts'==f or 'index.ts'.startswith(f.rstrip('/')) for f in files) if files else False
print('OK' if matched else 'MISSING')
" 2>/dev/null || echo "MISSING")
                [ "$files_result" != "OK" ] && {
                    echo -e "  ${RED}[ERROR]${NC} $pkg_name_short: files 未包含入口 index.ts（npm publish 后会丢失）"
                    MANIFEST_FAIL=1
                }
            done <<< "$EXTENSION_PKG_FILES"

            if [ $MANIFEST_FAIL -ne 0 ]; then
                echo ""
                echo -e "${RED}[ERROR] pi manifest + package.json 检查失败${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
            echo -e "${GREEN}[OK] pi manifest + package.json 检查通过${NC}"
        fi
    else
        echo -e "${YELLOW}[SKIP] extensions manifest & convention 检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2d. extension 结构一致性检查（分组目录 / role 字段 / 依赖清单 / 一层路径残留）
#     scripts/check-extension-dependencies.mjs：①目录 ↔ taiji.role 一致
#     ②taiji/ ⊆ mandatory 清单 ③extensions/ 一层禁放包 ④extension-dependencies.json
#     双向一致 ⑤活文件一层路径残留。零第三方依赖，实测 ~0.3s（~2500 文件全仓扫描，
#     随仓库线性增长）。CI 侧同一脚本由 preflight-check.sh 调用，此处提前到提交时
#     拦截。复用 SKIP_EXTENSION_LINT 开关（不新增逃生口）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^extensions/|^extension-dependencies\.json$|^packages/shared/src/mandatory-extensions\.json$"; then
    print_section "[extension 结构一致性检查]"

    if [ "$SKIP_EXTENSION_LINT" != "1" ]; then
        if ! node scripts/check-extension-dependencies.mjs; then
            echo -e "${RED}[ERROR] extension 结构一致性检查失败，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] extension 结构检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2e. extension npm 发布 files 白名单检查（import 闭包 ⊆ files）
#     scripts/check-extension-files.mjs：从发布入口解析静态 import 闭包 +
#     pi.skills/agents/workflows 资源路径，逐一对照 package.json 的 files 白名单
#     （npm 只打包白名单命中文件）。起因 pi-subagent-workflow@8.8.1：逐文件枚举
#     白名单漏同步新文件 src/session-lifecycle.ts，tarball 缺文件、用户端加载即崩。
#     零第三方依赖，实测 <1s。复用 SKIP_EXTENSION_LINT 开关（不新增逃生口）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^extensions/.*/(package\.json|[^/]+\.ts)$|^extensions/.*/src/.*\.ts$|^scripts/check-extension-files\.mjs$"; then
    print_section "[extension files 白名单检查]"

    if [ "$SKIP_EXTENSION_LINT" != "1" ]; then
        if ! node scripts/check-extension-files.mjs; then
            echo -e "${RED}[ERROR] extension files 白名单检查未通过——白名单外的文件不会进 npm tarball，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] extension files 白名单检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2f. vitest 防线挂载检查（taijiTestConfig 工厂全覆盖）
#     scripts/check-vitest-guard.mjs：所有含 vitest 测试的包根，其 vitest.config.ts
#     必须经仓库根 test-guard/factory 的 taijiTestConfig 包装（globalSetup 固定
#     TAIJI_AGENT_DATA_DIR + fs-guard 破坏性 fs 白名单切面）。起因 2026-09-16：
#     从非包 cwd 误跑 workspace 全仓 vitest，包级防线未加载，测试删光用户真实
#     ~/.taiji 数据目录——防线已仓库级化 + 根级兜底 config，本检查拦「新包/新
#     config 漏挂防线」回归。复用 SKIP_CODE_RULES_CHECK 开关（不新增逃生口）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^(packages|extensions|apps)/.*(\.test\.(ts|mjs)|vitest\.config\.ts)$|^test-guard/|^vitest\.config\.ts$|^scripts/check-vitest-guard\.mjs$"; then
    print_section "[vitest 防线挂载检查]"

    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if ! node scripts/check-vitest-guard.mjs; then
            echo -e "${RED}[ERROR] vitest 防线挂载检查未通过——漏挂防线的 config 会让测试直连真实数据目录，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] vitest 防线挂载检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2f+. 前端退役/动画/z 基线机器守卫（原 renderer 测试用例转 check 脚本）
#     wool 残留防复活、动画源码 12 条判据、z 基线全仓对拍。2026-10-27 从
#     renderer 测试转出（wave1 前端片）——转出不挂接 = 零覆盖，故挂 pre-commit。
#     复用 SKIP_CODE_RULES_CHECK 开关（不新增逃生口）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^packages/renderer/src/components/settings/provider/|^packages/shared/src/.*wool|^scripts/check-wool-retirement\.mjs$"; then
    print_section "[wool 退役防复活检查]"
    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if ! node scripts/check-wool-retirement.mjs; then
            echo -e "${RED}[ERROR] wool 退役检查未通过——已退役载体不得复活，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] wool 退役防复活检查已跳过${NC}"
    fi
fi

if echo "$STAGED_FILES" | grep -qE "^packages/renderer/src/(components|composables)/|^packages/renderer/src/style\.css$|^packages/renderer/tailwind\.config\.ts$|^scripts/check-animation-source-guards\.mjs$"; then
    print_section "[动画源码守卫检查]"
    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if ! node scripts/check-animation-source-guards.mjs; then
            echo -e "${RED}[ERROR] 动画源码守卫未通过——动画类名/时长/keyframes 有越权改动，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] 动画源码守卫检查已跳过${NC}"
    fi
fi

if echo "$STAGED_FILES" | grep -qE "^packages/renderer/src/|^packages/ui/src/|^apps/|^extensions/|^scripts/check-z-surface-baseline\.mjs$"; then
    print_section "[z 基线对账检查]"
    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if ! node scripts/check-z-surface-baseline.mjs; then
            echo -e "${RED}[ERROR] z 基线对账未通过——新增 z 层未登记或登记表与扫描不一致，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] z 基线对账检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2f-2. 集成门控组载体登记漂移检查（round6 wave2）
#     scripts/check-integration-carriers.mjs：INTEGRATION_TESTS 成员文件内存在未被
#     describe.skipIf(!INTEGRATION_TESTS_ENABLED) 包裹的用例、却未登记
#     INTEGRATION_UNGATED_CARRIERS → 门控关闭时 integration project 的 include 条件化
#     只收集载体表，该文件不被收集，非门控用例静默消失（无报错、无 skip 记录）。
#     触发条件 = runtime vitest.config.ts / test-guard/ / runtime 测试文件任一 staged
#     （成员路径全集只存在于 config 两表，bash 侧以「runtime 域全部测试文件」宽匹配
#     覆盖，成员表扩容后钩子零维护）。解析能力不足时脚本输出 WARNING 放行
#     （误报趋零原则，只拦确定可证明的漂移）。复用 SKIP_CODE_RULES_CHECK 开关。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^packages/runtime/vitest\.config\.ts$|^test-guard/|^packages/runtime/(src|test|scripts)/.*\.test\.ts$|^scripts/check-integration-carriers\.mjs$"; then
    print_section "[集成门控组载体登记检查]"
    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if ! node scripts/check-integration-carriers.mjs; then
            echo -e "${RED}[ERROR] 集成门控载体登记检查未通过——门控关闭时未包裹用例将静默消失，按上方 [FIX] 修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] 集成门控组载体登记检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2f-3. 挂载渲染域映射健康度检查（round6 wave2 域触发档）
#     scripts/check-domain-map.mjs：docs/testing/domain-map.json 是「挂载渲染重型
#     测试按域触发」的单一权威源——renderer/ui 的 vitest.config.ts（默认档排除）
#     与 scripts/run-domain-tests.mjs（域触发选中）共同消费它，任何一侧漂移
#     （文件改名/删除未同步登记、双收录、逻辑文件误登记、config 绕开权威源
#     手抄清单）→ 默认档排除与域触发选中失配，本检查拦成红灯。触发条件 =
#     权威源 / 消费方 / 检查脚本自身 / renderer·ui 测试文件任一 staged
#     （test-guard/ 并入触发：排除清单派生器 domain-exclusions 载体所在域；
#     测试文件并入触发：新增挂载特征文件未登记域表时提示自查——重型实测
#     阈值以 domain-map meta.criterion 为准，>2s 慢用例红灯是最终兜底；
#     静态特征区分不了轻重故只提示不拦）。复用 SKIP_CODE_RULES_CHECK 开关。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^docs/testing/domain-map\.json$|^packages/(renderer|ui)/vitest\.config\.ts$|^scripts/(check-domain-map|run-domain-tests)\.mjs$|^test-guard/|^packages/(renderer|ui)/.+\.test\.tsx?$"; then
    print_section "[挂载渲染域映射健康度检查]"
    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if ! node scripts/check-domain-map.mjs; then
            echo -e "${RED}[ERROR] 域映射健康度检查未通过——默认档排除与域触发选中将失配，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] 挂载渲染域映射健康度检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2f-4. 功能域切片注册表健康度 + 新增文件归域门禁（round6 wave4 域垂直切分）
#     scripts/check-domain-slices.mjs：docs/testing/domain-slices/ 是全域切片
#     SSOT（登记即归属；38 域 = 35 功能域 + foundation/host/uncategorized 三池），
#     消费方 = select-affected-domain.mjs（改动→受影响域）与 run-domain-tests.mjs
#     （域触发执行）。本块两道检查：
#     ① 注册表健康度（死 glob / 双归属 / W2-B 交叉核对 / uncategorized 棘轮 /
#        sharedBy 与 contracts 一致性）——staged 命中注册表、三脚本或任一测试文件时触发
#        （测试文件改名/删除会让注册表条目悬空）；
#     ② 新增文件归域门禁 select-affected-domain --staged——无条件运行（e2e 防漏
#        门禁同款：staged 新增测试文件但漏改注册表的形态，靠「注册表被 staged」
#        条件拦不住；watched roots 全集只存在于脚本内推导，bash 侧复刻目录判断
#        必然漂移成第二份事实源；非看护文件提交脚本零命中静默通过）。
#     复用 SKIP_CODE_RULES_CHECK 开关（wave4 接线裁决，与 2f/2f-2/2f-3 一致）。
# ============================================================================

if echo "$STAGED_FILES" | grep -E "^docs/testing/domain-slices/|^scripts/(select-affected-domain|check-domain-slices|run-domain-tests)\.mjs$|(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$)" > /dev/null; then
    print_section "[功能域切片注册表健康度检查]"
    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if [ ! -f "scripts/check-domain-slices.mjs" ]; then
            echo -e "${RED}[ERROR] 找不到 scripts/check-domain-slices.mjs（检查脚本被删除）${NC}"
            exit 1
        fi
        if ! node scripts/check-domain-slices.mjs; then
            echo -e "${RED}[ERROR] 域切片注册表检查未通过——域触发清单已漂移，按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] 功能域切片注册表健康度检查已跳过${NC}"
    fi
fi

if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
    if [ ! -f "scripts/select-affected-domain.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/select-affected-domain.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/select-affected-domain.mjs --staged; then
        echo -e "${RED}[ERROR] 域切片防漏登记未通过——按上方明细将新增/改名文件归入所属域 tests（docs/testing/domain-slices/<域>.json）或登记 uncategorized 后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 2f-5. 零特征共享池健康度检查（round6 Wave5 零特征 isolate:false 双池）
#     scripts/check-zero-mock-pool.mjs：docs/testing/zero-mock-pool.json 是七包
#     零特征登记表的单一权威源；subagent-core / core / zcode-subagent-cli / shared /
#     subagent-engine-sdk 五包已接线共享池，runtime / renderer 两包只维护候选清单。已接线包的
#     消费方 = test-guard/zero-mock-pool.ts（五包 vitest.config.ts 的 shared
#     project include）。检查 G1-G7：结构 / 存在性 / 池内文件特征复扫（G3：给
#     池内文件新增 vi.mock 等特征 = 共享 worker 污染源，红）/ 门控复扫（G4）/
#     动态出场表 / 消费方接线 / 未登记漂移（已接线红 / 未接线警告）。触发条件 = 权威源 /
#     检查脚本 / 加载器 / 七包 config / 七包测试文件任一 staged（测试文件并入触发：池内
#     文件被改出特征必须当场拦下；已接线包新增零特征文件漏登记也会在此红）。
#     复用 SKIP_CODE_RULES_CHECK 开关（与 2f 族一致）。
# ============================================================================

if echo "$STAGED_FILES" | grep -E "^docs/testing/zero-mock-pool\.json$|^scripts/check-zero-mock-pool\.mjs$|^test-guard/zero-mock-pool\.ts$|^packages/(subagent-core|core|zcode-subagent-cli|shared|subagent-engine-sdk|runtime|renderer)/vitest\.config\.ts$" > /dev/null \
    || echo "$STAGED_FILES" | grep -E "^packages/(subagent-core|core|zcode-subagent-cli|shared|subagent-engine-sdk|runtime|renderer)/.*(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$)" > /dev/null; then
    print_section "[零特征共享池健康度检查]"
    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if [ ! -f "scripts/check-zero-mock-pool.mjs" ]; then
            echo -e "${RED}[ERROR] 找不到 scripts/check-zero-mock-pool.mjs（检查脚本被删除）${NC}"
            exit 1
        fi
        if ! node scripts/check-zero-mock-pool.mjs; then
            echo -e "${RED}[ERROR] 零特征共享池检查未通过——按上方 ✗ 明细修复后重试（池内文件引入 mock/门控特征会污染共享 worker）${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] 零特征共享池健康度检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2f-6. 慢用例本地门禁（--if-fresh：CI check-slow-tests 的提交前前置）
#     scripts/check-slow-tests.mjs --if-fresh：把「默认组用例 >2s 红灯」从 CI
#     提前到提交时——只查本次 staged 测试文件所属包、且 junit 新鲜（mtime ≥
#     staged 文件，即改完真跑过）的包；junit 缺失或陈旧的包黄字跳过不拦
#     （防陈旧数据误拦与「未跑测试不许提交」的过度强制）；无测试文件 staged
#     静默通过。判据权威 = docs/TEST-STRATEGY.md「新写测试判据」节。
#     无条件运行（脚本内自筛，与 2f-4 第二道同款设计）。复用 SKIP_CODE_RULES_CHECK。
# ============================================================================

if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
    if [ ! -f "scripts/check-slow-tests.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-slow-tests.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-slow-tests.mjs --if-fresh; then
        echo -e "${RED}[ERROR] 慢用例本地门禁未通过——按上方明细处置（确定性同步化 / 缩数据量 / 挂 TAIJI_TEST_INTEGRATION 门控并在 e2e-map 登记）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 2g. review-fix-loop 双实现锁步检查
#     scripts/check-rfl-parity.mjs：review+fix 循环有两份实现（pi 内置
#     packages/subagent-core/workflows/review-fix-loop-utils.cjs / zcode 原生
#     ~/.zcode/workflows/review-fix-loop.dwf.ts），共享语义靠注释文字约定维系同步。
#     2026-09-20 比对证实该约定不可靠（调度去重修复只在 pi 侧、早退点清单守门
#     只在 pi 侧），本检查用同一语料跑两侧 planReviewerOrder 对账调度结果 + 池/
#     阈值常量，并把「order 恒为输入排列」去重不变量双侧断言。zcode 文件不存在
#     时跳过双实现对账，但 pi 侧去重不变量仍照跑（该失败不被 SKIP 吞掉）。
#     复用 SKIP_CODE_RULES_CHECK 开关。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^packages/subagent-core/workflows/review-fix-loop|^scripts/check-rfl-parity\.mjs$"; then
    print_section "[review-fix-loop 双实现锁步检查]"

    if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
        if ! node scripts/check-rfl-parity.mjs; then
            echo -e "${RED}[ERROR] 双实现已漂移——改一侧必须同步另一侧（pi: review-fix-loop-utils.cjs / zcode: ~/.zcode/workflows/review-fix-loop.dwf.ts）${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] review-fix-loop 双实现锁步检查已跳过${NC}"
    fi
fi

# ============================================================================
# 2g+. workflow 脚本静态契约门禁（workflow-dag-packages-re §2.6 gate D-L）
#     .githooks/check-workflow-scripts.mjs：仓内受管 workflow 产物
#     （packages/subagent-core/workflows/*.js + scripts/workflows/*.js）跑
#     parseResourceMeta + checkScriptStatic + AsyncFunction 形参构造检查。
#     规则本体是 subagent-core TS 源（脚本内经 tsx/esm api 加载）。触发范围 =
#     上述两个受管目录产物 / script-lint 源 / 检查脚本自身（触发后全量扫描覆盖）。
#     注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兑底）。
# ============================================================================

# [E28 收口] script-analysis / workflow-dag-parser 方言文件族已拆除——workflow 门禁
# 触发面只剩 script-lint.ts（lintAgentMeta）与两个受管 workflows 目录资产。
WF_SCRIPTS_STAGED=$(git diff --cached --name-only -- packages/subagent-core/workflows/ scripts/workflows/ packages/subagent-core/src/shared/script-lint.ts .githooks/check-workflow-scripts.mjs)
if echo "$WF_SCRIPTS_STAGED" | grep -qE "^packages/subagent-core/workflows/|^scripts/workflows/|^packages/subagent-core/src/shared/script-lint\.ts$|^\.githooks/check-workflow-scripts\.mjs$"; then
    print_section "[workflow 脚本方言 lint 门禁]"
    if [ ! -f ".githooks/check-workflow-scripts.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 .githooks/check-workflow-scripts.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node .githooks/check-workflow-scripts.mjs --root .; then
        echo -e "${RED}[ERROR] workflow 脚本方言 lint 未通过——按上方 ruleId + 行号修复后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] workflow 脚本方言 lint 通过${NC}"
else
    echo -e "${GREEN}[OK] 无 workflow 产物/lint 本体变更，跳过方言 lint 门禁${NC}"
fi

# ============================================================================
# 2h. zcode-session-source bun 驱动双跑（D3 源级双跑，session-reader-shared-core U5）
#     scripts/check-bun-driver.mjs：pi 扩展宿主是编译版 bun 二进制，bun:sqlite 是
#     生产宿主唯一可用 sqlite 驱动（bun 下 import('node:sqlite') 失败，P-bun-host
#     实测）。ext 常规 vitest 跑 node 只覆盖 node:sqlite 路径——bun 驱动路径是
#     F4「本地绿产品挂」陷阱的同构盲区，同一断言集必须在 bun 运行时再跑一遍。
#     fail-open 仅限 bun 缺失场景（输出安装指引后放行，bun 趟由 CI 承担）；
#     测试失败必红，无放行分支。--require-bun（CI 用）把缺失翻转为红。
#     注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底；
#     AGENTS.md SKIP_* 清单登记成本见其清单注释）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^packages/zcode-session-source/|^scripts/check-bun-driver\.mjs$"; then
    print_section "[zcode-session-source bun 驱动双跑]"

    if ! node scripts/check-bun-driver.mjs; then
        echo -e "${RED}[ERROR] bun 趟未通过——bun:sqlite 驱动路径（生产宿主实际路径）有断言未过，按上方明细修复后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] bun 驱动双跑检查通过${NC}"
fi

# ============================================================================
# 2h-2. P-bundle 门（session-reader-shared-core 附录 A，D2 生死门）
#     scripts/check-pbundle.mjs：builtin staged 产物内 sqlite 驱动探测代码必须保持
#     「运行期解析」形态——spec 被静态化（esbuild 升级 / 驱动实现回改字面量）时
#     bundle 成功但 staged 运行期 Cannot find module，比不拆更糟。触发范围 = staged
#     命中 staged 产物的两个源（reader 扩展 / zcode-session-source）或门脚本本体；
#     CI invariants 免 staged 前提 --rebuild 全量兜底（D7 通则，与 2h 同一挂载理由）。
#     --rebuild 先重建 staged（bundle-extensions <1s，防「检查的是滞后产物」）；
#     不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^packages/zcode-session-source/|^extensions/universal/session/|^scripts/check-pbundle\.mjs$"; then
    print_section "[P-bundle 门（staged 驱动 spec 运行期解析形态）]"

    if ! node scripts/check-pbundle.mjs --rebuild; then
        echo -e "${RED}[ERROR] P-bundle 门未通过——staged 产物内驱动 spec 被静态化，按上方 [FIX] 修复后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] P-bundle 门检查通过${NC}"
fi

# ============================================================================
# 2h-3. C-ext-31 门禁提交期触发（pi 子树存储树路径准入检查）
#     pi-env-admission-gate（assertNoPiEnvAdmissionGuard）此前只在 dev 链 /
#     build:pre / CI build job 生效——本地 git commit 改门禁自身或 pi 子树源码时
#     无任何触发，准入检查退化（标记被清空 / 扫描范围被改窄）可静默进主干，
#     直到下次 CI build 才炸（2026-10-19 打包版 subagent 全灭事故即此类滞后）。
#     本段补提交期触发：执行 node scripts/bundle-extensions.mjs 全量重建 staged
#     （<1s，main() 内 staging 全量完成后执行门禁断言 assertNoPiEnvAdmissionGuard，
#     与 bundleEngines() 解耦），同时覆盖
#     门禁脚本 / bundle 脚本 / postbuild 复扫脚本 / pi 子树源码 / shared paths 与
#     session-store-paths 两源任一变更。红灯 = staged bundle 内含准入检查标记或
#     重建失败，按下方恢复动作处理。
#     触发范围用 STAGED_FILES（ACMR）：本段执行的是全量重建（读工作区源码，不按
#     staged 清单裁剪）——staged 删除的文件此刻仍在工作区，照常进入重建输入；
#     连工作区一起删的场景由重建本身失败红灯覆盖（esbuild 解析不到即非零退出）。
#     不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^scripts/lib/pi-env-admission-gate\.mjs$|^scripts/bundle-extensions\.mjs$|^scripts/verify-staged-extensions\.mjs$|^packages/subagent-core/src/|^packages/shared/src/(paths|session-store-paths)\.ts$"; then
    print_section "[C-ext-31 门禁（staged bundle 准入检查标记重建校验）]"

    if ! node scripts/bundle-extensions.mjs; then
        echo -e "${RED}[ERROR] C-ext-31 门禁未通过——staged bundle 重建失败或内含准入检查标记（getDataDir 族在打包态 pi 进程抛）${NC}"
        echo -e "${YELLOW}[INFO] 恢复动作：pi 子树改回 '@taiji/shared/session-store-paths' 纯公式 + resolveSessionStoreBase 显式传 base（store-base.ts），勿经 getDataDir env 缺省通道${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] C-ext-31 门禁检查通过${NC}"
fi

# ============================================================================
# 2i. 注册表注入调用点白名单检查（约束 C-ext-32）
#     .githooks/check_register_allowlist.py：全仓 extensions/ 下
#     registerProvider|registerNativeProvider|registerVirtualModel 调用点只许
#     出现在两个白名单包——provider-live-sync（实例桥：注册 taiji 的 provider
#     实例，凭据 / 实例 id / 模型启停）与 provider-aggregation（路由虚拟模型，
#     非可见性投喂，语义区分见脚本头注释）。
#     防白名单外新开常驻注入点制造第二写入方：pi 进程注册表是模型
#     可见性的事实源，消费方（--model 解析 / rpc set_model / rename /
#     smart-context / permission / scheduler / subagent 校验 / provider 对账）
#     零改动即自动受益，新开注入点等于绕过白名单。零第三方依赖，实测 ~0.1s 量级
#     （数百个源文件，extensions/ 全量扫描、已排除测试目录，随仓库线性增长）。
#     复用 SKIP_EXTENSION_LINT
#     开关（与 2b-2e 扩展检查同族，不新增逃生口）。
# ============================================================================

if echo "$STAGED_FILES" | grep -qE "^extensions/.*\.(ts|mts|cts|js|mjs)$|^\.githooks/check_register_allowlist\.py$|^\.githooks/install-hooks\.sh$"; then
    print_section "[注册表注入调用点白名单检查]"

    if [ "$SKIP_EXTENSION_LINT" != "1" ]; then
        if ! python3 .githooks/check_register_allowlist.py; then
            echo -e "${RED}[ERROR] 发现白名单外的注册表注入调用点——白名单 = provider-live-sync 实例桥 / provider-aggregation（C-ext-32），按上方 ✗ 明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${YELLOW}[SKIP] 注册表注入调用点白名单检查已跳过${NC}"
    fi
fi

# ============================================================================
# 3. 自定义代码规范检查（原生 HTML 元素、Emoji、自定义 CSS）
# ============================================================================

print_section "[代码规范检查]"

RULES_CHECKER=".githooks/vue_rules_checker.py"

if [ "$SKIP_CODE_RULES_CHECK" != "1" ]; then
    STAGED_FRONTEND_FILES=$(echo "$STAGED_FILES" | grep -E "^packages/renderer/src/.*\.(vue|ts)$" || true)

    if [ -n "$STAGED_FRONTEND_FILES" ]; then
        echo -e "${BLUE}[INFO] 运行代码规范检查...${NC}"

        if [ ! -f "$RULES_CHECKER" ]; then
            echo -e "${YELLOW}[WARN] 找不到检查脚本 $RULES_CHECKER${NC}"
        else
            ABSOLUTE_FILES=""
            for FILE in $STAGED_FRONTEND_FILES; do
                ABSOLUTE_FILES="$ABSOLUTE_FILES $PROJECT_ROOT/$FILE"
            done

            python3 "$RULES_CHECKER" --batch $ABSOLUTE_FILES
            EXIT_CODE=$?

            if [ $EXIT_CODE -ne 0 ]; then
                echo ""
                echo -e "${RED}[ERROR] 代码规范检查失败${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
            echo -e "${GREEN}[OK] 代码规范检查通过${NC}"
        fi
    else
        echo -e "${GREEN}[OK] 无前端源码变更，跳过代码规范检查${NC}"
    fi
else
    echo -e "${YELLOW}[SKIP] 代码规范检查已跳过${NC}"
fi

# ============================================================================
# [HISTORICAL] Sidecar session 隔离检查已退役：sidecar 源码目录与对应检查脚本均已删除
# （死段曾每次提交走「无 sidecar server.ts」分支）。
# ============================================================================

# ============================================================================
# CSS tokens 检查（style.css 不含组件级样式）
# ============================================================================

CSS_CHECKER=".githooks/check_css_tokens.py"
CSS_FILE="packages/renderer/src/style.css"

if [ "$SKIP_CSS_TOKENS_CHECK" != "1" ]; then
    if [ -f "$CSS_FILE" ]; then
        echo -e "${BLUE}[INFO] 运行 CSS tokens 检查...${NC}"

        if [ ! -f "$CSS_CHECKER" ]; then
            echo -e "${YELLOW}[WARN] 找不到检查脚本 $CSS_CHECKER${NC}"
        else
            python3 "$CSS_CHECKER" "$CSS_FILE"
            EXIT_CODE=$?

            if [ $EXIT_CODE -ne 0 ]; then
                echo ""
                echo -e "${RED}[ERROR] CSS tokens 检查失败${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] CSS tokens 检查已跳过${NC}"
fi

# ============================================================================
# CSS token SSOT 一致性检查（DESIGN.md frontmatter 派生视图 ↔ style.css 值真值）
# ============================================================================

CSS_SSOT_CHECKER=".githooks/check_css_token_ssot.py"
CSS_SSOT_FILES="packages/renderer/src/style.css docs/DESIGN.md"

if [ "$SKIP_CSS_TOKEN_SSOT_CHECK" != "1" ]; then
    # 仅当 style.css 或 DESIGN.md 变更时才检查（v6-tokens.css 已随 page-design 目录退役，git 可追溯）
    SSOT_CHANGED=$(echo "$STAGED_FILES" | grep -E "^packages/renderer/src/style\.css$|^docs/DESIGN\.md$" || true)
    if [ -n "$SSOT_CHANGED" ]; then
        echo -e "${BLUE}[INFO] 运行 CSS token SSOT 一致性检查...${NC}"

        if [ ! -f "$CSS_SSOT_CHECKER" ]; then
            echo -e "${YELLOW}[WARN] 找不到检查脚本 $CSS_SSOT_CHECKER${NC}"
        else
            python3 "$CSS_SSOT_CHECKER"
            EXIT_CODE=$?

            if [ $EXIT_CODE -ne 0 ]; then
                echo ""
                echo -e "${RED}[ERROR] CSS token SSOT 检查失败：DESIGN.md 派生视图值与 style.css 不一致${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] CSS token SSOT 检查已跳过${NC}"
fi

# ============================================================================
# 对话域一次性入场动画登记门禁（chat-enter 标记，透明帧滞留防再发）
#     from/0% 帧 opacity:0 的一次性入场动画被暂停源（.app-hidden / .turn-offscreen）
#     或 Chromium 动画启动跳过按在透明帧时内容不可见（d0a54b997 实证）。结构性防御 =
#     chat-enter 标记类：登记点 = packages/renderer/src/style.css（.app-hidden .chat-enter
#     = running），回合级对侧 = packages/ui/src/features/chat/process-aggregate/
#     aggregate-motion.css（.turn-offscreen .chat-enter = none）。判定唯一源 =
#     .githooks/check_chat_entrance_registry.mjs（候选解析 / 范围清单同文件），
#     单测 scripts/__tests__/check-chat-entrance-registry.test.mjs 进 CI scripts guards。
#     触发面 = 审计范围两目录树 + 两处登记文件 + tailwind 动画映射 + 检查器本体。
#     按 R1 惯例不设独立 SKIP 开关，走 SKIP_ALL_CHECKS。
# ============================================================================
CHAT_ENTER_STAGED=$(echo "$STAGED_FILES" | grep -E "^packages/ui/src/features/chat/|^packages/renderer/src/components/panel/|^packages/renderer/src/style\.css$|^packages/renderer/tailwind\.config\.ts$|^\.githooks/check_chat_entrance_registry\.mjs$" || true)
if [ -n "$CHAT_ENTER_STAGED" ]; then
    echo -e "${BLUE}[INFO] 运行 chat-enter 入场动画登记对账检查...${NC}"
    if ! node .githooks/check_chat_entrance_registry.mjs; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
fi

# ============================================================================
# 视口字号自动档禁令检查（font-scale-mq / 字号 @media 不复发）
# ============================================================================

FONT_SCALE_CHECKER=".githooks/check_font_scale_viewport.py"
FONT_SCALE_FILES="packages/renderer/src/style.css packages/mobile-renderer/src/styles/tokens.css docs/DESIGN.md"

# 仅当三个字号 token 权威文件之一变更时才检查（R1 惯例：不设独立 SKIP 开关）
FONT_SCALE_CHANGED=$(echo "$STAGED_FILES" | grep -E "^packages/renderer/src/style\.css$|^packages/mobile-renderer/src/styles/tokens\.css$|^docs/DESIGN\.md$" || true)
if [ -n "$FONT_SCALE_CHANGED" ]; then
    echo -e "${BLUE}[INFO] 运行视口字号自动档禁令检查...${NC}"

    if [ ! -f "$FONT_SCALE_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $FONT_SCALE_CHECKER${NC}"
    else
        python3 "$FONT_SCALE_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] 视口字号自动档禁令检查失败：字号 token 文件出现视口驱动字号缩放${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
fi

# ============================================================================
# Renderer 依赖完整性检查（import vs package.json）
# ============================================================================

RENDERER_DEPS_CHECKER=".githooks/check_renderer_deps.py"

if [ "$SKIP_RENDERER_DEPS_CHECK" != "1" ]; then
    # 仅当 renderer src 或 package.json 变更时才检查
    DEPS_CHANGED=$(echo "$STAGED_FILES" | grep -E "^packages/renderer/(src/.*\.(ts|vue|tsx)|package\.json)$" || true)
    if [ -n "$DEPS_CHANGED" ]; then
        echo -e "${BLUE}[INFO] 运行 Renderer 依赖完整性检查...${NC}"

        if [ ! -f "$RENDERER_DEPS_CHECKER" ]; then
            echo -e "${YELLOW}[WARN] 找不到检查脚本 $RENDERER_DEPS_CHECKER${NC}"
        else
            python3 "$RENDERER_DEPS_CHECKER"
            EXIT_CODE=$?

            if [ $EXIT_CODE -ne 0 ]; then
                echo ""
                echo -e "${RED}[ERROR] Renderer 依赖完整性检查失败：存在 import 了但 package.json 未声明的包${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] Renderer 依赖完整性检查已跳过${NC}"
fi

# ============================================================================
# ENV_WHITELIST_PREFIXES SSOT 单一性检查
# ============================================================================

ENV_WHITELIST_CHECKER=".githooks/check_env_whitelist_sync.py"

if [ "$SKIP_ENV_WHITELIST_CHECK" != "1" ]; then
    echo -e "${BLUE}[INFO] 运行 ENV_WHITELIST_PREFIXES SSOT 检查..."

    if [ ! -f "$ENV_WHITELIST_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $ENV_WHITELIST_CHECKER${NC}"
    else
        python3 "$ENV_WHITELIST_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] ENV_WHITELIST_PREFIXES SSOT 检查失败${NC}"
            echo -e "${YELLOW}[INFO] 定义点应在 shared/constants.ts，main/runtime 只能 import${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] ENV_WHITELIST_PREFIXES SSOT 检查已跳过${NC}"
fi

# ============================================================================
# runtime 子进程 env 出站契约检查（约束 C-proc-09）
#   扫 packages/runtime/src 与 apps/electron/main 的进程创建调用点，要求子 env 经
#   buildOutboundChildEnv / composeChildEnvBase 构建（deny 剥 TAIJI_AGENT_PACKAGED /
#   TAIJI_RUNTIME_TOKEN）；豁免名单逐条注明理由，详见 checker 脚本头注释。
#   注：不设独立跳过开关——新增 SKIP_* 逃生口须同步登记 AGENTS.md 的 SKIP_* 清单，
#   故本段仅受既有 SKIP_ALL_CHECKS 总开关管辖。
# ============================================================================

SPAWN_ENV_BOUNDARY_CHECKER=".githooks/check_spawn_env_boundary.py"

print_section "[出站 env 契约检查]"
echo -e "${BLUE}[INFO] 运行 runtime 子进程 env 出站契约检查（C-proc-09）...${NC}"

if [ ! -f "$SPAWN_ENV_BOUNDARY_CHECKER" ]; then
    echo -e "${YELLOW}[WARN] 找不到检查脚本 $SPAWN_ENV_BOUNDARY_CHECKER${NC}"
else
    python3 "$SPAWN_ENV_BOUNDARY_CHECKER"
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] runtime 子进程 env 出站契约检查失败${NC}"
        echo -e "${YELLOW}[INFO] 新增子进程必须经 buildOutboundChildEnv 组装 env；修复指引见上方脚本输出；设计依据 docs/architecture/env-propagation-boundary.md${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] runtime 子进程 env 出站契约检查通过${NC}"
fi

# ============================================================================
# 引擎包边界检查（W9，subagent-engine-protocolization）
#   ① check-engine-sdk-boundary（W1 检查，随 W9 挂载进链——此前未挂载）：
#     SDK 源码 + dist 不得 import @zhushanwen/subagent-core（不变量：SDK 不得
#     import core，否则 core → SDK → core 成环）；
#   ② check-engine-package-boundary（W9 新检查）：packages/subagent-engine-* +
#     pi/zcode-subagent-cli 不得依赖/导入 core 内部路径 + DoD#2（exports 无
#     ./engines/ 子入口、barrel 无引擎重导出）。
#   设计依据：docs/architecture/subagent-engine-protocolization.md §3.7 / impl-plan §2.9。
#   注：不设独立跳过开关——新增 SKIP_* 逃生口须同步登记 AGENTS.md 的 SKIP_* 清单，
#   故本段仅受既有 SKIP_ALL_CHECKS 总开关管辖。
# ============================================================================

ENGINE_SDK_BOUNDARY_CHECKER=".githooks/check-engine-sdk-boundary.mjs"
ENGINE_PACKAGE_BOUNDARY_CHECKER="scripts/check-engine-package-boundary.mjs"
# W9 第三支（CI invariants Engine boundary 步同源；缺口候选收编 2026-12-05）：spawn
# 守卫与 SDK/引擎包边界同一触发面，链式执行保持同段语义。
ENGINE_SPAWN_GUARD_CHECKER="packages/subagent-core/scripts/check-engine-spawn-guard.mjs"

print_section "[引擎包边界检查]"
echo -e "${BLUE}[INFO] 运行引擎 SDK / 引擎包边界检查...${NC}"

if [ ! -f "$ENGINE_SDK_BOUNDARY_CHECKER" ] || [ ! -f "$ENGINE_PACKAGE_BOUNDARY_CHECKER" ] || [ ! -f "$ENGINE_SPAWN_GUARD_CHECKER" ]; then
    echo -e "${YELLOW}[WARN] 找不到检查脚本（$ENGINE_SDK_BOUNDARY_CHECKER / $ENGINE_PACKAGE_BOUNDARY_CHECKER / $ENGINE_SPAWN_GUARD_CHECKER）${NC}"
else
    node "$ENGINE_SDK_BOUNDARY_CHECKER" && node "$ENGINE_PACKAGE_BOUNDARY_CHECKER" && node "$ENGINE_SPAWN_GUARD_CHECKER"
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] 引擎包边界检查失败${NC}"
        echo -e "${YELLOW}[INFO] 引擎包只依赖 @zhushanwen/subagent-engine-sdk；共享实现下沉 SDK（core → SDK 是合法方向）；修复指引见上方脚本输出${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 引擎包边界检查通过${NC}"
fi

# ============================================================================
# Pi extension tool schema 顶层 Object 合规检查（OpenAI 兼容性）
# ============================================================================

TOOL_SCHEMA_CHECKER=".githooks/check_tool_schema.py"

if [ "$SKIP_TOOL_SCHEMA_CHECK" != "1" ]; then
    echo -e "${BLUE}[INFO] 运行 Pi extension tool schema 顶层 Object 合规检查...${NC}"

    if [ ! -f "$TOOL_SCHEMA_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $TOOL_SCHEMA_CHECKER${NC}"
    else
        python3 "$TOOL_SCHEMA_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] Pi extension tool schema 合规检查失败${NC}"
            echo -e "${YELLOW}[INFO] parameters 顶层必须 Type.Object（OpenAI 兼容），禁止顶层 Type.Union${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] Pi extension tool schema 合规检查已跳过${NC}"
fi

# ============================================================================
# 路径白名单动态化检查
# ============================================================================

PATH_WHITELIST_CHECKER=".githooks/check_path_whitelist.py"

if [ "$SKIP_PATH_WHITELIST_CHECK" != "1" ]; then
    echo -e "${BLUE}[INFO] 运行路径白名单动态化检查..."

    if [ ! -f "$PATH_WHITELIST_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $PATH_WHITELIST_CHECKER${NC}"
    else
        python3 "$PATH_WHITELIST_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] 路径白名单动态化检查失败${NC}"
            echo -e "${YELLOW}[INFO] 路径白名单必须使用 getConfigDir()/getPiAgentDir() 动态生成${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] 路径白名单动态化检查已跳过${NC}"
fi

# ============================================================================
# R1 pi session JSONL 直写检查（data-source-governance P0.3）
#   拦截 runtime/scripts 代码对 pi session JSONL 本体的直写，报错指向登记表。
#   注：不设独立跳过开关——新增 SKIP_* 逃生口须同步登记 AGENTS.md 的 SKIP_* 清单
#   （W3 改动范围仅限本文件与 checker 本体），故本段仅受既有 SKIP_ALL_CHECKS 总开关管辖。
# ============================================================================

PI_DIRECT_WRITE_CHECKER=".githooks/check_pi_direct_write.py"

print_section "[R1 pi session 直写检查]"
echo -e "${BLUE}[INFO] 运行 pi session JSONL 直写检查（R1）...${NC}"

if [ ! -f "$PI_DIRECT_WRITE_CHECKER" ]; then
    echo -e "${YELLOW}[WARN] 找不到检查脚本 $PI_DIRECT_WRITE_CHECKER${NC}"
else
    python3 "$PI_DIRECT_WRITE_CHECKER"
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] R1 pi session JSONL 直写检查失败${NC}"
        echo -e "${YELLOW}[INFO] session JSONL 本体唯一写方 = pi；例外与豁免登记见 docs/architecture/data-source-registry.md${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] R1 pi session 直写检查通过${NC}"
fi

# ============================================================================
# ws-client send 直调检查（D3 统一门面）
# ============================================================================

WS_SEND_CHECKER=".githooks/check_no_direct_ws_send.py"

if [ "$SKIP_WS_SEND_CHECK" != "1" ]; then
    echo -e "${BLUE}[INFO] 运行 ws-client send 直调检查...${NC}"

    if [ ! -f "$WS_SEND_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $WS_SEND_CHECKER${NC}"
    else
        python3 "$WS_SEND_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] ws-client send 直调检查失败${NC}"
            echo -e "${YELLOW}[INFO] renderer 禁止直调 ws-client.send，统一走 api client${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] ws-client send 直调检查已跳过${NC}"
fi

# ============================================================================
# runtime services 循环依赖检查（D6c 防护）
# ============================================================================

SERVICE_CYCLE_CHECKER=".githooks/check_no_service_cycle.py"

if [ "$SKIP_NO_SERVICE_CYCLE_CHECK" != "1" ]; then
    echo -e "${BLUE}[INFO] 运行 runtime services 循环依赖检查...${NC}"

    if [ ! -f "$SERVICE_CYCLE_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $SERVICE_CYCLE_CHECKER${NC}"
    else
        python3 "$SERVICE_CYCLE_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] runtime services 循环依赖检查失败（D6c）${NC}"
            echo -e "${YELLOW}[INFO] service 间不得具体类循环 import，改用接口/事件解耦${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] runtime services 循环依赖检查已跳过${NC}"
fi

# ============================================================================
# ============================================================================
# 架构约束登记检查（docs/constraints.json SSOT 的 machine enforcement 前置拦截）
#   - check_pi_type_leak.py         C-comm-02：services/transport 禁 PiXxx 类型（allowlist=存量待治理）
#   - check_services_infra_import.py C-comm-03：services 禁白名单外 infra value import
#   - check_infra_services_import.py C-comm-01：infra 禁白名单外 services value import（三层单向补向）
#   - check_shared_node_builtin.py  C-state-05：shared 禁 node: 内置 import
#   - check_runtime_meta_url.py     C-build-01：runtime + noExternal workspace 包禁无 guard 的 import.meta 属性访问 / globalThis.__dirname
#   - check_staged_forbidden_lines.py C-ext-07/C-proc-04：staged 新增行禁 extensions console.warn/error
#                                    与无说明的 eslint-disable（行级增量，存量不拦）
#   - check_layering_registry_sync.py S2②：runtime-layering §3 表行 ↔ 检查
#                                    DOCUMENTED_MODULES 双向对账（登记漂移即红，MF-5-1 形态）
#   注：与 R1 同例不设独立跳过开关，仅受 SKIP_ALL_CHECKS 总开关管辖。
# ============================================================================

print_section "[架构约束登记检查]"

for CONSTRAINT_CHECKER in check_pi_type_leak.py check_services_infra_import.py check_infra_services_import.py check_shared_node_builtin.py check_runtime_meta_url.py check_staged_forbidden_lines.py check_layering_registry_sync.py; do
    CHECKER_PATH=".githooks/$CONSTRAINT_CHECKER"
    if [ ! -f "$CHECKER_PATH" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $CHECKER_PATH${NC}"
        continue
    fi
    echo -e "${BLUE}[INFO] 运行 $CONSTRAINT_CHECKER ...${NC}"
    python3 "$CHECKER_PATH"
    EXIT_CODE=$?
    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] $CONSTRAINT_CHECKER 检查失败${NC}"
        echo -e "${YELLOW}[INFO] 约束登记见 docs/constraints.json（机器 SSOT）${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
done
echo -e "${GREEN}[OK] 架构约束登记检查通过${NC}"

# ============================================================================
# 非.workspace 结构接线对账（S1，PR #20 组 D 检查化）
#   node scripts/check-structure-wiring.mjs：管辖区（packages/ extensions/
#   resources/plugins/）含 package.json 但不在 pnpm-workspace.yaml globs 内的包
#   必须在 docs/structure-wiring.json 登记各管线接线点（CI typecheck / 测试装配 /
#   发布线 / coverage 测量范围），登记锚点在目标文件中真实存在——新顶层结构
#   第一笔 commit 只做接线与登记（ed6735b47 一 commit 三坑形态不允许再发生）。
#   触发范围：pnpm-workspace.yaml / docs/structure-wiring.json / 管辖区新增 package.json。
#   注：不设独立跳过开关，仅受 SKIP_ALL_CHECKS 总开关管辖。
# ============================================================================

print_section "[结构接线对账]"
STRUCT_WIRING_TRIGGER=0
if echo "$STAGED_FILES" | grep -qE "^(pnpm-workspace\.yaml|docs/structure-wiring\.json)$|^(packages|extensions|resources/plugins)/.*package\.json$"; then
    STRUCT_WIRING_TRIGGER=1
fi
if [ "$STRUCT_WIRING_TRIGGER" -eq 1 ]; then
    echo -e "${BLUE}[INFO] 结构接线相关变更，运行对账...${NC}"
    node scripts/check-structure-wiring.mjs
    EXIT_CODE=$?
    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] 结构接线对账失败${NC}"
        echo -e "${YELLOW}[INFO] 新顶层结构第一笔 commit 只做接线与登记（docs/structure-wiring.json SSOT）${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] 无结构接线相关变更，跳过对账${NC}"
fi

# ============================================================================
# 约束登记 SSOT 结构校验（constraints.json 改动时触发）
#   node scripts/validate-constraints.mjs 校验 id/scope/authority/enforcement 结构，
#   防止死链、非法 id、缺失 enforcement 的登记入库。
# ============================================================================

if echo "$STAGED_FILES" | grep -q "^docs/constraints\.json$"; then
    echo -e "${BLUE}[INFO] constraints.json 有变更，运行结构校验...${NC}"
    node scripts/validate-constraints.mjs
    EXIT_CODE=$?
    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] docs/constraints.json 结构校验失败${NC}"
        echo -e "${YELLOW}[INFO] 按上方明细修正登记后重新提交${NC}"
        exit 1
    fi
fi

# ============================================================================
# CSP 能力一致性检查（源码敏感 API vs index.html CSP 指令）
# ============================================================================

CSP_COMPAT_CHECKER=".githooks/check_csp_compatibility.py"

if [ "$SKIP_CSP_COMPAT_CHECK" != "1" ]; then
    echo -e "${BLUE}[INFO] 运行 CSP 能力一致性检查...${NC}"

    if [ ! -f "$CSP_COMPAT_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $CSP_COMPAT_CHECKER${NC}"
    else
        python3 "$CSP_COMPAT_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] CSP 能力一致性检查失败${NC}"
            echo -e "${YELLOW}[INFO] 源码出现 eval/WebAssembly 用法但 CSP script-src 'self' 未放行——运行时会抛 CompileError${NC}"
            echo -e "${YELLOW}[INFO] 曾因此致全部 markdown 渲染静默降级纯文本（2026-08 v0.9.3+ 事故），改用无该能力的实现或显式改 CSP + 白名单${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] CSP 能力一致性检查已跳过${NC}"
fi

# ============================================================================
# Runtime Bundle 验证（runtime 源码有变更时触发）
# ============================================================================

RUNTIME_BUNDLE_CHECKER="scripts/validate-runtime-bundle.sh"
RUNTIME_SRC="packages/runtime/src"
# 排除测试文件（与单源 TEST_FILE_RE 同口径）：runtime/src 下的 *.test.ts / *.spec.ts / __tests__/
# 不进 runtime bundle（tsup 只打生产入口），单测提交不该触发 15–30s 的 bundle 构建验证
RUNTIME_SRC_TEST_RE='(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$)'
RUNTIME_BUNDLE_VALIDATED=0

if [ "$SKIP_RUNTIME_BUNDLE_CHECK" != "1" ]; then
    RUNTIME_SRC_CODE_STAGED=$(echo "$STAGED_FILES" | grep "^$RUNTIME_SRC/" | grep -vE "$RUNTIME_SRC_TEST_RE" || true)
    RUNTIME_SRC_ANY_STAGED=$(echo "$STAGED_FILES" | grep "^$RUNTIME_SRC/" || true)
    if [ -n "$RUNTIME_SRC_CODE_STAGED" ]; then
        print_section "[Runtime Bundle 验证]"
        echo -e "${BLUE}[INFO] runtime 源码（非测试）有变更，运行 Bundle 验证...${NC}"

        if [ ! -f "$RUNTIME_BUNDLE_CHECKER" ]; then
            echo -e "${RED}[ERROR] 找不到验证脚本: $RUNTIME_BUNDLE_CHECKER${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi

        # 同次提交只验证一次：runtime/src 触发的验证通过后置位，下方打包配置变更分支据此跳过重复执行
        #（两分支触发路径可交集：同改 runtime/src + tsup.config.ts 曾双跑，每次 15–30s）。
        # 两个 SKIP 开关保持相互独立：设 SKIP_RUNTIME_BUNDLE_CHECK=1 时本段不执行、标记不置位，
        # 打包配置分支照常验证。验证失败不置位（exit 1 终止）。
        bash "$RUNTIME_BUNDLE_CHECKER"
        EXIT_CODE=$?
        if [ $EXIT_CODE -eq 0 ]; then RUNTIME_BUNDLE_VALIDATED=1; fi

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] Runtime Bundle 验证失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    elif [ -n "$RUNTIME_SRC_ANY_STAGED" ]; then
        echo -e "${GREEN}[OK] runtime/src 仅测试文件变更，跳过 Bundle 验证（单测不进 runtime bundle）${NC}"
    else
        echo -e "${GREEN}[OK] runtime 源码无变更，跳过 Bundle 验证${NC}"
    fi
else
    echo -e "${YELLOW}[SKIP] Runtime Bundle 验证已跳过${NC}"
fi

# ============================================================================
# core 域边界铁律 gate（C-state-04 machine enforcement 接线，2026-09-20 R1 评审补：
# 此前 constraints.json 登记 enforcement=hook 但全仓零调用方，红灯不拦截提交——
# 声明与磁盘事实漂移）。packages/core/src 有变更时触发：
# scripts/check-domain-boundaries.sh（AC10 跨域 import + AC11 清空派；
# AC10 存量基线与 AC11 allowlist 在脚本内登记，新增违规直接拦）。
# 注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

DOMAIN_BOUNDARY_CHECKER="scripts/check-domain-boundaries.sh"

if echo "$STAGED_FILES" | grep -q "^packages/core/src/"; then
    print_section "[core 域边界铁律 gate]"
    bash "$DOMAIN_BOUNDARY_CHECKER"
    EXIT_CODE=$?
    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] core 域边界检查失败（C-state-04）${NC}"
        echo -e "${YELLOW}[INFO] AC10 跨域 import 经 '@taiji/core/domain/<域>' 公开 API；AC11 per-session 状态经 useSessionScopedState 分区${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] core/src 无变更，跳过域边界检查${NC}"
fi

# ============================================================================
# 流写逃逸护栏（2026-09-04 runtime 整机崩溃事故护栏，与 ci.yml invariant 同源直调）
#   packages/runtime/src 有变更时触发：scripts/check-unsafe-stream-writes.mjs
#   （R1 裸流写 / R2 socket error 挂载 / R4 readline 转发吞咽）。豁免唯一登记
#   入口 = scripts/check-unsafe-stream-writes.allowlist.txt（随 git 跟踪，无参
#   调用自动读取；CLI 传参不生效——pre-commit/CI 均无参调用）。
#   [HISTORICAL] 本段曾只写入 .bare/hooks 运行时副本而漏掉本安装源：任何
#   worktree 的 pnpm install（prepare → 本脚本）都会用无护栏段的源覆盖运行时
#   hook，护栏静默失效（2026-09-04 S2 验收实测拦截失效后定位）。SSOT = 本文件。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

UNSAFE_STREAM_CHECKER="scripts/check-unsafe-stream-writes.mjs"

if echo "$STAGED_FILES" | grep -q "^$RUNTIME_SRC/"; then
    print_section "[流写逃逸护栏]"
    echo -e "${BLUE}[INFO] runtime 源码有变更，扫描流写逃逸风险...${NC}"

    if [ ! -f "$UNSAFE_STREAM_CHECKER" ]; then
        echo -e "${RED}[ERROR] 找不到 $UNSAFE_STREAM_CHECKER${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi

    node "$UNSAFE_STREAM_CHECKER"
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] runtime 源码无变更，跳过流写逃逸护栏${NC}"
fi

# ============================================================================
# 用户内容出站点检查（A2 D-A2-3；原设计文档 adversarial-review-fixes.md 已删除，原则见 check_prompt_outposts.py 头注释）
#   packages/runtime/src 有变更时触发：.githooks/check_prompt_outposts.py
#   扫描 .prompt( / .steer( / .followUp( 三方法全部调用点（任意接收者——防
#   client 变量名改写逃逸），对照白名单（文件 + 行内子串指纹 + 内容性质 +
#   注入状态 + 理由）；未登记新调用点即拦截——防新增用户内容出站通路忘挂
#   SkillInjector（MF-B @ 定向 / MF-C landing 首发同类缺口复发）。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

PROMPT_OUTPOSTS_CHECKER=".githooks/check_prompt_outposts.py"

if echo "$STAGED_FILES" | grep -q "^$RUNTIME_SRC/"; then
    print_section "[用户内容出站点检查]"
    echo -e "${BLUE}[INFO] runtime 源码有变更，扫描用户内容出站点...${NC}"

    if [ ! -f "$PROMPT_OUTPOSTS_CHECKER" ]; then
        echo -e "${RED}[ERROR] 找不到 $PROMPT_OUTPOSTS_CHECKER${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi

    python3 "$PROMPT_OUTPOSTS_CHECKER"
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] runtime 源码无变更，跳过用户内容出站点检查${NC}"
fi

# ============================================================================
# AC7 extension-host 边界检查（packages/core 源码有变更时触发）
# ============================================================================

BOUNDARY_CHECKER="scripts/verify-extension-host-boundaries.mjs"
CORE_SRC="packages/core/src"

if [ "$SKIP_BOUNDARY_CHECK" != "1" ]; then
    if echo "$STAGED_FILES" | grep -q "^$CORE_SRC/"; then
        print_section "[AC7 extension-host 边界检查]"
        echo -e "${BLUE}[INFO] core 源码有变更，运行 AC7 边界检查...${NC}"

        if [ ! -f "$BOUNDARY_CHECKER" ]; then
            echo -e "${RED}[ERROR] 找不到验证脚本: $BOUNDARY_CHECKER${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi

        node "$BOUNDARY_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] AC7 边界检查失败：extension-host 消费端不得 import domain/stores/composables${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    else
        echo -e "${GREEN}[OK] core 源码无变更，跳过 AC7 边界检查${NC}"
    fi
else
    echo -e "${YELLOW}[SKIP] AC7 边界检查已跳过${NC}"
fi

# ============================================================================
# error 终态消息形态统一检查（M2 形态统一机器护栏；core/ui/renderer 源码有变更时触发。
# 无独立 SKIP 开关——R1 后惯例，仅 SKIP_ALL_CHECKS 总开关兜底）
# ============================================================================

EFI_CHECKER="scripts/check-error-form-invariant.mjs"

if echo "$STAGED_FILES" | grep -qE "^packages/(core|ui|renderer)/src/"; then
    print_section "[error-form-invariant 消息错误形态检查]"
    echo -e "${BLUE}[INFO] chat 域源码有变更，扫描 error 终态消息字面量形态...${NC}"

    if [ ! -f "$EFI_CHECKER" ]; then
        echo -e "${RED}[ERROR] 找不到验证脚本: $EFI_CHECKER${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi

    node "$EFI_CHECKER"
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] error-form-invariant 检查失败：role:'assistant' + status:'error' 字面量必须含 error: 键${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] chat 域源码无变更，跳过 error-form-invariant 检查${NC}"
fi

# ============================================================================
# 打包配置预检查（electron-builder.yml / tsup.config.ts / resources/pi 有变更时触发）
# ============================================================================

PREFLIGHT_CHECKER="scripts/preflight-check.sh"

if [ "$SKIP_PREFLIGHT_CHECK" != "1" ]; then
    if echo "$STAGED_FILES" | grep -qE "^apps/electron/electron-builder\.yml$|^packages/runtime/tsup\.config\.ts$|^resources/pi/[^/]+$"; then
        print_section "[打包配置预检查]"
        echo -e "${BLUE}[INFO] 打包配置有变更，运行 preflight 检查...${NC}"

        if [ ! -f "$PREFLIGHT_CHECKER" ]; then
            echo -e "${RED}[ERROR] 找不到验证脚本: $PREFLIGHT_CHECKER${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi

        bash "$PREFLIGHT_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] 打包配置预检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi

        # electron-builder.yml 或 tsup.config.ts 变更时，额外运行 runtime bundle 验证
        # 包含 CJS smoke test（第 6 步），能拦截 files/asarUnpack 不一致等打包配置错误
        if echo "$STAGED_FILES" | grep -qE '^apps/electron/electron-builder\.yml$|^packages/runtime/tsup\.config\.ts$'; then
            if [ "$RUNTIME_BUNDLE_VALIDATED" = "1" ]; then
                echo -e "${GREEN}[OK] 打包配置变更，runtime bundle 验证已在本提交前段通过，不重复执行${NC}"
            else
            echo -e "${BLUE}[INFO] 打包配置变更，额外运行 runtime bundle 验证（含 smoke test）...${NC}"
            bash "$RUNTIME_BUNDLE_CHECKER"
            if [ $? -ne 0 ]; then
                echo -e "${RED}[ERROR] Runtime bundle 验证失败（可能需要重新 build）${NC}"
                echo -e "${YELLOW}[FIX] cd packages/runtime && pnpm run build，然后重新 commit${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
            fi
        fi
    else
        echo -e "${GREEN}[OK] 打包配置无变更，跳过 preflight 检查${NC}"
    fi
else
    echo -e "${YELLOW}[SKIP] 打包配置预检查已跳过${NC}"
fi

# ============================================================================
# 目录规范检查（禁止 demos/impeccable 目录 + 禁止外部 symlink）
# ============================================================================

DIRECTORY_RULES_CHECKER=".githooks/check_directory_rules.py"

if [ "$SKIP_DIRECTORY_RULES_CHECK" != "1" ]; then
    echo -e "${BLUE}[INFO] 运行目录规范检查..."

    if [ ! -f "$DIRECTORY_RULES_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $DIRECTORY_RULES_CHECKER${NC}"
    else
        python3 "$DIRECTORY_RULES_CHECKER"
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] 目录规范检查失败${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] 目录规范检查已跳过${NC}"
fi

# ============================================================================
# 路径引用漂移检查（staged 删除/移动的旧路径 → 全仓残留引用拦截）
#   场景：文件迁移/删除后，检查触发正则、测试 fixture、钩子脚本里内嵌的旧路径
#   不随更新 = 防线静默失效（v0.10.14 轮 markdown-sanitize.ts 迁移实例）。
#   豁免登记处 = .githooks/check_path_ref_drift.py 的 PATH_REF_EXEMPT。
# ============================================================================

PATH_REF_DRIFT_CHECKER=".githooks/check_path_ref_drift.py"

if [ "$SKIP_PATH_REF_DRIFT_CHECK" != "1" ]; then
    if [ ! -f "$PATH_REF_DRIFT_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $PATH_REF_DRIFT_CHECKER${NC}"
    elif python3 "$PATH_REF_DRIFT_CHECKER"; then
        :
    else
        echo ""
        echo -e "${RED}[ERROR] 路径引用漂移检查失败${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${YELLOW}[SKIP] 路径引用漂移检查已跳过${NC}"
fi

# ============================================================================
# 平台分歧门禁（ADR-0199）：staged 新增行出现未登记的平台分支构造即红
#   场景：跨 OS 差异静默增长——renderer 曾 7 处平台判定并存、data-platform 零消费。
#   语义登记处 = docs/architecture/cross-platform-divergences.md；
#   机器豁免登记处 = .githooks/check_platform_divergences.py 的 PLATFORM_SITE_ALLOWLIST。
#   不设独立 SKIP_* 开关（R1 惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

PLATFORM_DIVERGENCE_CHECKER=".githooks/check_platform_divergences.py"

if [ ! -f "$PLATFORM_DIVERGENCE_CHECKER" ]; then
    echo -e "${YELLOW}[WARN] 找不到检查脚本 $PLATFORM_DIVERGENCE_CHECKER${NC}"
elif python3 "$PLATFORM_DIVERGENCE_CHECKER"; then
    :
else
    echo ""
    echo -e "${RED}[ERROR] 平台分歧门禁失败：存在未登记的跨 OS 平台分支${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi

# ============================================================================
# i18n CJK 残留检测（.vue 模板不得含硬编码中文）
# ============================================================================

I18N_CJK_CHECKER=".githooks/check_i18n_cjk.py"

if [ "$SKIP_I18N_CJK_CHECK" != "1" ]; then
    # 仅当 staged 含 .vue 文件时检查（双根与 check_i18n_cjk.py 的 SCAN_ROOTS 对齐；
    # mobile-renderer 根缺席曾致其下 .vue 不触发检查）
    STAGED_VUE=$(echo "$STAGED_FILES" | grep -E "^packages/(renderer/src|mobile-renderer/src)/.*\.vue$" || true)
    if [ -n "$STAGED_VUE" ]; then
        echo -e "${BLUE}[INFO] 运行 i18n CJK 残留检测...${NC}"

        if [ ! -f "$I18N_CJK_CHECKER" ]; then
            echo -e "${YELLOW}[WARN] 找不到检查脚本 $I18N_CJK_CHECKER${NC}"
        else
            ABSOLUTE_VUE=""
            for FILE in $STAGED_VUE; do
                ABSOLUTE_VUE="$ABSOLUTE_VUE $PROJECT_ROOT/$FILE"
            done

            python3 "$I18N_CJK_CHECKER" $ABSOLUTE_VUE
            EXIT_CODE=$?

            if [ $EXIT_CODE -ne 0 ]; then
                echo ""
                echo -e "${RED}[ERROR] i18n CJK 残留检测失败：模板含硬编码中文${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] i18n CJK 残留检测已跳过${NC}"
fi

# ============================================================================
# i18n locale 双侧 key 对齐检查（zh-CN === en-US）
# ============================================================================

I18N_LOCALE_CHECKER=".githooks/check_i18n_locale_sync.py"

if [ "$SKIP_I18N_LOCALE_SYNC_CHECK" != "1" ]; then
    # 仅当 staged 含 locale .ts 文件时检查
    LOCALE_CHANGED=$(echo "$STAGED_FILES" | grep -E "^packages/renderer/src/i18n/locales/.*\.ts$" || true)
    if [ -n "$LOCALE_CHANGED" ]; then
        echo -e "${BLUE}[INFO] 运行 i18n locale 双侧 key 对齐检查...${NC}"

        if [ ! -f "$I18N_LOCALE_CHECKER" ]; then
            echo -e "${YELLOW}[WARN] 找不到检查脚本 $I18N_LOCALE_CHECKER${NC}"
        else
            python3 "$I18N_LOCALE_CHECKER"
            EXIT_CODE=$?

            if [ $EXIT_CODE -ne 0 ]; then
                echo ""
                echo -e "${RED}[ERROR] i18n locale 双侧 key 不一致：zh-CN 与 en-US key 集合 desync${NC}"
                echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
                exit 1
            fi
        fi
    fi
else
    echo -e "${YELLOW}[SKIP] i18n locale 双侧对齐检查已跳过${NC}"
fi

# ============================================================================
# i18n 使用面 vs 定义面比对守卫（源码引用的 key 必须在 zh-CN 聚合树存在——
#   problem-solve-canvas D3 真机 9 个错位 key 渲染原文的根因防线；locale-sync
#   只查双语一致，此段查使用面。检查本体 = renderer 的
#   src/i18n/__tests__/i18n.test.ts 的 locale-key-usage-guard 节（2026-10 合并宿主；import 真实聚合树，白名单与动态前缀提取
#   在测试文件内维护）。无独立 SKIP 开关（R1 后惯例，SKIP_ALL_CHECKS 兜底）。
# ============================================================================

# staged 触及 renderer / ui 生产码，或 renderer/src/i18n/（含守卫文件 i18n.test.ts 自身的 USAGE_WHITELIST）
# 即检查——改守卫文件自身绕过校验是已知漏网形态，故 i18n/ 目录下任何变动（含测试）都触发
I18N_USAGE_TRIGGER=$(echo "$STAGED_FILES" | grep -E "^packages/(renderer/src|ui/src)/" | grep -vE '(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$)' || true)
if echo "$STAGED_FILES" | grep -qE "^packages/renderer/src/i18n/"; then I18N_USAGE_TRIGGER=1; fi
if [ -n "$I18N_USAGE_TRIGGER" ]; then
    echo -e "${BLUE}[INFO] 运行 i18n 使用面-定义面比对守卫...${NC}"

    (cd packages/renderer && npx vitest run src/i18n/__tests__/i18n.test.ts)
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo ""
        echo -e "${RED}[ERROR] i18n 使用面-定义面守卫失败：源码引用的 key 在定义树不存在（或动态前缀无落点）${NC}"
        echo -e "${RED}[FIX] 修 key 拼写 / 补词条（zh+en 双侧同步），确认合法的非 i18n 同形字面量登记白名单（src/i18n/__tests__/i18n.test.ts 内 locale-key-usage-guard 节的 USAGE_WHITELIST，附理由）${NC}"
        exit 1
    fi
fi

# ============================================================================
# 文档 emoji 检测（README.md / README_EN.md 禁装饰 emoji）
#   检测逻辑单一实现 .githooks/check_doc_emoji.py，merge 流程 release.sh 复用
#   同一脚本校验 release notes。docs/ 下 ✓/⚠/✗ 等技术功能符号不在范围。
#   无独立 SKIP 开关（R1 后惯例，SKIP_ALL_CHECKS 总开关兜底）。
# ============================================================================

DOC_EMOJI_CHECKER=".githooks/check_doc_emoji.py"

STAGED_README=$(echo "$STAGED_FILES" | grep -E "^README(_EN)?\.md$" || true)
if [ -n "$STAGED_README" ]; then
    echo -e "${BLUE}[INFO] 运行文档 emoji 检测（README 系）...${NC}"

    if [ ! -f "$DOC_EMOJI_CHECKER" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 $DOC_EMOJI_CHECKER${NC}"
    else
        ABSOLUTE_README=""
        for FILE in $STAGED_README; do
            ABSOLUTE_README="$ABSOLUTE_README $PROJECT_ROOT/$FILE"
        done

        python3 "$DOC_EMOJI_CHECKER" $ABSOLUTE_README
        EXIT_CODE=$?

        if [ $EXIT_CODE -ne 0 ]; then
            echo ""
            echo -e "${RED}[ERROR] README 含装饰 emoji${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
fi

# ============================================================================
# pi 边界可靠性护栏（pi-boundary-reliability §3.3 D7 G1/G3/G4，U7b 接线）
#   - G1 pi 语义登记检查：node scripts/check-pi-semantics.mjs（全仓校验：
#     registry schema / 探针存在性 / pi 三包 + runtime pin 四包版本门禁；
#     无 git index 依赖，每次必跑）
#   - pi-sync 派生锚点检查：node scripts/check-pi-sync.mjs（pi-evolution-consistency
#     §3.2 D2：build.yml env / prepare 脚本默认值 / shared PI_VERSION 常量（pi-distribution.ts）/
#     快照 / extensions peerDeps / KNOWN_PI_API_TYPES / pi-tui / dev binary 9 项；与 G1 零重叠，按路径触发）
#   - G3 思考档位差分探针：node scripts/diff-probe-thinking.mjs（registry
#     计算路径 vs pi-ai 同源函数逐模型比对）；staged 含四个触发文件之一时跑
#   - G4 subagent 通道禁则：python3 .githooks/check_subagent_channels.py
#     （C-ext-19：禁白名单外 deliverAs steer/nextTurn 与裸 "--model" 拼装）；
#     staged 含 subagent-workflow 目录时全包扫描
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

print_section "[pi 边界可靠性护栏]"

# G1：pi 语义登记检查
if [ ! -f "scripts/check-pi-semantics.mjs" ]; then
    echo -e "${RED}[ERROR] 找不到 scripts/check-pi-semantics.mjs（U7a 交付物缺失）${NC}"
    exit 1
fi
if ! node scripts/check-pi-semantics.mjs; then
    echo -e "${RED}[ERROR] G1 pi 语义登记检查未通过——按上方 ✗ 明细逐条恢复（每条自带动作）后重试${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi

# pi-sync 派生锚点检查（pi-evolution-consistency §3.2 D2，按路径触发——性能考虑，
# 只在触碰派生锚点文件时全量跑：根 package.json / lockfile / build.yml / prepare 脚本 /
# 快照 / gen 脚本 / shared constants / shared pi-distribution.ts / extensions 任一 package.json / 检查脚本自身）。
# 触发范围在主 STAGED_FILES（ACMR）外并入 staged 删除列表（--diff-filter=D）：删除派生锚点
# 必须触发检查——各 S 项对锚点文件不存在自带 fail 分支（S1/S2/S3/S6），漏触发 = 删除场景
# 静默放行。主 STAGED_FILES 保持 ACMR 不放行 D：会把已删除的 .ts/package.json 路径喂给
# ESLint / manifest 等文件存在性检查段致 ERR，影响面大，仅检查挂载点需要 D。
# 与 G1 逐项零重叠（设计 §2.1 分工声明）；不占 G 编号（G1/G3/G4 属 pi-boundary-reliability 体系）。
STAGED_DELETED=$(git diff --cached --name-only --diff-filter=D)
PI_SYNC_TRIGGER_FILES="${STAGED_FILES}
${STAGED_DELETED}"
if echo "$PI_SYNC_TRIGGER_FILES" | grep -qE "(^|/)(package\.json|pnpm-lock\.yaml)$|^(\.github/workflows/build\.yml|scripts/prepare-pi-resources\.sh|scripts/check-pi-sync\.mjs|packages/runtime/src/generated/builtin-providers\.json|packages/runtime/scripts/gen-builtin-providers\.mjs|packages/shared/src/constants\.ts|packages/shared/src/pi-distribution\.ts)$|^extensions/.*/package\.json$"; then
    echo -e "${BLUE}[INFO] pi 派生锚点文件有变更，运行 pi-sync 派生锚点检查...${NC}"
    if [ ! -f "scripts/check-pi-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-pi-sync.mjs（u2 交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-pi-sync.mjs; then
        echo -e "${RED}[ERROR] pi-sync 派生锚点检查未通过——按上方 ✗ 明细逐条恢复（每条自带动作）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] 无 pi 派生锚点文件变更，跳过 pi-sync 检查${NC}"
fi

# thinking 档位词表检查（ext-simplify-17 §3.2 D5 机器检查补强 + ext-simplify-18 §3.4
# D6 扩大范围，按路径触发）：
# pi-ai ModelThinkingLevel 联合 ↔ 本地词表副本（llm-shared Set / pi-rpc 数组 /
# subagent-core THINKING_ORDER 有序数组）双向比对。
# 钉值单测只锚副本自身字面量，pi 升级改联合成员时副本静默过期（P1-a 漏 xhigh 实证），
# 仅此检查红灯。触发范围：pnpm-lock.yaml（pi-ai 版本变化）/ 三副本文件 / 检查脚本自身；
# 复用上方 pi-sync 段拼好的 PI_SYNC_TRIGGER_FILES（staged ACMR + deleted D——副本文件
# 被删除也必须触发，脚本对文件缺失自带 fail 分支）。与 pi-sync 触发范围有意部分重叠
# （lockfile 同为触发文件）但职责不同：pi-sync 守构建派生锚点且 S6 只比 KnownApi，
# 本检查守两个比对面：subagent-core 的 THINKING_ORDER（宿主侧校验词表）与 shared 的
# PI_THINKING_LEVELS（前端派生源，core/renderer 从它派生）。llm-shared / pi-rpc 的副本已删除，
# 触发范围随之摘除。不设独立 SKIP_* 开关（R1 后惯例，
# 总开关 SKIP_ALL_CHECKS 兜底）。
if echo "$PI_SYNC_TRIGGER_FILES" | grep -qE "^scripts/check-thinking-levels\.mjs$|(^|/)pnpm-lock\.yaml$|^packages/subagent-core/src/shared/model-ref\.ts$|^packages/shared/src/pi-preset\.ts$"; then
    echo -e "${BLUE}[INFO] thinking 档位词表文件有变更，运行档位词表比对检查...${NC}"
    if [ ! -f "scripts/check-thinking-levels.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-thinking-levels.mjs（D5 机器检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-thinking-levels.mjs; then
        echo -e "${RED}[ERROR] thinking 档位词表检查未通过——按上方 ✗ 明细逐条恢复（每条自带动作）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] 无 thinking 档位词表文件变更，跳过档位词表比对检查${NC}"
fi

# capability 清单 ↔ 渲染管线白名单对拍检查（chat-html-support §6.1 D1 / §10 u1，
# 按路径触发）：system prompt 的能力清单常量（CAPABILITY_INLINE_TAG_FAMILIES /
# CAPABILITY_PRESENTATION_ATTRS / CAPABILITY_FORBIDDEN）与 markdown-sanitize.ts 的
# ALLOWED_TAGS / ALLOWED_ATTR 源文件字面量集合对拍（零散文解析）——正面清单双向一致 +
# 负面清单与剥除语义一致（含 data-* 通配 ↔ ALLOW_DATA_ATTR=false 锚点）。渲染白名单改了
# 而能力文案忘跟 = agent 被教会的能力与实际渲染行为漂移，仅此检查红灯。
# 与 thinking 档位检查同型（读双侧源文件字面量对拍），触发范围：检查脚本自身 /
# system-prompt 源 / 渲染净化源（文件被删除也必须触发，脚本对文件缺失自带 fail 分支）。
# 不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
if echo "$PI_SYNC_TRIGGER_FILES" | grep -qE "^scripts/check-capability-allowlist-sync\.mjs$|^extensions/taiji/host-bridge/src/system-prompt/index\.ts$|^packages/ui/src/features/chat/markdown-sanitize\.ts$"; then
    echo -e "${BLUE}[INFO] capability 清单/渲染白名单文件有变更，运行清单对拍检查...${NC}"
    if [ ! -f "scripts/check-capability-allowlist-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-capability-allowlist-sync.mjs（D1 对拍机器检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-capability-allowlist-sync.mjs; then
        echo -e "${RED}[ERROR] capability 清单对拍检查未通过——按上方 ✗ 明细逐条恢复（每条自带动作）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] 无 capability 清单/渲染白名单文件变更，跳过清单对拍检查${NC}"
fi

# 产物目录公式对拍检查（chat-html-support §6.7 D7 / §11 检查点 8 / §10 u-artifacts，
# 按路径触发）：shared getSessionArtifactsDir 与 system-prompt 包内镜像推导（
# SESSION_ARTIFACTS_DIR_SEGMENT + resolveSessionArtifactsDir）的**段名字面量与 sessionId
# 校验正则字面量**对拍（读源文件文本，零散文解析；与 u1 的 capability 清单对拍同型）。
# 任一漂移 = agent 收到的路径与实际目录不符（写偏或预览 404），仅此检查红灯。
# 触发范围（= 检查脚本 readSourcesOrFail 读取的全部源文件 + 脚本自身，加域时两侧
# 同步）：shared paths 源 / shared session-store-paths 源（存储树纯公式模块，
# C-ext-31 拆分）/ system-prompt 源 / runtime pi-paths 第三源（sessionId 正则三方
# 对拍的第三源）/ base-tool-enhance registry 源（域 5 镜像）/ session-reader
# tool-handler 源（域 6 镜像）/ session-reader discovery roots 源（域 9 镜像）/
# 域 10 四源（session-reader archive-ledger / runtime archive-paths / shared
# archive schema / renderer agent-reference-format）/ retry-rules 四源（runtime
# remote-retry-rules 写侧 / pi-subagent-cli 引擎读侧 / llm-shared config /
# retry-rules package.json）——对拍源文件被删除也必须触发，脚本对文件缺失自带
# fail 分支。不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
if echo "$PI_SYNC_TRIGGER_FILES" | grep -qE "^scripts/check-artifact-dir-formula-sync\.mjs$|^packages/shared/src/paths\.ts$|^packages/shared/src/session-store-paths\.ts$|^extensions/taiji/host-bridge/src/system-prompt/index\.ts$|^packages/runtime/src/infra/pi/pi-paths\.ts$|^extensions/universal/base-tools/src/enhance/background/registry\.ts$|^extensions/universal/session/src/reader/tool-handler\.ts$|^extensions/universal/session/src/reader/discovery/roots\.ts$|^extensions/universal/session/src/reader/discovery/archive-ledger\.ts$|^packages/runtime/src/services/archive/archive-paths\.ts$|^packages/shared/src/archive\.ts$|^packages/renderer/src/components/archive/agent-reference-format\.ts$|^packages/runtime/src/services/remote-config/remote-retry-rules\.ts$|^packages/pi-subagent-cli/src/retry-rules-classification\.ts$|^extensions/shared/ext-kit/src/config/config\.ts$|^extensions/universal/provider/package\.json$"; then
    echo -e "${BLUE}[INFO] 产物目录公式文件有变更，运行公式对拍检查...${NC}"
    if [ ! -f "scripts/check-artifact-dir-formula-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-artifact-dir-formula-sync.mjs（D7 对拍机器检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-artifact-dir-formula-sync.mjs; then
        echo -e "${RED}[ERROR] 产物目录公式对拍检查未通过——按上方 ✗ 明细逐条恢复（每条自带动作）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] 无产物目录公式文件变更，跳过公式对拍检查${NC}"
fi

# pi 子树源码级 shared import 边界检查（C-ext-31 源码级判定，按路径触发）：
# bundle 门禁（bundle-extensions 构建期 / verify-staged-extensions postbuild）只做
# 标记字符串匹配，"import '@taiji/shared/paths' 的纯符号（如 encodeCwd）"不带守卫
# 码、暂未调用 getDataDir 时门禁恒绿。本检查扫 packages/subagent-core/src 与
# extensions/ 源码的 import/from 语句，命中 '@taiji/shared/paths' 或裸根
# '@taiji/shared' 即红灯并列行号（stderr 附恢复动作）——不等 bundle，源码层拦截。
# 合法形态 = '@taiji/shared/session-store-paths' 纯公式 + resolveSessionStoreBase
# 显式传 base；注释引用旧路径（说明边界的文档形态）与 __tests__/*.test.ts
# （存量测试造 packaged env 场景）不拦。
# 触发范围：pi 子树两个源根 + 检查脚本自身（源文件被删除也必须触发——删除是
# 把 import 挪去别处的前兆，且脚本对扫描根缺失自带 fail 分支；复用 PI_SYNC_TRIGGER_FILES
# 的 staged ACMR + deleted D 清单）。不设独立 SKIP_* 开关（R1 后惯例，总开关兜底）。
if echo "$PI_SYNC_TRIGGER_FILES" | grep -qE "^packages/subagent-core/src/|^extensions/|^scripts/check-pi-subtree-shared-imports\.mjs$"; then
    echo -e "${BLUE}[INFO] pi 子树源码有变更，运行 shared import 边界检查...${NC}"
    if [ ! -f "scripts/check-pi-subtree-shared-imports.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-pi-subtree-shared-imports.mjs（C-ext-31 源码级检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-pi-subtree-shared-imports.mjs; then
        echo -e "${RED}[ERROR] pi 子树源码级 shared import 边界检查未通过——按上方 ✗ 明细改 import '@taiji/shared/session-store-paths' + resolveSessionStoreBase 后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] pi 子树 shared import 边界检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无 pi 子树源码变更，跳过 shared import 边界检查${NC}"
fi

# POSIX resolve 折叠实现三份镜像对拍检查（chat-html-support v16 内联容器 / markdown
# sanitize D4 镜像纪律机检补强，按路径触发）：ui html-preview-path.ts resolvePosixPath /
# ui markdown-sanitize.ts（renderer 迁入）resolveResourcePath / ui MarkdownRenderer.vue
# resolveHrefPath 三份逐字同款折叠实现（跨包不可 import 的镜像纪律）——任一份漂移 =
# 两侧对同一相对路径解析出不同绝对路径（iframe src 与 markdown 链接点击落点不一致）。
# 读三侧源文件文本，剥签名行后函数体逐字对拍 + 折叠语义锚点在场断言（防三份一致退化）。
# renderer lib/path-utils.resolvePreviewPath 非本族镜像（相对路径仅前缀拼接不折叠 `..`），
# 不参与对拍。触发范围：检查脚本自身 / 三份源文件（文件被删除也必须触发，脚本对文件缺失
# 自带 fail 分支）。不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
if echo "$PI_SYNC_TRIGGER_FILES" | grep -qE "^scripts/check-posix-resolve-mirror-sync\.mjs$|^packages/ui/src/features/chat/html-preview-path\.ts$|^packages/ui/src/features/chat/markdown-sanitize\.ts$|^packages/ui/src/features/chat/MarkdownRenderer\.vue$"; then
    echo -e "${BLUE}[INFO] POSIX resolve 镜像文件有变更，运行三份折叠实现对拍检查...${NC}"
    if [ ! -f "scripts/check-posix-resolve-mirror-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-posix-resolve-mirror-sync.mjs（镜像对拍机器检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-posix-resolve-mirror-sync.mjs; then
        echo -e "${RED}[ERROR] POSIX resolve 镜像对拍检查未通过——按上方 ✗ 明细逐条恢复（每条自带动作）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] 无 POSIX resolve 镜像文件变更，跳过三份折叠实现对拍检查${NC}"
fi

# G3：registry vs pi-ai 差分探针（触发文件：档位链路四文件任一 staged，basename 匹配。
# [C4] use-provider-edit 拆分后思考预设/反推归位 provider-edit-models.ts，触发范围同步跟随）
if echo "$STAGED_FILES" | grep -qE "(^|/)(thinking-levels\.ts|provider-edit-models\.ts|builtin-providers\.json|model-capability\.ts)$"; then
    echo -e "${BLUE}[INFO] 档位链路文件有变更，运行 G3 差分探针...${NC}"
    if ! node scripts/diff-probe-thinking.mjs; then
        echo -e "${RED}[ERROR] G3 差分探针失败：registry 计算路径与 pi-ai 同源函数不一致${NC}"
        echo -e "${YELLOW}[INFO] 恢复动作：按上方 ✗ 明细核对 model-capability.ts 的档位计算后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] 无档位链路文件变更，跳过 G3 差分探针${NC}"
fi

# G4：subagent-workflow 通道禁则（staged 含该包文件时；检查器内部全包扫描）
if echo "$STAGED_FILES" | grep -q "^extensions/universal/subagent-workflow/"; then
    echo -e "${BLUE}[INFO] subagent-workflow 有变更，运行 G4 通道禁则检查...${NC}"
    if [ ! -f ".githooks/check_subagent_channels.py" ]; then
        echo -e "${YELLOW}[WARN] 找不到检查脚本 .githooks/check_subagent_channels.py${NC}"
    else
        if ! python3 .githooks/check_subagent_channels.py; then
            echo -e "${RED}[ERROR] G4 subagent 通道禁则检查失败（C-ext-19）——按上方明细与修复指引处理${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
else
    echo -e "${GREEN}[OK] 无 subagent-workflow 变更，跳过 G4 通道禁则${NC}"
fi

# ============================================================================
# subagent-core 依赖闭包检查（D9-① + 检查点 5，subagent-core 包抽离 u1-guards）
#   packages/subagent-core/** 变更时触发：scripts/check-subagent-core-closure.mjs
#   校验 C 的 dependencies/peerDependencies/optionalDependencies/源码 import 闭包不含
#   pi SDK 与宿主专属依赖（@earendil-works/*、pi-ext-kit、pi-pending-notifications、
#   session-delivery），附版本双源一致性断言（src/index.ts
#   CORE_PACKAGE_VERSION ≡ package.json version）与检查点 5 断言（worker 入口子图零
#   host-services/notify-ports——worker 内零宿主服务）。检查脚本自身变更同样触发。
#   dist 回归门（D9-②：build + require CJS dist + golden 回放）不进 pre-commit
#   （改构建面，秒级耗时也属发布门职责），挂发布管线 npm-prerelease.sh /
#   release-npm.yml。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# 触发范围在主 STAGED_FILES（ACMR）外并入本路径范围的 staged 删除（不带 --diff-filter
# 的 pathspec 清单，天然含 D）：单独 staged 删除检查脚本也必须触发——下方 [ ! -f ]
# 存在性检查正是删除场景的防线，ACMR 过滤 D 导致漏触发 = 删除静默放行。主
# STAGED_FILES 保持 ACMR 的理由见上方 pi-sync 段注释（D 喂给 ESLint/manifest 等
# 文件存在性检查段会 ERR，仅检查挂载点需要 D）。
# ============================================================================

SUBAGENT_CORE_STAGED=$(git diff --cached --name-only -- packages/subagent-core/ scripts/check-subagent-core-closure.mjs)
if echo "$SUBAGENT_CORE_STAGED" | grep -qE "^packages/subagent-core/|^scripts/check-subagent-core-closure\.mjs$"; then
    print_section "[subagent-core 依赖闭包检查]"
    if [ ! -f "scripts/check-subagent-core-closure.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-subagent-core-closure.mjs（u1-guards 交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-subagent-core-closure.mjs; then
        echo -e "${RED}[ERROR] subagent-core 依赖闭包检查未通过——pi SDK / 宿主专属依赖回流闭包，按上方 ✗ 明细处理${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] subagent-core 依赖闭包检查通过${NC}"
fi

# ============================================================================
# subagent-core 包内值依赖环检查（C-data-27，§2.3 配套）
#   packages/subagent-core/** 或检查脚本自身变更时触发：
#   scripts/check-subagent-core-value-cycles.mjs —— 值 import 图不得成环（类型擦除边
#   豁免，仅提示）。与 H3 聚合边界检查互补：后者只看六聚合子图，本检查覆盖整包。
# ============================================================================

SUBAGENT_CORE_CYCLE_STAGED=$(git diff --cached --name-only -- packages/subagent-core/ scripts/check-subagent-core-value-cycles.mjs)
if echo "$SUBAGENT_CORE_CYCLE_STAGED" | grep -qE "^packages/subagent-core/|^scripts/check-subagent-core-value-cycles\.mjs$"; then
    print_section "[subagent-core 包内值依赖环检查]"
    if [ ! -f "scripts/check-subagent-core-value-cycles.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-subagent-core-value-cycles.mjs（C-data-27 检查缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-subagent-core-value-cycles.mjs; then
        echo -e "${RED}[ERROR] subagent-core 包内检出值依赖环（C-data-27）——按上方 SCC 成员与内部边处理（端口反转/装配注入/共享词汇下沉契约层）${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] subagent-core 包内值依赖环检查通过${NC}"
fi

# ============================================================================
# 进程级全局槽键归属检查（C-state-20，§2.6 配套）
#   subagent 体系三包或检查脚本自身变更时触发：scripts/check-global-slot-keys.mjs
#   —— Symbol.for 字面量只允许出现在两处声明文件，前缀/唯一性同时校验。
# ============================================================================

# ============================================================================
# 领域类型路径单源检查（D2 配套，register §2.0/§2.4）
#   subagent-core 源码或检查脚本自身变更时触发：scripts/check-domain-type-path.mjs
#   —— execution/domain/ 是领域类型唯一权威路径；assembly 禁 re-export、消费方禁绕道。
# ============================================================================

DOMAIN_TYPE_PATH_STAGED=$(git diff --cached --name-only -- packages/subagent-core/src scripts/check-domain-type-path.mjs)
if echo "$DOMAIN_TYPE_PATH_STAGED" | grep -qE "^packages/subagent-core/src/|^scripts/check-domain-type-path\.mjs$"; then
    print_section "[领域类型路径单源检查]"
    if [ ! -f "scripts/check-domain-type-path.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-domain-type-path.mjs（D2 检查缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-domain-type-path.mjs; then
        echo -e "${RED}[ERROR] 领域类型路径出现双源（D2）——领域名只在 execution/domain/ 声明，assembly 不得 re-export，消费方不得绕道${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 领域类型路径单源检查通过${NC}"
fi

GLOBAL_SLOT_STAGED=$(git diff --cached --name-only -- packages/subagent-core/src packages/subagent-engine-sdk/src extensions/universal/subagent-workflow/src scripts/check-global-slot-keys.mjs)
if echo "$GLOBAL_SLOT_STAGED" | grep -qE "^packages/subagent-(core|engine-sdk)/src/|^extensions/universal/subagent-workflow/src/|^scripts/check-global-slot-keys\.mjs$"; then
    print_section "[进程级全局槽键归属检查]"
    if [ ! -f "scripts/check-global-slot-keys.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-global-slot-keys.mjs（C-state-20 检查缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-global-slot-keys.mjs; then
        echo -e "${RED}[ERROR] 进程级全局槽键归属检查未通过（C-state-20）——字面量集中到两处声明文件，其余写 Symbol.for(<常量>)${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 进程级全局槽键归属检查通过${NC}"
fi

# ============================================================================
# 宿主剥离键词表三方对账检查（branch-review G2，2026-12-08 gates 假红同族防复发）
#   登记表 / 两消费字面量 / 检查脚本自身变更时触发：scripts/check-host-strip-env-keys-sync.mjs
#   ——「宿主注入、子进程必剥」键的单一登记（test-guard/host-strip-env-keys.json）与
#   quality-gates.mjs HOST_ONLY_ENV_KEYS / env-purity.ts HOST_IDENTITY_ENV_KEYS 两表
#   字面量对账；互指注释缺失同红。不设独立 SKIP_* 开关（R1 后惯例，总开关兜底）。
# ============================================================================

HOST_STRIP_KEYS_STAGED=$(git diff --cached --name-only -- scripts/quality-gates.mjs test-guard/env-purity.ts test-guard/host-strip-env-keys.json scripts/check-host-strip-env-keys-sync.mjs scripts/__tests__/check-host-strip-env-keys-sync.test.mjs)
if echo "$HOST_STRIP_KEYS_STAGED" | grep -qE "^scripts/quality-gates\.mjs$|^test-guard/env-purity\.ts$|^test-guard/host-strip-env-keys\.json$|^scripts/check-host-strip-env-keys-sync\.mjs$|^scripts/__tests__/check-host-strip-env-keys-sync\.test\.mjs$"; then
    print_section "[宿主剥离键词表三方对账检查]"
    if [ ! -f "scripts/check-host-strip-env-keys-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-host-strip-env-keys-sync.mjs（宿主剥离键对账检查缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-host-strip-env-keys-sync.mjs; then
        echo -e "${RED}[ERROR] 宿主剥离键词表三方不一致——以 test-guard/host-strip-env-keys.json 登记为准，quality-gates/env-purity 两处消费字面量同批补齐${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 宿主剥离键词表三方对账通过${NC}"
fi

# ============================================================================
# 日志级别词表（LogLevel）单一声明源对拍检查（branch-review G3，2026-12）
#   四文件变更时触发：scripts/check-log-level-ssot.mjs —— 唯一声明源（SDK logger.ts）
#   ↔ HostLogParams.level 引用 ↔ core logger re-export ↔ extension-logger 本地副本
#   （C-ext-04 依赖分层约束免 import，副本由对拍锁）。不设独立 SKIP_* 开关（总开关兜底）。
# ============================================================================

LOG_LEVEL_SSOT_STAGED=$(git diff --cached --name-only -- packages/subagent-engine-sdk/src/logger.ts packages/subagent-engine-sdk/src/protocol/reverse-channels.ts packages/subagent-core/src/core/logger.ts extensions/shared/ext-kit/src/logger/index.ts scripts/check-log-level-ssot.mjs)
if echo "$LOG_LEVEL_SSOT_STAGED" | grep -qE "^packages/subagent-engine-sdk/src/logger\.ts$|^packages/subagent-engine-sdk/src/protocol/reverse-channels\.ts$|^packages/subagent-core/src/core/logger\.ts$|^extensions/shared/ext-kit/src/logger/index\.ts$|^scripts/check-log-level-ssot\.mjs$"; then
    print_section "[日志级别词表 SSOT 对拍检查]"
    if [ ! -f "scripts/check-log-level-ssot.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-log-level-ssot.mjs（日志级别词表对拍检查缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-log-level-ssot.mjs; then
        echo -e "${RED}[ERROR] 日志级别词表 LogLevel 四处声明不一致——按上方 ✗ 明细逐条恢复${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 日志级别词表 SSOT 对拍通过${NC}"
fi

# ============================================================================
# subagent-service 聚合边界检查（H3/R5，subagent-service-decomposition S3 依赖单向）
#   staged 命中六聚合（packages/subagent-core/src/execution/service/）或壳
#   （subagent-service.ts）或检查脚本自身时触发：
#   scripts/check-subagent-service-boundary.mjs —— 三方向检查（聚合→聚合 import
#   清单门 + 环检测 / 聚合→壳 import 禁则 / 跨聚合私有访问 grep 门）+ 支撑文件
#   方向门（service-bootstrap/service-constants，H3/R6 扩）。
#   合法边清单（ALLOWED_EDGES）以符号级精确登记在检查脚本内（现状两条：
#   ResolvedIdentity type-only ×2，依据 D-R4-8；[HISTORICAL] 建立时第三条
#   ENV_SELF_SUBAGENT_ID 常量单向 D-R3-2 已随 R6 常量归位删除）。
#   触发范围并入本路径范围的 staged 删除（pathspec 清单天然含 D）：单独 staged 删除
#   检查脚本也必须触发——下方 [ ! -f ] 存在性检查正是删除场景的防线。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

SUBAGENT_SVC_BOUNDARY_STAGED=$(git diff --cached --name-only -- packages/subagent-core/src/execution/service/ packages/subagent-core/src/execution/subagent-service.ts scripts/check-subagent-service-boundary.mjs)
if echo "$SUBAGENT_SVC_BOUNDARY_STAGED" | grep -qE "^packages/subagent-core/src/execution/service/|^packages/subagent-core/src/execution/subagent-service\.ts$|^scripts/check-subagent-service-boundary\.mjs$"; then
    print_section "[subagent-service 聚合边界检查]"
    if [ ! -f "scripts/check-subagent-service-boundary.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-subagent-service-boundary.mjs（H3/R5 检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-subagent-service-boundary.mjs; then
        echo -e "${RED}[ERROR] subagent-service 聚合边界检查未通过——聚合间协作走壳 deps 注入或显式接口，聚合读壳能力经注入函数非 import（设计 D4）${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] subagent-service 聚合边界检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无 service 聚合/壳变更，跳过 subagent-service 聚合边界检查${NC}"
fi

# ============================================================================
# ============================================================================
# record 持久化写点检查（H4/S4/D7，subagent-record-persistence-consolidation）
#   staged 命中子代理写点载体（packages/subagent-core/src/）、extensions 扫描根
#   全域（extensions/**/src，与检查脚本扫描根对齐）或检查脚本自身时触发：
#   [HISTORICAL] 原触发范围仅 extensions/universal/subagent-workflow/src 一包，触发
#   面外的包（如 session-reader）违规只能延迟暴露（阶段 3 一致性审查 P2）——扩为
#   结构无关的 glob 全域匹配，新增分组/包零维护（同上方 EXTENSION_PKG_FILES
#   两段式改造的教训：禁止与目录结构耦合的清单式写法）。
#   scripts/check-record-write-surface.mjs —— grep 门兜底（R1 七名写函数直调 +
#   R2 subagent-record entry 直写 + R3 workflow-record 三宿主白名单 + R4 v1 派生器
#   + R5 v1 快照载荷 + R6 死字节 + R7 .events 直写，七族规则与脚本头注释/OK 输出
#   同口径）。一级拦截 = eslint
#   no-restricted-imports（eslint.config.mjs subagent-core 块，模块边界级）；
#   本门拦的是 import 层拦不住的类方法调用（ManifestStore.writeManifest）与
#   字面量写形态。触发范围并入本路径范围的 staged 删除（pathspec 清单天然含 D）：
#   单独 staged 删除检查脚本也必须触发——下方 [ ! -f ] 存在性检查正是删除场景
#   的防线。不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

RECORD_WRITE_SURFACE_STAGED=$(git diff --cached --name-only -- packages/subagent-core/src/ ':(glob)extensions/**/src/**' scripts/check-record-write-surface.mjs)
if echo "$RECORD_WRITE_SURFACE_STAGED" | grep -qE "^packages/subagent-core/src/|^extensions/.*/src/|^scripts/check-record-write-surface\.mjs$"; then
    print_section "[子代理持久化写点检查]"
    if [ ! -f "scripts/check-record-write-surface.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-record-write-surface.mjs（H4/U5 检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-record-write-surface.mjs; then
        echo -e "${RED}[ERROR] 子代理持久化写点检查未通过——store 外子代理写点直写，按上方 ✗ 明细与 Recovery 指引改调 SubagentStore 意图原语${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 子代理持久化写点检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无子代理写点载体变更，跳过子代理持久化写点检查${NC}"
fi

# ============================================================================
# 改名冻结白名单检查（scripts/check-rename-freeze.mjs，B0）
#   subagent/workflow 域 22 条「不可改名项」（customType / 事件名 / sidecar 扩展名 /
#   manifest 键 / 工具名 / engine wire 字段 / env 键 / 读容忍字段等）逐条验证冻结名
#   字仍在锚点。登记表即文档（FROZEN_ITEMS 每条携带 why + 迁移方案），后续改名
#   批次（B1+）一律绕开冻结项；动到冻结名字或锚点漂移未登记即红。
#   触发范围：冻结锚点所在的包目录 staged 变更（subagent-core / shared /
#   extension-protocol / subagent-engine-sdk / runtime session 服务层 /
#   session-reader 与 subagent-workflow 扩展）+ 检查脚本自身（含 staged 删除——
#   删除检查脚本也必须触发，同 record-write-surface 段惯例）。全量锚点存在性
#   判定，不依赖 staged 上下文；CI invariants 面全量兜底。不设独立 SKIP_* 开关
#   （R1 后惯例，SKIP_ALL_CHECKS 总开关兜底）。
# ============================================================================
RENAME_FREEZE_STAGED=$(git diff --cached --name-only -- packages/subagent-core/src/ packages/shared/src/ packages/extension-protocol/src/ packages/subagent-engine-sdk/src/ ':(glob)packages/runtime/src/services/session/**' ':(glob)packages/runtime/src/services/workflow-next/**' ':(glob)extensions/universal/session/src/reader/**' ':(glob)extensions/universal/subagent-workflow/src/**' scripts/check-rename-freeze.mjs)
if echo "$RENAME_FREEZE_STAGED" | grep -qE "^packages/(subagent-core|shared|extension-protocol|subagent-engine-sdk)/src/|^packages/runtime/src/services/(session|workflow-next)/|^extensions/universal/(session|subagent-workflow)/src/|^scripts/check-rename-freeze\.mjs$"; then
    print_section "[改名冻结白名单检查]"
    if [ ! -f "scripts/check-rename-freeze.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-rename-freeze.mjs（B0 检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-rename-freeze.mjs; then
        echo -e "${RED}[ERROR] 改名冻结白名单检查未通过——冻结名字不得改名/删除；锚点漂移按恢复动作更新登记表路径${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 改名冻结白名单检查通过（22 条冻结项）${NC}"
else
    echo -e "${GREEN}[OK] 无冻结锚点载体变更，跳过改名冻结白名单检查${NC}"
fi

# ============================================================================
# subagent 组身份契约检查（scripts/check-subagent-group-contract.mjs，M1）
#   groupId 登记表机器检查：字段只允许出现在四处声明域（identity / 事件 / manifest /
#   读模型，DECLARATION_SITES）及单源管线透传位（PLUMBING_SITES）；声明形态锁定 G2
#   单值可选 string；subagent-created 事件写入唯一宿主锁定 G1（创建期一次写入）。
#   登记表即文档（每条携带承载语义），M2 接行为时必须显式扩表——把「M1 无行为」
#   从口头承诺变成机器判定。规则本体 = 脚本头注释 + 登记表字段，无平行规约文档。
#   触发范围：登记表锚点所在包目录 staged 变更（subagent-core / shared / runtime
#   session 投影层 / extensions 源码）+ 检查脚本自身（含 staged 删除——删除检查
#   脚本也必须触发，同 record-write-surface 段惯例）。全量锚点存在性判定，不依赖
#   staged 上下文；CI invariants 面全量兜底。不设独立 SKIP_* 开关（R1 后惯例，
#   SKIP_ALL_CHECKS 总开关兑底）。
# ============================================================================
GROUP_CONTRACT_STAGED=$(git diff --cached --name-only -- packages/subagent-core/src/ packages/shared/src/ ':(glob)packages/runtime/src/services/session/**' ':(glob)extensions/**/src/**' scripts/check-subagent-group-contract.mjs)
if echo "$GROUP_CONTRACT_STAGED" | grep -qE "^packages/(subagent-core|shared)/src/|^packages/runtime/src/services/session/|^extensions/.*/src/|^scripts/check-subagent-group-contract\.mjs$"; then
    print_section "[subagent 组身份契约检查]"
    if [ ! -f "scripts/check-subagent-group-contract.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-subagent-group-contract.mjs（M1 检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-subagent-group-contract.mjs; then
        echo -e "${RED}[ERROR] subagent 组身份契约检查未通过——groupId 白名单外出现 / 声明形态破坏 / 帧写点漂移，按上方 ✗ 明细与恢复动作处理${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] subagent 组身份契约检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无组身份锚点载体变更，跳过 subagent 组身份契约检查${NC}"
fi

# ============================================================================
# 系统消息接入契约检查（scripts/check-system-notice-contract.mjs）
#   触发范围：extensions/**（含 shared）/ packages/subagent-core/src 与登记表本体
#   （packages/extension-protocol/src/system-notices/registry.ts）及其 barrel 再导出
#   （packages/extension-protocol/src/index.ts——登记表符号的对外出口，漏它则「改导出面
#   令消费侧 import 断链」不进本门）的 staged 变更。
#   规则本体不在文档里：登记表文件头 + 每项字段注释即规范（写侧通道三分、可见性、
#   长度纪律、新增步骤）；本门只把「没按规范接」变红（未登记 customType / user 行走
#   延迟通道 / agent 通道漏成可见 / 结果语义双重可见 / 登记表自身重复键与字段缺失）。
#   不设独立 SKIP_* 开关（R1 后惯例，SKIP_ALL_CHECKS 总开关兜底）。
# ============================================================================
SYSTEM_NOTICE_STAGED=$(git diff --cached --name-only -- ':(glob)extensions/**' ':(glob)packages/subagent-core/src/**' ':(glob)packages/extension-protocol/src/system-notices/**' ':(glob)packages/extension-protocol/src/index.ts' scripts/check-system-notice-contract.mjs)
if echo "$SYSTEM_NOTICE_STAGED" | grep -qE "^extensions/|^packages/subagent-core/src/|^packages/extension-protocol/src/system-notices/|^packages/extension-protocol/src/index\.ts$|^scripts/check-system-notice-contract\.mjs$"; then
    print_section "[系统消息接入契约检查]"
    if [ ! -f "scripts/check-system-notice-contract.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-system-notice-contract.mjs（契约门缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-system-notice-contract.mjs; then
        echo -e "${RED}[ERROR] 系统消息接入契约检查未通过——按上方 ✗ 明细与 Recovery 指引改${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 系统消息接入契约检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无系统消息载体变更，跳过系统消息接入契约检查${NC}"
fi

# 文档-代码符号漂移检查（C-proc-10）
#   触发范围：映射设计文档（docs/design/）/ update 源码模块 / 检查脚本及其单测 /
#   TEST-STRATEGY.md / docs/testing/，加任意源码文件（.ts/.tsx/.mts/.cts/.mjs/
#   .cjs/.js/.vue，第三检查的扫描对象）与任意 .md（含 staged 删除——文档删除
#   提交触发第三检查全仓扫描）：
#   scripts/check-doc-symbol-drift.mjs 三项检查：
#   ① 符号漂移：TypeScript AST 提取源码符号表 × 设计文档反引号符号候选，
#     文档引用已删除/改名符号即拦截（[HISTORICAL] 2026-08-31 update 路径常量
#     函数化后 3 处旧常量引用悬空，靠对抗审查才抓出）；
#   ② 路径存在性：活跃测试文档反引号内仓库路径逐一核对磁盘；
#   ③ [G5] 源码注释内 docs 引用存在性：staged 源码/测试文件注释中的
#     docs/<path> 相对引用与 <文档名>.md 裸文件名引用，目标不存在即拦截
#     （staged 含 .md 删除时扩为全仓扫描——被删文档可能被任意源码注释引用）。
#     起因 2026-09-17：panel-view-derivation 族等注释引用已删除设计文档悬空存活，
#     无任何机器信号。历史性提及（同行标注「已删除，git 可追溯」等）豁免，
#     其余走脚本内 COMMENT_DOC_REF_EXEMPT 登记。
#   检查脚本或其单测 staged 时同跑 vitest 单测（e2e-map 段同款惯例）。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

DOC_SYMBOL_STAGED=$(git diff --cached --name-only -- docs/design/ apps/electron/main/update/ scripts/check-doc-symbol-drift.mjs scripts/__tests__/check-doc-symbol-drift.test.mjs TEST-STRATEGY.md docs/testing/ '*.ts' '*.tsx' '*.mts' '*.cts' '*.mjs' '*.cjs' '*.js' '*.vue' '*.md')
if echo "$DOC_SYMBOL_STAGED" | grep -qE "^docs/design/|^apps/electron/main/update/|^scripts/check-doc-symbol-drift\.mjs$|^scripts/__tests__/check-doc-symbol-drift\.test\.mjs$|^TEST-STRATEGY\.md$|^docs/testing/|\.(ts|tsx|mts|cts|mjs|cjs|js|vue|md)$"; then
    print_section "[文档-代码符号漂移检查]"
    if [ ! -f "scripts/check-doc-symbol-drift.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-doc-symbol-drift.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-doc-symbol-drift.mjs; then
        echo -e "${RED}[ERROR] 文档符号/路径漂移或源码注释悬空 docs 引用——按上方 ✗ 明细与恢复动作修正后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 文档-代码符号一致性通过${NC}"
    if echo "$DOC_SYMBOL_STAGED" | grep -qE "^scripts/check-doc-symbol-drift\.mjs$|^scripts/__tests__/check-doc-symbol-drift\.test\.mjs$"; then
        echo -e "${BLUE}[INFO] 运行 doc-symbol-drift 检查逻辑单测...${NC}"
        if ! npx vitest run scripts/__tests__/check-doc-symbol-drift.test.mjs --silent; then
            echo -e "${RED}[ERROR] check-doc-symbol-drift 单测失败——按上方失败明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
        echo -e "${GREEN}[OK] doc-symbol-drift 检查单测通过${NC}"
    fi
else
    echo -e "${GREEN}[OK] 无设计文档/源码注释检查范围变更，跳过文档符号漂移检查${NC}"
fi

# ============================================================================
# holder 判定器保护检查（C-proc-33）
#   scripts/compat/probe/static-scan.mjs 是 C-proc-33 的机器执行面，射程两段：
#   ① 判定器「零 pi 词汇 / 零墙钟」：scripts/compat 根级生产 .mjs（probe/fixtures
#      探针资产不入射程）；
#   ② holder「不解析 pi 协议 / 无墙钟判死」：apps/electron/main/holder/** 生产 .ts
#      （排除 __tests__）+ runtime holder-socket.ts / holder-process.ts；登记型
#      时间戳（子代理 / pid 文件元数据）经脚本内 HOLDER_DATE_NOW_ALLOW 逐行锚定豁免，
#      锚漂移即红强制重审。rpc-client.ts 是 pi 协议合法消费方，不入②。
#   未挂执行点时该登记形同虚设（prune P14 实测），故按改动路径触发：
#   scripts/compat/** 或 holder / pi 边界源码变更时跑一次静态扫描。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

COMPAT_GUARD_STAGED=$(git diff --cached --name-only -- scripts/compat/ apps/electron/main/holder/ packages/runtime/src/infra/pi/)
if [ -n "$COMPAT_GUARD_STAGED" ]; then
    print_section "[holder 判定器保护检查]"
    if [ ! -f "scripts/compat/probe/static-scan.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/compat/probe/static-scan.mjs（保护检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/compat/probe/static-scan.mjs; then
        echo -e "${RED}[ERROR] 判定器/holder 静态保护检查失败——按上方明细修正后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] holder 判定器保护检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无 compat/holder 变更，跳过判定器保护检查${NC}"
fi

# ============================================================================
# custom 负载契约双门检查（C-ext-33，ADR-0201 产出断言面）
#   C-ext-33 在 constraints.json 登记了两个 machine 执行点，此前全仓零调用方——
#   「登记 machine 而无调用方」即 core 域边界 gate 段（C-state-04，2026-09-20 R1）
#   同款缺陷形态：红灯不拦截提交，声明与磁盘事实漂移。按改动路径触发：
#   ① contracts-index-sync.mjs：CONTRACTS 登记表 ↔ 磁盘契约文件 ↔ 全仓生产码
#      customType 字面量三方对账（unsynced=0 门禁——新增 customType 必先登记，
#      否则产出点直写静默入 transcript）；
#   ② producer-assert.mjs：断言面自检探针（合法载荷放行 / 非法载荷
#      COMPAT_PRODUCER_SCHEMA_VIOLATION / 未登记 customType COMPAT_NO_SCHEMA /
#      根 barrel re-export 同源）。契约源是 .ts（相对 import 无扩展名），裸 node
#      ESM 拒解析，两脚本均经 tsx/esm api tsImport 加载契约源。
#   触发范围 = constraints.json / extension-protocol contracts / extensions 生产码
#   / 两探针自身（C-ext-33 scope = extensions/** + contracts/**）。CI 面在
#   invariants job 同源直调（无 staged 上下文即全量等价拦截）。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兑底）。
# ============================================================================

CONTRACT_SYNC_STAGED=$(git diff --cached --name-only -- docs/constraints.json packages/extension-protocol/src/contracts/ extensions/ scripts/compat/probe/contracts-index-sync.mjs scripts/compat/probe/producer-assert.mjs)
if [ -n "$CONTRACT_SYNC_STAGED" ]; then
    print_section "[custom 负载契约双门检查（C-ext-33）]"
    if [ ! -f "scripts/compat/probe/contracts-index-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/compat/probe/contracts-index-sync.mjs（契约对账脚本被删除）${NC}"
        exit 1
    fi
    if [ ! -f "scripts/compat/probe/producer-assert.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/compat/probe/producer-assert.mjs（断言探针被删除）${NC}"
        exit 1
    fi
    if ! node scripts/compat/probe/contracts-index-sync.mjs .; then
        echo -e "${RED}[ERROR] 契约登记表失同步（unsynced>0）——按上方明细同 commit 登记新 customType 到 CONTRACTS 后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    if ! node scripts/compat/probe/producer-assert.mjs .; then
        echo -e "${RED}[ERROR] 契约断言面自检失败——extension-protocol assert/barrel 行为与 C-ext-33 契约漂移，按上方断言明细修正后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] custom 负载契约双门通过（登记表同步 + 断言面自检）${NC}"
else
    echo -e "${GREEN}[OK] 无契约登记/扩展生产码变更，跳过契约双门检查${NC}"
fi

# ============================================================================
# 引擎开发指南契约映射检查（docs/extensions/subagents/engine-development-guide.md §12 待建检查行落地）
#   staged 命中指南或其映射源（errors.ts / error-codes.ts / engine-manifest.ts /
#   contract-types.ts）或检查脚本自身时触发：scripts/check-guide-contract-projection.mjs
#   ——指南 §3 能力位表 / §4 两层词表 ↔ 源码词表映射一致性（引擎子进程域，2026-09-18
#   引擎开发指南立项时同步落地）。
#   契约源码 staged 而指南未同批 staged → 软提示（AGENT SMELL：语义漂移机器不可判，
#   靠 AGENTS.md 主题索引「更新触发」义务 + 提示兜底；误报率数据出来前不收紧为硬门）。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

GUIDE_PROJECTION_STAGED=$(git diff --cached --name-only -- docs/extensions/subagents/engine-development-guide.md packages/subagent-core/src/execution/engine/common/errors.ts packages/subagent-engine-sdk/src/protocol/error-codes.ts packages/subagent-core/src/execution/engine/engine-manifest.ts packages/subagent-engine-sdk/src/protocol/contract-types.ts packages/zcode-subagent-cli/package.json packages/zcode-subagent-cli/src/zcode-engine.ts scripts/check-guide-contract-projection.mjs)
if echo "$GUIDE_PROJECTION_STAGED" | grep -qE "^docs/extensions/subagents/engine-development-guide\.md$|^packages/subagent-core/src/execution/engine/common/errors\.ts$|^packages/subagent-engine-sdk/src/protocol/error-codes\.ts$|^packages/subagent-core/src/execution/engine/engine-manifest\.ts$|^packages/subagent-engine-sdk/src/protocol/contract-types\.ts$|^packages/zcode-subagent-cli/package\.json$|^packages/zcode-subagent-cli/src/zcode-engine\.ts$|^scripts/check-guide-contract-projection\.mjs$"; then
    print_section "[引擎指南契约映射检查]"
    if [ ! -f "scripts/check-guide-contract-projection.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-guide-contract-projection.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-guide-contract-projection.mjs; then
        echo -e "${RED}[ERROR] 指南契约表与源码词表映射失同步——按上方 ✗ 明细同 commit 更新指南（更新触发义务见根 AGENTS.md 主题索引）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 引擎指南契约映射一致${NC}"
    if echo "$GUIDE_PROJECTION_STAGED" | grep -qE "^packages/subagent-core/src/execution/engine/common/errors\.ts$|^packages/subagent-engine-sdk/src/protocol/error-codes\.ts$|^packages/subagent-core/src/execution/engine/engine-manifest\.ts$|^packages/subagent-engine-sdk/src/protocol/contract-types\.ts$|^packages/zcode-subagent-cli/package\.json$|^packages/zcode-subagent-cli/src/zcode-engine\.ts$" \
        && ! echo "$GUIDE_PROJECTION_STAGED" | grep -q "^docs/extensions/subagents/engine-development-guide\.md$"; then
        echo -e "${BLUE}[INFO] 引擎契约范围源码已变更且指南未同批 staged——核对 docs/extensions/subagents/engine-development-guide.md 是否需同步（更新触发义务见根 AGENTS.md 主题索引行；纯实现改动可忽略本提示）${NC}"
    fi
else
    echo -e "${GREEN}[OK] 无引擎契约范围/指南变更，跳过引擎指南契约映射检查${NC}"
fi

# ============================================================================
# 消息流滚动跟随链路检查（约束 C-state-11，chat-pin-bottom-fix §4.4 护栏⑤）
#   staged 命中跟随链路（composables/panel/ 或 MessageStream.vue）或检查脚本自身时触发：
#   scripts/check-scroll-follow.mjs —— ① 跟随链路内 scrollToIndex 只许白名单
#   （useVirtuaFollow 唯一原语 / useMessageStreamRail rail 导航）② packages/renderer/src
#   禁 findItemIndex(...scrollSize 模式（排除 __tests__ 与 *.test.ts，注释行豁免）。
#   [顺序依赖] M1（U1 索引直取 + D6 vlistBottom 修正）把禁用模式归零后 M2 才挂接
#   （设计 §4.4⑤ 顺序依赖声明；检查防复发而非清存量）。
#   触发范围在主 STAGED_FILES 外并入本路径范围的 staged 删除（pathspec 清单天然含 D）：
#   单独 staged 删除检查脚本也必须触发，存在性检查正是删除场景防线。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

SCROLL_FOLLOW_STAGED=$(git diff --cached --name-only -- packages/renderer/src/composables/panel/ packages/renderer/src/components/panel/MessageStream.vue scripts/check-scroll-follow.mjs)
if echo "$SCROLL_FOLLOW_STAGED" | grep -qE "^packages/renderer/src/composables/panel/|^packages/renderer/src/components/panel/MessageStream\.vue$|^scripts/check-scroll-follow\.mjs$"; then
    print_section "[消息流滚动跟随链路检查]"
    if [ ! -f "scripts/check-scroll-follow.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-scroll-follow.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-scroll-follow.mjs; then
        echo -e "${RED}[ERROR] 滚动跟随链路检查失败——按上方 ✗ 明细与 [FIX] 指引修复后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 滚动跟随链路检查通过（C-state-11）${NC}"
else
    echo -e "${GREEN}[OK] 无跟随链路变更，跳过滚动跟随检查${NC}"
fi

# ============================================================================
# 测试 flake 卫生检查（F5 no-bail + F3 递归删除重试）
#   [HISTORICAL] 一族「测试自身引入的满载 flake」中两类静态可检模式：
#     F5 - 根 package.json scripts.test 缺 --no-bail：pnpm 递归 first-fail 即中止
#         尾部包执行，一次 flake 只暴露首个失败包，掩盖失败全貌（commit b7ec0298a）。
#     F3 - 测试内 recursive 删除缺 maxRetries：teardown 递归删除与在途异步写竞争，
#         满载下 ENOTEMPTY 满载 flake（commit d9ad39cb8）。
#   F5 每次提交都跑（读一个 json，成本 ~0）；F3 仅 staged 命中测试文件 pattern
#   （/test/、/__tests__/、.test.ts、.test.mjs、.spec.ts，排除 node_modules）时扫描，
#   checker 内部按同一 pattern 过滤，无命中零成本。不设独立 SKIP_* 开关
#   （R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

FLAKE_HYGIENE_CHECKER=".githooks/check_test_flake_hygiene.py"
TEST_FILE_STAGED=$(echo "$STAGED_FILES" | grep -E "(/test/|/__tests__/|\.test\.(ts|mjs)|\.spec\.ts$)" | grep -v "node_modules" || true)

print_section "[测试 flake 卫生检查]"
if [ ! -f "$FLAKE_HYGIENE_CHECKER" ]; then
    echo -e "${RED}[ERROR] 找不到检查脚本 $FLAKE_HYGIENE_CHECKER${NC}"
    exit 1
fi
if [ -n "$TEST_FILE_STAGED" ]; then
    echo -e "${BLUE}[INFO] staged 含测试文件，同时扫描 recursive 删除 maxRetries 规则...${NC}"
fi
# if ! 形态跑 checker：set -e 下非零退出会先于 EXIT_CODE=$? 捕获终止本 hook
if ! python3 "$FLAKE_HYGIENE_CHECKER"; then
    echo ""
    echo -e "${RED}[ERROR] 测试 flake 卫生检查失败${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi
echo -e "${GREEN}[OK] 测试 flake 卫生检查通过${NC}"

# ============================================================================
# 单测层极端形态静态检查（判据权威 = docs/TEST-STRATEGY.md「新写测试判据」节）
#   扫描四类信号：X1 真子进程调用未挂集成门控 / X2 显式 timeout ≥5000ms /
#   X3 waitFor 显式 timeout ≥1000ms / X4 performance.now 断言素材。豁免 =
#   检查器内 EXEMPT 表（存量登记 + 合法例外，逐条带理由）。结果侧兜底 = CI
#   慢用例门禁 scripts/check-slow-tests.mjs。不设独立 SKIP_* 开关（R1 后惯例，
#   总开关 SKIP_ALL_CHECKS 兜底）。
#   预筛取消（F6'.1 / P1-6）：shell 侧旧正则漏新后缀（.spec.mjs / .test.tsx 等），
#   且「无测试文件 staged」时不调检查器 → staged helper 的反向引用链扫描成死
#   代码。现无条件调用，检查器 hook 模式（无参）自行取 staged 清单并按测试文件
#   判定常量分区（排除 e2e/ 层与 node_modules），空跑实测 0.04-0.06s。
# ============================================================================

TEST_EXTREMES_CHECKER=".githooks/check-test-extremes.mjs"

print_section "[单测层极端形态检查]"
if [ ! -f "$TEST_EXTREMES_CHECKER" ]; then
    echo -e "${RED}[ERROR] 找不到检查脚本 $TEST_EXTREMES_CHECKER${NC}"
    exit 1
fi
# if ! 形态跑 checker：set -e 下非零退出会先于 EXIT_CODE=$? 捕获终止本 hook
if ! node "$TEST_EXTREMES_CHECKER"; then
    echo ""
    echo -e "${RED}[ERROR] 单测层极端形态检查失败${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi
echo -e "${GREEN}[OK] 单测层极端形态检查通过${NC}"

# ============================================================================
# 真测 map 一致性检查（P6 @real-impl 注解 ↔ docs/testing/real-tests-map.json）
#   staged 命中 packages/runtime/ 下 .test.ts、runtime vitest.config.ts、真测工具链
#   脚本（gen/check/select/lib）或 map 本体时触发：node scripts/check-real-tests-map.mjs
#   ——注解路径存在性 / 静态 import 闭包覆盖 / 隔离层反向覆盖 / 漏注解 / map 漂移。
#   runtime 生产源码（非测试、非 __tests__/）变更时额外打印选测提示（不阻断）：
#   node scripts/select-real-tests.mjs --base main 或 pnpm test:real。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

REAL_TESTS_MAP_STAGED=$(git diff --cached --name-only -- packages/runtime docs/testing/real-tests-map.json scripts/gen-real-tests-map.mjs scripts/check-real-tests-map.mjs scripts/select-real-tests.mjs scripts/lib/real-tests-core.mjs)
if echo "$REAL_TESTS_MAP_STAGED" | grep -qE '^packages/runtime/.*\.test\.ts$|^packages/runtime/vitest\.config\.ts$|^scripts/gen-real-tests-map\.mjs$|^scripts/check-real-tests-map\.mjs$|^scripts/select-real-tests\.mjs$|^scripts/lib/real-tests-core\.mjs$|^docs/testing/real-tests-map\.json$'; then
    print_section "[真测 map 一致性检查]"
    if [ ! -f "scripts/check-real-tests-map.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-real-tests-map.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-real-tests-map.mjs; then
        echo -e "${RED}[ERROR] 真测 map 一致性检查失败——@real-impl 注解与 docs/testing/real-tests-map.json 不一致，按上方明细修正（或运行 node scripts/gen-real-tests-map.mjs 重生成）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 真测 map 一致性检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无真测相关变更，跳过真测 map 一致性检查${NC}"
fi

REAL_IMPL_SRC_STAGED=$(git diff --cached --name-only -- packages/runtime/src)
if echo "$REAL_IMPL_SRC_STAGED" | grep -qE '^packages/runtime/src/' && echo "$REAL_IMPL_SRC_STAGED" | grep -qvE '/__tests__/|\.test\.|\.spec\.'; then
    echo -e "${BLUE}[INFO] 真实现变更：可运行 node scripts/select-real-tests.mjs --base main 查看应跑真测，或 pnpm test:real 跑全量（仅提示，不阻断）${NC}"
fi

# ============================================================================
# Provider 凭据读取单通道检查（C-proc-14/15，catalog-provider-field-authority §3.3 D3/D6）
#   packages/runtime/src 有变更时触发：scripts/check-provider-credential-reads.mjs
#   检查 A——凭据直查禁令（getApiKeyForProvider / readAuthCredentials /
#   getProviderConfig(...).apiKey，白名单 = resolver 唯一通道本体）；检查 B——
#   upsertProvider 直调清单（白名单 = 写入载体 / importer / 迁移链 / IConfigStore
#   实现，堵防线载体被旁路的复发通道）。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

PROVIDER_CRED_READS_CHECKER="scripts/check-provider-credential-reads.mjs"

if echo "$STAGED_FILES" | grep -q "^$RUNTIME_SRC/"; then
    print_section "[Provider 凭据读取单通道检查]"
    echo -e "${BLUE}[INFO] runtime 源码有变更，扫描凭据直查与 upsertProvider 直调...${NC}"

    if [ ! -f "$PROVIDER_CRED_READS_CHECKER" ]; then
        echo -e "${RED}[ERROR] 找不到 $PROVIDER_CRED_READS_CHECKER${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi

    node "$PROVIDER_CRED_READS_CHECKER"
    EXIT_CODE=$?

    if [ $EXIT_CODE -ne 0 ]; then
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
else
    echo -e "${GREEN}[OK] runtime 源码无变更，跳过 Provider 凭据读取检查${NC}"
fi

# ============================================================================
# 数据布局字面量检查（C-pi-14，设计 §10 U18）
#   staged 命中检查范围（packages/ apps/ scripts/ 源码 + AGENTS.md +
#   docs/TROUBLESHOOTING.md + 检查脚本自身）时触发：
#   scripts/check-layout-literals.mjs —— 旧布局 pi/ 兄弟层字面量（join 形态
#   'pi','agent'|'sessions' 与路径形态 pi/agent|pi/sessions，显式排除 .pi 前缀）
#   回流即拦截。合法持有（bundled 资源布局/迁移语义/历史证据）集中登记在
#   检查的 LAYOUT_LITERAL_EXEMPT 常量表（file 级 + 理由）。
#   全量扫描毫秒级，无增量模式。不设独立 SKIP_* 开关（R1 后惯例，总开关兜底）。
# ============================================================================

LAYOUT_STAGED=$(git diff --cached --name-only -- packages/ apps/ scripts/ AGENTS.md docs/TROUBLESHOOTING.md scripts/check-layout-literals.mjs)
if echo "$LAYOUT_STAGED" | grep -qE "^(packages/|apps/|scripts/)|^AGENTS\.md$|^docs/TROUBLESHOOTING\.md$"; then
    print_section "[数据布局字面量检查]"
    if [ ! -f "scripts/check-layout-literals.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-layout-literals.mjs（C-pi-14 检查交付物缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-layout-literals.mjs; then
        echo -e "${RED}[ERROR] 数据布局字面量检查未通过——旧布局 pi/ 兄弟层引用回流（C-pi-14），按上方 ✗ 明细与恢复动作处理${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 数据布局字面量检查通过（C-pi-14）${NC}"
else
    echo -e "${GREEN}[OK] 无检查范围变更，跳过数据布局字面量检查${NC}"
fi

# ============================================================================
# e2e-map SSOT 结构校验（e2e 感知机制，消费方 scripts/select-affected-e2e.mjs）
#   staged 命中登记表（docs/testing/e2e-map.json）/ 两个调度脚本 / 其单测 / 任一测试文件时触发：
#   ① node scripts/validate-e2e-map.mjs —— 结构校验 + asset 磁盘存在强校验
#     （幽灵资产/死锚点/非法枚举拦在提交前；测试文件改名/删除会让 asset 悬空，故测试文件
#     staged 也触发结构校验）；
#   ② npx vitest run scripts/__tests__/select-affected-e2e.test.mjs --silent ——
#     select 的 diff→rules 匹配逻辑回归（命中/不命中/多 glob/删除文件/--check 语义；
#     仅登记表/脚本/其单测 staged 时跑，普通测试文件提交不付 vitest 启动成本）。
#   触发范围并入本路径范围的 staged 删除（pathspec 清单天然含 D）：单独 staged 删除
#   检查脚本也必须触发，下方 [ ! -f ] 存在性检查正是删除场景的防线。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

E2E_MAP_STAGED=$(git diff --cached --name-only -- docs/testing/e2e-map.json scripts/select-affected-e2e.mjs scripts/validate-e2e-map.mjs scripts/__tests__/select-affected-e2e.test.mjs scripts/__tests__/validate-e2e-map.test.mjs)
E2E_MAP_STRUCT_TRIGGER=$(echo "$STAGED_FILES" | grep -E "^docs/testing/e2e-map\.json$|^scripts/(select-affected-e2e|validate-e2e-map)\.mjs$|(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$)" || true)
if [ -n "$E2E_MAP_STRUCT_TRIGGER" ]; then
    print_section "[e2e-map SSOT 结构校验]"
    if [ ! -f "scripts/validate-e2e-map.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/validate-e2e-map.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/validate-e2e-map.mjs; then
        echo -e "${RED}[ERROR] docs/testing/e2e-map.json 结构校验失败——按上方明细修正登记后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    if echo "$E2E_MAP_STAGED" | grep -qE "^docs/testing/e2e-map\.json$|^scripts/select-affected-e2e\.mjs$|^scripts/validate-e2e-map\.mjs$|^scripts/__tests__/select-affected-e2e\.test\.mjs$|^scripts/__tests__/validate-e2e-map\.test\.mjs$"; then
        echo -e "${BLUE}[INFO] 运行 select-affected-e2e 匹配逻辑与 run 命令 env 口径检查单测...${NC}"
        if ! npx vitest run scripts/__tests__/select-affected-e2e.test.mjs scripts/__tests__/validate-e2e-map.test.mjs --silent; then
            echo -e "${RED}[ERROR] select-affected-e2e / validate-e2e-map 单测失败——按上方失败明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
    echo -e "${GREEN}[OK] e2e-map SSOT 结构校验通过${NC}"
else
    echo -e "${GREEN}[OK] 无 e2e-map 相关变更，跳过 e2e-map 结构校验${NC}"
fi

# ============================================================================
# e2e 防漏登记门禁（--staged）：暂存文件落在 e2e-map 看护目录内但无任何 rule 覆盖 → 拦截
#   防的形态：新增 e2e 测试/资产文件但漏改 e2e-map.json——上方结构校验段只在登记表自身
#   被 staged 时触发，拦不住这个形态（登记表没动 → 条件不满足 → 什么都不查）。
#   无条件运行：watched roots 的并集只存在于 e2e-map.json（脚本内 watchedRoots 推导），
#   bash 侧复刻目录判断必然漂移成第二份事实源；非看护文件的提交脚本零命中静默通过。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

if [ ! -f "scripts/select-affected-e2e.mjs" ]; then
    echo -e "${RED}[ERROR] 找不到 scripts/select-affected-e2e.mjs（检查脚本被删除）${NC}"
    exit 1
fi
if ! node scripts/select-affected-e2e.mjs --staged; then
    echo -e "${RED}[ERROR] e2e 防漏登记未通过——按上方明细在 docs/testing/e2e-map.json 登记后重试提交${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi

# ============================================================================
# shared 模块准入检查（D14 配套；CI invariants shared-admission 步的提交期触发面）
#   staged 命中 packages/shared/src / 两份判据登记 / 检查脚本 / 其单测时触发：
#   node scripts/check-shared-module-admission.mjs（全仓模式，<1s）——依赖方向 +
#   node 内置禁令 + 登记完备双向对账。v0.13.8 发布线实证该门此前只在 CI 跑
#   （remote-link.ts 漏登记 purpose 到 PR CI 才红）；本段把拦截前移到提交期，
#   premerge 侧由 pr-pre-merge.sh 的 shared-admission 步兜底（同一命令同源）。
#   触发范围并入本路径范围的 staged 删除（pathspec 清单天然含 D）：单独 staged
#   删除检查脚本也必须触发，下方 [ ! -f ] 存在性检查正是删除场景的防线。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

SHARED_ADMISSION_STAGED=$(git diff --cached --name-only -- packages/shared/src scripts/shared-module-registry.json scripts/shared-node-builtin-rules.json scripts/check-shared-module-admission.mjs scripts/__tests__/check-shared-module-admission.test.mjs)
if echo "$SHARED_ADMISSION_STAGED" | grep -qE "^packages/shared/src/|^scripts/shared-module-registry\.json$|^scripts/shared-node-builtin-rules\.json$|^scripts/check-shared-module-admission\.mjs$|^scripts/__tests__/check-shared-module-admission\.test\.mjs$"; then
    print_section "[shared 模块准入检查]"
    if [ ! -f "scripts/check-shared-module-admission.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-shared-module-admission.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-shared-module-admission.mjs; then
        echo -e "${RED}[ERROR] shared 模块准入检查未通过——按上方明细处置（补 scripts/shared-module-registry.json 的 purpose 登记或修依赖方向/内置禁令违规）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] shared 模块准入检查通过${NC}"
else
    echo -e "${GREEN}[OK] 无 shared 准入相关变更，跳过 shared 模块准入检查${NC}"
fi

# ============================================================================
# CI 门禁覆盖对账（D1）：staged 命中 ci.yml / 登记表 / 检查脚本 / 其单测时触发
#   node scripts/check-ci-gate-parity.mjs——解析 ci.yml 全部带 run: 的步骤对照
#   scripts/ci-gate-parity.json（local surfaces 锚点 / ci-only+理由 / infra /
#   aggregate），双向差集 + 锚点失配即红，防「CI 加门本地面不跟」的面差复发。
#   CI 侧等价拦截点 = invariants job ci-gate-parity 步；premerge 兜底步同名。
# ============================================================================
CI_GATE_PARITY_STAGED=$(git diff --cached --name-only -- .github/workflows/ci.yml scripts/check-ci-gate-parity.mjs scripts/ci-gate-parity.json scripts/__tests__/check-ci-gate-parity.test.mjs)
if echo "$CI_GATE_PARITY_STAGED" | grep -qE "^\.github/workflows/ci\.yml$|^scripts/check-ci-gate-parity\.mjs$|^scripts/ci-gate-parity\.json$|^scripts/__tests__/check-ci-gate-parity\.test\.mjs$"; then
    print_section "[CI 门禁覆盖对账]"
    if [ ! -f "scripts/check-ci-gate-parity.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-ci-gate-parity.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-ci-gate-parity.mjs; then
        echo -e "${RED}[ERROR] CI 门禁覆盖对账未通过——按上方明细同步 scripts/ci-gate-parity.json 登记后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] CI 门禁覆盖对账通过${NC}"
else
    echo -e "${GREEN}[OK] 无 CI 门禁面相关变更，跳过覆盖对账${NC}"
fi

# ============================================================================
# fs 池登记表漂移检查（CI invariants 同源直调；缺口候选收编 2026-12-05）
#   无条件运行（实测 ~0.1s，与 CI 全量核对同语义）：磁盘 mkdtemp 闭包与登记表双向
#   对账，新增池测试文件漏登记 / 登记过期即红——防真 fs 用例回流默认单测（「单测只留
#   mock 型」裁决的登记侧机器门）。无条件 = 不设触发面漏网（新增池文件而登记表未
#   staged 的形态照样拦）。
# ============================================================================
print_section "[fs 池登记表漂移检查]"
if [ ! -f "scripts/check-integration-fs-pool.mjs" ]; then
    echo -e "${RED}[ERROR] 找不到 scripts/check-integration-fs-pool.mjs（检查脚本被删除）${NC}"
    exit 1
fi
if ! node scripts/check-integration-fs-pool.mjs; then
    echo -e "${RED}[ERROR] fs 池登记漂移未通过——按上方明细处置（node scripts/gen-integration-fs-pool.mjs 重算登记）后重试${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi
echo -e "${GREEN}[OK] fs 池登记表漂移检查通过${NC}"

# ============================================================================
# testid 对账器（D13 红灯①，CI invariants 同源直调；缺口候选收编 2026-12-05）
#   无条件运行（实测 ~0.02s）：e2e spec 引用的 data-testid × renderer DOM 实现双向
#   对账，spec 引用悬空即红（已知悬空在脚本 KNOWN_DANGLING 显式登记豁免）。
# ============================================================================
print_section "[testid 对账器]"
if [ ! -f "scripts/check-testid-parity.mjs" ]; then
    echo -e "${RED}[ERROR] 找不到 scripts/check-testid-parity.mjs（检查脚本被删除）${NC}"
    exit 1
fi
if ! node scripts/check-testid-parity.mjs; then
    echo -e "${RED}[ERROR] testid 对账未通过——按上方明细处置（补 DOM 实现或在脚本 KNOWN_DANGLING 登记豁免）后重试${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi
echo -e "${GREEN}[OK] testid 对账器通过${NC}"

# ============================================================================
# 历史读取读模型防回流（RL1，CI invariants 同源直调；缺口候选收编 2026-12-05）
#   无条件运行（实测 ~0.5s）：退役通知协议裸词与 runtime 旧链符号零回流 + 历史读取
#   编排不引用 pi get_entries——脚本自身全量扫描，与 CI 同语义无触发面缺口。
# ============================================================================
print_section "[历史读取读模型防回流]"
if [ ! -f "scripts/check-history-read-model.mjs" ]; then
    echo -e "${RED}[ERROR] 找不到 scripts/check-history-read-model.mjs（检查脚本被删除）${NC}"
    exit 1
fi
if ! node scripts/check-history-read-model.mjs; then
    echo -e "${RED}[ERROR] 历史读取读模型防回流检查未通过——按上方明细处置后重试${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi
echo -e "${GREEN}[OK] 历史读取读模型防回流检查通过${NC}"

# ============================================================================
# vitest alias ↔ tsconfig paths 镜像对账（CI invariants 同源直调；缺口候选收编 2026-12-05）
#   staged 命中任一 vitest.config / tsconfig 时触发（实测 ~1.7s，触发面窄）：深路径
#   alias 与静态解析 paths 的镜像缺失曾一次产生 138 条 unresolved-import 假阳性
#   （PR #198）——漂移在改动配置的提交现场拦截。
# ============================================================================
ALIAS_TS_CONFIG_STAGED=$(git diff --cached --name-only -- '**/vitest.config.ts' '**/tsconfig*.json' 'tsconfig.json')
if [ -n "$ALIAS_TS_CONFIG_STAGED" ]; then
    print_section "[vitest alias ↔ tsconfig 镜像对账]"
    if [ ! -f "scripts/check-alias-tsconfig-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-alias-tsconfig-sync.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-alias-tsconfig-sync.mjs; then
        echo -e "${RED}[ERROR] alias ↔ tsconfig paths 镜像对账未通过——按上方明细补镜像或登记豁免后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] vitest alias ↔ tsconfig 镜像对账通过${NC}"
else
    echo -e "${GREEN}[OK] 无 vitest/tsconfig 配置变更，跳过镜像对账${NC}"
fi

# ============================================================================
# CI vitest 目标非空检查（G2）
#   staged 命中 ci.yml / 检查脚本 / 其单测时触发：scripts/check-ci-vitest-targets.mjs
#   解析 .github/workflows/ci.yml 全部 `vitest run` 调用（含经 package.json script 一层
#   间接），逐目标 vitest list --filesOnly 干跑断言收集非空——防「目标被 config
#   exclude / 路径漂移 → CI 步骤空跑」回归（taste-lint 步骤曾实发 No test files
#   found，每轮 CI 烧到该步才红）。
#   触发范围并入本路径范围的 staged 删除（pathspec 清单天然含 D）：单独 staged 删除
#   检查脚本也必须触发，下方 [ ! -f ] 存在性检查正是删除场景的防线。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

CI_VITEST_STAGED=$(git diff --cached --name-only -- .github/workflows/ci.yml scripts/check-ci-vitest-targets.mjs scripts/__tests__/check-ci-vitest-targets.test.mjs)
if echo "$CI_VITEST_STAGED" | grep -qE "^\.github/workflows/ci\.yml$|^scripts/check-ci-vitest-targets\.mjs$|^scripts/__tests__/check-ci-vitest-targets\.test\.mjs$"; then
    print_section "[CI vitest 目标非空检查]"
    if [ ! -f "scripts/check-ci-vitest-targets.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-ci-vitest-targets.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-ci-vitest-targets.mjs; then
        echo -e "${RED}[ERROR] CI vitest 目标非空检查失败——按上方 ✗ 明细核对目标路径与 config 后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] CI vitest 目标非空检查通过（G2）${NC}"
else
    echo -e "${GREEN}[OK] 无 ci.yml/检查变更，跳过 CI vitest 目标检查${NC}"
fi

# ============================================================================
# 测试族清单对账（SUITES ↔ ci.yml ↔ 测试文件全集 + continue-on-error ↔ 聚合步）
#   staged 命中 ci.yml / scripts/test-suites.mjs / 解析库 lib/ci-yaml-runs.mjs /
#   对账器本体或其单测时触发：
#   node scripts/check-test-suite-wiring.mjs ——
#   ① SUITES 各族命令与 ci.yml 对应步骤文本精确一致（清单是数据源、ci.yml 是被校验
#     副本，改一侧漏另一侧 = 红灯，不再是静默漂移）
#   ② scripts/__tests__/*.test.mjs 全集 − SUITES 引用 − 显式豁免 = 空（零执行点测试
#     结构性不可再发生——v0.11.16 实测 6 个测试文件不在任何执行点）
#   ③ 每个 continue-on-error: true 步骤 id 被同 job 的 if:always() 聚合步
#     steps.<id>.outcome 引用（单向；反向幽灵引用不掩蔽任何 coe 步骤——掩蔽必伴随
#     未被引用的 coe 步骤，正向断言必红，故不对账反向；残余形态仅 = "failure"
#     聚合步中恒假、永不生效的静默判断行）——新检查步骤漏加聚合行时失败被静默
#     吞、job 恒绿的复发通道自此有红灯
#   挂载：本触发段 + ci.yml Invariants job（双接线；清单唯一登记 = scripts/test-suites.mjs）
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关兜底）。
# ============================================================================

SUITE_WIRING_STAGED=$(git diff --cached --name-only -- .github/workflows/ci.yml scripts/test-suites.mjs scripts/lib/ci-yaml-runs.mjs scripts/check-test-suite-wiring.mjs scripts/__tests__/check-test-suite-wiring.test.mjs)
if echo "$SUITE_WIRING_STAGED" | grep -qE "^\.github/workflows/ci\.yml$|^scripts/test-suites\.mjs$|^scripts/lib/ci-yaml-runs\.mjs$|^scripts/check-test-suite-wiring\.mjs$|^scripts/__tests__/check-test-suite-wiring\.test\.mjs$"; then
    print_section "[测试族清单对账]"
    if [ ! -f "scripts/check-test-suite-wiring.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-test-suite-wiring.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-test-suite-wiring.mjs; then
        echo -e "${RED}[ERROR] 测试族清单对账失败——按上方明细同步 scripts/test-suites.mjs 与 ci.yml（两处一起改）或登记豁免后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 测试族清单对账通过${NC}"
else
    echo -e "${GREEN}[OK] 无清单/ci.yml 变更，跳过测试族清单对账${NC}"
fi

# ============================================================================
# TEST_FILE_RE 单源 ↔ shell 镜像对账（dmg-r2-5）
#   staged 命中单源 scripts/test-file-patterns.mjs 或镜像所在地 install-hooks.sh 时触发：
#   scripts/__tests__/test-file-patterns.test.mjs —— install-hooks.sh 4 处 TEST_FILE_RE
#   的 grep -E 等价镜像（前端类型检查生产/测试两处分流、runtime bundle 测试排除、
#   i18n 使用面守卫触发）与单源逐字对账，单源演进时镜像静默劈叉即红（新测试后缀被
#   当生产码误触发 15-30s bundle 验证或反向漏触发）。CI 面登记在 scripts/test-suites.mjs
#   scripts-guards 族（check-test-suite-wiring 双向对账）。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关兜底）。
# ============================================================================

TEST_FILE_PATTERN_STAGED=$(git diff --cached --name-only -- scripts/test-file-patterns.mjs .githooks/install-hooks.sh)
if echo "$TEST_FILE_PATTERN_STAGED" | grep -qE "^scripts/test-file-patterns\.mjs$|^\.githooks/install-hooks\.sh$"; then
    print_section "[TEST_FILE_RE 单源对账]"
    if [ ! -f "scripts/__tests__/test-file-patterns.test.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/__tests__/test-file-patterns.test.mjs（对账单测被删除）${NC}"
        exit 1
    fi
    if ! npx vitest run scripts/__tests__/test-file-patterns.test.mjs --silent; then
        echo -e "${RED}[ERROR] TEST_FILE_RE 与 install-hooks.sh shell 镜像对账失败——按失败明细同步两处后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] TEST_FILE_RE 单源对账通过${NC}"
else
    echo -e "${GREEN}[OK] 无单源/镜像变更，跳过 TEST_FILE_RE 对账${NC}"
fi

# ============================================================================
# hook 脚本反模式检查（G3）
#   staged 命中 install-hooks.sh / 检查自身时触发：
#   .githooks/check_hook_exitcode_antipattern.py —— install-hooks.sh 内 `VAR=$(cmd)`
#   赋值后紧跟 `EXIT=$?` 捕获的组合在 set -e 下是死代码 + 吞诊断输出（赋值失败即
#   整脚退出，$? 行永不可达；2026-09 实测 pre-commit 内 ESLint 失败 exit 2 零输出），
#   一律 if ! VAR=$(cmd) 形态（诊断可见、失败分支可达）。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关兜底）。
# ============================================================================

HOOK_ANTI_STAGED=$(git diff --cached --name-only -- .githooks/install-hooks.sh .githooks/check_hook_exitcode_antipattern.py)
if echo "$HOOK_ANTI_STAGED" | grep -qE "^\.githooks/install-hooks\.sh$|^\.githooks/check_hook_exitcode_antipattern\.py$"; then
    print_section "[hook 脚本反模式检查]"
    if [ ! -f ".githooks/check_hook_exitcode_antipattern.py" ]; then
        echo -e "${RED}[ERROR] 找不到 .githooks/check_hook_exitcode_antipattern.py（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! python3 .githooks/check_hook_exitcode_antipattern.py; then
        echo -e "${RED}[ERROR] hook 脚本反模式检查失败——按上方 [FIX] 指引改 if ! VAR=\$(cmd) 形态后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] hook 脚本反模式检查通过（G3）${NC}"
else
    echo -e "${GREEN}[OK] 无 hook 安装脚本变更，跳过 hook 反模式检查${NC}"
fi

# ============================================================================
# subagent-engine-sdk + subagent-core typecheck（协议演进宪法 D11 机器锁 + C-proc-23
#   词表锁的执行点，workflow-architecture-redesign P7）
#   staged 命中 packages/subagent-engine-sdk/ 或 packages/subagent-core/ 时触发：
#   两包各跑 tsc --noEmit。
#   SDK 侧锁：D11 的 C3 事件词表双向锁 / C4 task/ctx 双写禁令锁 / C2 能力位必填锁，
#   全部是 SDK 包内编译期断言（contract-types.ts + contract-closure.test.ts）。
#   core 侧锁：C-proc-23 四张词表锁的镜像副本——SDK SSOT ↔ core 镜像类型双向可赋值 +
#   engine-manifest 两表键集互等，断言在 packages/subagent-core/src/execution/engine/
#   __tests__/engine-manifest.test.ts（round5-g 合并产物，原 protocol-closure.test.ts 并入），
#   只在 core 包 typecheck 下生效（SDK 类型
#   改动只编译 SDK 恒绿，core 锚点不在其 include 内；缺 core 侧执行点则镜像锁为纸面）。
#   检查路径自身变更不触发（typecheck 断言在两包内自持，由包 staged 必然连带触发）。
#   触发范围用 pathspec 清单式（与相邻段同款；天然含 staged 删除，删除不构成风险敞口）。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

SDK_CORE_TYPECHECK_STAGED=$(git diff --cached --name-only -- packages/subagent-engine-sdk/ packages/subagent-core/)
if echo "$SDK_CORE_TYPECHECK_STAGED" | grep -qE "^packages/(subagent-engine-sdk|subagent-core)/"; then
    print_section "[subagent-engine-sdk + subagent-core typecheck]"
    if ! (cd packages/subagent-engine-sdk && npx tsc --noEmit 2>&1); then
        echo ""
        echo -e "${RED}[ERROR] subagent-engine-sdk typecheck 失败——协议演进宪法编译期锁（C3 词表 / C4 双写禁令 / C2 必填）检出漂移${NC}"
        echo -e "${YELLOW}[INFO] 断言本体：packages/subagent-engine-sdk/src/protocol/contract-types.ts（AGENT_EVENT_TYPE_NAMES 双向锁）+ src/__tests__/contract-closure.test.ts（C3/C4/C2 const 锚点）；按上方 ✗ 明细修复后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    if ! (cd packages/subagent-core && npx tsc --noEmit 2>&1); then
        echo ""
        echo -e "${RED}[ERROR] subagent-core typecheck 失败——C-proc-23 引擎协议词表锁 core 侧锚点检出漂移（SDK SSOT ↔ core 镜像类型双向可赋值 / 能力位两表键集互等）${NC}"
        echo -e "${YELLOW}[INFO] 断言本体：packages/subagent-core/src/execution/engine/__tests__/engine-manifest.test.ts + src/execution/engine/engine-manifest.ts（CONSERVATIVE_CAPABILITIES / CAPABILITY_ENUMS 两表）；SDK 与 core 任一侧漏同步即在此红，按上方 ✗ 明细修复后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] subagent-engine-sdk + subagent-core typecheck 通过（协议宪法 + C-proc-23 词表锁在案）${NC}"
else
    echo -e "${GREEN}[OK] 无 SDK / subagent-core 变更，跳过双侧 typecheck${NC}"
fi

# ============================================================================
# pi 引擎域资产模型引用漂移检查（workflow-architecture-redesign D8 机器检查）
#   scripts/check-model-references.mjs：extensions/ 内 agent 资产 frontmatter 的
#   model 声明 vs pi 内置 provider 目录快照（builtin-providers.json）diff——provider
#   配置漂移（pi 升级后 provider 退役/模型 id 下架）时引用漂移在提交期红，不等
#   run 烧 token（G4）。触发范围 = extensions 下 .md 资产 / 快照本体 / 检查脚本自身；
#   快照变更入触发范围是关键——pi 升级重生成快照后，存量声明即时对账。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================
MODEL_REF_STAGED=$(git diff --cached --name-only -- extensions/ packages/runtime/src/generated/builtin-providers.json scripts/check-model-references.mjs)
if echo "$MODEL_REF_STAGED" | grep -qE "^extensions/.*\.md$|^packages/runtime/src/generated/builtin-providers\.json$|^scripts/check-model-references\.mjs$"; then
    print_section "[pi 资产模型引用漂移检查]"
    if ! node scripts/check-model-references.mjs; then
        echo -e "${RED}[ERROR] 模型引用漂移——资产声明的 provider/model 不在内置 provider 目录快照内${NC}"
        echo -e "${YELLOW}[FIX] 按上方 ✗ 明细修正声明，或（pi 升级后目录漂移）执行 pnpm gen:builtin-providers 重生成快照并对账后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] pi 资产模型引用漂移检查通过（D8 机器检查在案）${NC}"
else
    echo -e "${GREEN}[OK] 无 extensions .md / 快照变更，跳过模型引用漂移检查${NC}"
fi

# ============================================================================
# vitest 红线：测试文件 node:test import 拦截（review-pipeline-redesign 决策 4）
#   docs/TEST-STRATEGY.md vitest 红线（禁 node:test）的机器承接分两半：
#   非测试文件范围 = eslint.config.mjs 的 no-restricted-syntax 两块（core 域 selector 追加 +
#   全仓独立块）；测试文件范围 = 本段 grep——taste-lint/base.mjs 的全局 ignores 把
#   **/*.test.ts / **/*.spec.ts / **/__tests__/**/*.ts 三模式整体排除出 eslint 管线
#   （global-ignores 硬语义，配置块无法复活），故测试文件范围由 pre-commit 承载
#   （「不在 eslint 管线的面用 pre-commit 承载」惯例，与「tsx --test 归红线文档不进 lint」
#   同构）。本段的文件范围与该 ignores 三模式对齐：*.test.* / *.spec.* 后缀 case +
#   __tests__/ 目录 case（ignores 的目录口径限 .ts，case 对齐该面；后缀 case 比 ignores
#   后缀模式宽出的 .tsx/.mts/... 属无害超集——违规 import 无论如何该拦）。无豁免类目。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

NODE_TEST_HITS=""
for f in $STAGED_FILES; do
    case "$f" in
        *.test.ts|*.test.tsx|*.test.mts|*.test.cts|*.test.mjs|*.test.cjs|*.test.js|*.spec.ts|*.spec.tsx|*.spec.mts|*.spec.mjs|*.spec.js)
            ;;
        __tests__/*.ts|*/__tests__/*.ts)
            ;;
        *)
            continue
            ;;
    esac
    [ -f "$f" ] || continue
    hits=$(grep -nE "from ['\"]node:test['\"]|require\(['\"]node:test['\"]\)" "$f" 2>/dev/null || true)
    if [ -n "$hits" ]; then
        while IFS= read -r line; do
            NODE_TEST_HITS="${NODE_TEST_HITS}  ${f}:${line}\n"
        done <<< "$hits"
    fi
done
if [ -n "$NODE_TEST_HITS" ]; then
    print_section "[vitest 红线 node:test 拦截]"
    echo -e "${RED}[ERROR] 测试文件禁止 node:test（测试框架统一 vitest）:${NC}"
    echo -e "$NODE_TEST_HITS"
    echo -e "${YELLOW}[FIX] 改用 vitest（import { test } from 'vitest'）；红线规范见 docs/TEST-STRATEGY.md${NC}"
    echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
    exit 1
fi

# ============================================================================
# [oe-assert 自动初筛] code-overdesign-audit pre-commit 断言（review-pipeline-redesign 决策 5）
#   三断言（新增无调用方导出 no-reference / 新增单实现接口 single-impl / 新增纯转发方法
#   pass-through）拦新增投机复杂度，目标单次提交 <10s。本仓 ports / SDK 契约 interface 的
#   「接口先立、单实现常态」合法形态与 oe-exempt 豁免标记说明见 .githooks/oe-assert.sh
#   头部注释区（部署副本特化）。卸载 = 删本段 + 删 .githooks/oe-assert.sh。
#   注：不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

print_section "[oe-assert 过度设计自动初筛]"
if [ ! -f ".githooks/oe-assert.sh" ]; then
    echo -e "${RED}[ERROR] 找不到 .githooks/oe-assert.sh（调用行在位而脚本本体缺失）${NC}"
    exit 1
fi
bash ".githooks/oe-assert.sh" # oe-audit-assert

# ============================================================================
# chat store facet 双清单对账检查（E2E-CHATOPS-01 的 pre-commit 执行点；
#   code-overdesign-audit 候选 6 / msg-pipeline-debloat D5-4）
#   staged 命中两清单载体或检查脚本自身时触发：
#   scripts/check-chat-ops-sync.mjs —— store.ts 的 ChatStoreOps Pick 字段清单
#   （类型侧 SSOT）× taste-lint/rules/no-chat-ops-in-components.mjs 的
#   OPS_FIELDS 手写 Set（lint 拦截范围）双侧机械提取做双向差集，幽灵/漏拦任一
#   非空即红——「两处同步改」人工契约机器化（曾实测漂移 13 项无任何机器信号，
#   靠事后对抗审查才抓出）。触发范围 = 两载体 + 脚本自身：对账结果只由这三
#   文件决定，其余 staged 不影响结果。触发范围并入本路径范围的 staged 删除
#   （pathspec 清单天然含 D）：单独 staged 删除检查脚本也必须触发，下方
#   [ ! -f ] 存在性检查正是删除场景的防线。全量对账毫秒级，无增量模式。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

CHAT_OPS_SYNC_STAGED=$(git diff --cached --name-only -- packages/core/src/domain/chat/store.ts taste-lint/rules/no-chat-ops-in-components.mjs scripts/check-chat-ops-sync.mjs)
if echo "$CHAT_OPS_SYNC_STAGED" | grep -qE "^packages/core/src/domain/chat/store\.ts$|^taste-lint/rules/no-chat-ops-in-components\.mjs$|^scripts/check-chat-ops-sync\.mjs$"; then
    print_section "[chat store facet 双清单对账]"
    if [ ! -f "scripts/check-chat-ops-sync.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-chat-ops-sync.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-chat-ops-sync.mjs; then
        echo -e "${RED}[ERROR] facet 双清单漂移——按上方幽灵/漏拦明细，以 store.ts 的 ChatStoreOps 为唯一清单同步 OPS_FIELDS 后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] facet 双清单对账通过（E2E-CHATOPS-01）${NC}"
else
    echo -e "${GREEN}[OK] 无 facet 双清单载体变更，跳过对账检查${NC}"
fi

# ============================================================================
# 跨进程契约字面量多侧对账检查
#   staged 命中任一登记定义文件或检查脚本自身时触发：
#   scripts/check-cross-process-literals.mjs —— 断言六组跨进程契约串的全部
#   生产定义点同串：'<!--taiji:msg:'（shared message-identity 单源 ×
#   host-bridge internals 扩展 marker-context-filter 与 provider-aggregation quota-watch
#   command 两处窄镜像）与 'taiji:revoked' /
#   'taiji:edited'（revoke-orchestrator 或 shared/protocol.ts × host-bridge internals 扩展的
#   host-commands 模块）；
#   'taiji' / 'in-flight' / 'reverted-to:'（remote-access /health 自报 app 标识
#   与换绑 ack detail 机器标记）值已收 shared/remote-link.ts 常量，按定义点
#   绑定断言（export const 初始化式逐字比对，排除同文件类型字面量假绿）。定义点
#   分属互相不可 import 的包，编译期拦截不可行，多侧手抄仅靠注释纪律——本
#   检查以 AST 提取代码字符串字面量（注释不算），任一侧漂移即红并指明需
#   同步的各侧文件。触发范围 = 登记定义文件 + 脚本自身：对账结果只由这些文件
#   决定；触发范围并入本路径范围的 staged 删除（pathspec 清单天然含 D），单独
#   staged 删除检查脚本也必须触发，下方 [ ! -f ] 存在性检查正是删除场景的
#   防线。全量对账毫秒级，无增量模式。新契约串在脚本 GROUPS 登记表登记，
#   登记文件变更须同步本段 pathspec。不设独立 SKIP_* 开关（R1 后惯例，
#   总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

CROSS_PROC_LIT_PATHS="packages/shared/src/message-identity.ts packages/runtime/src/services/session/revoke-orchestrator.ts packages/shared/src/protocol.ts packages/shared/src/remote-link.ts extensions/taiji/host-bridge/src/internals/host-commands.ts extensions/taiji/host-bridge/src/internals/marker-context-filter.ts extensions/universal/provider/src/quota-watch/command.ts scripts/check-cross-process-literals.mjs"
CROSS_PROC_LIT_STAGED=$(git diff --cached --name-only -- $CROSS_PROC_LIT_PATHS)
if echo "$CROSS_PROC_LIT_STAGED" | grep -qE "^packages/shared/src/message-identity\.ts$|^packages/runtime/src/services/session/revoke-orchestrator\.ts$|^packages/shared/src/protocol\.ts$|^packages/shared/src/remote-link\.ts$|^extensions/taiji/host-bridge/src/internals/host-commands\.ts$|^extensions/taiji/host-bridge/src/internals/marker-context-filter\.ts$|^extensions/universal/provider/src/quota-watch/command\.ts$|^scripts/check-cross-process-literals\.mjs$"; then
    print_section "[跨进程契约字面量对账]"
    if [ ! -f "scripts/check-cross-process-literals.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-cross-process-literals.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-cross-process-literals.mjs; then
        echo -e "${RED}[ERROR] 跨进程契约字面量漂移——按上方明细把登记的各侧文件同步回登记串值（或契约串确属变更时同步全部侧与 GROUPS 登记表）后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 跨进程契约字面量对账通过${NC}"
else
    echo -e "${GREEN}[OK] 无跨进程契约字面量载体变更，跳过对账检查${NC}"
fi

# ============================================================================
# useSessionScopedState 调用点 census 静态锁（ADR-0049 入口边界，E2E-CENSUS-01
#   的 pre-commit 执行点）
#   staged 命中任意 .ts/.tsx/.vue 或检查脚本自身时触发：
#   scripts/check-session-scoped-state-census.mjs —— 快照清单外出现新调用点
#   （新文件或既有文件新增）即红，先审阅其 scope 上下文是否满足 ADR-0049
#   分区范式，有意变更按脚本头注释更新 CENSUS_SNAPSHOT。触发范围 = 与检查脚本
#   全仓扫描范围同构的结构无关 glob（快照清单横跨 core/dom-core/renderer/ui，
#   目录清单式触发范围必有洞——同 record-write-surface 段扩为 glob 全域的教训：
#   禁止与目录结构耦合的清单式写法）。触发范围天然含 staged 删除（快照内文件
#   被删 = 消失调用点，同样必须红）：单独 staged 删除检查脚本也必须触发，
#   下方 [ ! -f ] 存在性检查正是删除场景的防线。全仓扫描 ~0.2s，无增量模式。
#   退出码 0=合规 / 3=census 与快照不符 / 1=脚本自身异常，非零一律拦截。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

SESSION_CENSUS_STAGED=$(git diff --cached --name-only -- '*.ts' '*.tsx' '*.vue' scripts/check-session-scoped-state-census.mjs)
if echo "$SESSION_CENSUS_STAGED" | grep -qE "\.(tsx?|vue)$|^scripts/check-session-scoped-state-census\.mjs$"; then
    print_section "[useSessionScopedState 调用点 census]"
    if [ ! -f "scripts/check-session-scoped-state-census.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-session-scoped-state-census.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-session-scoped-state-census.mjs; then
        echo -e "${RED}[ERROR] census 与快照不符——清单外新调用点先审阅 scope 上下文（ADR-0049 分区范式），有意变更按脚本头注释更新 CENSUS_SNAPSHOT 后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 调用点 census 与快照一致（E2E-CENSUS-01）${NC}"
else
    echo -e "${GREEN}[OK] 无 .ts/.tsx/.vue 变更，跳过调用点 census 检查${NC}"
fi

# ============================================================================
# 会话 hidden 退场 + surface 读取点白名单门禁（C-data-28 / C-data-29，E2E-PIPE-20
#   的 pre-commit 执行点）
#   staged 命中 packages/<任意包>/src 下 .ts/.tsx/.vue 或检查脚本自身（含其单测）时
#   触发：scripts/check-session-hidden-surface.mjs —— 全仓扫描两族判据（hidden 同名
#   白名单 + surface 四形态读取点清单，清单外命中即红，ALLOWLIST/READ_POINTS 为唯一
#   登记处）。触发范围与脚本扫描范围同构（packages/*/src 全域 glob——目录清单式触发
#   范围必有洞，同 record-write-surface / session-census 段教训）。触发范围天然含
#   staged 删除（scope 内文件被删 = 清单条目消失，同样必须红）：单独 staged 删除
#   检查脚本也必须触发，下方 [ ! -f ] 存在性检查正是删除场景的防线。全仓扫描毫秒
#   级，无增量模式。退出码 0=合规 / 3=清单外命中 / 1=脚本自身异常，非零一律拦截。
#   检查脚本或其单测 staged 时同跑 vitest 单测（e2e-map 段同款惯例）。
#   不设独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
# ============================================================================

SESSION_HIDDEN_SURFACE_STAGED=$(git diff --cached --name-only -- '*.ts' '*.tsx' '*.vue' scripts/check-session-hidden-surface.mjs scripts/__tests__/check-session-hidden-surface.test.mjs)
if echo "$SESSION_HIDDEN_SURFACE_STAGED" | grep -qE "^packages/[^/]+/src/.*\.(tsx?|vue)$|^scripts/(__tests__/)?check-session-hidden-surface(\.test)?\.mjs$"; then
    print_section "[会话 hidden/surface 白名单检查]"
    if [ ! -f "scripts/check-session-hidden-surface.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-session-hidden-surface.mjs（检查脚本被删除）${NC}"
        exit 1
    fi
    if ! node scripts/check-session-hidden-surface.mjs; then
        echo -e "${RED}[ERROR] hidden/surface 清单外命中——按上方明细审阅语义：非会话同名命中附理由登记进 ALLOWLIST/SAME_NAME_EXCLUDE，会话读取点带 usage 登记进 READ_POINTS 后重试${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    # 检查脚本自身的单测只在检查脚本 / 其测试被 staged 时跑（曾漏内层条件：提交任意 packages/*/src
    # 的 .ts/.vue 都无条件起一次 vitest，叠加前端路径正则未排测试文件——单个 renderer/runtime 单测
    # 提交 25–45s）。生产码触发的检查脚本本体（上方 node 直跑）不受影响。
    if echo "$SESSION_HIDDEN_SURFACE_STAGED" | grep -qE "^scripts/(__tests__/)?check-session-hidden-surface(\.test)?\.mjs$"; then
        echo -e "${BLUE}[INFO] hidden/surface 检查脚本变更，运行其单测...${NC}"
        if ! npx vitest run scripts/__tests__/check-session-hidden-surface.test.mjs --silent; then
            echo -e "${RED}[ERROR] hidden/surface 检查脚本单测失败——按上方失败明细修复后重试${NC}"
            echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
            exit 1
        fi
    fi
    echo -e "${GREEN}[OK] hidden/surface 白名单检查通过（C-data-28 / C-data-29，E2E-PIPE-20）${NC}"
else
    echo -e "${GREEN}[OK] 无 packages/*/src 载体变更，跳过 hidden/surface 白名单检查${NC}"
fi

# ============================================================================
# [skills-snapshot 尾部段] 实体快照（备份链 D3；失败非阻断）
#   全部检查通过后对 workspace 根实体做快照（refs/skills-snapshot：临时 index +
#   commit-tree，不碰工作树与真实 index）。失败仅日志放行本次提交，下次提交自动
#   重试（push 失败同语义）；实体缺失/为空由脚本自身空树防御拦截（不覆盖好快照）。
#   脚本未随分支检出的时序窗口（收敛 commit 之前）静默跳过。
# ============================================================================
if [ -f ".githooks/snapshot-skills.sh" ]; then
    print_section "[skills 实体快照]"
    if ! bash .githooks/snapshot-skills.sh; then
        echo -e "${YELLOW}[WARN] skills 快照失败（非阻断，不影响本次提交）；下次提交自动重试${NC}"
    fi
fi

# ============================================================================
# E 程序静态防线：摘要通道 bus 误入 + config.sessions 广播面（scripts/check-summary-channel.mjs）
#   触发范围：packages/runtime/src / packages/shared/src / 检查脚本本体（wire 契约与
#   发布通路变更面）。规则本体 = message-bus.ts TOPIC_TABLE 头注释（F11 删除裁定）
#   + shared/protocol.ts 帧注释；本门只把违例变红：① session.summary/removed/
#   config.archivesMeta 入 TOPIC_TABLE/STATE_TYPE_KEY_MAP 或 bus.publish 调用点；
#   ② broadcastSessionList / broker 携 config.sessions 调用点逸出白名单（拉取快照
#   组装点 + publisher [过渡] legacy 通道，M1 扩展裁定）。
#   不设独立 SKIP_* 开关（R1 后惯例，SKIP_ALL_CHECKS 总开关兑底）。
# ============================================================================
SUMMARY_CHANNEL_STAGED=$(git diff --cached --name-only -- 'packages/runtime/src/**' 'packages/shared/src/**' 'scripts/check-summary-channel.mjs')
if echo "$SUMMARY_CHANNEL_STAGED" | grep -qE "^packages/(runtime|shared)/src/|^scripts/check-summary-channel\.mjs$"; then
    print_section "[摘要通道静态防线]"
    if [ ! -f "scripts/check-summary-channel.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-summary-channel.mjs（防线缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-summary-channel.mjs; then
        echo -e "${RED}[ERROR] 摘要通道静态防线未通过——按上方 ✗ 明细修复（白名单条目均附理由与退役条件）${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 摘要通道静态防线通过（bus 误入零命中 + 广播面 ⊆ 白名单）${NC}"
else
    echo -e "${GREEN}[OK] 无摘要通道载体变更，跳过摘要通道静态防线${NC}"
fi

# ============================================================================
# E 程序静态防线：列表行谓词单源（scripts/check-session-predicate-single-source.mjs）
#   触发范围：任意包 .ts 源码（判据字面跨包扫描面）。规则本体 =
#   packages/shared/src/session-list-predicates.ts 模块头注释；本门拦截判据字面模式
#   （status==='running' && stopReason===undefined / 计数 ?? 0 拆字 / 'active' 三元合成）
#   在白名单（shared 定义点 + extension-protocol 本体 + mobile 存量副本〔Phase 2 退役〕）
#   之外出现。
#   不设独立 SKIP_* 开关（R1 后惯例，SKIP_ALL_CHECKS 总开关兑底）。
# ============================================================================
PREDICATE_SS_STAGED=$(git diff --cached --name-only -- '*.ts' 'scripts/check-session-predicate-single-source.mjs')
if echo "$PREDICATE_SS_STAGED" | grep -qE "\.ts$|^scripts/check-session-predicate-single-source\.mjs$"; then
    print_section "[列表行谓词单源防线]"
    if [ ! -f "scripts/check-session-predicate-single-source.mjs" ]; then
        echo -e "${RED}[ERROR] 找不到 scripts/check-session-predicate-single-source.mjs（防线缺失）${NC}"
        exit 1
    fi
    if ! node scripts/check-session-predicate-single-source.mjs; then
        echo -e "${RED}[ERROR] 列表行谓词副本拦截——按上方 ✗ 明细改为 import @taiji/shared 谓词单源${NC}"
        echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] 列表行谓词单源防线通过（判据字面零第二副本）${NC}"
else
    echo -e "${GREEN}[OK] 无 TS 源码变更，跳过列表行谓词单源防线${NC}"
fi

# ============================================================================
# 全部通过
# ============================================================================

print_section "[所有检查通过]"

echo -e "${GREEN}代码质量检查全部通过！${NC}"
echo ""
echo -e "${RED}[原则] 无论是否本次改动引入的问题，都必须当场直接修复解决，不允许跳过。${NC}"
echo ""

exit 0
HOOK_EOF

# chmod 755 对齐原产物权限（原路径 cat 创建 644 + chmod +x = 755；mktemp 基础
# 权限 600，仅 +x 会得 700，静默改变权限位）。mv 前任何失败：set -e 退出触发
# EXIT trap 清理临时文件，目标路径保持完整旧内容。
chmod 755 "$PRE_COMMIT_TMP"
mv -f "$PRE_COMMIT_TMP" "$GIT_HOOKS_DIR/pre-commit"
trap - EXIT

# [2026-09-11 独立 hooks 改造] worktree 模式：将本 worktree 的 hooksPath 指向独立目录并自检。
# worktree 级 core.hooksPath 覆盖 commondir 共享副本，是本 worktree 隔离生效的开关本身——
# 缺失即退回共享行为，必须显式校验，不能静默。
if [ "$IS_WORKTREE" = true ]; then
    git -C "$PROJECT_ROOT" config --worktree core.hooksPath "$GIT_HOOKS_DIR"
    INSTALLED_HOOKS_PATH=$(git -C "$PROJECT_ROOT" config --worktree --get core.hooksPath 2>/dev/null || true)
    if [ "$INSTALLED_HOOKS_PATH" != "$GIT_HOOKS_DIR" ]; then
        echo -e "${RED}[ERROR] worktree 独立 hooksPath 设置失败（期望 $GIT_HOOKS_DIR，实得 ${INSTALLED_HOOKS_PATH:-<空>}）${NC}"
        echo -e "${YELLOW}[FIX] 确认 extensions.worktreeConfig 已开启：git config extensions.worktreeConfig true；再重跑本脚本${NC}"
        exit 1
    fi
    echo -e "${GREEN}[OK] worktree 独立 hooks 已生效：core.hooksPath=$GIT_HOOKS_DIR${NC}"
fi

# 安装后自检：生成的 pre-commit 必须含流写逃逸护栏段。
# 防「源缺段/heredoc 生成失败」——本脚本源若缺护栏段或 heredoc 损坏，此处 exit 1 拦下。
# 边界：防不了「旧版源覆盖」（旧源无此自检，静默装旧版），该残留风险登记在
# docs/design/runtime-stream-fault-isolation.impl-plan.md §7 变更历史 2026-09-04 条目（已删除，git 可追溯）。
# 匹配护栏段功能行（变量赋值），不匹配任意出现——仅残留注释/引用的坏源同样拦下。
if ! grep -q 'UNSAFE_STREAM_CHECKER=' "$GIT_HOOKS_DIR/pre-commit"; then
    echo -e "${RED}[ERROR] 安装后自检失败：生成的 pre-commit 缺少流写逃逸护栏段（check-unsafe-stream-writes）${NC}"
    echo -e "${YELLOW}[FIX] 安装源已过期或 heredoc 损坏：对照 scripts/check-unsafe-stream-writes.mjs（护栏机制本体，头部注释含设计依据）核对本 worktree 的 .githooks/install-hooks.sh 是否含护栏段，更新到最新分支后重跑 bash .githooks/install-hooks.sh${NC}"
    exit 1
fi

echo -e "${GREEN}[OK] pre-commit hook 安装完成${NC}"
echo ""

if [ -x "$GIT_HOOKS_DIR/pre-commit" ]; then
    echo -e "${GREEN}[OK] Hook 已正确设置可执行权限${NC}"
fi

echo ""
echo -e "${BLUE}======================================${NC}"
echo -e "${GREEN}[安装完成]${NC}"
echo -e "${BLUE}======================================${NC}"
echo ""
echo -e "${CYAN}已安装的检查项目:${NC}"
echo -e "  ${GREEN}[+]${NC} 前端 ESLint 代码检查"
echo -e "  ${GREEN}[+]${NC} vue-tsc 类型检查（全量 + 测试 tsconfig，与 CI 等价）"
echo -e "  ${GREEN}[+]${NC} pi extensions ESLint + tsc 类型检查（extensions/ 目录）"
echo -e "  ${GREEN}[+]${NC} pi extensions manifest & convention 检查（禁废弃 namespace / 禁 console.log / pi manifest 字段）"
echo -e "  ${GREEN}[+]${NC} extension 结构一致性检查（分组/role/依赖清单/一层路径残留）"
echo -e "  ${GREEN}[+]${NC} extension npm 发布 files 白名单检查（import 闭包 ⊆ files）"
echo -e "  ${GREEN}[+]${NC} Vue 组件规范检查（禁止原生 HTML、Emoji、自定义 CSS）"
echo -e "  ${GREEN}[+]${NC} CSS tokens 检查"
echo -e "  ${GREEN}[+]${NC} ENV_WHITELIST_PREFIXES SSOT 单一性检查"
echo -e "  ${GREEN}[+]${NC} Pi extension tool schema 顶层 Object 合规检查（OpenAI 兼容性）"
echo -e "  ${GREEN}[+]${NC} 路径白名单动态化检查"
echo -e "  ${GREEN}[+]${NC} R1 pi session JSONL 直写检查（data-source-governance，指向 data-source-registry.md）"
echo -e "  ${GREEN}[+]${NC} 目录规范检查（禁止 demos/impeccable + 外部 symlink）"
echo -e "  ${GREEN}[+]${NC} ws-client send 直调检查（D3 统一门面）"
echo -e "  ${GREEN}[+]${NC} runtime services 循环依赖检查（D6c 防护）"
echo -e "  ${GREEN}[+]${NC} CSP 能力一致性检查（源码 eval/WebAssembly vs index.html CSP 指令）"
echo -e "  ${GREEN}[+]${NC} Runtime Bundle 验证（依赖打包 + CJS 兼容 + 健康检查）"
echo -e "  ${GREEN}[+]${NC} 流写逃逸护栏（runtime 变更时触发：R1 裸流写 / R2 socket error / R4 readline 转发）"
echo -e "  ${GREEN}[+]${NC} 用户内容出站点检查（runtime 变更时触发：prompt/steer/followUp 调用点白名单，防忘挂 SkillInjector）"
echo -e "  ${GREEN}[+]${NC} AC7 extension-host 边界检查（core 变更时触发，禁 domain/stores import）"
echo -e "  ${GREEN}[+]${NC} 打包配置预检查（asarUnpack/files 一致性 + symlink 检查）"
echo -e "  ${GREEN}[+]${NC} i18n CJK 残留检测（.vue 模板不得含硬编码中文）"
echo -e "  ${GREEN}[+]${NC} i18n locale 双侧 key 对齐检查（zh-CN === en-US）"
echo -e "  ${GREEN}[+]${NC} 文档 emoji 检测（README 系禁装饰 emoji；release.sh 复用校验 release notes）"
echo -e "  ${GREEN}[+]${NC} pi 边界可靠性护栏（G1 语义登记检查 / G3 档位差分探针 / G4 subagent 通道禁则）"
echo -e "  ${GREEN}[+]${NC} custom 负载契约双门（C-ext-33：contracts-index-sync 登记表三方对账 + producer-assert 断言面自检，extensions/contracts 变更时触发）"
echo -e "  ${GREEN}[+]${NC} thinking 档位词表比对检查（ext-simplify-17 D5：pi-ai ModelThinkingLevel ↔ llm-shared / pi-rpc 副本）"
echo -e "  ${GREEN}[+]${NC} capability 清单 ↔ 渲染白名单对拍检查（chat-html-support D1：ALLOWED_TAGS/ATTR ↔ 能力段清单常量）"
echo -e "  ${GREEN}[+]${NC} 产物目录公式双实现对拍检查（chat-html-support D7：shared getSessionArtifactsDir ↔ system-prompt 镜像常量/正则）"
echo -e "  ${GREEN}[+]${NC} POSIX resolve 折叠实现三份镜像对拍检查（html-preview-path ↔ MarkdownRenderer ↔ markdown-sanitize 函数体逐字一致 + 折叠语义锚点）"
echo -e "  ${GREEN}[+]${NC} subagent-core 依赖闭包检查（D9-① 闭包 + 检查点 5 worker 零宿主服务）"
echo -e "  ${GREEN}[+]${NC} subagent-service 聚合边界检查（H3/R5：聚合间 import 清单 + 聚合→壳禁则 + 私有互调门）"
echo -e "  ${GREEN}[+]${NC} 文档-代码符号漂移检查（C-proc-10：①符号漂移 ②测试文档路径存在性 ③[G5] 源码注释悬空 docs 引用，含检查单测）"
echo -e "  ${GREEN}[+]${NC} 消息流滚动跟随链路检查（C-state-11：滚动到底唯一原语 + 禁 findItemIndex(scrollSize) 模式）"
echo -e "  ${GREEN}[+]${NC} 测试 flake 卫生检查（F5 scripts.test --no-bail + F3 recursive 删除 maxRetries）"
echo -e "  ${GREEN}[+]${NC} 单测层极端形态检查（staged 测试文件：真进程未挂门控 / timeout≥5s / waitFor≥1s / 性能断言素材；EXEMPT 逐条登记）"
echo -e "  ${GREEN}[+]${NC} 跨 realm 敏感判型检查（renderer / ui 源码与测试：对 ArrayBuffer / TypedArray / File / Blob / ImageData / MessagePort 等写 instanceof 即红；vmThreads 池防再发）"
echo -e "  ${GREEN}[+]${NC} 真测 map 一致性检查（@real-impl 注解 ↔ docs/testing/real-tests-map.json；runtime 测试/配置/真测工具链变更时触发，生产源码变更时提示选测命令）"
echo -e "  ${GREEN}[+]${NC} Provider 凭据读取单通道检查（runtime 变更时触发：凭据直查禁令 + upsertProvider 直调清单，C-proc-14/15）"
echo -e "  ${GREEN}[+]${NC} 数据布局字面量检查（C-pi-14：pi/ 兄弟布局引用回流拦截，豁免集中 LAYOUT_LITERAL_EXEMPT）"
echo -e "  ${GREEN}[+]${NC} e2e-map SSOT 结构校验（登记表 + 调度脚本变更时触发：结构/幽灵 asset 强校验 + select 匹配逻辑单测）"
echo -e "  ${GREEN}[+]${NC} CI vitest 目标非空检查（ci.yml/检查变更时触发：vitest run 目标逐个 list 干跑非空，G2）"
echo -e "  ${GREEN}[+]${NC} hook 脚本反模式检查（install-hooks.sh 变更时触发：VAR=\$(cmd)+EXIT=\$? 组合拦截，G3）"
echo -e "  ${GREEN}[+]${NC} review-fix-loop 双实现锁步检查（workflows 变更时触发：pi/zcode 调度结果 + 池/阈值常量对账）"
echo -e "  ${GREEN}[+]${NC} subagent-engine-sdk + subagent-core typecheck（两包变更时触发：D11 编译期机器锁 C3 词表 / C4 双写禁令 / C2 必填 + C-proc-23 词表锁 core 侧镜像锚点）"
echo -e "  ${GREEN}[+]${NC} pi 资产模型引用漂移检查（extensions .md / 快照变更时触发：D8 agent 资产 model 声明 vs builtin-providers 快照 diff）"
echo -e "  ${GREEN}[+]${NC} oe-assert 过度设计自动初筛（code-overdesign-audit 三断言：no-reference / single-impl / pass-through，oe-exempt 豁免标记）"
echo -e "  ${GREEN}[+]${NC} chat store facet 双清单对账（E2E-CHATOPS-01：store.ts ChatStoreOps × taste-lint OPS_FIELDS 双向差集，载体变更时触发）"
echo -e "  ${GREEN}[+]${NC} useSessionScopedState 调用点 census 静态锁（E2E-CENSUS-01：ADR-0049 入口边界快照对账，.ts/.tsx/.vue 变更时触发）"
echo -e "  ${GREEN}[+]${NC} 跨进程契约字面量多侧对账（<!--taiji:msg: / taiji:revoked / taiji:edited 登记侧变更时触发：AST 字面量同串断言）"
echo -e "  ${GREEN}[+]${NC} 零特征共享池健康度检查（七包测试/config/登记表变更时触发：G1-G7，池内文件引入 mock/门控特征即红）"
echo -e "  ${GREEN}[+]${NC} 摘要通道静态防线（E 程序：bus 误入 + config.sessions 广播面白名单，runtime/shared 变更时触发）"
echo -e "  ${GREEN}[+]${NC} 列表行谓词单源防线（E 程序 G8/M3：判据字面跨包副本拦截，TS 源码变更时触发）"
echo -e "  ${GREEN}[+]${NC} 改名冻结白名单检查（B0：23 条不可改名项逐条验证冻结名字仍在锚点，锚点路径变更时触发）"
echo -e "  ${GREEN}[+]${NC} 日志级别词表 SSOT 对拍检查（G3：SDK LogLevel 唯一声明源 ↔ reverse-channels HostLogParams.level ↔ core logger re-export ↔ extension-logger 副本）"
echo ""
echo -e "${CYAN}Hook 脚本位置:${NC} .githooks/"
echo ""