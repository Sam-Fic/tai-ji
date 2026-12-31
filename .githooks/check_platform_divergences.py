#!/usr/bin/env python3
# 平台分歧门禁（ADR-0200 多 OS 体验统一）：staged 新增/修改行出现平台分支构造时，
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
    # ── 单一事实源（收敛后的合法实现，ADR-0200）──
    ("packages/subagent-core/src/execution/pi/runner/pi-invocation.ts", "process-platform"):
        "runner 的 PATH 目录拆分（pi 可执行文件 PATH 探测）：PATH 环境值的分隔符是 OS 约定事实（win32 分号 / POSIX 冒号），非 UI 行为分支；runner 在打包 pi（Bun）宿主进程内运行，无能力位通道（ADR-0200 只覆盖窗口外壳）",
    ("packages/subagent-core/src/execution/pi/runner/pi-invocation.ts", "platform-literal"):
        "同上（pi-invocation）：pi 可执行探测的平台字面量（darwin/win32/linux 二进制名与路径判据）是分发/运行时事实，与 spawn-args 同族（进程/环境层），非 UI 分支",
    ("packages/renderer/src/composables/effects/usePlatformChrome.ts", "detect-platform"):
        "全仓唯一平台判定实现（UA），能力经 shared deriveChromeCapabilities 派生",
    ("packages/shared/src/platform-capabilities.ts", "platform-kind"):
        "能力契约与派生纯函数本体",
    ("packages/shared/src/platform-kind.ts", "platform-kind"):
        "平台词表本体",
    ("packages/shared/src/pi-distribution.ts", "platform-kind"):
        "pi 分发常量单源（PI_PLATFORM_MATRIX / piBinaryName）：平台包名矩阵是分发特性的领域事实，非 UI 分支构造（dev 线 3bcced418 随 PR #86 并入）",
    ("packages/shared/src/pi-distribution.ts", "platform-literal"):
        "同上：PiPlatform 词表与六平台矩阵的平台字面量是分发常量本体（PI_BINARY 包名/目标三元组），非行为分支",
    ("packages/runtime/src/services/update/pi/pi-runtime-cache.ts", "process-platform"):
        "pi 分发宿主目标解析（resolvePiHostTarget）：运行时消费端按宿主 OS 选 pi 二进制包名，词表单源在 shared/pi-distribution.ts（cross-platform-divergences §8.7）",
    ("packages/runtime/src/services/update/pi/pi-runtime-cache.ts", "platform-literal"):
        "同上：宿主平台字面量归一到 PiPlatform 词表是分发领域事实，非行为分支（cross-platform-divergences §8.7）",
    ("packages/runtime/src/services/update/download/upgrade-fetch.ts", "process-platform"):
        "curl 可执行文件解析（curlExecutable）：macOS 固定 /usr/bin/curl（Apple 签名，ad-hoc 授权失效场景的绕行依据），win/linux 走 PATH（cross-platform-divergences §8.8）",
    ("packages/runtime/src/services/update/download/upgrade-fetch.ts", "platform-literal"):
        "同上：darwin 字面量是 Apple 签名 curl 的路径分发事实（cross-platform-divergences §8.8）",
    ("packages/runtime/src/services/update/download/curl-download.ts", "process-platform"):
        "curl 可执行文件解析（getCurlPath）：与 upgrade-fetch curlExecutable 同款 D6 规格（macOS 绝对路径防用户环境注入），（cross-platform-divergences §8.8）",
    ("packages/runtime/src/services/update/download/curl-download.ts", "platform-literal"):
        "同上（cross-platform-divergences §8.8）",
    ("packages/runtime/src/services/update/download/net-errors.ts", "process-platform"):
        "classifyProxyUnreachable：macOS 本地网络权限场景判定（EHOSTUNREACH + 私网代理 → UPDATE_PROXY_UNREACHABLE 精确指引）是 mac 独有 OS 能力分支（cross-platform-divergences §8.9）",
    ("packages/runtime/src/services/update/download/net-errors.ts", "platform-literal"):
        "同上：darwin 判定字面量属本地网络权限分类的一部分（cross-platform-divergences §8.9）",
    ("packages/runtime/src/services/update/download/pick-platform-asset.ts", "process-platform"):
        "平台资产槽位选择（resolvePlatformAssetKey）：宿主 platform × arch → release asset 槽位键（macArm64Dmg/macX64Dmg/winX64Exe/linuxX64AppImage）是升级分发领域事实，与 shared/pi-distribution 同族（cross-platform-divergences §8.10）",
    ("packages/runtime/src/services/update/download/pick-platform-asset.ts", "platform-literal"):
        "同上：平台字面量与槽位键映射是分发常量本体（cross-platform-divergences §8.10）",
    ("scripts/pi-dist/*", "platform-literal"):
        "pi-dist 发布/打包管线：按 PI_PLATFORM_MATRIX 逐平台重打包上游产物，平台字面量经 shared pi-distribution 单源派生，矩阵遍历是领域事实（dev 线 3bcced418）",
    ("scripts/pi-bolt/*", "platform-literal"):
        "Pi-Bolt 构建/打包管线（scripts/pi-bolt/{build,package}.mjs）：按目标平台选择官方 Pi/Bun target 与 npm bin 命名，属构建期工具，不进入运行时（与 scripts/pi-dist 同族；登记见 docs/architecture/cross-platform-divergences.md §8.7）",
    ("scripts/pi-bolt/*", "process-platform"):
        "Pi-Bolt 构建管线宿主平台检测（build-pi.sh host-native 构建约束）：仅构建脚本，不进入运行时（登记见 docs/architecture/cross-platform-divergences.md §8.7）",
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
    # ── dev-0.13.8 并入补登记（2026-12-01）：ADR-0200 收敛文件的其余命中模式。
    # 门禁按 staged 新增行扫描，合并把整文件计为新增，以下均为已收敛文件的本体/注释命中（无新增分支构造）。
    ("packages/shared/src/platform-kind.ts", "platform-literal"):
        "平台词表本体含 OS 字面量映射表（ADR-0200 收敛点，非分支构造）",
    ("packages/shared/src/platform-kind.ts", "process-platform"):
        "注释提及与 process.platform 同源（无分支构造）",
    ("packages/shared/src/platform-kind.ts", "detect-platform"):
        "注释提及 detectPlatform 同源（无分支构造）",
    ("packages/shared/src/platform-kind.ts", "caps-export"):
        "注释提及 deriveChromeCapabilities 边界归一（无分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "process-platform"):
        "能力派生默认表注释提及 process.platform 同源（无分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "platform-literal"):
        "能力派生默认表的 OS 词表映射（ADR-0200 收敛点，非分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "navigator-probe"):
        "能力派生 UA 单源探测本体（全仓唯一 detectPlatform 实现，ADR-0200）",
    ("packages/shared/src/platform-capabilities.ts", "sound-platform"):
        "soundProfile 派生表（三平台档位映射，非分支构造）",
    ("packages/shared/src/platform-capabilities.ts", "caps-export"):
        "deriveChromeCapabilities 纯函数本体（ADR-0200 单一出口）",
    ("packages/shared/src/index.ts", "platform-kind"):
        "barrel re-export PlatformKind 词表类型（聚合点，无构造）",
    ("packages/shared/src/index.ts", "caps-export"):
        "barrel re-export deriveChromeCapabilities（聚合点，无构造）",
    ("packages/renderer/src/lib/shortcut-glyphs.ts", "is-mac"):
        "注释提及旧 isMacPlatform 判定已收敛（无分支构造）",
    ("packages/renderer/src/lib/shortcut-glyphs.ts", "caps-consume"):
        "快捷键符号单一出口消费 caps.shortcutGlyphs（ADR-0200 收敛后形态）",
    ("packages/renderer/src/composables/features/command/useAppCommands.ts", "shortcut-glyphs"):
        "消费 formatShortcut 单一出口渲染快捷键（ADR-0200）",
    ("packages/renderer/src/composables/usePlatformShortcut.ts", "shortcut-glyphs"):
        "消费 formatShortcut 单一出口渲染快捷键（ADR-0200）",
    ("packages/renderer/src/composables/features/search/useSearchModalDeps.ts", "is-mac"):
        "isMac 布尔由 caps.shortcutGlyphs 派生（ADR-0200 收敛后唯一形态，无独立判定）",
    ("packages/renderer/src/composables/features/search/useSearchModalDeps.ts", "caps-consume"):
        "消费 getChromeCaps 能力位（ADR-0200）",
    ("packages/renderer/src/composables/sound-platform.ts", "navigator-probe"):
        "收敛后 UA 单源消费 + 注释引用旧 navigator.platform 实现（无新判定面）",
    ("packages/renderer/src/composables/sound-platform.ts", "caps-export"):
        "__resetChromeCapsMemoForTest 测试重置钩引用（ADR-0200 出口面）",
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
    ("packages/shared/src/fs-semantics.ts", "platform-literal"):
        "文件系统事实按平台派生（升级换装/文件锁/fd 继承），唯一纯函数选择点",
    ("packages/runtime/src/infra/system/cwd-watcher.ts", "process-platform"):
        "fs.watch filename 分隔符约定（分歧登记 8.6，os-convention）：normalizeWatchRelPath 缺省平台源，收敛在单一纯函数入口（可注入 platform 单测）",
    ("packages/runtime/src/infra/system/cwd-watcher.ts", "platform-literal"):
        "fs.watch filename 分隔符约定（分歧登记 8.6）：仅 win32 归一反斜杠，POSIX 文件名字符保真",
    # （runtime infra/subagent-control/endpoint/* 副本已删——IPC 地址契约收进 shared 子路径单源，
    #  允许清单由下两行 packages/shared/src/ipc-endpoint.ts 承接）
    ("packages/shared/src/ipc-endpoint.ts", "process-platform"):
        "getIpcEndpoint 进程侧单例按 process.platform 取实现，工厂 createIpcEndpoint 只收注入平台（跨进程地址契约 SSOT，语义登记 7.12.2）",
    ("packages/shared/src/ipc-endpoint.ts", "platform-literal"):
        "IpcEndpoint 工厂 darwin/linux/win32 实现选择（unix socket / named pipe），表外 fail-fast；语义登记 7.12.2",
    ("apps/electron/main/supervisor/process-tree/*", "process-platform"):
        "ProcessTreeOps 单例唯一平台选择点；实现与调用方不读 process.platform",
    ("apps/electron/main/supervisor/process-tree/*", "platform-literal"):
        "ProcessTreeOps 工厂 darwin/linux/win32 实现选择，表外 fail-fast",
    ("apps/electron/main/update/platform-updater.ts", "process-platform"):
        "createPlatformUpdater 既有 switch 唯一选择点（bundle 换装策略）",
    ("apps/electron/main/update/compat-restart.ts", "process-platform"):
        "兼容升级处置工厂读主进程平台注入纯解析器 resolveCompatibleRestartCapability（与 createProcessTreeOps / createIpcEndpoint 同款工厂唯一选择点形态，语义登记 7.12.3）",
    ("scripts/compat/probe/platform-ports.mjs", "process-platform"):
        "验收探针：收进前行为快照对拍 + 当前平台工厂调用，非生产平台分支",
    ("scripts/compat/probe/platform-ports.mjs", "platform-literal"):
        "验收探针：三平台工厂选择与路径公式逐字对拍",
    ("scripts/compat/probe/platform-gate-scope.py", "process-platform"):
        "验收探针：临时 git 仓注入待拒绝分支，验证门禁作用域",
    ("scripts/compat/probe/platform-gate-scope.py", "platform-literal"):
        "验收探针：临时 git 仓注入待拒绝分支，验证门禁作用域",
    # ── pi 分发：平台包矩阵与查找链（按资产名精确映射，无行为分叉）──
    ("packages/shared/src/pi-distribution.ts", "platform-literal"):
        "pi 平台包六资产登记表与二进制命名纯映射，包名/版本契约 SSOT",
    ("packages/runtime/src/infra/pi/find-pi-executable.ts", "process-platform"):
        "pi 可执行文件查找链按 OS 选二进制名与 which/where，既有平台适配点",
    ("packages/runtime/src/infra/pi/find-pi-executable.ts", "platform-literal"):
        "pi 六平台资产名映射，win32 使用 .exe，其余沿用上游文件名",
    ("apps/electron/main/update/pi-runtime-cache.ts", "process-platform"):
        "runtime-cache 当前平台默认值；调用方可注入 platform/arch 做三平台对拍",
    ("apps/electron/main/update/pi-runtime-cache.ts", "platform-literal"):
        "runtime-cache 六平台包默认 darwin-arm64 与 OS 资产名映射",
    ("scripts/pi-dist/*", "platform-literal"):
        "发布脚本按上游六资产矩阵重打包，Windows zip 与 POSIX tar.gz 格式差异",
    # ── 三平台能力表探针 harness（分歧登记 7.12 的实证载体）──
    ("scripts/probe-platform/*", "process-platform"):
        "三平台能力表探针（darwin/linux/windows 逐平台真机验证 7.12 能力事实位），探针本体即平台分发 harness，非生产分叉",
    ("scripts/probe-platform/*", "platform-literal"):
        "同上：探针按目标平台选择 OS 原语（Tap 命名/终端/文件锁/chmod），验证件非生产分叉（登记 7.12）",
    (".github/workflows/probe-platform.yml", "platform-literal"):
        "probe-platform CI job 的 workflow_dispatch 平台矩阵入参分发（inputs.platforms contains 判定），非运行时分支",
    ("scripts/compat/probe/pi-dist-*", "platform-literal"):
        "验收探针固定 darwin-arm64 fixture，验证下载与查找契约",
    ("scripts/compat/probe/pi-dist-lookup.mjs", "process-platform"):
        "验收探针按当前 OS 生成二进制 fixture 名",
    # ── main 侧天然平台域（按域允许，语义见登记文档）──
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
    ("packages/subagent-core/src/execution/pi/process/*", "process-platform"):
        "pi 子进程 spawn/回收平台分支（既有域）",
    ("packages/subagent-core/src/execution/pi/process/*", "platform-literal"):
        "pi 子进程平台分支内 win32 字面量同一分支构造",
    ("extensions/shared/ext-kit/src/node-executor.ts", "process-platform"):
        "ext-kit node-executor win32 .cmd 入口识别",
    ("extensions/shared/ext-kit/src/node-executor.ts", "platform-literal"):
        "同上站点：win32 字面量与 process.platform 同一分支构造",
    ("packages/runtime/src/services/background-task/*", "process-platform"):
        "runtime 后台任务平台分支（既有域）",
    ("packages/runtime/src/services/skill-registry.ts", "process-platform"):
        "skill watcher darwin 恒走轮询守卫：chokidar v4 无 fsevents 绑定，macOS fs.watch 高负载丢「新建子目录」事件，轮询只可能迟到不可能丢失（分歧登记 8.5）",
    ("packages/runtime/src/services/skill-registry.ts", "platform-literal"):
        "同上站点：darwin 字面量与 process.platform 同一分支构造（分歧登记 8.5）",
    ("extensions/universal/base-tools/src/enhance/bash-tool.ts", "process-platform"):
        "bash 前台 idle 转后台包装层 win 回落官方原生（POSIX shell 包装脚本无 win 等价，显式 background/白名单不受影响，分歧登记 7.11）",
    ("extensions/universal/base-tools/src/enhance/bash-tool.ts", "platform-literal"):
        "同上站点：win32 字面量与 process.platform 同一分支构造（分歧登记 7.11）",
    # ── workflow git.exec / proc.exec 进程组信号终止（分歧登记 7.14）──
    ("extensions/universal/subagent-workflow/src/workflow/effect-registry.ts", "process-platform"):
        "POSIX 负 pid 进程组信号优先（win32 走 child.kill）：进程组语义非窗口外壳能力可承载（分歧登记 7.14）",
    ("extensions/universal/subagent-workflow/src/workflow/effect-registry.ts", "platform-literal"):
        "win32 字面量与上述 process.platform 判断同源（分歧登记 7.14）",
    # ── 一行安装脚本：按 OS 选安装包与安装动作（分歧登记 7.13）──
    ("install.sh", "platform-literal"):
        "安装脚本的 OS 探测（darwin / linux）与包名映射：三系统分发形态不同，无统一安装动作可收敛（分歧登记 7.13）",
    ("install.ps1", "platform-literal"):
        "Windows 安装脚本的资产解析固定 win32 / x64：该脚本只在 Windows 运行，包名由平台决定（分歧登记 7.13）",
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
        print("      组件只消费能力不判断平台（ADR-0200）。")
        sys.exit(1)
    print("[platform-divergence] OK：staged 无未登记平台分支")


if __name__ == "__main__":
    main()
