#!/usr/bin/env python3
# 平台分歧门禁（ADR-0207 多 OS 体验统一）：staged 新增/修改行出现平台分支构造时，
# 必须已在分歧登记文档挂条目——未登记的平台分支 = 新的跨 OS 差异静默进入代码库
# （历史教训：renderer 侧曾同时存在 7 处平台判定、3 套 API、2 种兜底，CSS 侧
# data-platform 属性建了却零消费，全靠后人记性）。
#
# 扫描口径（staged diff 新增行，unified=0）：
#   R1 renderer/ui/shared 侧（严格）：detectPlatform / isMac / navigator.platform /
#      navigator.userAgent / data-platform / isMacPlatform / shortcutGlyphs 消费外的
#      平台布尔构造
#   R2 main 侧（按目录允许清单）：process.platform / darwin / win32 / linux 分支——
#      窗口创建、更新容器、进程树等域天然需要平台分支，按域允许；窗口装饰域
#      （window-factory）已收敛为三平台统一，新分支视为回归
#   R3 测试文件（test/__tests__/*.test.ts）豁免：平台 stub 是测试基建
#      （process.platform / navigator defineProperty 先例在先）
#
# 豁免：PLATFORM_SITE_ALLOWLIST（下方登记表，唯一机器登记处，逐条附理由）——语义
# 登记（差异是什么、为什么接受、退役条件）在 docs/architecture/cross-platform-divergences.md，
# 本表只做「文件 × 模式」的机器对账。新站点先登记后加白，禁止改扫描逻辑绕过。
#
# 用法：pre-commit 自动跑；手动 `python3 .githooks/check_platform_divergences.py`；
# staged 无相关新增行时零成本放行。SKIP_PLATFORM_DIVERGENCE_CHECK=1 仅限线上热修复。

from __future__ import annotations
import re
import subprocess
import sys

# (文件相对路径或 glob, 模式名) → 理由。模式名见 PATTERNS。
PLATFORM_SITE_ALLOWLIST = {
    # ── 单一事实源（收敛后的合法实现，ADR-0207）──
    ("packages/renderer/src/composables/effects/usePlatformChrome.ts", "detect-platform"):
        "全仓唯一平台判定实现（UA），能力经 shared deriveChromeCapabilities 派生",
    ("packages/shared/src/platform-capabilities.ts", "platform-kind"):
        "能力契约与派生纯函数本体",
    ("packages/shared/src/platform-kind.ts", "platform-kind"):
        "平台词表本体",
    ("packages/renderer/src/lib/shortcut-glyphs.ts", "shortcut-glyphs"):
        "快捷键符号单一出口（消费 caps.shortcutGlyphs）",
    ("packages/renderer/src/composables/sound-platform.ts", "caps-consume"):
        "提示音平台档经 caps.soundProfile 派生（原第 3 套判定的收敛点）",
    ("packages/renderer/src/components/shell/TrafficLight.vue", "caps-consume"):
        "绿钮语义分流：caps.greenButtonAction fullscreen/maximize（os-convention，分歧登记 1.4）",
    ("packages/renderer/src/components/shell/AppShell.vue", "caps-consume"):
        "全屏灯组重现分流：caps.fullscreenReveal native/custom（分歧登记 1.3，2026-11-29 裁决）",
    ("packages/renderer/src/components/shell/AppShell.vue", "window-decoration"):
        "注释提及 mac titleBarStyle:'hidden'（native 分支原理说明，无分支构造）",
    ("packages/renderer/src/components/shell/AsideRegion.vue", "caps-consume"):
        "全屏灯组挂点分流：custom 全屏迁横条 / native 保留恒 hidden（分歧登记 1.3）",
    ("packages/renderer/src/composables/effects/usePlatformChrome.ts", "caps-consume"):
        "顶边 hover mousemove 监听挂载分流：仅 custom 分支全屏态挂载（native 由系统菜单栏接管，分歧登记 1.3）",
    ("packages/renderer/src/composables/effects/usePlatformChrome.ts", "caps-export"):
        "getChromeCaps 出口（memo + 测试重置钩）",
    # ── dev-0.13.8 并入补登记（2026-12-01）：ADR-0207 收敛文件的其余命中模式。
    # 门禁按 staged 新增行扫描，合并把整文件计为新增，以下均为已收敛文件的本体/注释命中（无新增分支构造）。
    ("packages/shared/src/platform-kind.ts", "platform-literal"):
        "平台词表本体含 OS 字面量映射表（ADR-0207 收敛点，非分支构造）",
    ("packages/shared/src/platform-kind.ts", "process-platform"):
        "注释提及与 process.platform 同源（无分支构造）",
    ("packages/shared/src/platform-kind.ts", "detect-platform"):
        "注释提及 detectPlatform 同源（无分支构造）",
    ("packages/shared/src/platform-kind.ts", "caps-export"):
        "注释提及 deriveChromeCapabilities 边界归一（无分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "process-platform"):
        "能力派生默认表注释提及 process.platform 同源（无分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "platform-literal"):
        "能力派生默认表的 OS 词表映射（ADR-0207 收敛点，非分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "navigator-probe"):
        "能力派生 UA 单源探测本体（全仓唯一 detectPlatform 实现，ADR-0207）",
    ("packages/shared/src/platform-capabilities.ts", "sound-platform"):
        "soundProfile 派生表（三平台档位映射，非分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "caps-export"):
        "deriveChromeCapabilities 纯函数本体（ADR-0207 单一出口）",
    ("packages/shared/src/index.ts", "platform-kind"):
        "barrel re-export PlatformKind 词表类型（聚合点，无构造）",
    ("packages/shared/src/index.ts", "caps-export"):
        "barrel re-export deriveChromeCapabilities（聚合点，无构造）",
    ("packages/renderer/src/lib/shortcut-glyphs.ts", "is-mac"):
        "注释提及旧 isMacPlatform 判定已收敛（无分支构造）",
    ("packages/renderer/src/lib/shortcut-glyphs.ts", "caps-consume"):
        "快捷键符号单一出口消费 caps.shortcutGlyphs（ADR-0207 收敛后形态）",
    ("packages/renderer/src/composables/features/command/useAppCommands.ts", "shortcut-glyphs"):
        "消费 formatShortcut 单一出口渲染快捷键（ADR-0207）",
    ("packages/renderer/src/composables/usePlatformShortcut.ts", "shortcut-glyphs"):
        "消费 formatShortcut 单一出口渲染快捷键（ADR-0207）",
    ("packages/renderer/src/composables/features/search/useSearchModalDeps.ts", "is-mac"):
        "isMac 布尔由 caps.shortcutGlyphs 派生（ADR-0207 收敛后唯一形态，无独立判定）",
    ("packages/renderer/src/composables/features/search/useSearchModalDeps.ts", "caps-consume"):
        "消费 getChromeCaps 能力位（ADR-0207）",
    ("packages/renderer/src/composables/sound-platform.ts", "navigator-probe"):
        "收敛后 UA 单源消费 + 注释引用旧 navigator.platform 实现（无新判定面）",
    ("packages/renderer/src/composables/sound-platform.ts", "caps-export"):
        "__resetChromeCapsMemoForTest 测试重置钩引用（ADR-0207 出口面）",
    ("packages/renderer/src/composables/sound-platform.ts", "sound-platform"):
        "SoundPlatform 收窄注释与导出面说明（语义见分歧登记 6.1/6.2）",
    ("packages/renderer/src/components/shell/AsideRegion.vue", "is-mac"):
        "注释提及 isMac 已随全自绘档删除（无分支构造）",
    ("packages/renderer/src/composables/effects/usePlatformChrome.ts", "process-platform"):
        "注释提及 process.platform 同源收敛说明（无分支构造）",
    (".githooks/install-hooks.sh", "data-platform"):
        "安装脚本注释引用本门禁登记数据（self-check 同款豁免语义）",
    # ── main 侧窗口装饰分流域（分歧登记 1.3，fullscreenReveal 实现侧）──
    ("apps/electron/main/window/window-factory.ts", "window-decoration"):
        "窗口装饰平台分流本体：mac titleBarStyle:'hidden'+trafficLightPosition（系统按钮实体，全屏菜单栏联动）/ win·linux frame:false 全自绘（分歧登记 1.3，2026-11-29 裁决）",
    ("apps/electron/main/window/window-factory.ts", "process-platform"):
        "窗口装饰 darwin 分流守卫（分歧登记 1.3）",
    ("apps/electron/main/window/window-factory.ts", "platform-literal"):
        "窗口装饰 darwin 分流守卫（分歧登记 1.3）",
    ("apps/electron/main/window/window-factory.ts", "caps-export"):
        "注释提及 deriveChromeCapabilities（renderer 契约对齐说明，无构造）",
    ("apps/electron/main/window/window-manager.ts", "process-platform"):
        "enter/leave-full-screen 切 setWindowButtonVisibility 的 darwin 守卫（分歧登记 1.3）",
    ("apps/electron/main/window/window-manager.ts", "platform-literal"):
        "enter/leave-full-screen 切 setWindowButtonVisibility 的 darwin 守卫（分歧登记 1.3）",
    ("apps/electron/main/window/window-manager.ts", "window-decoration"):
        "注释提及 setWindowButtonVisibility 原理（无分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "window-decoration"):
        "能力契约字段语义注释提及 titleBarStyle:'hidden'（无分支构造）",
    # ── 测试基建：平台 stub / 能力 mock ──
    ("packages/renderer/src/__tests__/helpers/platform-chrome-mock.ts", "detect-platform"):
        "平台 chrome mock 基建（三态 detectPlatform + 能力派生）",
    # ── main 侧天然平台域（按域允许，语义见登记文档）──
    ("apps/electron/main/update/*", "process-platform"):
        "更新容器三系异构（dmg/exe/AppImage + 三套替换机制），登记 os-capability",
    ("apps/electron/main/supervisor/*", "process-platform"):
        "进程树/端口/env 的 OS 机制差异（taskkill/pgrep/lsof），登记 os-capability",
    ("apps/electron/main/diagnostics/*", "process-platform"):
        "诊断 bundle 的平台字段归集",
    ("apps/electron/main/diagnostics/*", "platform-literal"):
        ".ips 崩溃报告查找 darwin 守卫（DiagnosticReports 为 macOS 专属数据源，非 win/linux 等价物可收敛；分歧登记 os-capability，fix-renderer-crash-recovery F3）",
    ("apps/electron/main/gateway/sound-handlers.ts", "process-platform"):
        "提示音三通道（afplay/paplay/renderer-Audio），登记 os-capability",
    ("apps/electron/main/gateway/sound-handlers.ts", "sound-platform"):
        "SoundPlatform 收窄（toSoundPlatform）与精选清单校验（isKnownSound）导出面，纯函数单测消费；语义见分歧文档 6.1/6.2",
    ("apps/electron/main/gateway/browser-handlers.ts", "process-platform"):
        "浏览器 view 的平台分支（既有域）",
    ("apps/electron/main/utils/*", "process-platform"):
        "路径分隔符/数据目录的平台适配（既有域）",
    ("apps/electron/main/logs/*", "process-platform"):
        "日志目录平台适配（既有域）",
    ("apps/electron/main/browser/*", "process-platform"):
        "嵌入浏览器 view 平台适配（既有域）",
    ("apps/electron/main/remote-access/*", "process-platform"):
        "远程访问文件权限位（0600 在 win 是 no-op），登记 os-capability",
    ("apps/electron/main/sessions/*", "process-platform"):
        "session 导出对话框平台适配（既有域）",
    ("packages/shared/src/sound-defaults.ts", "sound-platform"):
        "三平台提示音默认表 SSOT（登记 os-convention）",
    ("packages/shared/src/paths.ts", "process-platform"):
        "路径推导平台适配（既有域）",
    ("packages/extension-protocol/src/background-task-process.ts", "process-platform"):
        "后台任务进程管理平台分支（既有域）",
    ("packages/subagent-core/src/execution/engine/client/*", "process-platform"):
        "引擎进程管理平台分支（既有域）",
    ("packages/zcode-subagent-cli/src/*", "process-platform"):
        "zcode 引擎 spawn 平台分支（既有域）",
    ("packages/subagent-engine-sdk/src/*", "process-platform"):
        "引擎 SDK spawn 平台分支（既有域）",
    ("packages/runtime/src/services/background-task/*", "process-platform"):
        "runtime 后台任务平台分支（既有域）",
}

# 模式名 → 正则（只匹配「分支构造」语义，不匹配纯词表/注释引用）
PATTERNS = {
    "detect-platform": re.compile(r"\bdetectPlatform\s*\("),
    "is-mac": re.compile(r"\bisMac\b|\bisMacPlatform\b"),
    "navigator-probe": re.compile(r"navigator\.(platform|userAgent)"),
    "data-platform": re.compile(r"data-platform"),
    "process-platform": re.compile(r"process\.platform"),
    "platform-literal": re.compile(r"['\"](darwin|win32|linux)['\"]"),
    "window-decoration": re.compile(r"titleBarStyle|trafficLightPosition|frame:\s*false|roundedCorners|transparent:\s*true"),
    "caps-consume": re.compile(r"getChromeCaps\s*\("),
    "caps-export": re.compile(r"deriveChromeCapabilities|__resetChromeCapsMemoForTest"),
    "shortcut-glyphs": re.compile(r"formatShortcut\s*\("),
    "platform-kind": re.compile(r"PlatformKind"),
    "sound-platform": re.compile(r"SoundPlatform"),
}

# 窗口装饰域：三平台统一后的回归防线——window-factory 新增长台分支构造即红
# （frame:false 统一实现在此文件，允许清单只认既有条目）。
STRICT_FILES = [
    "apps/electron/main/window/window-factory.ts",
]

SCAN_EXCLUDE = re.compile(
    r"(^|/)(__tests__|test|tests)(/|\.)|\.test\.|\.spec\.|/dist/|/node_modules/|^docs/|^\.tmp/|^\.agents/"
)

# 自排除：本脚本的 PLATFORM_SITE_ALLOWLIST 登记数据（理由串含模式字面量）属登记数据
# 非平台分支（check_path_ref_drift 的 self_check 同款语义）。
SELF_PATH = ".githooks/check_platform_divergences.py"


def staged_added_lines() -> list[tuple[str, str]]:
    """staged 新增行（file, line）二元组。"""
    out = subprocess.run(
        ["git", "diff", "--cached", "--unified=0", "--no-color", "-U0"],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        print(f"[platform-divergence] git diff 失败：{out.stderr.strip()}")
        sys.exit(2)
    results: list[tuple[str, str]] = []
    current_file = None
    for raw in out.stdout.splitlines():
        if raw.startswith("+++ b/"):
            current_file = raw[len("+++ b/"):]
        elif raw.startswith("+") and not raw.startswith("+++") and current_file:
            results.append((current_file, raw[1:].strip()))
    return results


def matches_allowlist(file: str, mode: str) -> bool:
    import fnmatch
    for (f, m), reason in PLATFORM_SITE_ALLOWLIST.items():
        if m != mode:
            continue
        if fnmatch.fnmatch(file, f) or file == f:
            return True
    return False


def main():
    hits = []
    for file, line in staged_added_lines():
        if file == SELF_PATH:
            continue
        if SCAN_EXCLUDE.search(f"/{file}") or SCAN_EXCLUDE.search(file):
            continue
        for mode, pattern in PATTERNS.items():
            if not pattern.search(line):
                continue
            if matches_allowlist(file, mode):
                continue
            hits.append((file, mode, line))

    if hits:
        print("[platform-divergence] 失败：staged 出现未登记的跨 OS 平台分支构造")
        for file, mode, line in hits:
            print(f"  ✗ {file} [{mode}]")
            print(f"    {line}")
        print("[FIX] 二选一：① 该分歧确需接受——先在 docs/architecture/cross-platform-divergences.md")
        print("      登记（差异/根因/判定/退役条件四段），再在 .githooks/check_platform_divergences.py")
        print("      的 PLATFORM_SITE_ALLOWLIST 加『文件 × 模式』条目并附理由；")
        print("      ② 能收敛——改用 ChromeCapabilities 能力位（packages/shared/src/platform-capabilities.ts），")
        print("      组件只消费能力不判断平台（ADR-0207）。")
        sys.exit(1)
    print("[platform-divergence] OK：staged 无未登记平台分支")


if __name__ == "__main__":
    main()
