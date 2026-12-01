/**
 * bundled-fonts —— 产品默认字体内嵌（ADR-0207 字体内置化）。
 *
 * 收敛前三系命中三个系统字体（mac PingFang SC + SF / win 微软雅黑 + Segoe UI /
 * linux Noto Sans CJK SC），字形宽度与行高不同、中档字重不可达。现默认栈改为
 * 「内置字体优先、系统栈回落」（style.css :root 的 --font-sans / --font-mono）：
 *   - 拉丁：Inter Variable
 *   - CJK：Noto Sans SC Variable（与 e2e 视觉基线同族同源——测试层 2026-10-12
 *     起即用该包做字体固定，产品与基线同源消除「基线测的字体 ≠ 产品跑的字体」错位）
 *   - 等宽：JetBrains Mono Variable（固定默认等宽字体使 240px 行容量承诺与终端
 *     cell 度量成为契约，见 useTerminalXterm 实测改造）
 *
 * 经 JS import（非 CSS @import）：rolldown-vite 的 CSS 管线不解析 CSS 内 bare
 * specifier @import（实测丢弃），JS import 走模块解析器（katex 字体同款路径）。
 * fontsource 的 index.css 内含全部 unicode-range 子集的 @font-face，Vite 按需
 * 产出 woff2 资产（相对路径，file:// 可加载）；运行时按页面字符加载子集。
 *
 * 用户覆盖（ADR-0191 两层结构）不变：--font-ui / --font-mono-ui 槽位优先，
 * 清除走 removeProperty 回落本默认栈。槽位机制见 apply-system-to-dom.ts。
 */
import '@fontsource-variable/inter/index.css'
import '@fontsource-variable/noto-sans-sc/index.css'
import '@fontsource-variable/jetbrains-mono/index.css'
