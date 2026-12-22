---
name: taiji
description: AI Agent 桌面工作台 · 太极纯灰（v6）设计系统
colors:
  bg: "#242428"
  surface: "#18181b"
  fg: "#e6e6e6"
  muted: "#949494"
  border: "rgba(255, 255, 255, 0.07)"
  accent: "#7fb89c"
  success: "#78a87e"
  warn: "#b79c54"
  danger: "#bf6b6b"
typography:
  sans:
    fontFamily: "system-ui, 'PingFang SC', 'Helvetica Neue', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif"
    fontSize: "14px"
  mono:
    fontFamily: "'JetBrains Mono', 'IBM Plex Mono', ui-monospace, Menlo, monospace"
    fontSize: "13px"
rounded:
  sm: "6px"
  md: "8px"
  card: "12px"
  lg: "12px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  button-default:
    backgroundColor: "{colors.accent}"
    textColor: "#152019"
    rounded: "{rounded.md}"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.fg}"
    border: "1px solid {colors.border}"
    rounded: "{rounded.md}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.fg}"
    rounded: "{rounded.md}"
  button-danger:
    backgroundColor: "transparent"
    textColor: "{colors.danger}"
    rounded: "{rounded.md}"
---

# taiji 视觉设计系统（太极纯灰 · v6）

> **权威链（2026-09-13 文档资产收敛裁决）**：
> - **值真值 = [`packages/renderer/src/style.css`](../packages/renderer/src/style.css) 的 `:root` tokens**（运行时唯一源）。本文件 §4 token 表与它挂值相等检查（pre-commit 检查）。
> - **本文件（docs/DESIGN.md）= 视觉范式权威 + token 登记对照 + AI / impeccable 视觉上下文入口**。范式冲突以本文件为准；值冲突以 style.css 为准，并回修本文件。
> - 原 `docs/page-design/` 目录整体退役（2026-09-13）：v6-master-spec.md 与 traffic-light-layout.md 的有价值内容已并入本文件，其余文件（v6-tokens.css / v6-spec-*.html / v6-spec-base.css / 各 demo html 等）已删除，git 可追溯。
> - 设计演变史见 [docs/design-evolution.md](./design-evolution.md)。

## §1 背景

taiji：基于 Electron + Vue 3 + Node.js Runtime 的 AI Agent 桌面工作台，通过子进程 RPC 调用 pi（AI coding agent CLI），用户画像是每天 6h+ 与 AI Agent 协作的开发者。

v6 重构的三个缘由：
1. **视觉层**：v3 冷蓝暗色设计系统工程化程度不弱，但观感「不够现代、不够简洁」，根因是五个「克制」缺失（对标 Codex/Claude/Linear）。v6 不是换色，是把五原则更彻底地应用到全部页面。
2. **架构层**：renderer 内部复杂度欠债——useChat 违反 per-session 隔离 ADR-0049、stores 互相 import、Sidebar 上帝组件、settings 与 v6 全屏形态根本冲突，阻碍 plugin 扩展体系落地。
3. **扩展层**：两套扩展机制并存（pi extension 已实现 / plugin-sdk renderer 零消费），需统一为可承重的 plugin 渲染体系。

用户授权：全面大胆重构，大刀阔斧，不用考虑成本/兼容性。时序：先架构后视觉（阶段 0 测试 → A 整体架构 → B renderer 局部 → C v6 视觉层）。

---

## §2 目标

### 2.1 视觉目标

对标 Codex / Claude / Linear / Figma / Notion / Raycast / Stripe 的极简专业风格。一句话哲学：

> **冷蓝暗色不变，shell 三栏不变，对标极简专业——「层级代替边框、圆角档位提升、正文提亮、内容收窄、彩色降噪」五原则更彻底地应用到全部页面。**

> **v2 演进（2026-08-02）**：色相从「冷蓝」演进为「太极阴阳 6 主题预设」（默认太极·玄，纯灰系）。五原则不变，色相成为可切换的表层。

### 2.2 架构目标

- renderer 六层清晰（Shell / Workspace / Feature / **ExtensionHost** / **RenderingProtocol** / Foundation）
- per-session 状态隔离内建（ADR-0049 工厂范式一等公民）
- stores 零互相 import，事件消费逻辑归 composable 层
- plugin 渲染体系落地（4 视图维度 × 3 自定义级别 × 16 挂载点，见 §7）

### 2.3 扩展目标

- plugin-sdk 作为进程架构主干（生命周期/Worker 隔离/懒激活）
- GuiComponent 作为 pi extension + plugin 共享的统一渲染协议
- pi extension 开箱即用（ANSI 兜底永留）
- tasks(goal/todo) 作为第一个 builtin plugin 验证机制能否跑通

### 2.4 验收基准

| 维度 | 基准 |
|---|---|
| 视觉 | 令牌/视觉唯一权威 = style.css :root 与本文件 §4 挂值表（CSS_TOKEN_SSOT_CHECK 守护）；三层背景肉眼可辨；impeccable AI slop test 通过；正文全部过 WCAG AA |
| 架构 | runtime 三层契约名实相符；shared 无运行期实现；IPC 仅 OS 特权；renderer stores 零互相 import |
| 测试 | coverage 启用进 CI；E2E 双轨进 CI；对话流/session 生命周期/设置持久化有 E2E 覆盖 |
| 扩展 | builtin tasks plugin 跑通；core 零 tool name 硬编码特判 |

---

## §3 设计原则

### 3.1 视觉五原则（不可变）

| # | 原则 | 具体含义 |
|---|------|---------|
| 1 | **层级代替边框** | 静态容器只用一个表面色，不叠加 border；靠 bg 层级浮起分隔。border 仅保留给浮起可交互容器（popover/dialog/composer）和 focus 态 |
| 2 | **圆角档位提升** | `--radius-sm` 6px（全局默认档）；卡片/浮层/composer 12px（demo 卡片形态统一 lg 档，无 10px 档）；徽章/pill 999px 胶囊 |
| 3 | **正文提亮** | 正文位置统一用 `--neutral-fg`（暗色下 ≈14.2–14.9:1，2026-10-17 六主题 v2 微降入舒适带）；工具行/次要落 `--neutral-mid`（~5.8:1，过 AA 大字线）；时间与元信息落 `--neutral-dim`（卡面 ~3.5:1 / 侧栏 ~3.0:1，低显著度装饰性文字的显式取舍）；仅极弱/装饰位置保留 faint |
| 4 | **内容收窄** | assistant 居中 720px（整 turn 居中，UserBubble 列内右浮）；设置内容列同 720px 左对齐；Composer 非 landing 对齐同列。例外：对话卡内内容列宽由 PanelContainer 派生（卡宽 2/3，720px 下限后撑满——feat-chat-flow-width，2026-10-14 修订；720 为窄卡下限与全局 token 口径） |
| 5 | **彩色降噪** | 保留 git 语义色（M/A/D 降为极小圆点或单字）+ accent + 真 failure 的 danger，其余降灰阶。从色块/pill 降级为极小圆点或单字 badge |

### 3.2 impeccable 禁令（违反必返工）

- **禁 >1px 彩色侧边条**做选中/强调/分隔（改用 bg 实色块 + 蓝字）。**豁免**：编辑式 admonition（`.note` / `.warn` callout）的左色条是文档内联提示的分类标记（note=accent / warn=danger），不是卡片选中手段，不属此禁令〔2026-09-13 自 design-system.md 边界澄清并入〕
- **禁嵌套卡片**（一个表面色容器不叠加 border；嵌套层级不超过 3 层明度递进）
- **禁 AI slop**：uppercase tracking-wider 装饰文字、emoji（用内联 SVG）、无意义渐变、装饰性 pill
- **禁自创组件样式**：必须用 SSOT class（`.btn-*`）或 token；**class 名正确不代表 CSS 值正确，需逐字核对视觉值**
- **禁硬编码视觉值**：颜色/间距/圆角全部 token 化（stage 底色等声明项例外）

### 3.3 架构原则

| # | 原则 | 含义 |
|---|------|------|
| 1 | **插件隔离优先（No DOM Access 铁律）** | 插件代码绝不进 renderer 进程，经结构化数据或声明式元数据驱动 |
| 2 | **声明式优先于编程式** | contribution 在 manifest 声明，支持懒激活、静态分析 |
| 3 | **数据驱动渲染** | 插件提供数据，renderer 统一渲染，插件无法直接影响 DOM |
| 4 | **单一渲染协议** | pi extension 和 plugin 共用 GuiComponent |
| 5 | **API 稳定性分层** | stable/proposed/internal，主干化即冻结点，Object.freeze 防篡改 |
| 6 | **per-session 隔离内建** | useSessionScopedState 工厂一等公民，默认隔离 |

### 3.4 选中态二分规则（D8 裁决，统一全局）

v6 审查发现「被选中」出现三种视觉语言，统一为二分：

| 类型 | 适用组件 | 范式 |
|---|---|---|
| **tab 型** | drawer L1-L2 tab / FormOverlay form-tab / plugin seg-tab / overlay L1 分段 | `bg-surface-hover` + `border-border` + `text-neutral-fg`（solid hover tone，§5.3.1 基准；〔2026-12-20 统一裁决〕旧中性浮起形态退役，见下方注记） |
| **列表项型** | SessionItem / FileTree / SearchModal sm-item / form-option / wf-call / CommandPopover 项 / SettingsNavItem | `bg-surface` + `text-accent`（实色块 + 蓝字，无 ring 无左条） |

**accent-soft 仅留瞬时高亮**（fresh 新增项 / is-current popover 项），不作持久选中态。

**已登记例外**（demo 落地取舍，非范式违反）；
〔2026-10-14 §5.3.1 全族迁移 → 2026-12-20 统一〕tab 型选中态基准 = `bg-surface-hover` + `border-border` + `text-neutral-fg`（§5.3.1，较新裁决）；原 2026-10-04 注记「L1 tab 回归 bg-elevated + neutral-fg」随全族迁移退役——drawer L1 / overlay L1 / ItabStrip 全部采 §5.3.1 形态。sidebar `SegmentedTab`（§5.3）保留 `bg-bg-elevated` 浮起形态，登记为例外（sidebar 区域样式统一任务启动时再收敛）：
- **TurnRail mini-map 节点**：active 用 `bg-accent-soft + inset accent-ring`（第三种视觉语言）。理由：mini-map 是「当前位置指示器」语义（非持久选中），且节点极小（224px 浮层内），accent-soft 染底 + ring 提供最强可见性。属瞬时高亮的延伸。
- **SearchModal sm-item**：用 `bg-surface-hover` + accent 蓝字/蓝 icon（非列表项型默认的 bg-surface）。理由：dialog 底 = surface，sel 用 bg-surface 会同色淹没，改 surface-hover 靠蓝字区分（Linear/Raycast 范式）。
- **CommandPopover 项**（composer 四路插入浮层候选行）：用 `bg-surface-hover` + `text-neutral-fg`，键盘高亮与 hover 同形态，不染 accent。理由：对齐 demo 插入浮层 `.pop-item.hot` 行语言（`--hover` 底 + 前景提 fg，real `--surface-hover` 同值直引），浮层高亮是「当前项」指示而非持久选中。

### 3.5 实践原则（2026-08-02 demo 迭代记录在案）

> 以下 8 条来自设计原型阶段多轮迭代的实际教训，是 §3.1 视觉五原则在具体场景的展开。涉及状态指示的已在 §5.6 / §9 对齐。

#### 3.5.1 Token 语义归位，不要「就近借色」

实色背景上的前景元素（文字/图形）必须用该色的 `-fg` 变体，不从 neutral 谱系借。

**事故**：drawer unread badge 圆点用 `--neutral-fg`，玄主题下 accent（事故时值 `#cfcfd4`；现行定稿 `#a5adc2`）与 neutral-fg(`#dedee2`) 亮度差仅 ~4%，圆点融进胶囊底不可见。`--accent-fg`（`#1a1a1c` 深字）才是 accent 实色上的正确前景色，6 个主题预设都配了对。

**检查**：看到 `background: var(--accent)` + 前景元素，前景应该是 `--accent-fg`，不是 `--neutral-fg`。

六主题令牌契约（实底必有前景令牌）：`--accent-fg` / `--danger-fg` / `--success-fg` 对各自实底配对齐全，组件实底前景一律走对应 `-fg` 令牌、禁止写死颜色。对比度分线断言（数值表见 §4.4，单测 contrast-tokens.test.ts 实底前景场景同线断言）：`--accent-fg` / `--success-fg` 为深字公式，六主题全过 WCAG AA 4.5:1 正文线；`--danger-fg` 为亮字（`var(--neutral-fg)`，2026-10-23 裁决——中明度 danger 实底上任何亮字数学上过不了 4.5:1，旧深字公式压线凑 AA 致红底暗红字视觉发闷已废弃），按 WCAG 1.4.11 图形组件线 3:1 断言（对齐 destructive 按钮既有先例）。`--warn` 不设 `-fg`：warn 只以圆点、软底、描边、文字色出现，不提供实底用法（中间调黄配任何实底字都过不了 AA），新代码不得给 warn 加实底。`--success-fg` 不随 danger 改亮字：success 底明度更高，亮字仅 2.18:1 连组件线都不过，保留深字公式。

#### 3.5.2 信号编排：空间分离 + 异常优先 + 常态归零

多个独立状态维度表达时：
- **空间分离**：不同维度放不同位置（左/右），物理上不可能重叠
- **异常优先**：只异常态（running/waiting/error）出现视觉元素；最常见态（done）不占任何视觉
- **一态一手段**：同一状态只用一种视觉手段（dead 已用 `opacity:0.5` 表达，不再加 badge）

SessionList 列表行遵循本条（左未读圆点 + 右异常态 badge，done 无 badge），具体 badge 矩阵见 §5.6A。ForkGroup 分支行不显示状态（§3.5.4）。非列表主行状态点等场景用 §5.6B 的 7px 圆点范式；GitPanel 行级状态按 §5.6B 的三色状态字母条款（M=warn / A=success / D=danger / U=danger+bold / R=info / ?=neutral-mid）。

#### 3.5.3 视觉对齐看「内容外缘」，不看「容器外缘」

对齐两个区块时对比的是用户实际看到的内容边界，不是 DOM 容器的 border-box。**双重 padding 是最常见的对齐陷阱**。

**事故**：Composer `.comp-wrap` 左右 20px padding 把内层 `.comp-box` 压成 680px，而对话流 `.ms-assistant-col` 直接 720 无内层 padding，导致 composer 比对话流窄一圈。修法：去掉外层水平 padding，box 外缘铺满。

**检查**：用 `getBoundingClientRect()` 测最内层可见元素的 left/right，不测容器。

#### 3.5.4 去掉只服务于「习惯」的元素

一个视觉元素如果存在理由只是「其他组件都有」或「以前这样」，而信息已由别的方式承载，删掉。

**实例**：
- ChangeSetCard 的 chevron 箭头——header 整行可点击展开/收起，箭头不提供额外信息，占 20px 缩进 + 视觉噪音。删掉后标题和其他 block 左缘对齐（之前缩进 32px）
- ForkGroup 分支行的状态点 / 未读 ring / stop 按钮——fork 分支只需表达「有分支」，状态归主 session 行。全删，单行 = 序号 + 标题 + 时间

**判断**：遮住这个元素，用户会丢失什么信息？什么都没丢 = 噪音。

#### 3.5.5 固定元素必须移出滚动容器

「固定在可视区」的元素（rail / FAB / 自定义滚动条）不能放在 `overflow: auto` 的内容流里——`position: absolute` 在滚动容器内是相对**内容区**定位，会随内容滚动。

**事故**：TurnRail 原是 `.ms-scroll` 子元素，滚动时跟着内容跑。修法：加一层 `.ms-shell`（不滚动）作定位锚点，TurnRail 移成 `.ms-scroll` 的兄弟。

**通用**：要么 `position: sticky`，要么提到滚动容器外。

#### 3.5.6 滚动条是「环境噪音」，不是「信息」

滚动条目标是「需要时能找到，不需要时不存在」。全局 `::-webkit-scrollbar` 从 8px 改 **4px** + 透明 track + 圆角胶囊 thumb + hover 提亮（`neutral-faint` → hover `neutral-dim`）。进一步：对话流原生滚动条完全隐藏，TurnRail 的 spine（6px 暗条）+ thumb 物理合并成滚动条（spine=track，thumb=可视区，可拖拽，滚动联动）。

**TurnRail thumb 色阶**（accent 谱系递进）：thumb 默认 `accent-soft`（accent × 10% 透明，弱）+ `border-left: 2px solid var(--accent)` → hover `color-mix(accent 22%)`（中）→ 拖拽 active `color-mix(accent 30%)`（强），三档均在 accent 谱系内递进（对话流内的滚动条与 TurnRail 同语义，用 accent 色而非 neutral）。

#### 3.5.7 分层概念翻译成已有视觉语言

引入新抽象层（Project / Workspace / Worktree）时用已有 token 和范式，不新造视觉系统。同语义的元素用同色，让用户形成「色 = 维度」的直觉：
- **worktree chip + fork 序号 pill + git-branch 图标** → 都用 `--reasoning`（低饱和紫）= git 分支维度
- **主 checkout** → 无 chip（常态归零，仅 worktree 需要标记分支维度）

#### 3.5.8 静态 demo 的「展示级」边界

demo 阶段功能做到「可见 + 可交互 + 数据 mock」即够。不接 runtime 链路（模型不真筛、附件不走 file picker、命令不真执行），但前端交互必须真——popover 能开能关、选中改 label、chip 能注入能删、query 筛选 + 键盘导航。

**反模式**：要么不做（按钮没反应），要么做满（接 demo 用不上的 RPC）。展示级是中间正确的点。

---

## §4 Design Tokens

> **真相源**：[`packages/renderer/src/style.css`](../packages/renderer/src/style.css) 的 `:root`（token 值真值，运行时唯一源）。以下值与该文件逐字对齐，受挂值相等检查保护（pre-commit）；运行时值更新时须同 commit 回写本表。
> 本节取代 v6-design.md §2 / v6-summary.md §3（两文档已删除，残值并入本文档）与 v6-spec-tokens.html（已删除，2026-09-13 退役，git 可追溯）。

### 4.1 背景层级（五层职能分层：读的地方沉下去，操作的地方浮上来）

```css
--bg-stage:     #111114;   /* 窗口壳：标题栏底、卡片之间的缝（全场最深；黛蓝 #0e0f15 / 暖墨 #100e0c 各自落定）*/
--bg:           #242428;   /* 框架层：侧栏/composer/settings 内容区（同层同色）*/
--bg-sunken:    var(--bg); /* 框架层沉底同值跟随（语义 = 与宿主 --bg 同值）*/
--bg-input:     #1d1d20;   /* 内容层内次级：代码块/文件 chip 底/实例 tab 非激活底*/
--surface:      #18181b;   /* 内容层：对话流/右抽屉/底抽屉阅读区（沉底，各卡自持 border + shadow；2026-10-17 六主题 v2：阶梯整体脱离近纯黑区）*/
--bg-card:      #2d2d30;   /* 操作域浮起容器：设置分组卡片等（亮于 --bg 一档）*/
--bg-elevated:  #323236;   /* 浮层档（2026-10-13 用户裁决 demo 方案 A 后：popover/hover 卡族已迁 composer 同源档 bg-bg + border；tab 型 segmented active 凹陷槽浮起消费随 2026-12-20 tab 型选中态统一（§5.3.1 基准）退役，现存消费方 = sidebar SegmentedTab（登记例外）/ dialog / 内联浮面；用户气泡 --bubble-bg 随本层派生，暗族同值；亮族独立 #fefefe）*/
--surface-2:    #2e2e32;   /* 次级表面（header 浮起分层 / sidebar SegmentedTab 内项 active——tab 型选中态消费已随 2026-12-20 统一退役，仅存非选中态用途）*/
--surface-hover:#2d2d31;   /* hover 态（兼 tab 型选中态基准底，§5.3.1） */
```

**五层阶梯**（玄值由深到浅：`#111114 → #18181b → #1d1d20 → #242428 → #323236`，越浮越亮；2026-10-17 六主题 v2 暗族整梯上移脱离近纯黑区，黛蓝/暖墨按各自色相同步推导——stage 各自分落 #0e0f15/#100e0c 不再共享）：
- **窗口壳**：`--bg-stage` `#111114`（ShellView .stage 引用；黛蓝 preset `#0e0f15` / 暖墨 preset `#100e0c` 各自落定，缝隙不再与他主题色相打架）。**亮色（皓族）**：`--bg-stage` `#dee3da`（TAIJI_PAPER 未定义独立 stage，取带青玉相浅色、与 accent `#43765d` 同族色相——分离感靠色相差而非压暗舞台，2026-10-17 用户裁决借 OpenDesign 舞台层策略；style.css `[data-theme=light]` 覆盖，避免泄漏暗色 #111114 形成黑框）
- **内容层（沉底）**：`--surface` `#18181b`（对话流 / 右抽屉 / 底抽屉三张阅读卡同色共享）；`--bg-input` `#1d1d20` 为其内次级（代码块/文件 chip，亮于 surface 一小档保阶梯单调）
- **框架层（浮起）**：`--bg` `#242428`（aside / composer / settings 内容区同层同色）；操作域浮起容器 `--bg-card` `#2d2d30` 亮于本层一档
- **浮层**：`--bg-elevated` `#323236`（hover 详情卡 / popover；用户气泡 `--bubble-bg` 随本层派生——demo 暗族三主题 bubble 逐块等于 elevated、无独立档，亮族独立 `#fefefe`）；**2026-10-13 用户裁决 demo 方案 A 后该族已全迁 composer 同源档**（`--bg` + `--border` + shadow-2，elevated 比行高亮 surface-hover 亮会致 hover 行反向变暗，见 §5.12；本档现存消费方 = segmented active 凹陷槽浮起 / dialog / 内联浮面）；overlay 遮罩半透明黑（`--scrim` token，真值 rgba(0,0,0,0.8)，`bg-scrim` 类消费）全场最暗，遮罩上面板靠 border + shadow 分离
- 黛蓝/暖墨暗色 entry 按玄五层骨架 + 各自色相偏移推导（黛蓝 B>R、暖墨 R>B）；亮色族三主题（皓/青墨/朱印）bg 阶梯沿用宣纸镜像（surface 最亮、框架层深一档），青墨/朱印不覆写
- **亮色（皓族）设置卡双层底**：`--bg-card` `#fcfbf9`（分组卡底，近白纸、亮于页底 `#eef1ea`）、`--surface-2` `#efede9`（分组卡头，= demo 亮族 `--card-head`；style.css `[data-theme=light]`）——「卡浮于底」层级在亮色族与暗色族同构（卡底亮于页底，卡头 = 页底色调档）

### 4.2 文字 neutral 谱系（六档，暗色族带主题色相）

六档（2026-10-17 六主题 v2：fg 微降入舒适带、mid/dim/faint/ico 联动提亮）：正文/侧栏主文字/composer 可操作文字同落 fg 档（暗色 ≈14.2–14.9:1），工具行/次要 mid 档，时间与元信息 dim 档（卡面 ~3.5:1 / 侧栏 ~3.0:1），极弱/装饰 faint 档；图标档随 mid 档校准。暗色族三主题文字档各自带主题色相（玄纯中性 / 黛蓝蓝相 / 暖墨暖相）；亮色族三主题文字档维持宣纸墨色不变（无蓝偏问题）。

```css
--neutral-fg:    #e6e6e6;  /* 主前景 + 正文 */
--neutral-fg-2:  #d2d2d2;  /* 次级正文（demo --fg-2：正文与工具行之间的强调文字档） */
--neutral-mid:   #949494;  /* 工具行/次要（~5.8:1，过 AA 大字线）*/
--neutral-dim:   #6e6e6e;  /* 时间与元信息（~3.5:1 卡面 / ~3.0:1 侧栏，低显著度装饰性文字的显式取舍）*/
--neutral-faint: #525257;  /* 极弱/装饰 */
--neutral-ico:   #949494;  /* 图标默认色（随 mid 档校准） */
--neutral-ico-hover: #e6e6e6;

/* 对话流专属名称色（2026-10-06 对话流视觉裁决）：workflow / subagent 的具体名称——
   暖驼微暖低饱和，不随主色态变化；亮色主题覆盖 #8c6231（对比 5.2:1），preset 不覆盖 */
--name: #d7b894;
```

### 4.3 边框 / 分隔（v6 慎用，静态容器不叠加）

```css
--border:        rgba(255,255,255,0.07);
--border-strong: rgba(255,255,255,0.13);
--hairline:      rgba(255,255,255,0.05);  /* demo 新增：行分隔 / drawer L1 栏底线 */
```

### 4.4 主色 / 状态色（太极·玄默认：水墨降饱和，克制放开档）

```css
/* 主色（demo 终态职能分色裁决：主行动 = 青玉 A9；链接 = 正蓝；行内代码 = 杏橘 W2——
   三种彩色职能各自独立令牌，accent 不再兼职链接与行内代码色相）*/
--accent:        #7fb89c;
--accent-hover:  #92c7ae;  /* accent 同色相提亮一档（暗色族；亮色族压暗，demo 同构） */
--accent-soft:   color-mix(in oklch, var(--accent) 10%, transparent);  /* 派生 */
--accent-ring:   color-mix(in oklch, var(--accent) 30%, transparent);  /* 派生 */
--accent-fg:     #152019;  /* accent 实色上的文字；对 #7fb89c 7.38:1 过 AA */

/* 职能分色（demo 终态，各主题独立定值）*/
--link-c: #4d8dff;   /* 链接正蓝 */
--code-c: #cf9d78;   /* 行内代码杏橘 W2 */

/* 状态色（水墨降饱和：饱和度/明度 +15~20%，保留水墨感不艳）*/
--success: #78a87e;  --warn: #b79c54;  --danger: #bf6b6b;
--info:    #6d99a5;  --reasoning: #8e85ab;
--danger-fg: var(--neutral-fg);
/* danger 实色上的文字（2026-10-23 裁决：暗色族亮字——旧公式 danger 12% 混深底产出
   暗红褐，红底暗红字视觉发闷（vision 真机验收三轮判 FAIL）已废弃；中明度 danger
   实底上亮字按 WCAG 1.4.11 图形组件线 3:1 断言（实测 玄 3.04 / 黛蓝 3.16 / 暖墨 3.07），
   对齐 destructive 按钮先例（--destructive-foreground 即本令牌）；
   亮色族由 [data-theme="light"] 块覆盖为白字 #ffffff，青墨/朱印继承该覆盖）*/
--success-fg: color-mix(in oklch, var(--success) 12%, #160b0b);
/* success 实色上的文字（深字公式保留，不随 --danger-fg 改亮字：--success 明度高于
   --danger，亮字形态仅 2.18:1 连组件线 3:1 都不过，深字 6.24:1 过 AA 正文线；
   消费点 = OAuthDialog 授权成功图标实底；亮色族由 [data-theme="light"] 块覆盖为白字 #ffffff，青墨/朱印继承该覆盖）*/
--danger-text: color-mix(in oklch, var(--danger) 78%, var(--neutral-fg));
/* danger 小字提亮档：暗底小字号 danger 原色 ~4.2:1 不足 AA 正文线，混入前景 22% 提亮
   过线（消费点 = 套餐浮层窗口百分比文字）；环形/进度填充保留 --danger 原色不上提亮。
   color-mix 中 var() 每元素解析，随各主题 --danger/--neutral-fg 自动跟随，主题块零重声明。
   对比度实测（对浮层底 --bg，contrast-tokens.test.ts 同线断言 ≥4.5:1）：
   玄 5.35 / 黛蓝 5.11 / 暖墨 5.33 / 皓·青墨 5.76 / 朱印 6.33 */

/* soft 派生（自动跟随，主题切换无需单独覆盖）*/
--success-soft:   color-mix(in oklch, var(--success) 12%, transparent);
--warn-soft:      color-mix(in oklch, var(--warn) 14%, transparent);
--danger-soft:    color-mix(in oklch, var(--danger) 12%, transparent);
--info-soft:      color-mix(in oklch, var(--info) 12%, transparent);
--reasoning-soft: color-mix(in oklch, var(--reasoning) 12%, transparent);

/* 行内代码（demo R4 弱化终态：底跟 --code-c、字近正文微暖；消费点 = MarkdownRenderer.vue）：
   底 = code-c 8% 弱化层（暗色族；亮色族 7% 由 light 块重声明），
   字 = 主前景 85% 混 code-c 15%（demo 令牌名 --fg 在本仓 = --neutral-fg）。
   color-mix 中的 var() 每元素解析（Chromium 实测），preset 块只覆盖
   --neutral-fg/--code-c 即自动跟随，全部主题块零重复声明。 */
--md-code-bg: color-mix(in oklch, var(--code-c) 8%, transparent);   /* 暗色族（玄/黛蓝/暖墨） */
--md-code-bg: color-mix(in oklch, var(--code-c) 7%, transparent);   /* 亮色族（皓/青墨/朱印，light 块） */
--md-code-fg: color-mix(in oklch, var(--neutral-fg) 85%, var(--code-c));
```

六主题 `--code-c` 颜料挂值（字色 = `--md-code-fg` 公式下于合成底——code-c N% 叠对话流 `--surface`——的 WCAG 对比，§4 场景 2；单测 contrast-tokens.test.ts 同模型断言统一 ≥4:1 线）：

| 主题 | 族 | `--code-c` | 对比 |
|---|---|---|---|
| 玄 | 暗 | `#cf9d78` | 11.39:1 |
| 黛蓝 | 暗 | `#c99e80` | 11.92:1 |
| 暖墨 | 暗 | `#d4a684` | 11.80:1 |
| 皓 | 亮 | `#96622f` | 10.65:1 |
| 青墨 | 亮 | `#92663a` | 10.62:1 |
| 朱印 | 亮 | `#9a6b40` | 10.50:1 |

实底前景对比度（`-fg` 对各自实底；accent-fg / success-fg = `color-mix(in oklch, 基色 12%, #160b0b)` 深字公式派生，亮色族 = `#ffffff` 白字覆盖，按 ≥4.5:1 WCAG AA 正文线断言；danger-fg = `var(--neutral-fg)` 亮字（2026-10-23 裁决，见上方令牌注释），按 ≥3:1 WCAG 1.4.11 图形组件线断言。单测 contrast-tokens.test.ts 实底前景场景同线断言）：

| 主题 | 族 | `--accent-fg` / `--accent` | `--danger-fg` / `--danger` | `--success-fg` / `--success` |
|---|---|---|---|---|
| 玄 | 暗 | 7.38:1 | 3.04:1 | 6.24:1 |
| 黛蓝 | 暗 | 6.30:1 | 3.16:1 | 6.24:1 |
| 暖墨 | 暗 | 8.87:1 | 3.07:1 | 6.24:1 |
| 皓 | 亮 | 4.86:1 | 5.22:1 | 4.84:1 |
| 青墨 | 亮 | 5.44:1 | 5.22:1 | 4.84:1 |
| 朱印 | 亮 | 5.86:1 | 5.85:1 | 4.84:1 |

### 4.5 diff 着色（柔化 12%）

```css
--diff-add-bg:     color-mix(in oklch, var(--success) 12%, transparent);
--diff-del-bg:     color-mix(in oklch, var(--danger) 12%, transparent);
--diff-add-strong: color-mix(in oklch, var(--success) 45%, transparent);
--diff-del-strong: color-mix(in oklch, var(--danger) 45%, transparent);
```

### 4.6 字体 / 字号 scale

```css
/* 两层结构（font-system D8）：槽位由 applySystemToDom 写入用户选择的家族名，
   终值变量 = 槽位 + 构建期系统栈。槽位必须「不声明」——绝不写成 `--font-ui: ;`
   （已声明但值为空 token 流的自定义属性不触发 var() 缺省参数，会代入空 token，
   mono 侧前导逗号让整条声明非法，默认态就击穿全站字体栈）。 */
--font-sans: var(--font-ui, system-ui, 'PingFang SC', 'Helvetica Neue', 'Microsoft YaHei'), 'Noto Sans CJK SC', sans-serif;
--font-mono: var(--font-mono-ui, 'JetBrains Mono', 'IBM Plex Mono'), ui-monospace, Menlo, monospace;

/* 字重三档（2026-10-06 对话流视觉裁决 + 整体上移一档 500/600/700）：消费方用 Tailwind 任意值类 [font-weight:var(--fw-*)] */
--fw-text: 500;  /* 日常文字 */
--fw-mid: 600;   /* 中档：行容器 / 组头 */
--fw-bold: 700;  /* 粗体：动作词 / 工具名 */

/* 字号 scale：--text-* = 基准px × 用户全局档位 × 分区档位（demo 固定 px，无视口档）*/
> 2026-08-25：--font-sans 改系统栈，supersede ADR-0019 的 Inter 字体子决策（chat-visual-font-optimize）
> 2026-11-04：字体成为可配置维度（font-system）——终值变量改为「用户槽位 + 构建期栈」两层形态，
>   槽位由设置页写入；`--font-mono` 的权威从 Tailwind preset 硬编码收回变量（preset `mono` 键改 `['var(--font-mono)']`）
--font-scale-u: 1;   /* 用户全局档位（AppearancePage 选：small 0.929 / medium 1.0 / large 1.143）*/
--text-3xs: calc(10px * var(--font-scale-u));
--text-2xs: calc(11px * var(--font-scale-u));
--text-xs:   calc(12px * var(--font-scale-u));
--text-sm:   calc(13px * var(--font-scale-u));
--text-base: calc(14px * var(--font-scale-u));
--text-md:   calc(15px * var(--font-scale-u));
```

### 4.7 圆角 / 间距 / 阴影 / z-index / 动效

```css
/* 圆角（demo 四档；卡片形态统一 lg 档，demo 无 10px 档）*/
--radius-xs: 4px;   --radius-sm: 6px;   --radius: 8px;   --radius-lg: 12px;   --radius-card: 12px;

/* 间距（4px 栅格）*/
--space-1:4px; --space-2:8px; --space-3:12px; --space-4:16px;
--space-6:24px; --space-8:32px; --space-12:48px; --space-16:64px;

/* 正文级块间节奏（demo N2：对话流块间距令牌；消费点迁移归组件波次）*/
--blk-gap: 20px;  --blk-gap-tight: 12px;

/* 阴影（demo 三档）*/
--shadow-1: 0 0 0 1px rgba(0,0,0,0.2);
--shadow-2: 0 8px 24px rgba(0,0,0,0.4);
--shadow-3: 0 12px 32px rgba(0,0,0,0.45);   /* 顶级浮层 */
--shadow-glow: 0 0 0 3px color-mix(in oklch, var(--accent) 25%, transparent);
--shadow-drawer-left: -24px 0 48px rgba(0,0,0,0.4);  /* 定向左阴影：抽屉自右滑入的左侧落影（浓度与 shadow-2 同档；Tailwind 映射 shadow-drawer-left）*/

/* 弹层遮罩（modal/overlay 背后全场最暗层；黑基六主题共用一值，demo .cmask 同值）*/
--scrim: rgba(0,0,0,0.8);   /* Tailwind 映射 bg-scrim；消费点 = DialogContent overlay / SearchModal / workflow-viz OverlayShell */
--scrim-veil: rgba(0,0,0,0.5);  /* 会话切换幕布压暗（session-switch-veil 组件消费）：比 --scrim 淡的非模态过渡遮罩；纯压暗不带 backdrop-blur（全屏 backdrop-filter 是常驻合成开销，2026-11 性能裁决退役） */

/* z-index 语义化（demo styles #8 梯队：sticky < popover < overlay < hovercard < modal < dialog < toast < banner）*/
--z-sticky: 1;  --z-popover: 10;  --z-overlay: 20;  --z-hovercard: 500;
--z-modal: 1000;  --z-dialog: 1100;  --z-toast: 2000;  --z-banner: 2100;

/* 动效（--ease-in/--ease-out = demo E5 抽屉方向缓动：进 out / 出 in）*/
--ease: cubic-bezier(0.4,0,0.2,1);
--ease-out: cubic-bezier(0,0,0.2,1);  --ease-in: cubic-bezier(0.4,0,1,1);
--ease-out-soft: cubic-bezier(0.23,1,0.32,1);  /* 入场类软缓出（内容入场统一缓动：消息块淡入/分区切换/面板方向滑入/空态级联）*/
--duration-fast: 120ms;  --duration: 200ms;  --duration-slow: 320ms;

/* 组件尺寸（--content-max-w = demo min(720px,100%)：窄容器自动让位满宽）*/
--content-max-w: min(720px, 100%);  --content-max-w-wide: 1064px;
--composer-btn-size: 30px;
--bash-output-max-height: 240px;  --bar-fill-soft: 55%;
--block-scroll-max-height: 240px;  /* 展开块统一限高（thinking / bash / 工具输出，BlockScrollBox 消费）；与 --bash-output-max-height 消费域独立 */
--panel-bg: var(--surface);  /* panel 内 sticky 浮层底色契约 */

/* 抽屉布局尺寸（右侧抽屉骨架与二级 tab 单源；色彩/字号复用既有 token）*/
--panel-pad: 16px;  /* 抽屉与浮层（overlay）共用的面板左右内边距（一级栏 / 面板体同源） */
--panel-head-h: 44px;  /* 面板 phead / 实例页页头高度（overlay 与抽屉 L1 栏同档） */
--itab-strip-h: 44px;  /* 二级 tab 条高度 */
--itab-h: 30px;  /* 二级 tab 项高度 */
--ctl-h-sm: 28px;  /* 小控件高度（关闭钮 28×28 等） */
```

### 4.8 主题系统（太极阴阳 6 预设）

机制：CSS 属性选择器覆盖——切换只写 `<html>` 的 `data-theme`（dark/light）与 `data-theme-preset` 两个属性，令牌值全部由 `packages/renderer/src/style.css` 的选择器块静态声明（派生色 `color-mix` 引用基色自动跟随）。

**切换链路**：`applySystemToDom`（`packages/ui/src/features/settings/apply-system-to-dom.ts`）把 SystemSettings 外观偏好写入 DOM 槽位——`theme=system` 经 `matchMedia` 解析为 light/dark，`themePreset` 缺省为空串（= 玄/皓默认主题，无 preset 覆盖）；W4 壳侧 watch store 调用。主题列表渲染 = 设置页 AppearancePage（`packages/renderer/src/components/settings/appearance/AppearancePage.vue`）消费 `useTaijiThemes.ts` 的 `TAIJI_THEMES`（label/preset/swatch 预览色；令牌真值不在其中，真值唯一权威 = style.css，见 style.css 头注释）。

**选择器块与覆盖范围**（按 style.css 现值，非默认主题按块内声明覆盖、块外继承族默认；派生公式 color-mix 中的 var() 每元素解析，preset 只覆盖基色即自动跟随）：

| 主题 | 选择器块 | 覆盖变量数与构成 |
|---|---|---|
| 玄（暗·默认） | `:root` | 全部默认值，无独立块 |
| 皓（亮·默认） | `[data-theme="light"]` | 55 = bg 阶梯 8 + bubble 1 + neutral 8（含 name、fg-2）+ border 3 + accent 3 + link-c/code-c 2 + md-code 1（7% 重声明）+ 状态 7（含 danger-fg / success-fg 白字覆盖）+ 阴影 3 + chart 族 19（--bg-sunken 与 accent-soft/accent-ring/*-soft 派生公式继承 ：root 不重声明） |
| 黛蓝 / 暖墨 | `:root[data-theme-preset="dailan"/"nuanmo"]` | 39 = bg 阶梯 8（含 --bg-stage 各自落定）+ neutral 7（含 fg-2）+ accent 3 + link-c/code-c 2 + chart 族 19（不覆盖 border/状态色；--bg-sunken/--md-code 继承派生公式不重声明） |
| 青墨 | `[data-theme="light"][data-theme-preset="qingmo"]` | 24 = accent 3 + link-c/code-c 2 + chart 族 19（宣纸底不换、只换颜料） |
| 朱印 | `[data-theme="light"][data-theme-preset="zhuyin"]` | 25 = accent 3 + link-c/code-c 2 + danger 1（玫红错开）+ chart 族 19（其余状态色与 light 族默认同值不重声明；--danger-fg 继承 light 块白字覆盖不重声明） |

**阴 · 暗色族（3 个）**——背景近中性，色相只做「依稀相」(S≤6%)，靠明度阶梯说话；彩色职能按 demo 终态三分（主行动 / 链接正蓝 / 行内代码杏橘），默认玄的主行动 = 青玉，黛蓝/暖墨两 preset 按名义出彩（蓝 / 暖沙）：
| 主题 | accent | 特色 |
|---|---|---|
| **太极·玄（默认）** | `#7fb89c` 青玉 | demo 终态职能分色锚点：主行动青玉 A9 / 链接正蓝 / 行内代码杏橘 W2 |
| 太极·黛蓝 | `#8b9cc8` 黛蓝 | 暗 · 依稀蓝相（bg/文字档/accent 全值随 demo，蓝相区分玄） |
| 太极·暖墨 | `#cbbc93` 暖沙 | 宣纸暖（bg/文字档/accent 全值随 demo，暖相区分玄） |

**阳 · 亮色族（3 个）**——宣纸为底，彩色只做小面积 accent：
| 主题 | accent | 特色 |
|---|---|---|
| **太极·皓** | `#43765d` 青玉深 | 亮 · 宣纸墨黑（默认主行动色 = 青玉深颜料；elevated 纯白档） |
| 太极·青墨 | `#356b7a` 花青 | 亮 · 宣纸花青（accent 取花青颜料） |
| 太极·朱印 | `#9c4335` 朱砂 | 亮 · 宣纸朱砂（accent 取朱砂压暗压灰档；danger 玫红 `#b23855` 防撞色）|

**设计原理**：暗底彩色必须提亮才可读（提亮即荧光），故靠明度阶梯说话而非色相；亮底允许低饱和低明度「颜料 accent」。亮色族共用同一套宣纸阶梯，只换颜料不换纸。demo 终态把「主行动 / 链接 / 行内代码」三种职能拆为三个独立令牌（accent / link-c / code-c），色相冲突（青绿主色 vs 蓝链接）由令牌分治而非单色兼职。

**名义出彩（2026-10-22 裁决）**：四套 preset 主题的 accent 按主题名义色相取值（黛蓝=蓝 / 暖墨=暖沙 / 青墨=花青 / 朱印=朱砂），修正 2026-10-10「align six-theme tokens」把六主题 accent 全家对齐青玉造成的名不副实（朱印承诺朱砂却渲染青玉绿）；两族默认（玄名义即青玉 / 皓名义为宣纸墨黑）继续承担产品主行动色青玉，名义与实现一致，保持不变。暗族 accent 取同色相提亮档配深字 `-fg`，亮族取压暗档配白字；`--chart-ink` 掺 accent 的 preset（青墨/朱印）随基色自动跟随，图表墨自此真正「掺花青 / 掺朱砂」。

### 4.9 移动尺度层（`--m-*`，移动壳专属）

移动端在桌面尺度之上叠加一层移动专属尺度 token（设计 remote-use-mobile-v2 §6.8）：手机阅读距离 30cm / 单手 / 动态光线，正文基准从桌面 14px 提到 16px，触控目标最小 44px。**只新增尺度不新增颜色**——任何颜色必须先在桌面色板（§4.1-4.7）存在，移动层派生色（如 `--m-scrim`）全部 `color-mix` 自桌面 token，随 `data-theme` 自动跟随；桌面同源层（颜色/圆角/阴影/动效）维持「style.css ↔ mobile-renderer tokens.css 手工镜像」现状。

- **载体与消费**：`packages/ui/src/styles/mobile-tokens.css`（`@taiji/ui` 包出口 `./mobile-tokens.css`），移动壳入口 import 一次；`@taiji/ui` 移动原语中 Sheet/StatusPill/EmptyState/SegmentedControl/InlineNotice 五件（Button 经 button-variants 同源）直接消费 `--m-*` 变量，StatusDot/Skeleton 仅消费桌面语义色 token 与消费方传入 class（StatusDot 8px/6px 是规格固定尺寸、Skeleton 尺寸契约归消费方——两者无需 `--m-*` 尺度）；ChatView `density=mobile` 档直接消费变量。桌面壳不 import，渲染零感知（ChatView 缺省 desktop 档产出类名与现状逐字一致）。
- **字号缩放槽位**：`--m-font-scale` 跟随根节点 `data-font-size` 三档（small 0.94 / medium 1 / large 1.08），与桌面 root font-size 档位语义对齐；六档字号（display 22 / title 17 / body 16 / callout 15 / sub 13 / cap 12）全部 `calc(px * var(--m-font-scale))`。
- **值表**（真值源 = 该 css 文件，此处登记用途）：

| 组 | token | 值 | 用途 |
|---|---|---|---|
| 文字 | `--m-text-display` | 22px | 屏级大标题 |
| | `--m-text-title` | 17px | 页头 / Sheet 标题 |
| | `--m-text-body` | 16px | 消息正文 / 列表主标题 / 表单选项 |
| | `--m-text-callout` | 15px | 按钮文案 / 说明段 / Sheet 正文 |
| | `--m-text-sub` | 13px | 副标题 / 工具行密度档 |
| | `--m-text-cap` | 12px | 状态 pill / 时间戳 / 徽标 |
| 行高 | `--m-leading-tight / -body / -ui` | 1.32 / 1.62 / 1.4 | 标题 / 正文 / 控件 |
| 布局 | `--m-gutter` | 16px | 左右页边距（固定） |
| | `--m-tap` | 44px | 触控最小热区 |
| | `--m-row-h` | 64px | 列表主行最小高 |
| | `--m-nav-h` | 56px | 底部导航内容高（安全区另计） |
| 浮层 | `--m-radius-sheet` | 16px | 底部 Sheet 顶圆角（移动专属档） |
| | `--m-sheet-max` | 90% | Sheet 面板最大高度 |
| | `--m-scrim` | `color-mix(--scrim 66%)` | Sheet 遮罩（比桌面 modal 遮罩淡） |
| | `--z-sheet` | 1000 | Sheet 层级（与桌面 --z-modal 同档，两形态互斥不同屏） |
| 内滚 | `--m-scroll-expand` | 220px | ChatView density=mobile 展开块限高（桌面 = `--block-scroll-max-height` 240px） |
| 动效 | `--m-motion-enter / -exit / -sheet` | 220 / 160 / 300ms | 一般入场 / 退场 / Sheet 升起 |
| | `--m-ease-enter / -exit` | `cubic-bezier(0.16,1,0.3,1)` / `cubic-bezier(0.4,0,1,1)` | 入场软缓出 / 退场 |

---

## §5 Design System（组件范式）

> **真相源**：本节范式登记 + 组件实装 = @taiji/ui（packages/ui）；令牌值以 style.css :root 为准（§10 优先级链）。

### 5.1 `.btn` SSOT（base + 4 variant × 尺寸 + focus + disabled + svg）

```css
/* base */
.btn { inline-flex; items-center; gap: var(--space-2); white-space: nowrap;
  border-radius: var(--radius); font-weight: 500;
  transition: all var(--duration-fast) var(--ease); user-select: none; }
.btn:disabled { pointer-events: none; opacity: 0.5; }
.btn:focus-visible { outline: none;
  box-shadow: 0 0 0 2px var(--accent), 0 0 0 4px rgba(0,0,0,0.4); }  /* 双环 */
.btn svg { width: 16px; height: 16px; flex-shrink: 0; }

/* 4 variant */
.btn-default   { background: var(--accent); color: var(--accent-fg); }       /* Primary */
.btn-secondary { background: transparent; border: 1px solid var(--border); color: var(--neutral-fg); }
.btn-ghost     { background: transparent; color: var(--neutral-fg); }        /* hover: bg-surface-hover */
.btn-danger    { background: transparent; color: var(--danger); }            /* hover: bg-danger-soft */

/* 尺寸 */
.btn-sm   { height: 36px; padding: 0 12px; font-size: var(--text-sm); }
.btn-md   { height: 32px; padding: 0 12px; font-size: 12px; }  /* 过渡兼容，新代码用 btn-dense */
.btn-dense{ height: 32px; padding: 0 12px; font-size: var(--text-xs); }  /* 新代码首选 */
.btn-icon { width: 40px; height: 40px; padding: 0; }
.btn-icon-sm { width: 28px; height: 28px; padding: 0; }
```

**focus 裁决**（全局统一）：
- Button / Switch / Checkbox = accent 双环（`0 0 0 2px accent` + `0 0 0 4px black/0.4`）
- Input / Textarea = **inset 单环**（`inset 0 0 0 1px var(--accent-ring)`）
- 链接/行级可点元素 = inset 单环（与 Input 一致）
- composer-box focus = 3px 外环（对齐真实代码，非 inset 单环）

> Button 外环 vs Input inset 单环是**故意不统一**：Button 是操作型原语，外环 + offset（shadcn 惯例）表达可点击焦点；Input 是容器型原语，inset 表达边界聚焦。两语境不合并。〔2026-09-13 自 design-system.md P1-2 裁决并入〕

> Input 的 `error` prop 只触发 `border-danger` 边框态，**不自带错误文案**——「下方错误文案」归表单层（FormMessage 惯例）承载，防止 Input 内嵌文案形成表单分层破洞。〔2026-09-13 自 design-system.md P1-3 裁决并入〕

### 5.2 控件范式（独立 .vue 组件，用 scoped + token）

| 控件 | 规格 |
|---|---|
| `UiInput` | h40（dense h32）；`bg-surface-2`（浮起分层，比凹陷 bg-input 更符合层级范式）；focus = inset 单环；error class `.error` |
| `UiSwitch` | 36×20；translateX=18px；focus 双环；无 hover 变色 |
| `UiCheckbox` | **内联 class 范式（非独立 .vue）**：16×16；checked=`accent` 实心 + `accent-fg` 勾；unchecked=`border-strong` 空心；`:focus-visible` 双环（`0 0 0 2px accent` + `0 0 0 4px rgba(0,0,0,0.4)`）；disabled opacity 0.5 |
| `SelectTrigger` | **未实现**（demo 无此组件）。目标态：去 border，`bg-bg-input`，圆角 8px。当前分支/模型选择走 popover（GitPanel/Composer） |

### 5.3 SegmentedTab 新范式（§3.1）——sidebar 登记例外

> 〔2026-12-20 登记〕sidebar `SegmentedTab` 保留本节浮起选中态（非全局 tab 型基准）：非 overlay/drawer 范围，sidebar 区域样式统一任务启动时再收敛；全局 tab 型选中态基准 = §5.3.1（`bg-surface-hover` + `border-border`）。

```
外层容器: bg-bg-input rounded-lg(12px) p-[3px]
内项: 无边框
active(tab 型): bg-bg-elevated text-neutral-fg, 6px 圆角（中性浮起，去 accent-soft 蓝染底）〔sidebar 例外保留〕
hover: text-neutral-fg
```

### 5.3.1 实例 tab 条范式（2026-10-04 三卡化统一）

适用于「可关闭的多实例 tab」族：终端实例切换条 / detail 文件实例 tab / plugin L2 tab。

```
容器: 无底无边（tab 自持底色；tab 条超宽时 overflow-x-auto，动作簇 shrink-0 恒在可视区）
tab 非激活: bg-bg-input + border-border + text-neutral-mid（hover: bg-surface-2 + text-neutral-fg）
tab 激活:   bg-surface-hover + border-border + text-neutral-fg（2026-10-14 全族迁移：旧 bg-bg-elevated + border-border-strong 退役，选中态 = solid hover tone，同 SessionItem 10-13 裁决_pattern）
关闭叉:     常驻（不 hover 显现），命中 ≥20px，hover 染 danger-soft/danger；
            不可关闭场景灰置禁用（disabled + tooltip 明示，不半透明伪装可点）
pin:        不设（2026-10-04 用户裁决全链移除）
```

### 5.4 列表项选中态（§3.2）

```
列表项 active: bg-surface 实色块 + text-accent 蓝字，无 ring 无左条
```

### 5.5 分隔策略（层级 > 留白 > hairline > 边框）

- 静态容器只用一个表面色，**不叠加 border**
- border 仅保留：浮起可交互容器（popover/dialog/composer）+ focus 态
- drawer 内 header 分隔：去 `border-b`，改 `bg-surface-2` 浮起分层
- drawer 与 main 间：D2 一体化（同 surface）+ SplitterResizeHandle 透明化（仅 hover/drag 显 accent）。〔2026-09-09〕弱阴影 `--shadow-drawer` 已移除——drawer-area `overflow-hidden` 裁剪后代 box-shadow，从未实际可见
- 行分隔 hairline：`--hairline`（0.05）

### 5.6 状态指示统一（§3.3 + §3.5.2）

状态信号按场景分两套范式：

**A. 列表主行（SessionList）—— 左未读点 + 右异常态 badge**

遵循 §3.5.2「空间分离 + 异常优先 + 常态归零」：

| 位置 | 元素 | 何时出现 |
|---|---|---|
| 左侧 | 未读圆点（8px `--accent` 实心，不脉动） | 仅 `unread` 时；常态空 8px 占位保 label 对齐 |
| 右侧 | 状态 badge（紧凑胶囊） | 仅异常态；done / dead 无 badge |

右侧 badge 矩阵：

| 状态 | badge 形态 | 颜色 | 动画 |
|---|---|---|---|
| running | 脉动小条 `▎` + 耗时 | `--accent` / `--accent-soft` 底 | 无动画（[perf:animation] 2026-11 常驻动画静态化；原 `pulse-accent` 已随消费方归零退役） |
| waiting | `…` 胶囊 | `--warn` / `--warn-soft` 底 | 无 |
| error | `!` 胶囊 | `--danger` / `--danger-soft` 底 | 无 |
| done | **无 badge**（仅耗时文字） | — | — |
| dead | **无 badge**（整行 `opacity:0.5` 表达） | — | — |

hover 时右侧整单元（badge/耗时）`visibility:hidden` 让位 ghost 操作，`label` 位置稳定不跳。

**B. 非列表主行状态点 —— 7px 圆点**

- `7px; border-radius: 999px` + 语义色：done=`--success`(90% opacity) / running=`--accent` / waiting=`--warn` / error=`--danger`

**C. ForkGroup 分支行 —— 不显示状态**

单行 = 序号 pill（`--reasoning` 紫）+ 标题 + 时间。状态归主 session 行，分支行只表达「有分支」（§3.5.4）。

**通用（全场景）**：
- **工具失败**（exit≠0）：图标统一 `--neutral-ico`（不染 danger；失败信号 = 状态点 / 失败 badge / 提示条），行尾加 mono `exit N` 中性标签（`bg-bg-elevated` 胶囊）——限定有 exit 数据的面（composer `!` bash 的 BashOutputBlock；pi tool call 的 ToolCall 无 exit 字段，不造数，2026-11-28）
- **彩色边界**：保留 = 真 failure danger / 待行动 accent / git 语义色（降极小圆点）；降中性 = workflow done / GoalCard badge / ±stats / 目录改动数。**workflow DAG 画布节点不在本降中性清单**——画布是过程主视图，done = success 绿供进展扫读（「哪些绿了、哪个还在跑」），列表 badge 场景「done 是多数派稳态故降中性」的逻辑不适用于画布（workflow-overlay-refine D9 裁决）
- **GitPanel 行级状态字母（三色语义）**：`M` = `--warn` / `A` = `--success` / `D` = `--danger` / `U`（冲突）= `--danger` + `font-weight:700`（bold）/ `R` = `--info` / `?` = `--neutral-mid`（行高 36px、已暂存 accent 小字、diffstat `+N −M`、hover 引用钮）。
  - **Git 四态 pill**：clean = 中性（`--surface-hover` / `--neutral-mid`，不再用 success 色调）；unstaged（dirty）= `--warn-soft` / `--warn` 软底；staged = `--success-soft` / `--success` 软底；conflict = `--danger-soft` / `--danger` 软底。
  - **Git 冲突态**：`hasConflict` 为真时整面板 `--danger-soft` 底 + 左侧 2px `--danger` 竖条 + commit 按钮禁用（冲突解除后恢复可用）。
  - **场景区分**：`ChangeSetCard` 文件 badge 保留彩色（`M=info / A=success / D=danger`），对话流场景与 GitPanel 三色语义同族但 M 色调不同（GitPanel M=warn / ChangeSetCard M=info）。

### 5.7 图标 scale（§5.3）

| 用途 | size |
|---|---|
| trace | 12px |
| block header / header | 14px |
| 操作按钮 | 16px |

lucide-vue 内联 SVG，stroke-width 默认 **1.6**（`BLOCK_ICON_CLASS` 覆写；RUNNING_LOADER_SVG=1.7、分隔行族=2.2；特殊图标如 checkbox 勾/install icon 可加粗到 2-3）。block icon：thinking=Lightbulb（染 `--neutral-ico`，2026-10-15 去紫裁决）/ tool-read=BookOpen / tool-cmd=ChevronRight（bash 成员/单行静态字形，2026-10-15 裁决）/ tool-bash=SquareTerminal（exec 组头）/ tool-edit=Pencil / tool-grep=Search / tool 兜底=SquareFunction / subagent=Users / workflow=Workflow / tool-web=Globe（web_fetch，2026-11-28）；run 组头图标 = 组类别语义图标（探索→tool-read / 改动→tool-edit / 执行命令→tool-bash，RUN_GROUP_ICON）。

### 5.8 GroupCard（设置分组卡片）

```
.group-card { background: var(--bg-card); border-radius: var(--radius-card); padding: 10px; }  /* 去 border；demo 无 10px 档，卡片 = lg 档 12px */
.group-head { background: var(--surface-2); padding: 10px 16px; border-top: 1px rgba(255,255,255,0.04); }  /* 首张 border-top:0 */
```

### 5.9 动效（全局 keyframes）

`spin` / `pulse-dot` / `blink` / `shimmer`（骨架屏）等全局动画原语（白名单登记见 `check_css_tokens.py`）。`pulse-accent`（box-shadow 扩散涟漪）已退役（[perf:animation] 2026-11：box-shadow 不可合成逐帧重绘，消费方归零后从 keyframes SSOT 删除；状态脉动统一 `pulse-dot` 的 opacity 形态）。`@media (prefers-reduced-motion: reduce)` 把所有 animation/transition 压到 `0.01ms !important`。

**SSOT 约束**：keyframes 只在 `base.css` 定义一次。组件通过 `animation-name` 引用，**禁止在 scoped style 里重复 `@keyframes` 定义**。已清理（2026-08-04 修复批次：scoped 重复定义删除，组件改引全局 pulse-dot/spin；通用名 keyframes 仅 base.css 定义一次，组件仅保留带前缀私有动画）。

### 5.10 加载态 / 骨架屏

demo 用 `@keyframes shimmer`（1.4s ease-in-out infinite，linear-gradient 扫光）+ 组件内 `.shimmer` 类，5 处消费形成范式：

- **骨架行**：`height 10px + radius 999px`（胶囊条），3 行堆叠模拟列表（间距用标准 scale）
- **骨架卡片**：`bg-card` 卡片 + 内部 shimmer 扫光
- **loading 防闪**（SearchModal）：`LOADING_DELAY_MS=200`，开扫 200ms 后才显 spinner，防连续输入闪烁
- **ToolBlock running**：呼吸弧 loader（13px，浅色轨道整圈 opacity 0.16 + accent 弧段 `pathLength=100`；外层 HTML 容器单层旋转 1.15s/圈 `cubic-bezier(.6,.1,.35,.9)` + 弧段静态固定相位（dasharray 16/100、rotate −75°）——原「弧段呼吸 + 150° 摆动」两条 SVG 动画 2026-11 性能裁决退役：SVG transform 不被 Chromium 合成，叠在旋转上每帧重画），name 染 accent
- **TaijiLogo 旋转**：8s（reduced-motion 停），`currentColor` 适配主题

### 5.11 内联反馈条（v6 不做全局 toast）

**v6 用内联反馈条替代全局 toast**（demo 故意未做全局 toast 系统）。范式：
- **成功反馈**（`.install-ok` / `.success-note` / `.page-notice`）：语义色文字（success/warn）+ `border-top hairline` 分隔 + 语义 icon + 文案（原因 + 下一步），2-3s 自动消失。**目标态**加 `*-soft` 底统一；**demo 现状**（`.install-ok`/`.install-err`）是透明底仅靠语义色文字区分，实施时按目标态补 `*-soft` 底
- **错误反馈**（`.install-err` / `.inline-error`）：danger 色 + TriangleAlert icon，**常驻**可重试，不自动消失。目标态加 danger-soft 底
- **页级横幅**：`*-soft` 底常驻，用于页级错误/成功提示

### 5.12 焦点管理 + 键盘快捷键

#### 焦点管理三要素（modal/dialog 可访问性范式）

| 要素 | 实现 |
|---|---|
| **focus trap** | Tab 首末循环、焦点逃逸拉回（SettingsOverlay）；打开时首项 focus |
| **焦点归还** | 记录触发器 `triggerEl`，关闭时 `onUnmounted focus()` 归还 |
| **安全默认焦点** | 确认弹窗 onMounted 焦点落「安全选择」（warn→继续编辑 / danger→取消）；Esc = 安全选择 |

#### 全局键盘快捷键

| 快捷键 | 动作 |
|---|---|
| `Esc` | 关闭所有 overlay（search/settings/confirm/quickComposer），退出 staging/fork/handoff 模式；提问表单 FormOverlay 壳级无 Esc（schedule 渲染器内 Esc = 取消，渲染器级键位） |
| `⌘/Ctrl+K` | 打开 SearchModal（命令面板） |
| `⌘/Ctrl+B` | 切 sidebar 折叠 |
| `⌘/Ctrl+N` | 新建任务 |
| `⌘/Ctrl+,` | 打开 Settings |
| `Enter`（Composer） | 发送；`Shift+Enter` 换行 |
| `⌘/Ctrl+Enter`（GitPanel） | 提交 |
| `↑↓`（SearchModal/nav） | 键盘导航 + Enter 确认 |
| `Tab`（SettingsOverlay） | 焦点陷阱；nav 内 `↑↓/Home/End` 移动 |

**IME 检查**：Composer 的 `isComposing` 期间不拦截回车（中文/日文输入法 composing 态不发送）。

**composer-bar popover 锚点范式**：absolute 相对 composer-bar，`bottom: calc(100% + 6px)`，`z-modal`，`bg-bg + border + shadow-2 + radius-lg`（2026-10-13 用户裁决 demo 方案 A：composer 同源底/边、仅靠阴影浮起——旧 `bg-elevated + border-strong` 规格退役，elevated 容器下 surface-hover 行高亮反而更暗成反向对比度；CommandPopover 首发落地后 PopoverContent/HoverCardContent/SelectContent 原语默认类同批切换，全族浮层一致）。popover open 时触发按钮 `.bar-btn--active` = `accent-soft 底 + accent 字`（锁高亮）。

### 5.13 标签族语义四分 + 空状态三要素〔2026-09-13 自 design-system.md 并入〕

四者形态相近，按语义强制区分，禁止混用：

| 原语 | 语义 | 形态 |
|---|---|---|
| Pill | 分类/状态标签（`running` `done`、分支名） | 圆角 999，soft 底，mono 字 |
| Chip | 引用实体（@mention） | 圆角 999，带前缀图标 |
| Badge | 计数角标 | 小圆，accent/danger 底 |
| Status Dot | 极简状态 | 6-8px 圆点，状态色 |

空状态三要素：图标（subtle）+ 一句说明 + 一个 Primary 入口；禁止纯「暂无数据」。

---

## §6 分区设计（逐视图：v6 方案）

> v6-spec-*.html 已删除（2026-09-13 退役，git 可追溯）。本节给架构关键决策。

### 6.1 对话流（内容列 2/3 派生，720 阅读列口径）

- **MessageStream**：整 turn 居中 `max-w-content-max-w`（卡内由 PanelContainer 派生注入：卡宽 2/3，窄卡 720px 下限后撑满、drawer 挤窄恒撑满——派生单处 `useDrawerSplitWidth`；全局 token 720 仍为 settings/landing/窄卡口径） + `margin:0 auto`；UserBubble 列内右浮（max-width min(72%,64ch) + overflow-wrap:anywhere，编辑态同宽——ui-optimize 决策 8 N3）；隐藏原生滚动条由 TurnRail 接管
- **TurnMeta**：pill 默认可见（`bg-elevated` 浮起，解决主面板 surface 上「面上面」不可见）；删 turn 间 `hr` 改加大 turn gap；**重试中态**：重试不进 composer——`RetryIndicator.vue` 独立行（RefreshCw + 「重试中 N/M」+ warn 色，`border-warn/35 bg-warn-soft`），TurnMeta 自身只随 streaming 转 accent spinner（无分级配色，2026-09 删 warn/danger 时长三档）〔2026-09-13 自 v6-design.md 并入；2026-09-19 校正归属 + 删分级配色〕
- **Block·tool**：状态矩阵 collapsed/expanded × running/done/failed；running 呼吸弧 loader（13px）；exit≠0 加 mono 标签；**failed 统一不切 icon**（保留原 tool icon，toolName 降 `neutral-mid` 表达，无红框——与 subagent/workflow block 一致）；unfinished 显「未结束」标签〔2026-09-13 自 v6-design.md 并入〕
- **Block·thinking**：收起态 1 行 CSS ellipsis（`text-overflow: ellipsis` 视觉截断，非硬字符数限制）；expanded body 用 `neutral-mid`（过 AA）
- **Block·bash**：区分 BashOutputBlock（composer `!` 前缀，不可折叠，exit 标签色 0=`success` / N=`warn` / timeout=`dim`）vs tool-bash（嵌 tool 块，`bg-bg-input` 无 border）〔exit 标签色 2026-09-13 自 v6-design.md 并入〕
- **TurnSummary hover actions 方案 A**：3 个扁平 icon button（Copy / GitFork / HandHelping），无 split-button、无 MD/+Q badge；fork/handoff 点击 = `+Q` 带提问变体进 composer，composer 直接 Enter = 无内容变体〔2026-09-13 自 v6-design.md 并入〕
- **Block·subagent/workflow**：collapsed only，点击 → drawer tab
- **UserBubble**：删 border，仅 `bg-surface-hover`；删 pending 态（迁 QueueBubble 内嵌）；**hover actions = 气泡下方流内固定槽位**（`mt-1` + `h-6` 常驻行，opacity 淡入淡出零布局跳动——2026-10 用户裁决：按钮在气泡框外下方固定位置，不在气泡内部；原 12px 紧凑档节奏推为 ≈40px 的成本据此接受）；**编辑态 = 简化版 composer**（`ChatViewDeps.editComposerRenderer` 注入 renderer 件：ComposerInput contenteditable 富文本 + slash/`@`/`#`/`$` 引用 chip + CommandPopover 四符号候选浮层，不渲染 `+` 按钮/底栏左簇/右簇；未注入宿主回退纯 Textarea）〔2026-10 user-bubble-edit-composer〕
- **Composer**：6 区（QueueBubble / staging chip / inline chip bar / landing meta / input / composer-bar）；宽度对齐 720 居中
  - **variant 双形态**：`variant="panel"`（正常态，固定 workspace 底部）vs `variant="landing"`（landing 态，垂直水平居中 + meta-row slot）；landing 触发：新建任务按钮设 `landingMode=true`，发送消息后 `landingMode=false` 切回 panel
  - **landing meta-row**（仅 `variant="landing"` 时渲染，comp-box 内顶部）：ghost chip 行 = directory chip(Folder icon + mono 目录名，空 cwd 时 accent 色) + `meta-sep`(1px border 竖线) + branch chip(GitBranch icon + mono 分支名) + meta-sep + mode chip(SlidersHorizontal icon + 模式名)；chip 样式 h-auto gap-1.5 px-2 py-1 text-xs accent-soft 底 + accent 文字（hover 不变——**颜色即「非默认模式」状态**，见计划 D-8 待产品裁决）。窄窗口下按序退化（目录截断 → 分支截断 → 分支退化图标 → 模式退化纯图标），模式 chip 的「含替换提示词」信任标记**跨档不丢**（文本档 = chip 内后缀；纯图标档 = 右上角警示色角标 + tooltip）
  - **landing 页布局**（LandingView）：`flex items-center justify-center` 垂直水平居中；问候语 h1（22px font-650 neutral-fg，按时段「上午好呀/下午好呀/晚上好呀，有什么想让我帮忙的吗」）+ landing Composer（max-w 720px）
  - **inline chip 四色**（无底无边 + `font-weight 600` + 前缀 icon 13px + × 删除按钮 hover 染 danger-soft）：`file`=success 绿 / `image`=reasoning 紫 / `slash`=reasoning 紫 / `@`=accent 蓝；四色 chip 都有 × 删除按钮
  - **composer-bar 组成（左→右）**：左簇 = `+`添加 → 任务托盘（下行）/ extension toolbar 挂载点（`composer.toolbar`，无贡献时零 DOM）→ spacer；右簇 = 指标位（fit 0 = 平铺直挂触发器 TTFT/速度/缓存+容量（demo `.mtr-exp` 同款）；L1 起收为指标聚合按钮 `ComposerMetricsAggregate`，单 Gauge 图标，**hover** 弹容量+TTFT+速度+缓存四卡聚合页） / 模型(click popover, 分组+搜索+选中 check) / 思考强度(click popover, 6 档圆点) / send-slot(30×30 accent 圆角矩形 radius 8px + 倾斜箭头)；bar-btn h28 icon 14px；popover 锚点范式见 §5.12
  - **composer-bar 密度策略（三簇 + 三步聚合 + 锚点保护，退化次序 = 指标 → 左簇 → 模型）**：容器 `flex-nowrap` **永不换行**（发送位右锚不漂移）；`+` / btw 与发送按钮 = **序 0 锚点：任何宽度不退化、不被裁剪**。fit 级退化由 `ResizeObserver` 实测「左右两簇占宽之和 vs 可用宽」逐级触发（[HISTORICAL] 原 640/520 三档固定阈值 tier 轴已退役——固定阈值判不出内容放不放得下，曾导致「放得下也截模型名」）：序 1 指标收**单图标**聚合按钮（**hover** 弹指标聚合页；fit 0 保持平铺直挂触发器，demo `.mtr-exp` 同款——右簇信息展示先让位）→ 序 2 左簇（托盘 + 插件 toolbar）收**单图标**聚合按钮（click 弹全图标列表，角标仅运行数数字，禁多 icon 重叠——左簇功能动作后让位）→ 序 3 模型+思考收单图标聚合按钮（**click** 弹模型列表+思考档位，**hover 行内即切换**）。**模型名只有两态**：完整展示（恒不截断——[HISTORICAL] 原 88px/56px 容器截断态已删）/ 聚合按钮；底栏**无 `»` 省略号入口**（[HISTORICAL] 原溢出菜单已退役：插件 toolbar 并入左簇聚合、指标并入指标聚合）。顶格仍放不下 → **锚点保护**：左簇与指标让位隐藏，只留模型聚合按钮 + 两侧锚点（[HISTORICAL] 原 `justify-end` 左裁 `+` 行为已封死）。纯状态机 `packages/renderer/src/components/panel/composer-density.ts`（fit 级 0–3 → 形态）+ 接线件 `packages/renderer/src/components/panel/tray/use-composer-bar-density.ts`（测量回路）。图标语义硬约束（修订）：聚合入口 = 单图标按钮，**省略号入口不复存在**（原「聚合 = 层叠图标 / 溢出 = 省略号，两者不共用」随溢出语义一并退役）
  - **composer-bar 任务托盘（ComposerTray）**：`+`添加 之后、spacer 之前的左簇常驻托盘（`v-if="sessionId"`，landing 态隐藏；锚点保护态经 `v-show="!density.anchorProtected"` 样式折叠隐藏——组件恒挂载，保 `update:has-items` emitter 与 `useTrayCounts` 唯一数据范围，保护态往返不重订阅/不重新执行首次拉取）。条目 = built-in 四件（后台命令 / 子代理 / 工作流 / 子会话，固定序恒在最左）+ 协议 widget 区（todo / goal known-order 优先，其余按 ViewHostStore 当前插入序；icon / badge / 状态色由 `WidgetMeta` 驱动）。三态：该类有进行中 → accent 计数 + 呼吸点；仅历史 → dim 常驻（无计数）；全无记录 → 不渲染（归零不虚噪）。第 4 件「子会话」= `parentAgentSessionId === 当前 sessionId` 的条目，pin 态行内「打开 / 停止（两段确认）」，行点击跳该子会话——调度模式的观察入口。fit L2（实测左簇放不下，指标聚合后仍放不下）时整托盘 + 插件 toolbar 聚合为**单图标**聚合按钮（角标仅运行数数字，禁多 icon 重叠），面板内分段展示；托盘全无条目且插件零贡献时不渲染（无死入口）。交互：hover icon 160ms 开面板、指针离开 icon+面板整体 240ms 收（移入面板不收起），点击 icon = pin（再点 / Esc / 点面板外解除），同一时刻至多一个面板；面板锚定 icon 上方 400px 宽、max-h 60vh 内滚动，行内操作仅 pin 态渲染，行点击开 drawer 对应 tab 详情（session 行为跳转子会话）。**协议 widget 行交互（2026-11-03 tray-panel-interact 交付）**：行本体 = 扩展推送 tab-bar 双段树（进行中/已结束分段，逐行「list-tree 行 + action-bar 操作」对）；行点击 = `hostAction` 导航（subagent 行开 drawer 详情 / workflow 行开全屏可视化浮层并按 `params.runId` 定位——安全操作不随 pin 门控，两段行同权可点）；行尾操作按钮仅 pin 态渲染（workflow 行：running 中止带 `confirm` 两段式确认——abort 落终局不可恢复 / interrupted 行续跑无确认——断点恢复无破坏面；按钮经宿主薄命令 `taiji.workflowAbort`/`taiji.workflowResume` 直转 `session.workflowAction` RPC，不经插件命令表。subagent 行：running 取消 danger 红色 + `confirm` 两段式——取消可恢复（重新派发即恢复），confirm 是 D5 判定表对危险操作的统一防误触形态，`taiji.subagentCancel` 直转 RPC，args 承载 subagentId / failed 行重试无 `confirm`——重派发新记录天然可恢复，仅 record 含可重派发任务原文时渲染（无原文失败行只留行点击「查看」入口），`taiji.subagentRetry` 直转 RPC，args 承载 slug+task）；按钮文案经 i18n 随 UI 语言（locale 扩展推送侧读取，宿主持模板不持插件文案）；悬停 title 恢复（ADR-0186，宿主 i18n 模板拼接 + 扩展 meta 事实字段）；断连告知由壳层过渡屏承担（ADR-0187，面板级提示条为组件级防御契约）；workflow 托盘件会话重启恢复 = 推送侧磁盘折叠冷读 + run 重建条目按 status 判别（restore 后 interrupted 行可达可续跑）。设计文档已删除（git 可追溯；终态以本节与 CONTEXT.md「任务托盘」词条为准）
  - **contenteditable + slash 触发**：光标位置检测 `/` 或 `#`（行首或空格后）触发 CommandPopover；选中插入 chip + 移除触发文本；IME 输入法组合期拦截见 §5.12
  - **comp-box 态**：`.has-input`(2px `color-mix(surface-hover 40%)` 透明微环) / `.focused`(border-accent + 3px accent-ring 外环) / `.staging`(border-accent + 3px ring + bg-accent-soft，独立于焦点)
- **ContextBar**（composer 上方，goal/todo 摘要 + plugin foot 挂载点）：与 composer 同宽同中线居中；常态归零（无 goal/todo 时整条隐藏）；slim bar 24px `text-2xs neutral-dim`；点击展开 popover（goal 全文 + 3px 进度条 + todo checklist）
- **TurnRail**（右侧 turn 导航 + 自定义滚动条接管）：spine(`surface-hover` 6px 暗条 340px，点击翻页) + thumb(`accent-soft + 2px accent border-left`，按滚动比例定位 min-h 24px，可拖拽，hover/active 三档色阶详见 §3.5.6)；hover 展开 mini-map(6px→224px，turn 节点两行：user 行 + agent 状态图标行，含**折展 toggle** ChevronUp/Down，active 节点常驻可见 toggle)；**定位 = absolute 于对话流容器右缘 8px**（2026-10-04 三卡化：原 fixed 视口垂直居中不感知底抽屉高度，窗口矮/抽屉高时叠进终端卡——absolute 后随对话流卡 overflow 裁剪，跨区构造性不可能）；active 节点见 §3.4 例外
  > **failed 节点色阶待统一**：§5.6B 规定 error=`--danger`，但 demo `TurnRail.vue` 当前 failed 节点用 `--warn`（`.warn` class，行 179/195/205）。demo 未对齐范式，实施时应按 §5.6B 改为 `--danger`
- **ChangeSetCard**：去 border 改 `bg-surface` + `--radius-card`（12px，demo 卡片档）圆角；5 态 badge 中 accumulating/ready/partially-reviewed/resolved 4 态用 `*-soft` 底 + 实色字，superseded 例外用 `bg-elevated + neutral-dim`（中性降级态，非彩色语义）
- **PanelHeader**：去 `border-b`，用 `bg-elevated` 浮起分层
- **goal/todo 回归对话流**（D3）：移除 tasks tab + `HIDDEN_TOOL_NAMES`，走 GuiComponent 统一渲染
- **通知族二分**（2026-08-19 裁决，2026-09-13 自 design-system.md §2.5 并入；2026-09-18 方案 A 增补「主体有界 + 悬停详情」）：对话流「非对话内容行」按**可交互性**二分，两形态不得混用——

  | 形态 | 判据 | 样式 |
  |---|---|---|
  | 通知卡片 | 可交互（含链接/关闭按钮的 transient 反馈，如 ForkNotice） | bg-soft（语义色 12% 透明）单手段分隔无 border + `--radius` + `px-3 py-1.5` + text-sm |
  | 横线分隔行 | 静态元信息（无点击交互入口；悬停只读详情为方案 A 唯一例外），如 SystemNotice / 活动条行 | 无底色无框，两侧 `h-px` 横线（`border-strong` 色阶两端渐隐）+ 主文案 text-sm/fg/550（**恒为有界短语**）+ 居中 13px 图标（stroke 2.2，色=中性 / accent[background-bash 结构化行]）+ mono meta 钉右（text-2xs/500/tabular-nums/neutral-dim）+ py-1.5；语义色落 meta：成功绿 / 失败 warn 两档（后台任务边界行为族内例外——Turn.vue 的图标三态 + 状态点三色承载语义，meta 保持 neutral） |

  **主体有界 + 悬停详情（2026-09-18 方案 A 裁决）**：横线分隔行主体只承载有界短语（i18n 文案 + 语义 meta）；无界载荷——background-bash 命令原文、超 40 字符的兜底 system 原文——一律移入 HoverCard 悬停详情（`bg-bg + border + shadow-2`，2026-10-13 方案 A 全族迁移后随 HoverCardContent 原语默认类，宽 `min(520px,85vw)`，mono 全文 + 事实片段 + 复制按钮；活动条 bash 执行行同构）。行内不再渲染命令/长文原文——长载荷把 flex-1 横线挤成几像素残端或零宽的形态塌缩自此结构性杜绝，横线长度不随载荷波动；background-bash「后台」chip 随短语语义并入退役；活动条 bash 行以 elapsed mono meta（「已 Ns」）维持执行期观察。「静态无交互」判据收窄为「无点击交互入口」——悬停只读详情（+复制）为族内唯一例外。裁决背景：长命令（如 `cd … && timeout 1200 npx vitest run`）使两侧渐隐横线塌成残端/归零，与 trigger 行的仪式形态同屏不同相。

  共同约束：宽度一律 `mx-auto max-w-[var(--content-max-w)]` 与对话流内容列同体系；动效 `notice-in` 200ms（-4px translateY 淡入）+ `motion-reduce:animate-none`；通知卡片内文字链接用 accent 色 + hover 下划线，**不用 hover 底色**（soft 底卡片内再叠 hover 底 = 卡中卡）。裁决背景：ForkNotice 早期实现为 border + bg-info-soft 双分隔 + 全宽（848px vs turn 720px），critique 后收敛。

### 6.2 侧栏（3 tab + 容器）

- 底色 `var(--bg)`；SegmentedTab 见 §5.3；SessionItem 选中态见 §5.4
- **项目锚定分组（R6.2，会话视图内）**：侧栏顶部无独立项目切换条，项目管理 = 会话视图内的项目分组列表。**组头** = 项目名贴左（12.5px fw-mid fg-2，hover 提亮 fg）+「当前」chip（`--sel-bg` tint 底 + `--sel-edge` 内描边胶囊，仅锚定组渲染）+ 会话计数（mono 2xs fg-2，hover/focus-within 让位给操作钮）；操作钮三枚 = 在此项目新建任务（+）/ 重命名 / 删除（20px 视觉 + 24px 热区伪元素，danger 钮 hover 染 danger；默认项目不渲染重命名/删除——nameless 身份是未归类/孤儿聚合判据）。**区域形态 = 缩进左线**（IDE 文件树语言，全无底色）：展开体左缘 2px 细线（当前组 `--sel-edge`、非当前 `--border`）+ 会话行缩进 9px（目录内 21px）；**展开动效** = 展开体常驻 DOM，`grid-template-rows` 0fr↔1fr 真实高度动画 + 内层 opacity 跟进淡入 + visibility 延迟翻转，reduced-motion 即时切换。**组序稳定**（lastUsedAt 倒序 + 默认项目固定最后，锚定切换不重排不置顶）；**新建项目入口** = 区头行内「+」钮（24px，紧贴模式开关左侧、同组 gap 2px），点击后**列表顶部出现草稿输入行**（对齐组头节奏，Enter / 失焦提交非空名 → 锚定新项目并展开空态；空名 / Esc 丢弃草稿不创建）；删除项目接二次确认弹层（文案写明「N 个会话将归回默认项目」），删当前组锚定回落默认项目并展开
- **SessionList 会话列表 A/C 双模式（R6.2 锚定分组）**：区头行（固定于 ScrollArea 外不随列表滚动）= 「项目与会话」标题 + 全量会话计数（mono dim）+ 右侧工具组（新建项目「+」钮 + **双段图标开关**：List=平铺列表 / Folder=按目录分组，26×24 钮 13px icon，选中态 `--sel-bg` tint 底 + `--sel-edge` 内描边，模式名走 title 悬停；文案 key sidebar.sessionList.header/modeFlat/modeGroup）。**模式持久化** = localStorage `taiji:sidebar-session-mode`（与 useDrawerSplitWidth 等 `taiji:` 前缀 UI 偏好同通道），缺失/非法值回退默认平铺。**A 平铺（默认）= 锚定聚焦**：仅当前组展开，其余组折叠一行；点其他组头 = 切换锚定并展开（唯一项目切换路径），点当前组头 = 折叠/展开翻转。**C 目录分组 = 浏览态**：全部项目组默认展开，组头点击只开合自己、不切换锚定，「当前」chip 只读；组内按 cwd **目录静态标签**分组（Folder 11px icon + mono 2xs 目录名 + 计数，无折叠钮、会话始终可见），目录行 hover 功能钮 = 「+ 在此目录新建会话」恒渲染 + 目录批量删除两段式确认（仅当该分组含此 cwd 全量会话时渲染——removeByCwd 是 cwd 全量删除，防误删其他项目分组内不可见 session）。组内平铺序 = core `sessionsInRuntimeGroupOrder` SSOT（客户端零重排）；归属切分 = `sessionBelongsToProject`（命名项目精确匹配，默认项目聚未归类 + 孤儿，每个 session 恰落一组）
- **会话行右槽（2026-10-11 用户裁决）**：状态点（7px 单一 icon 范式）自名称左侧移到**右侧时间左边**，名称贴左缩进贴近项目左线；右槽定宽 58px（= 悬停三钮 18px×3 + gap 2×2 预算），点 + 时间右对齐常驻；悬停/聚焦时槽内 meta 淡出、三钮（重命名/删除/归入项目）淡入覆盖槽区——显隐走 opacity 零布局跳动，名称块 flex-1 在槽左缘截断，钮构造性不遮名称；钮 18px 视觉 + after 伪元素外扩 3px = 24px 热区下限口径。子会话计数 chip 在槽外（不受覆盖）
- **Session hover 详情卡（demo .sess-pop 权威）**：SessionItem 自承载，两模式同样生效——行 hover/focus **立即开**（mouseenter/focusin 同步，无延迟定时），Teleport body + `fixed` 全局浮层（`--z-hovercard` 梯队，固定宽 232px，`bg-bg + border + radius-lg + shadow-2`，2026-10-13 方案 A 全族迁移后随 HoverCardContent 原语默认类），不被侧栏滚动容器裁剪；字段 = 分支 + fork 血缘（有则渲染，GitBranch icon）+ 完整目录 + 末行相对时间 meta（行首 13px 图标 + mono 12px 值），**无消息数**（SessionSummary 无该字段，零新数据通道约束）；定位 = 行右缘外 8px + 视口右缘 clamp（卡体进入即关）
- **3 tab**（sessions/files/plugins；plugins 为第 3 枚，Puzzle icon，plugin view 收敛于此）
- 组标题去 uppercase；ForkGroup 去 border 改缩进，分支行单行（序号 pill + 标题 + 时间，不显示状态，§3.5.4）；FileTree 缩进 10px gap 4px
- SessionList 状态信号见 §5.6A（左未读点 + 右异常 badge）；非列表行状态点场景用 §5.6B 的 7px 圆点（GitPanel 行级状态用 §5.6B 三色状态字母条款）
- **Brand 区**（顶部）：TaijiLogo 28px 旋转（8s，reduced-motion 停，currentColor 适配主题）+ 产品名(base 600) + 版本号(2xs mid) + 可升级按钮（accent + 7px danger 红点角标）
- **NavItem**：primary(accent 实色 32px) / ghost(透明) 双层级 + `<kbd>` 快捷键标签（`border-strong` 例外保留，物理按键语义）
- **UserArea**（footer 钉底）：`margin-top:auto` + 20px accent 纯色头像（去装饰渐变）+ 用户名 + 设置齿轮(24px)

### 6.3 右侧 Drawer（三卡化 + 8 tab）

- **三卡化**（2026-10-04 用户裁决，推翻 D2 一体化生长）：右抽屉是独立内容卡（`--surface` + border + `--radius-card` 12px 圆角 + shadow-1），与对话流卡、底抽屉卡并列，卡间缝 = a = 窗口边距 p-1 的 4px（2026-10-04 三轮裁决：横缝/纵缝/状态条间距统一 4px 实际边距，非叠加值）；**对话流卡默认撑满公共容器**（主区除侧栏外全部空间；二轮裁决——原「无 drawer 限宽 75% 居中」行为随卡片化退役，拉开 drawer 才让位）；**PanelHeader 是对话流卡的卡头**（二轮裁决：header 只与对话流构成整体——右抽屉卡有自己的 L1 栏、底抽屉卡有自己的实例切换条）；L1 栏选中态取 tab 型统一形态（`--surface-hover` + `--border-border` + 600 字重，2026-12-20 统一裁决对齐 §5.3.1，旧 `--surface-2` 退役，见下方 L1 栏结构）；关闭控件（X）居 L1 栏右簇最右。主面板:drawer 默认宽度比 1:1，可拖拽调整〔2026-09-13 自 v6-design.md 并入〕；宽度拖拽 handle = 卡缝本体（4px 缝内 1px 视觉线，hover `border-strong` / drag `accent`，`cursor: col-resize`）
- **容器归属规则**：内容按形状分家——竖长阅读型归右抽屉、横宽输出流归底抽屉（§6.4）、全画布内容（网页/workflow 图）归浮层（§6.5）；归属声明唯一权威 = 容器注册表（`packages/core/src/domain/drawer/registry.ts`，core 纯数据，ui 层映射图标渲染）
- **形态 B**：icon+文案一级 + 各 tab 自治二级（L1 列表由容器注册表驱动，8 条：git、files、subagent、bashTask、plan、btw、trace、toolCall；旧 doc/detail 合并为统一 files 面板——文件多页签 + 单活跃命令文档条目）
  - git：无二级 tab
  - files：统一文件面板——文件详情/diff + 命令文档条目，面板内顶部多文件实例 tab 条（命中未开 = 新增并激活、已开 = 仅激活、不设打开上限；keep-alive 多实例语义——切换不丢滚动位置与 diff/preview 模式）
  - subagent：嵌套只读对话流（无 composer）；详情页顶部实例 tab 条（打开序排列，× 关闭，激活者关闭时激活右邻/左邻；**恒渲染**——单 tab/空态不隐藏，布局稳定不跳变，2026-10-17 裁决；多 subagent 详情并行保留）
  - bashTask：后台命令详情（无二级 tab）
  - plan：计划文档阅读器（面板内文档切换条，统一二级 tab 载体：文件名 + vN + 修订点，无关闭）
  - btw：旁路线列表 + 当前线对话（统一二级 tab 载体：线程 chip + pending 点 + 右侧新建提问钮，可开多条线）
  - trace：pi session entry 级条目详情（TraceInspector，未选中走空态；无二级 tab）
  - toolCall：过程卡单步详情（ToolCallDetailPanel，检视器形态；未选中走空态；无二级 tab）——过程卡成员行点击的唯一载体（2026-11-28 用户裁决：进右抽屉 tab，取代 420px 浮层；详情面板 = 头行 ‹ › 步进/序号/复制 + 身份条 + 目标行 + 结果块 + 参数折叠，内容块默认全展开、整面板滚动不设收起；markdown 正文复用 MarkdownRenderer，「渲染/源码」可切）
- **二级 tab 统一范式（`ItabStrip`：overlay L2 / AgentPane / files / subagent / plan / btw 六处共用；无二级的面板不渲染空条）**：密度两档（md：条 44px（`--itab-strip-h`）/ 项 30px（`--itab-h`）；sm：条 36px / 项 26px）+ 底 hairline + 左右 8px + 横滚；项圆角 6px（`--radius-sm`）、mono 12px、border + `--bg-input` 底；选中 `--surface-hover` + `--border-border` + `--neutral-fg`（2026-12-20 统一裁决，旧 `--border-strong` 选中边退役）；可关闭项 20×20 关闭叉（hover danger）+ per-item `closeTestId`；计划 tab 带 `vN` + 5px 修订点、旁路 tab 带 6px pending 点；键盘 = tablist/tab/roving tabindex + 方向键循环 + Home/End + Enter/Space 激活
- **tasks tab 移除**（D3）：goal/todo 回归对话流
- **GitPanel MVP 三功能**（v6-design 决策 #16 授权，2026-09-13 自 v6-design.md 并入）：per-file stage/unstage toggle / BranchSelectPopover 分支切换 / CreateBranchModal 新建分支 / commit 快捷键 `⌘/Ctrl+Enter`（见 §5.12 快捷键表）；零后端改动的纯前端能力
- **L1 栏结构**：栏高 44px（overlay 与抽屉 L1 共档，`--panel-head-h` 同值；〔2026-12-20〕L1 44 独立成行，旧「与 PanelHeader 40px 卡头底线对齐」契约随 L1 升高退役）+ 底 hairline + 左右内边距 `--panel-pad`；一级 tab = 图标+文案页签（高 32px、13px、圆角 8px、图标 16px 描边 1.75；选中 `--surface-hover` + `--border-border` + 600、未选 `--neutral-mid`，roving tabindex + 方向键循环/Home/End + `role=tablist/tab/tabpanel` + `aria-selected/aria-controls`，tabpanel 用 `aria-label`）；tab 栏横向滚动 + 12px 两侧渐隐遮罩；右侧未读徽标（accent 胶囊 + 6px `accent-fg` 点 + mono 计数，经 `header-extra` slot 挂载）+ 关闭钮 28×28（`--ctl-h-sm`，与 tablist 为兄弟元素）
- **SplitterHandle**：6px 宽视觉 + 10px 命中区（margin 负值扩展）；1px transparent → hover `border-strong` → active `accent + 2px`；`cursor: col-resize`

### 6.4 Bottom Drawer（底抽屉）

- **位置**（三卡化）：独立内容卡（`--surface` + border + `--radius-card` 12px 圆角 + shadow-1），split 行（对话流卡 + 右抽屉卡）之下，横跨主区全宽；与上方卡列间距 = a = 4px（三轮裁决：与横缝及窗口边距统一）；composer 在其上沿保持可见、随开合上移。与右抽屉可同时开（一挤宽度、一挤高度互不冲突；右抽屉开着时底抽屉全宽、右抽屉变矮）
- **高度**：默认 35%；上沿拖拽手柄命中区跨进卡上方缝（4px，视觉线贴卡顶边 1px，hover `border-strong` / drag `accent`）；拖拽 clamp 15%–70%，高度为全局布局值单键持久化（`taiji:bottom-drawer-height`）；窗口过矮时显示期钳制保证对话流 + composer 最小可视区域，不写回持久值
- **内容**：terminal 唯一内容（不预设 tab 枚举）；终端面板头部一行 = **实例切换条**（tab 条 + 右簇）——多实例：条目切换（tab 范式见 §5.3.1）/ 「+」新建（新建即自动激活并聚焦新实例输入区，2026-10-04 产品裁决）/ tab 内**常驻**关闭叉（最后实例灰置禁用）/ 空态占位（文案如「终端 1」按序号命名）/ 右簇**收起按钮**（收起整个终端区，收起语义非销毁，实例保留、重开走对账恢复，焦点回 composer）；原第二行工具栏（清屏/终止）随 head 一行化移除，清屏功能退役；空态时 xterm 黑块容器不渲染；spawn 失败走 inline 错误条 + 重试，chunk 装载失败走 AsyncErrorFallback
- **开关**：`` ⌃` ``（before-input-event 窗口级拦截，不经 globalShortcut——失焦无动作）+ **PanelHeader 顶栏终端按钮**（鼠标路径入口与右抽屉开关同区、居其左）；开合态按会话分区、不持久化；终端聚焦时 Esc 归终端输入，关抽屉走 `` ⌃` `` / 顶栏按钮 / 终端头部收起按钮

### 6.5 Overlay（内容浮层）

- **统一壳 OverlayShell**：AppShell 层挂载、`--z-modal`；88%×92%（高×宽）圆角面板 + 遮罩；两通道关闭（点遮罩 / 右上关闭按钮）——Esc 不在壳内监听，由键盘栈序编排器统一路由
- **双内容**：browser（网页预览，WebContentsView 原生 view 锚定浮层视口）/ workflow（工作流图，左 DAG 蓝图 + 右实况面板）；单例换内容——开新内容替换旧内容，不并开
- **排他与共存**：浮层开时两个抽屉保持状态但被盖住，关浮层后原样恢复；`` ⌃` `` 照常切换底抽屉（被遮罩盖住但状态变化）
- **Esc 归属**：栈序编排器唯一属主，固定层级序「浮层 → 底抽屉 → 右抽屉」逐层剥（与打开先后无关）；焦点所有权分派——模态/输入编辑态让位，浮层浏览器页面内 Esc 归页面自身语义，关浮层键盘兜底 = ⌘W（任何焦点位置生效）

### 6.6 设置页（D1 全屏覆盖重构）

- **FullSettingsOverlay**：手写 `fixed inset-0 bg-bg z-modal`（不用 reka Dialog）；无遮罩/无模糊（纯不透明全屏）
- 左 nav `w-220px bg-sunken` 无 border-r；右内容区底色 `--bg`（卡片才能浮起），内容列 `max-w-content-max-w`(720) **左对齐**（非居中）
- nav 选中态见 §5.4（列表项型）；nav-brand `uppercase 0.08em`（例外）
- **11 个 nav 项**（provider/skill/agent/extension/system-prompt/terminal/preset/worktree/update/system/token-debug），每项 icon + label + 可选 count badge（中性圆点 `bg-surface` + `neutral-dim` mono）；hover 右侧显 chevron（链接提示）。注意：`skill` 项的 key 是 `'skill'`，但 demo 渲染的是 `ResourcesPage`（技能资源管理页），无独立 `SkillPage` 组件
- 11 个 page 分组卡片 `bg-card` + `--radius-card`（12px）圆角 + 去 border；行分隔 hairline 0.05；每行 label 加 12px `neutral-mid` 描述
- **ProviderEdit**：展开就地编辑（手风琴，取代 ProviderEditModal 双层 modal）
- 表单 label 去 uppercase tracking-wider
- **交互状态机**（有编辑态的页面）：dirty 快照 diff（净零翻转恢复 clean）/ 保存流（mock 延迟 + 已保存反馈）/ 离开检查（dirty 拦截切页 + 放弃先还原快照防重入）/ beforeunload

### 6.7 Overlays

- **SearchModal**：手写覆盖层；命令/文件聚合（session 源待接入，demo 现有 2 group：建议命令 + 最近打开）；选中态见 §3.4 例外（surface-hover + 蓝字，dialog 底 surface 上 bg-surface 会淹没）；分组 header 去 uppercase；高亮 `<span class="sm-hit">` font-semibold 不染蓝（颜色继承父元素）；loading 防闪 200ms（见 §5.10）；default 态尾部 clock icon 表最近/历史
- **FormOverlay**：内联（非 modal），统一提问表单协议（ui-form）的 GUI 唯一渲染范围——ask-user / scheduler / plan 三方提问收尾，覆盖 composer 挂载（多问 = 多 tab，单问 = 单视图；schedule 整表单 = ScheduleForm 渲染器，无边框一体化形态）
  - **多问题切 tab**（form-tab：无 border / 全圆角 6px / active=bg-elevated+500 / 已答 tab 显 7px success 绿点）
  - **单选 radio**：16px，unchecked=`border-strong` 空心，checked=`accent` 实心 + `inset 2px bg-input` 形成环
  - **多选 checkbox**：16px 方块，checked=`accent` 实心 + `accent-fg` 勾 10px
  - **Other 选项**：末尾追加，选中后 label 下方展开 Input（surface-2 内嵌，自动聚焦）
  - **auto-advance**：单选最后问题选完自动提交；非最后自动下一题；多选不自动推进
  - **context 降中性**：`bg-surface-hover`（去 reasoning 软底彩色，v6 降噪）
- **ConfirmDialog**：圆角 12px；danger 三角 icon 降 size-4
- **MermaidRenderer**：保持现状（主产品已有，demo 未实现该组件）

### 6.8 Plugin 渲染（4 维度 × 3 级别 × 16 挂载点）

详见 §7。

---

## §7 Plugin 渲染体系（架构层）

> 架构细节见 git 历史 renderer-target-architecture.md（架构 SSOT，已删除）。本节给摘要。

### 7.1 统一架构判定

- **plugin-sdk** 作进程架构主干（生命周期/Worker 隔离/JSON-RPC/懒激活/Disposables）
- **GuiComponent** 作 pi extension + plugin 共享的统一渲染协议（7 原语 + custom 逃生口）
- 兼容铁律：pi extension 开箱即用（ANSI 兜底永留）

### 7.2 4 视图维度 × 3 自定义级别

| 维度 | 挂载点 | 级别 | 当前状态 |
|---|---|---|---|
| **A 结构容器** | A1 侧栏 Plugins tab（第 3 枚） / A2 drawer tab(proposed) / A3 工具条按钮 | L1 | A1/A2/A3 panels 声明未消费；A4 底栏状态已随 StatusBar 整体退役（ADR-0141） |
| **B 对话流+companion** | B1 tool result / B2 消息卡 / B3 companion(统一出口：dialog) | L2/L1 | **已实现**（5 闭环；提问表单走 FormOverlay 覆盖 composer，不进 band） |
| **D 命令配置** | D1 slash / D2 settings 区段 | L1 | D1 已实现（双轨待统一） |
| **E 独立 view** | E1 独立 view 路由 | L3 | 未实现（仅 built-in） |

| 级别 | 含义 | external 可用 |
|---|---|---|
| L1 元数据+数据驱动 | plugin 给 {id,icon,title,data,command}，renderer 固定宿主 | ✅ |
| L2 结构化原语树 | plugin 给 GuiComponent 组合，renderer 原语渲染器 | ✅ |
| L3 预编译组件 | plugin 给 Vue 组件，编译期打包 | ❌ 仅 built-in |

> **mobile-renderer plugin 子集**（远程化预留）：mobile-renderer（`feat-remote-use` 分支）布局与桌面完全不同（底部 tab/抽屉式，无 drawer/无 sidebar Plugins tab（桌面的第 3 枚）/无 panel header 按钮组），16 挂载点是**桌面拓扑专属**。mobile 只支持 **B 维度**（对话流 GuiComponent，message-stream 已 copy）+ **D 维度**（slash command），不支持 A 维度（结构容器注入）和 E 维度（独立 view）。mobile 不含 ExtensionHost 层，plugin 渲染降级为 message-stream 内嵌的 GuiComponentRenderer。完整 mobile plugin 拓扑待 `packages/core` 抽取后定义。

### 7.3 16 挂载点 Tier 分层

- **Tier 1（12 活注入点）**：M1/M2/M4/M5/M7/M8/M9/M10/M11/M12/M14/M16
- **Tier 2（4 边缘）**：M3（不改结构）/ M6（drawer proposed）/ M13（低优浮层）/ M15（降级仅致命错误）
- **关键阻塞**：6 个声明式空壳变闭环，差 2 个 API（`commands.register` / `views.update`）

### 7.4 7 原语 v6 视觉

| 原语 | v6 视觉 |
|---|---|
| card | 去边框靠 bg 层级（bg-card→surface→surface-2）；header 去 border-b 改 bg 浮起；圆角随卡片档 12px；variant 靠 dot+badge |
| stats-line | severity 收窄（danger 保留，ok/warn 降中性）；border-l hairline 保留 |
| progress-bar | fill 柔化 color-mix；done 降中性；圆角 6px |
| list-tree | 缩进 16px 留白档；icon 12px；status 7px 圆点替换文字 |
| columns | gap-3(12px) 标准 scale |
| tab-bar | 强制迁移 SegmentedTab 范式（去 accent-soft 去底线） |
| ansi-text | ANSI 16 色→v6 语义色映射（丢弃 bg 只用 fg）；暗/亮双主题 |

**原语扩展路线**（盲区补齐）：按需补 `rows`（垂直 stack，解跨栏 footer）/ `kv-list` / `table`，不放开 custom。

### 7.5 Builtin Plugin 第一实践：tasks(goal/todo)

经核实为首选——v6 已定决策顺势落地 + 管线就绪（extension 已产 GuiComponent）+ 独立性高 + 验证信号纯。subagent/workflow 暂缓（耦合虚拟 session），search 不纳入（核心导航）。

---

## §8 落地改动点（前端整体架构重构）

> 结合 v6-architecture-refactor.md（现状审查+缝补）+ renderer-target-architecture.md（终态架构）——两份架构文档已删除，git 历史可追溯。
> 时序：阶段 0 → A → B → C。

### 8.1 阶段 0：测试基础设施（最先，为重构护航）

- 启用 coverage + 设观察门槛
- E2E 进 CI（mock 层 + 真实进程层独立 job）
- 补建 dev-smoke 门禁
- 重写 TEST-STRATEGY.md

### 8.2 阶段 A：整体架构（3 项）

| 项 | 动作 | 优先级 |
|---|---|---|
| **A1 runtime 缝补** | 补全 ISessionStore port（2 处真业务直连）+ logger 豁免声明 + pi-paths 归 kernel | 暖身（最机械） |
| **A2 shared 瘦身** | git-status-parser/ignore-parser 下沉 runtime（机械移动） | 中 |
| **A3 IPC 收敛** | proxy 命名修正 + 业务持久化（writeSessionImage/Segments）迁 WS | 中 |

### 8.3 阶段 B：renderer 局部重构（重点）

| 项 | 动作 |
|---|---|
| **B1 useChat 状态隔离** | per-session 状态迁 useSessionScopedState 工厂；删 reset*ModuleState（6 个） |
| **B2 stores 契约修复** | 抽独立事件消费层；stores 零互相 import、零 store→composable 倒置 |
| **B3 routeInbound 路由表** | 104 行 if-else → 声明式路由表 + seq gap 中间件 + error envelope 下沉；归 T&C 层（见 renderer-target §2.2）；远程化合并后补 5 类分支（busy/idle/presence/deleting/deleted）纳入路由表 |
| **B4 Composer 合并** | 20 个 composable → 3 个（Input/Dispatch/Context）；useContenteditableInput 873 行拆解 |
| **B5 Sidebar 拆分** | 全局快捷键 88 行抽出 + tab 计数抽出 + session handler 抽出 |
| **B6 chat store 重组** | 流式消息状态机内聚；消除 *Impl（6 个） |
| **B7 settings 重构** | 目录按域分层 + 数据文件移出 + 全屏覆盖形态（D1）+ ProviderEdit 嵌入式（R4） |
| **B8 ui/ 双名清洗** | bg-accent 98 处双义消除 + ui/ 内 shadcn 命名清洗 |
| **B9 composables 分层** | features(41)/panel(37) 按域分子目录；顶层只留全局基础设施；T&C 层（useConnection 等）独立分组不进 features/panel 桶；⚠️ sync 兼容（改 COPY_MAP 文件路径需同步 sync-mobile-from-renderer.sh，见 refactor B9） |

### 8.4 阶段 C：v6 视觉层（token 反写 → 分视图）

> 阶段 C 属 v6 视觉线，v6-architecture-refactor.md（架构线，已删除 git 可追溯）不含此阶段（架构线止于阶段 B）。C1-C8 由本文档定义。

| 波次 | 内容 |
|---|---|
| C1 | token 反写（style.css + tailwind.config.ts 同步 demo tokens.css 值） |
| C2 | 对话流（MessageStream/Block/Composer 6 区/ChangeSetCard） |
| C3 | 侧栏（SegmentedTab/SessionItem/FileTree/plugin tab；终态 = 三 tab 中的第 3 枚） |
| C4 | Drawer（一体化 + 形态 B + 7 tab + GitPanel MVP） |
| C5 | 设置页（FullSettingsOverlay + 11 page + GroupCard） |
| C6 | Overlays（SearchModal/FormOverlay/ConfirmDialog） |
| C7 | Plugin 渲染（7 原语 v6 视觉 + ExtensionHost + builtin tasks） |
| C8 | 横切清理（正文提亮/彩色降噪/uppercase 清除/z-index）+ 全量验收 |

### 8.5 plugin-sdk 必修致命缺陷（主干化前置）

1. **sandbox ESM 漏洞**（import 绕过 require 拦截）→ vm 模块或真进程隔离
2. **panels 渲染链路 + UI 接口统一**（§7 目标态）
3. **API 稳定性分层 + Object.freeze**

---

## §9 已裁决清单（全部定稿，无待确认）

> 裁决来自 v6-review/fix-plan（D1-D11 + R1-R26 共 37 项）+ 2026-08-02 demo 迭代新增（D12-D14）。以下收录影响实施的关键裁决子集（非全量罗列），已全部定稿。实施时直接遵循。

### 9.1 结构裁决

| # | 裁决 | 决定 |
|---|---|---|
| D1 | 设置形态 | 全屏覆盖（FullSettingsOverlay） |
| D2 | Drawer 模型 | 一体化生长 + 保留弱阴影(0.16) |
| D3 | tasks tab | 移除（goal/todo 回归对话流，删 HIDDEN_TOOL_NAMES） |
| D4 | plugin 范围 | 补登记架构授权（v6-design 决策 #15） |
| D8 | 选中态冲突 | 按组件类型二分（tab 型 surface-hover+border-border，§5.3.1 基准〔2026-12-20 统一，旧 bg-elevated 退役〕/ 列表项型 bg-surface+蓝字；sidebar SegmentedTab 登记例外） |
| D12 | SessionList 状态信号 | **2026-08-02**：左未读圆点 + 右异常态 badge（running 脉动小条 / waiting … / error !），done 无 badge 常态归零，dead 由整行 opacity 表达。详见 §5.6A / §3.5.2 |
| D13 | TurnRail 二合一 | **2026-08-02**：TurnRail spine+thumb 物理合并成对话流滚动条（详见 §3.5.5/§3.5.6），原生 `::-webkit-scrollbar` 在 `.ms-scroll` 隐藏 |
| D14 | Project 一级导航 | **2026-08-02**：方案 D——ProjectSwitcher 放 nav 下方（独立区），无状态聚合（折叠态=当前 project 名 + 展开列表，展开态=增删 project），session 按 workspace（目录）分组，worktree chip 用 `--reasoning` 紫。详见 §3.5.7 / §6.2 |

### 9.2 数值裁决

| # | 裁决 | 决定 |
|---|---|---|
| R1 | composer focus | 3px 外环（对齐代码） |
| R2 | git M badge | info 蓝（对齐代码） |
| R4 | ProviderEdit | 展开就地编辑（手风琴） |
| R9 | thinking body | neutral-mid（过 AA） |
| R10 | 列宽 | 整 turn 居中、气泡列内右浮 |
| R11 | block icon | 14px |
| R13 | SegmentedTab 圆角 | 12px（radius-lg） |
| R14 | drawer 阴影 | 弱阴影 0.15-0.18 |
| R22 | 圆角档位提升 | tr-git/fg-pill 等升 6px；tt-close 保留 3px 例外 |

### 9.3 文档裁决

| # | 裁决 | 决定 |
|---|---|---|
| D5 | 对话流共享 CSS | 抽取 v6-spec-base.css |
| D7 | 文档 chrome | 不豁免 impeccable（spec 自身也禁 uppercase/彩条） |
| D9 | SSOT 链 | 全部同步更新（README/design-system/design-evolution） |

---

## §10 真相源与取代关系

原设计文档目录（page-design）已整体退役（2026-09-13 裁决），本文件承接其有价值内容，成为全仓唯一视觉设计权威。真相源优先级：

```
style.css（packages/renderer/src/style.css :root，值真值，运行时唯一源）
  > 本文件（docs/DESIGN.md，范式与 token 登记对照）
  > @taiji/ui（组件实装）
```

**冲突处理**：范式冲突以本文件为准；值冲突以 style.css 为准并回修本文件（§4 挂值相等检查，pre-commit 检查）。

### 10.1 终态表（原 28 份 v6 文档分类整合后）

| 终态 | 归宿 |
|---|---|
| v6-master-spec.md（§1-§9 + 附录 A/B） | 并入本文件 |
| traffic-light-layout.md | 并入本文件 §11 |
| v6-tokens.css / v6-spec-*.html / v6-spec-base.css / page-design 各 demo html / 过程文档（review/fix-plan 等） | 已删除（2026-09-13 退役，git 可追溯；裁决收敛进 §9，UI 演变叙事见 design-evolution.md） |
| v6 demo（原型临时产物） | gitignored，已随 .tmp 清理，不入库不保留；组件实装权威 = @taiji/ui |

---

## 附录 A：impeccable AI slop 检测清单

实施时逐项检查：
- [ ] 产品 UI 无 uppercase tracking-wider 装饰文字
- [ ] 无 emoji（产品 UI，终端输出/示意 SVG 豁免）
- [ ] 无 >1px 彩色侧边条（选中/强调/分隔；拖拽临时态豁免）
- [ ] 无嵌套卡片（静态容器 bg+border 双重分隔）
- [ ] 无无意义渐变（logo/avatar/装饰）
- [ ] 无硬编码色值（应用 token；stage 底色/模拟外部网页豁免）
- [ ] class 名正确 ≠ CSS 值正确（逐字核对视觉值）

---

## §11 窗口顶部布局（跨平台统一几何 SSOT，ADR-0200）

> 权威源 = Open Design demo `Workbench.vue`（.win-chrome / .panelhead 40px 档）。本节是窗口顶部布局数值的唯一载体——新增或修改任何窗口顶部区域 UI 时，先对照本节数值（ui-replica M2 已按 demo 40px 卡头档对齐）。
>
> **ADR-0200 全自绘档（2026-11-29）后三平台同一套几何**：红黄绿全平台自绘（原 mac OS 绘制 / 其余自绘的双轨终止），垂直中心与 chrome 行、卡头中线严格共线（原 mac 原生 ~1-2px 亚像素余量归零）。平台差异只存在于圆角轮廓（Win11 系统圆角 / 其余方角，登记接受）——全部登记见 [cross-platform-divergences.md](./architecture/cross-platform-divergences.md)。

拓扑：base 平铺全屏（bg-bg）→ sidebar 透明融合 → main 三卡浮起（对话卡 / 右抽屉卡 / 底抽屉卡，12px 圆角）。traffic light 靠 aside-region 顶部留白兼容。

### 数值清单

- AppShell padding = demo `.app { padding: 4px 4px 4px 0 }`：上/右/下 4px、**左 0**（aside 透明融合直接贴窗口左缘，侧栏内容边距由 Sidebar 自持）；`gap-1`(4px) = demo aside 与主面板卡缝（2026-10-11 用户裁决自 gap-2 收窄：侧栏列表容器右侧 padding 同步归零，视觉右边距对齐左边距，缝 4px 与窗口右缘 pr-1 同节奏）；折叠态 `!gap-0`（aside 归零，padding 不变，主面板左缘 = gap 4px）
- `.aside-region` 恒定 `padding-top: 44px`(pt-11)（安全区 + 拉开 chrome 行与 LOGO 行间距），**三平台统一，全屏也保留**（mac 全屏 hover 时系统下拉覆盖层会落进这块留白）。AppShell py-1 使 aside 顶在窗口 y=4，安全区让出
- 红黄绿（ADR-0200 全自绘 + mac 原生同位）：**常态三平台同一套自绘灯组**——14px 圆、中心距 22px（gap 8）、灯组左缘 x8、右缘 x66、灯心 y25，挂 AsideRegion 内（aside 顶 y4 基准）：`left-[8px]`、`top-[14px]`（4 + 14 + 半径 7 = 25）。色值照 mac 原生截图逐像素实测：红 `#f55056` / 黄 `#fac800` / 绿 `#2bc14e`，悬停符号 ×/−/⤢（14 viewBox 内联 SVG，1 单位 = 1 CSS px，几何逐像素照原生 2× 截图实测），符号色 50% 黑。mac 窗口 `titleBarStyle:'hidden'` + `trafficLightPosition:{x:8,y:18}`：系统按钮实体常态隐藏（`setWindowButtonVisibility(false)`），全屏时系统菜单栏联动显示，按钮区左上角 (8,18) → 灯心 (15,25) 与自绘灯组**严格同位**
- 窗口 chrome 行（AppNavControls：收起/←/→）浮在 AppShell 层（aside 外，避免折叠态 overflow-hidden 裁剪），钮 32×32（demo `--hb-chrome-btn`，行定高防塌缩）、图标 15px（stroke 折叠 1.6 / 导航 1.8）、行 gap 2px、`top:9px`（中线 y = 9+16 = 25 = 红黄绿中心 = 卡头中线，**三者严格共线**）。**非全屏** transform 平移恒 `translate-x-[66px]`（灯组右缘 66 + demo .lights margin-right 4 + 行 gap 2 − 基准 left 8，首钮盒左缘 74，三平台统一——灯组几何 ADR-0200 后不再分叉）；**全屏**无平移（占红黄绿位 x=8，320ms 与 traffic-light opacity 同步）
- **PanelHeader `h-[40px]`**（demo 40px 卡头单档终态）：main-panel 顶 y4 + chat 卡 1px 上边框 = 卡头顶 y5，40/2 → **中线 y25 = chrome 行中线 = 红黄绿灯心 y25 三者严格共线（无亚像素余量——灯心同位推导自同一几何链）**。内边距 0 14px、行 gap 8px、基色 --mid、字号 14px、底边框 1px --hairline 与对话流分隔（bg-surface 沉底连体）。卡头钮两档：chrome 槽位钮 34×30（demo .pch）+ 新建任务钮 30×30（demo .hdr-fold，仅折叠态）；右簇钮 30×30（demo `--hb-btn`）、图标 17px（`--hb-icon`）。「对话|Trace」分段控件（TraceViewToggle）= demo .seg：凹陷槽 bg-input + 6px 圆角 + 2px 内衬，按钮 26px 高 / 13px 字 / 15px 图标 / 4px 圆角，激活 = sel-bg tint 底 + inset sel-edge 1px 描边 + 600 字重（总高 30px 内收于卡头）
- **折叠态** chrome 迁入 PanelHeader 头部槽位（header `pl-[88px]` 让位红黄绿灯组右缘 68；全屏态灯组隐藏，pl-3.5（14px））；AppShell 折叠态 `!gap-0`（强制覆盖 gap-1）
- 三卡缝：卡间缝（对话卡↔右抽屉、split 行↔底抽屉）统一 4px = 窗口边距同值（demo 三卡化裁决），4px 缝即 split-handle 拖拽区，缝内 1px 视觉线 hover/键盘焦点显、drag 染 accent
- 全屏两态（分歧登记 1.3，2026-11-29 用户裁决）：**mac = native**——鼠标到顶系统菜单栏 + titlebar 条下拉自带灯组（OS 级行为，`titleBarStyle:'hidden'` 联动），黄钮原生置灰、绿钮原生退出全屏；**win/linux = custom**——菜单栏横条（h-24 = 菜单栏标准高、bg-surface-2、border-hairline 底线）从窗口上缘外滑下（transform 动画），灯组挂横条内（灯心 y12 = 横条中线），驱动 = window mousemove（y≤4 捕获 / y>44 释放，事件驱动零轮询、零遮挡）。非全屏自绘灯组恒显；全屏自绘灯组 hidden（mac 恒 hidden 由系统接管，win/linux 仅横条滑下时现形），`opacity-0 pointer-events-none` 成对（隐形圆点仍可命中会劫持 header chrome 点击）
- 三平台窗口装饰分流（分歧登记 1.3/1.1）：mac = `titleBarStyle:'hidden'`（系统按钮实体保留，常态隐藏、全屏联动，系统圆角恢复——用户批准）；win/linux = `frame:false` 全自绘。同一套自绘圆点、同一几何、同一悬停符号、同一拖拽条带（裁决登记 [ADR-0200](./adr/decisions.md)；原 mimic_mac 双轨已终止，[ADR-0115](./adr/decisions.md) 标记 SUPERSEDED）
- 唤回侧栏：⌘B + header chrome 按钮

### 三平台窗口外壳（ADR-0200 + mac 原生全屏联动）

窗口装饰平台分流：mac `titleBarStyle:'hidden'`（保留系统窗口按钮实体，常态 `setWindowButtonVisibility(false)` 隐藏由自绘接管、全屏联动），win/linux `frame:false` 全自绘；以下自绘数值三平台一致。

- **自绘圆点交互态**：悬停 = 逐点同色 important 覆盖（红/黄/绿分别为 `hover:!bg-[#f55056]` / `hover:!bg-[#fac800]` / `hover:!bg-[#2bc14e]`——Button ghost 变体的悬停灰底与覆盖类同特异性，Tailwind 生成顺序不可靠，必须 `!`），悬停浮出 ×/−/⤢ 符号（14 viewBox 内联 SVG 逐像素照原生实测，臂粗 1.5 / 黄杠 8×2 / 绿 ⤢ 直角三角），字形色 50% 黑；`.traffic-light` 容器声明 `[-webkit-app-region:no-drag]`，叠在拖拽条带之上保住点击命中（圆点组与导航按钮父链均无 drag 声明，点击不受条带影响）
- **顶部拖拽条带**：`AsideRegion` 内 `absolute inset-x-0 top-0 h-11` + `[-webkit-app-region:drag]`，**三平台渲染**（mac 常态系统按钮隐藏中，拖拽由应用自理；全屏态 mac 系统下拉层在上，不冲突）。双击条带空白处 = 最大化/还原（drag 区平台原生行为，无需代码；mac `titleBarStyle:'hidden'` 顶部双击 = 系统 zoom，登记接受）。折叠态分叉（已接受）：aside 折叠 = `flexBasis: 0` + `overflow-hidden`，条带随折叠被裁剪隐藏（与圆点组折叠态隐藏一致），此时拖拽区域缩回主面板 PanelHeader 的 40px 标题栏（不随折叠消失），与 mac「系统拖拽不随折叠消失」形成平台分叉
- **窗口圆角策略（轮廓 A，2026-11-29 随 mac 原生全屏联动更新）**：应用内根圆角三平台均不渲染；Windows 11 = 无边框窗口系统默认圆角（`roundedCorners` 默认 `true`）；mac = `titleBarStyle:'hidden'` 恢复系统圆角（用户批准，推翻原 `frame:false` 方角判定）；Linux = 方角（`frame:false`）。窗口创建**不加任何圆角配置键**——显式 `roundedCorners: true` 是 no-op；`transparent` 统一圆角方案维持否决（[ADR-0116](./adr/decisions.md)：丢贴边吸附与阴影、部分 Linux 合成器失效，P0 级风险），[ADR-0200](./adr/decisions.md) 未重开
- **默认尺寸与持久化（三平台统一，ADR-0200）**：默认尺寸按主屏工作区比例取值 `width = min(1440, round(workArea.width × 0.62))`、`height = min(960, round(workArea.height × 0.75))`，宽度下限 1000（= 侧栏窄窗强制收起阈值 960 + 40 余量；`@taiji/shared` 的 `DEFAULT_MIN_WINDOW_WIDTH_PX` 由 `NARROW_WINDOW_MAX_WIDTH_PX` 派生，main 默认尺寸与渲染层窄窗判定同读——首启必落完整形态，因窄窗内展开按钮不生效，[ADR-0117](./adr/decisions.md) AMENDED 2026-12-01），高度下限 600；最小窗口尺寸 minWidth/minHeight 仍 800×600（恢复路径下限同此，用户自选的窄窗口原样恢复）；cap 1440×960 取值依据 = 固定侧栏的密度底线（1440 时侧栏占比约 20.8%，超宽默认窗会加重侧栏占比失衡）。尺寸持久化 `<getDataDir()>/window-state.json` 字段恰 `{width, height, isMaximized}`（位置不记忆，Electron 默认居中放置），仅主窗口写入与恢复（create-window IPC 迁移窗口不参与），恢复尺寸 clamp 到当前工作区；原「仅非 mac」裁剪与 mac 恒 1200×800 特例已删（[ADR-0117](./adr/decisions.md) EXTENDED-by-0207）

### 相关

- 窗口外壳跨平台决策登记：全自绘档 + 轮廓 A + 能力层 = [ADR-0200](./adr/decisions.md)；历史决策（mimic_mac SUPERSEDED / 圆角策略 EXTENDED / 尺寸持久化 EXTENDED）= [ADR-0115/0116/0117](./adr/decisions.md)；全部现存平台差异 = [cross-platform-divergences.md](./architecture/cross-platform-divergences.md)
