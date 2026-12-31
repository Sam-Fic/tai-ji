# 跨平台分歧登记（SSOT）

状态：登记生效（2026-11-29 随 ADR-0200 全自绘档实施建立首笔）。

本文是 taiji **全部跨 OS 差异的唯一登记处**。每个平台条件分支（代码里的 `process.platform` / 能力位消费 / OS 行为差异）必须在此挂条目；未登记的新分支会被 pre-commit 门禁（`.githooks/check_platform_divergences.py`）拦截。结构范式沿用 `remote-use-shell-unification-reserved-divergences.md` 四段式：**差异 / 根因 / 判定 / 退役条件**。

分类词表：

| 类别 | 含义 |
|------|------|
| `converged` | 已收敛（历史留痕，防重新发现旧坑） |
| `os-capability` | OS 能力边界决定的真差异（接管成本 > 收益） |
| `os-convention` | 平台约定差异（mac 用户期待 ⌘⇧⌥、win 期待 Ctrl+Shift+Alt——不收敛） |
| `rasterization` | 光栅化/显示物理层差异（应用层不可统一） |
| `product-boundary` | 产品范围边界（非缺陷，未来立项才动） |
| `pending` | 待验证/待裁决 |

机器对账面 = `check_platform_divergences.py` 的 `PLATFORM_SITE_ALLOWLIST`（文件 × 模式），本文只承载语义。

---

## 一、窗口外壳（ADR-0200 全自绘档 + 圆角轮廓 A）

### 1.1 窗口圆角（os-capability）

- **差异**：Win11 无边框窗有系统默认圆角（`roundedCorners` 默认 true）；mac 窗口 `titleBarStyle:'hidden'` 恢复系统圆角（2026-11-29 用户批准，推翻原 `frame:false` 方角判定——1.3 全屏原生 reveal 需要保留系统按钮实体）；Win10 / Linux（`frame:false`）方角。应用内不渲染根圆角（三平台均不）。
- **根因**：窗口轮廓绘制权在 OS/DWM。mac 系统圆角随 `titleBarStyle:'hidden'` 提供（原全自绘档 `frame:false` 不再有）；Win11 的圆角是 DWM 对无边框窗的默认行为。
- **判定**：接受 OS 能力（轮廓 A 精神不变）。`transparent:true` + 自绘圆角方案（轮廓 B）被 ADR-0116 否决的理由仍然成立（丢贴边吸附与阴影、部分 Linux 合成器失效、P0 级窗口行为风险）；本次不重开。应用内卡片 12px 圆角不受影响。
- **退役条件**：轮廓 B 立项（需 transparent 窗专项真机核验：最大化/全屏/resize 命中/阴影）。

### 1.2 红黄绿悬停符号（converged，2026-11-29 二次校准）

- **差异**（收敛前）：mac 原生灯 hover 显示 × − ⤢（OS 绘制）；win/linux 自绘显示 × − +（lucide Plus）。
- **根因**：mimic_mac 时期自绘方没有 mac 的全屏箭头字形。
- **判定**：已收敛——全自绘档三平台统一自绘。三字形全部为内联 SVG（14 viewBox，1 单位 = 1 CSS px），
  几何照 mac 原生 2× Retina 截图逐像素实测：红 × 对角臂粗 1.5 / 黄 − 总宽 8 粗 2（60/60 像素一致）/
  绿 ⤢ 两个等腰直角三角（直角在左上/右下，斜边斜率 1）+ 0.5 细对角线。**不用 lucide**：lucide 24
  viewBox 图标缩到 10px 后 stroke 仅 0.83px、黄杠 5.8 宽——与原生差一倍（用户真机截图对照抓出，
  首轮按旧截图重绘的「线箭头」亦错，原生实为实心三角）。实装 = `TrafficLight.vue` 内联
  `IconClose` / `IconMinimize` / `IconZoom`。色值同轮改原生圆心实测（红 #f55056 / 黄 #fac800 /
  绿 #2bc14e），符号色 50% 黑，圆点中心距 22（gap 8，原生 16 物理 px）。
- **退役条件**：无（已终结）。

### 1.3 全屏灯组重现（converged，2026-11-29 用户裁决两轮演进）

- **差异**：mac 全屏时鼠标到顶、系统菜单栏 + titlebar 条下拉，原生 app 自带红黄绿（点绿钮回
  窗口化）；win/linux 无对应系统机制。
- **根因**：该行为由 macOS 窗口服务器提供，层级高于一切窗口内容——**窗口内自绘必然被系统
  下拉条覆盖，mac 上不可自绘**。系统下拉条带灯组的前提是窗口保留系统按钮实体：`frame:false`
  （初版全自绘档）按钮不存在 → 下拉条无灯组（初版裁决「三平台一致 = 无」的不可行根源）；
  `titleBarStyle:'hidden'` 按钮存在（常态 `setWindowButtonVisibility(false)` 隐藏由自绘接管）。
- **判定**（用户两轮裁决：①全屏用系统原生、窗口化自绘；②win/linux 自绘横条保留）：
  能力位 `fullscreenReveal` 双路径——
  - **mac = native**：`titleBarStyle:'hidden'` + `trafficLightPosition {x:8,y:18}`（按钮区左上角
    → 灯心 (15,25) 与自绘灯组严格同位）；window-factory 创建后即 `setWindowButtonVisibility(false)`，
    window-manager 在 enter/leave-full-screen 切换 true/false。全屏鼠标到顶系统菜单栏下拉自带灯组
    （真机验证：黄钮原生置灰语义、标题显示、绿钮退出全屏全原生）。附加原生行为差异（接受）：
    ①灯组随窗口焦点呈色（非 key 灰点——原生语义）；②双击顶部 drag 区 = 系统 zoom；③全屏
    titlebar 条显示窗口标题。
  - **win/linux = custom**：AppShell 全屏态顶部触发条（`top-0 h-[44px]`，mouseenter/mouseleave
    事件驱动零轮询——ADR-0190）驱动 `isTopEdgeHovered` 单例；内部菜单栏横条（`h-[24px]` =
    macOS 菜单栏标准高、bg-surface-2、border-hairline 底线）初始 `-translate-y-full` 藏窗口上缘外，
    hover 时 `translate-y-0` 滑下（transform 动画零重排）；TrafficLight 迁入横条内（后代关系保
    mouseleave 语义；`top-[5px]` 灯心 y12 = 横条中线），黄钮置灰 `#4a4948` + 点击守卫；自绘灯组
    在 AsideRegion 卸载（v-if 按 caps 分流），mac 上则保留原位恒 hidden。mac 不渲染触发条
    （AppShell v-if 按 caps 分流——系统下拉条存在时窗口内自绘横条是纯重复）。
  - 配套 `WINDOW_IS_FULLSCREEN` 查询：renderer reload 时窗口可能已全屏而 `FULLSCREEN_CHANGED`
    不重发，启动经同步查询对齐真实态（ADR-0122）。
- **退役条件**：无（已终结）。

### 1.4 绿钮语义（os-convention，2026-11-29 裁决）

- **差异**：mac 原生绿钮 = `toggleFullScreen`（进入独立 Space 的全屏 + 系统动画）；win/linux 标题栏
  绿钮 = 最大化（`maximize`，占满工作区）。mac 上 `maximize()` 是 option+click 的「缩放」行为，
  与全屏是两件事（用户真机抓出「点绿钮只变大不全屏」）。
- **根因**：真变异平台约定，不是漂移——mac 用户点绿钮期待全屏、win 用户期待最大化，语义不同。
- **判定**：按能力位分流，不统一。`ChromeCapabilities.greenButtonAction: 'fullscreen' | 'maximize'`
  （mac = fullscreen / win·linux = maximize），TrafficLight 绿钮读能力位分发到 `windowToggleFullscreen`
  （main `setFullScreen(!isFullScreen())`）或 `windowToggleMaximize`。全屏态灯组隐藏沿用既有
  `FULLSCREEN_CHANGED` → `isFullscreen` 链（1.3）。
- **退役条件**：无（持续约定：绿钮语义随平台，新增平台按能力表登记）。

### 1.5 窗口阴影观感（os-capability）

- **差异**：mac `frame:false` 保留系统阴影；win/linux 由 Chromium 合成绘制（浓度/柔和度不同）。
- **根因**：阴影绘制权在 OS 合成器。
- **判定**：接受。不写 CSS 假阴影（窗口矩形外不可绘制，需 transparent + 内衬窗口，回归 1.1 的否决理由）。
- **退役条件**：同 1.1。

### 1.6 折叠态拖拽面（非平台差异，登记防误读）

- **事实**：aside 折叠（flexBasis:0 + overflow-hidden）时顶部拖拽条带被视觉裁剪，拖拽面缩回 PanelHeader 40px 标题栏。**三平台同一行为**（自绘档条带全平台渲染后不再是平台分叉）。
- **判定**：非差异，本条仅为防止后续设计把它重新读成平台分叉。
- **退役条件**：条带提升至 AppShell 层（避免被折叠裁剪）的方案立项时删除本条。

---

## 二、字体与文字（ADR-0200 字体内置化）

### 2.1 默认字体栈（converged，2026-11-29 实施）

- **差异**（收敛前）：构建期系统栈三系命中三个字体（mac PingFang SC + SF / win 微软雅黑 + Segoe UI / linux Noto Sans CJK SC），字形宽度与行高不同。
- **判定**：已收敛——默认栈改「内置优先、系统回落」：Inter Variable（拉丁）+ Noto Sans SC Variable（CJK）+ JetBrains Mono Variable（等宽），`src/styles/bundled-fonts.ts` JS import（CSS @import bare specifier 被 rolldown-vite 丢弃）；用户槽位（`--font-ui` / `--font-mono-ui`）覆盖语义不变；fontsource 精确版本。真机（Electron file:// + CSP `font-src 'self'`）三族加载验证通过；DMG +5.1MB woff2（unicode-range 子集运行时按需）。
- **退役条件**：无（已终结）。

### 2.2 字重三档可达性（converged）

- **差异**（收敛前）：`--fw-*` 500/600/700 + 约 269 处 Tailwind 中档字重，在微软雅黑（仅 400/700）上被吸附或合成，在发行版 Noto（常仅 2 字重）上部分不可达。
- **判定**：已收敛——可变字体提供连续字重。Latin 必须与 CJK 同批内置（否则中英混排出现「中文三档、英文两档」分裂）。
- **待办**：三系字重复测（采样页方法复用 font-weight-dual-cjk-verification）——需 Win/Linux 真机，归验收矩阵。
- **退役条件**：无（已终结；复测待办不阻塞）。

### 2.3 等宽度量契约（converged）

- **差异**（收敛前）：240px 容器「mono 14 行 / 行高 16.98px」的容量承诺按特定等宽字体实测；终端浮动按钮定位用硬编码 cell 16×8——用户换等宽字体即错位（跨 OS 只是其一个切面）。
- **判定**：已收敛——固定默认等宽字体（JetBrains Mono Variable）使度量成为契约；cell 尺寸改 canvas measureText 实测（`measureTerminalCell`，替换 useTerminalXterm 硬编码 16×8；`document.fonts` 缺席环境回落派生估值），用户换字体/字号自动重算、字体就绪后重测。
- **退役条件**：无（已终结）。

### 2.3.1 外壳几何 rem 漂移（converged，2026-11-29 实施期发现）

- **差异**（收敛前）：app 根字号恒 14px（用户字号档只驱动 `--text-*` calc 链），rem 类 Tailwind 几何值 = 名义 × 0.875。DESIGN.md §11 历史数值按 16px 根推导，与实装系统性偏差 12.5%（旧自绘圆点实际 10.5px/中心距 17.5px/右缘 52.5，文档所述 12/20/60）。
- **根因**：几何文档推导假定 16px 根；实装随设计系统改 14px 根后无人重推。
- **判定**：已收敛——窗口外壳几何全面 px 化（`h-[14px]` / `left-[8px]` / `py-[4px]` / `pt-[44px]` / `h-[44px]` / `gap-[9px]` 等），文档推导与实装同源；真机 CDP 复验灯组中心与 chrome 行中心 0.00px 误差。
- **退役条件**：无（已终结）。**防复发**：新增外壳几何一律 px 定值，门禁扫描范围含 rem 几何类新增（评审维度）。

### 2.4 文字光栅化（rasterization）

- **差异**：Windows ClearType（RGB 次像素）vs macOS 灰度抗锯齿 vs Linux FreeType hinting；CSS 无法统一（`-webkit-font-smoothing` 在 Windows 无效，显式设置是伪统一陷阱）。
- **判定**：接受。统一目标 = 同字体族、同度量、同布局；锐度差异登记在此。
- **退役条件**：无（物理层不可接管）。**防复发**：任何「统一字体渲染」提案先对照本条。

### 2.5 硬编码 px 字号 / letter-spacing / line-height 定值（os-capability）

- **差异**：约 30 处硬编码 px 字号（绕过 `--text-*` 链）、13 处 em 相对 letter-spacing、`ComposerInput` 18px 定值行高（Windows 度量下降部截断风险）。
- **判定**：登记接受（不随 OS 漂移的既有取舍）；`ComposerInput` 行高改无单位值（防降部截断）。
- **退役条件**：用户报某处文字截断时单点修。

---

## 三、颜色与原生界面面（ADR-0200 原生面六项）

### 3.1 color-scheme 与 UA 原生样式面（converged）

- **差异**（收敛前）：`color-scheme` 全仓零声明，Chromium UA 原生样式面（表单控件/滚动条/spellcheck/autofill/UA 焦点环）跟随 OS 不跟应用——亮色 OS 下暗色应用漏进亮色原生件。
- **判定**：已收敛——`applySystemToDom` 与 `data-theme` 同点写 `color-scheme`（单一写入点）；配套 autofill 样式保险、`caret-color` 声明、输入基座 `spellcheck=false`、`new-password` autocomplete 改 off。
- **退役条件**：无（已终结）。

### 3.2 textarea resize 手柄（os-capability）

- **差异**：`RenameSessionPage` / `PiPresetsPage` 的 textarea resize 手柄由 Chromium 按 OS 风格绘制。
- **判定**：接受（resize-y 是标准交互，外观差异小）。不为它自绘。
- **退役条件**：用户反馈手柄观感不可接受。

### 3.3 overscroll-behavior（os-capability）

- **差异**：`overscroll-behavior: contain` 三处；mac 有橡皮筋滚动、win/linux 无，contain 的实际抑制面不同。
- **判定**：接受。
- **退役条件**：无。

### 3.4 原生对话框 / 右键菜单 / 通知外观（os-capability）

- **差异**：`dialog.showOpenDialog`、native Menu、系统通知均按 OS 外观绘制。
- **判定**：接受（接管是负价值——反而丢原生手感）。defaultPath 兜底的三系回退目标差异（mac Documents / win 快速访问 / Linux 依 DE）已在 `privileged-handlers.ts` 注释补全。
- **退役条件**：无。

### 3.5 辅助功能边界（os-capability）

- **差异**：`forced-colors`（Windows 高对比度）零消费——半透明 hairline 与阴影会被系统强制色覆盖；`prefers-reduced-transparency` 仅 EdgeFade 一处消费。
- **判定**：接受，文档明示边界：高对比度模式下边框/阴影观感退化，功能不受影响；减少透明度仅覆盖 EdgeFade。
- **退役条件**：用户（辅助功能用户）反馈不可用时按面补齐。

---

## 四、DPI 与缩放

### 4.1 1px hairline（os-capability）

- **差异**：`--hairline`(0.05) / `--border`(0.07) / `--border-strong`(0.13) + `h-px`/`w-px` 数十处；Windows 125/150/175% 与 Linux 分数缩放下 1 CSS px 抗锯齿铺展，分隔线变淡发糊。
- **根因**：非整数 DPI 下 1 CSS px ≠ 整数物理 px。
- **判定**：接受，**不做 DPR 分支**（125/150/175% 无统一「正确」小数像素值；Linux 分数缩放使 DPR 非整数，工程无底洞）。
- **退役条件**：用户反馈分隔线不可辨（复评触发）。

### 4.2 窄窗断点与侧栏 clamp（os-capability）

- **差异**：960px 断点按 CSS px（DIP）判定——语义三平台一致，但用户感知的物理触发窗宽不同；侧栏 clamp [200,480] / 步长 16px 在 DPI 缩放下拖拽手感不同。
- **判定**：接受（OS 缩放策略差异，非缺陷）。
- **关联约束（issue #79）**：首启默认窗口宽度必须大于本阈值——首启尺寸随关窗持久化，落进断点 = 从不调窗的用户每次启动都是强制收起态，且窄窗内展开按钮不生效。阈值 `NARROW_WINDOW_MAX_WIDTH_PX` 与默认宽度下限 `DEFAULT_MIN_WINDOW_WIDTH_PX`（阈值 + 40 余量）同在 `packages/shared/src/constants.ts`，下限由阈值派生；不变量「下限 > 阈值」由 `packages/shared/__tests__/constants.test.ts` 检查，公式期望值由 `apps/electron/main/test/window-state.test.ts` 锁定。改阈值即同步移动下限，两侧不得各写字面量。
- **退役条件**：用户反馈折叠行为不符合预期。

### 4.3 桌面壳视口高度（os-capability）

- **差异**：`h-screen` 在 mac 全屏（系统接管，AppShell 小于屏幕）与 Windows 最大化（工作区高度）下语义不同；`SearchModal` 的 `pt-[10vh]` 依赖窗高，三平台默认窗高随统一公式变化。
- **判定**：接受。不为桌面壳引入移动壳的 `--shell-viewport-h` 机制（桌面无 URL bar 动态隐藏问题，引入是纯负担）。
- **退役条件**：全屏/最大化下出现布局问题时。

---

## 五、输入

### 5.1 IME 组合态（converged，2026-11-29 实施）

- **差异**（收敛前）：IME 双保险（compositionstart/end + isComposing）只覆盖 composer 与命令浮层，且两条链各自手拼判据；设置页输入、TraceToolbar 搜索、PlanCommentPopover 划选未覆盖；Linux FCITX/IBus 乱序面比 Windows 更严重。
- **判定**：已收敛至单一 `useCompositionGuard()`（`composables/panel/composition-flag.ts`：窗口 capture 双保险合成 `shouldSwallow(e)` 合一判据），composer 与命令浮层两链已迁移；单测锁死双保险语义。
- **待办**（不阻塞）：设置页输入 / TraceToolbar 搜索 / PlanCommentPopover 划选三条链采用（入口已就绪，逐链迁移即可）。
- **退役条件**：无（持续义务：新输入区必须挂 hook）。

### 5.2 快捷键符号（os-convention）

- **差异**：mac = ⌘⇧⌥ 无分隔符；win/linux = Ctrl+Shift+Alt 加号分隔。
- **判定**：接受（平台约定，不收敛）。实现收敛至单一出口 `lib/shortcut-glyphs.ts`（消费 `caps.shortcutGlyphs`），替换收敛前 4 处独立实现。
- **退役条件**：无。

### 5.3 快捷键匹配（converged）

- **差异**（收敛前）：无——`mod = metaKey || ctrlKey` 早已统一。
- **判定**：登记防复发：匹配侧统一、符号侧按约定分叉，两条腿不要混。

---

## 六、声音与系统集成

### 6.1 三平台提示音默认表（os-convention）

- **差异**：Glass/Funk（mac）vs Windows Notify System Generic/Email（win）vs complete/message-new-instant（linux），集合无交集。
- **判定**：接受（OS 音源生态）。用户设置跨机失效靠 kind fallback 兜底（`sound-handlers.ts:281-296`）；「按 kind 存 vs 按 id 存」不改（产品语义变更，非本次范围）。
- **退役条件**：提示音设置跨机语义立项。

### 6.2 提示音播放通道（os-capability）

- **差异**：mac/linux spawn（afplay/paplay/pw-play/aplay，Linux 有 `commandExists` 探测）；win 走 `readFileSync → base64 → renderer new Audio()`——受 CSP `media-src` 与 autoplay policy 约束（未交互会话可能被静音）；win 无播放器存在性探测。
- **判定**：接受 + 验证义务：win 真机核验无用户交互会话中提示音可闻性（查 CSP media-src 是否含 data:）；被静音则修 CSP 或改 win 播放通道。
- **退役条件**：验证通过（或修复后）。

### 6.3 sound-handlers 零测试（converged）

- **差异**（收敛前）：三平台清单/播放/降级逻辑无任何回归防线。
- **判定**：已补纯函数层单测（`listForPlatform` 过滤、kind fallback、`toSoundPlatform` 未知平台）。
- **退役条件**：无。

---

## 七、进程 / 环境 / 更新（main 层）

### 7.1 win 无优雅停机（os-capability）

- **差异**：Unix 停 runtime 有 `child.kill('SIGTERM')` 优雅机会（日志 flush、pi tracked shell 清理）；win32 直接 `taskkill /T /F`，优雅 shutdown 基本不执行。
- **判定**：接受。改 `WM_CLOSE` / `GenerateConsoleCtrlEvent` 是大工程；ADR-0190 后挂死收终归人（用户手动停止/强制退出），优雅停机价值下降。
- **退役条件**：win 用户报日志丢失/残留 shell。

### 7.2 fixShellEnv 在 win 不补 ambient 凭证（os-capability）

- **差异**：win 完全跳过登录 shell env 读取（无登录 shell 语义），`GOOGLE_APPLICATION_CREDENTIALS` / `AWS_*` 等 ambient 凭证不补齐。
- **判定**：接受。
- **退役条件**：win 用户报凭证不生效。

### 7.3 身份门禁强度 win 低一档（os-capability）

- **差异**：stale runtime pid 判定 Unix 有四重（目录登记 + 进程名白名单 + cmdline 指纹 + `--port=` 校验），win 无 `ps command=` 通道只有两重。
- **判定**：接受（Windows 无 ps command= 通道，代码注释已自述）。误杀风险跨 OS 不对称登记在此。
- **退役条件**：误杀事件。

### 7.4 second-instance 恢复语义（os-convention）

- **差异**：`isMinimized() → restore()` 是 Windows 惯例；mac 走 `activate` 分支。
- **判定**：接受（平台惯例）。
- **退役条件**：无。

### 7.5 win 无更新回滚（os-capability）

- **差异**：mac/linux 有 `.old` 原子回滚 + toast；win NSIS 自管，安装失败只能手动重装。
- **判定**：接受。
- **退役条件**：用户报更新失败无法恢复。

### 7.6 NSIS 提权目录静默失败（converged）

- **差异**（收敛前）：用户装到 `C:\Program Files` 等需提权目录时，wrapper 的 `/S` 静默安装提权失败即静默失败，无检测无上报。
- **判定**：已收敛——`WinUpdater.prepareUpdate` 前置 `accessSync(installDir, W_OK)`，失败抛 `UPDATE_PERMISSION_DENIED` 显式上报（原则⑧）。
- **退役条件**：无。

### 7.7 curl 路径分流 / 代理分类盲区（os-capability）

- **差异**：mac 固定 `/usr/bin/curl`（Apple 签名，绕 ad-hoc 授权失效）；win/linux 走 PATH + undici 兜底，三系降级链终点不同。`classifyProxyUnreachable` 仅 darwin 判定「本地网络权限」，win/linux 同一现象归 `UPDATE_NETWORK_FAILED`。
- **判定**：接受。
- **退役条件**：win/linux 用户报代理类问题时补判定。

### 7.8 诊断与崩溃取证（os-capability）

- **差异**：GPU 状态键跨 OS 不可比（opengl/vulkan）；崩溃报告来源三系能力不对称（mac `.ips` / linux coredump / win 仅事件查看器）。
- **判定**：接受。summary.md 补 GPU 键跨 OS 不可比说明。
- **退役条件**：win 崩溃无据可查反馈（补 WER/minidump 是独立工程）。

### 7.9 dev 实例可辨识性（os-capability）

- **差异**：`app.dock` badge/icon 仅 mac；win/linux dev 与 prod 并存时只能靠窗口标题 `'TaiJi dev'`。
- **判定**：接受（dev 实例数据目录已隔离，区分手段足够）。
- **退役条件**：dev/prod 实例混淆反馈。

### 7.10 renderer 崩溃行 .ips 指针仅 darwin（os-capability）

- **差异**：macOS 崩溃报告由系统落盘 `~/Library/Logs/DiagnosticReports`（含 `Retired/`），
  main 侧崩溃行可单次查找最新 `.ips` 回填指针（path + incident）；win（WER/EventLog）与
  linux（systemd-coredump/coredumpctl）的报告机制完全异构，无等价实现。
- **判定**：接受。`crash-forensics-annotations.ts` 的 `findLatestSystemReport` 非 darwin
  直接返回 null（「不知道 ≠ 没打点」字段原则），win/linux 崩溃归因走主日志 + crashReporter
  minidump（`<dataDir>/crash-dumps/`，三平台都有）。
- **退役条件**：win/linux 崩溃归因需结构化报告指针的用户反馈（届时按各平台机制另立项）。

### 7.11 bash 前台 idle 转后台包装层 win 不可用（os-capability）

- **差异**：`extensions/universal/base-tools/src/enhance` 的前台空闲转后台包装脚本（`bin/taiji-fg-wrap`，
  POSIX shell 实装）不支持 Windows——win32 前台命令直接回落官方原生无超时执行，无 idle 兜底。
  显式 `background:true` 与白名单强转不经包装脚本，三平台同语义（spawn 链 `shellForPlatform` 跨平台）。
- **根因**：包装脚本依赖 POSIX 进程组 / 管道抄送语义，Windows 无等价原语；wrapping 层前置例外
  （bash-tool.ts 矩阵 A7）显式排除 win32。
- **判定**：接受。win32 上 idle 兜底缺失的代价 = 静默长命令前台等待（可用显式 timeout 或
  `background:true` 绕开），非正确性问题。
- **退役条件**：包装层 M3 波次消除 win 支持差距（设计差距 G7），或包装脚本获得跨平台实装。
### 7.12 升级与进程编排（os-capability）

三处差异由端口吸收，消费方只读端口或 `FsSemantics` 派生能力，不自行判断平台。工厂是唯一选择点：`createProcessTreeOps` / `createIpcEndpoint` 接收注入平台，`createPlatformUpdater` 读取主进程平台；`deriveFsSemantics` 是纯函数。三平台实证载体 = `scripts/probe-platform/`（darwin/linux/windows 三探针，逐平台真机验证本节能力事实位，CI 由 probe-platform.yml 矩阵分发）——探针本体即平台分发 harness，分支构造属验证件非生产分叉。

#### 7.12.1 优雅停止信号

- **差异**：POSIX 的 SIGTERM 可被目标 handler 捕获并执行清理；Windows 无等价信号，进程树经 `taskkill /T /F` 终止。
- **根因**：操作系统信号与进程控制 API 的能力边界。
- **判定**：`ProcessTreeOps.gracefulSignalAvailable` 承载该事实。POSIX 后代枚举沿用 pgrep 广度优先，终止顺序为后代倒序再根；Windows 不枚举后代，由 taskkill 整树处理。
- **退役条件**：Windows 提供可验证的等价优雅停止通道，且完成三平台行为对拍后删除该分叉。

#### 7.12.2 IPC 端点残留

- **差异**：POSIX Unix socket 是文件系统对象，监听后留下文件并受 104 字节路径上限约束；Windows named pipe 是内核对象，无文件残留且不受该路径上限约束。
- **根因**：两类操作系统 IPC 对象的生命周期与寻址方式不同。
- **判定**：`IpcEndpoint.leavesFileResidue` 决定启动探活、权限收敛与关停清扫；`assertAddressLength` 只在 Unix socket 实现执行。地址公式与实现选择的 SSOT = `packages/shared/src/ipc-endpoint.ts`（subpath export `@taiji/shared/ipc-endpoint`，跨进程事实契约，消费方 = Electron main / pi-holder 子进程 / runtime subagent-control 三方 Node 进程）：`createIpcEndpoint(注入平台)` 是唯一实现选择点（darwin/linux → unix socket，win32 → named pipe，表外 fail-fast），进程侧经 `getIpcEndpoint()` 单例按 `process.platform` 取实现，调用方可注入平台做三平台对拍。subagent 的跨重启稳定通道（subagent-control）已改用不含 PID 的固定地址；仍含 PID 的实例级地址只用于同进程生命周期内的一次性连接。holder 控制 socket 同样走稳定地址。
- **退役条件**：出现三平台统一且无文件残留、无长度限制的 IPC 机制，并完成既有协议迁移。

#### 7.12.3 换装文件锁与能力表

- **差异**：Windows 运行中 exe 被文件锁阻止换装；mac 运行中 bundle 可 rename，inode 存活且路径惰性读解析新内容；Linux AppImage 挂载随主进程退出卸载，不能沿用 mac 的存活与惰性读结论。
- **根因**：文件锁、inode 生命周期与挂载文件系统语义不同。
- **判定**：`FsSemantics` 登记 `runningBinarySurvivesRename`、`lazyReadResolvesNewContentAfterReplace`、`fileLockBlocksReplace`、`supportsFdInheritance` 等事实；`COMPATIBLE_RESTART_CAPABILITIES` 只由 `deriveCompatRestartCapabilities(deriveFsSemantics(platform))` 派生。pi 分发解耦后新增 `piOutsideBundle=true`（三平台，CI run 46599981808 实证），派生公式改锚该单事实位，当前三平台能力表均 true；文件锁 / 挂载 / 惰性读降为升级脚本自身换装的回滚设计输入，不再约束 pi 存活。
- **退役条件**：pi 运行文件移出 bundle 后，文件锁与挂载不再约束 pi 存活；届时按新事实位改派生公式，不手写能力表。

### 7.13 一行安装脚本按 OS 安装（os-capability）

- **差异**：`install.sh` 在 macOS 把 dmg 里的 `TaiJi.app` 拷到 `/Applications`（不可写时 `~/Applications`）并原子替换，在 Linux 把 AppImage 放到 `~/.local/opt/TaiJi` 并写 `.desktop` 与命令链接；`install.ps1` 在 Windows 运行 NSIS 安装器。三个系统选的安装包文件名也不同（`.dmg` / `.AppImage` / `-setup-x64.exe`）。
- **根因**：三个系统的应用分发形态不同（应用包 / 可执行镜像 / 安装向导），没有共同的安装动作可以收敛成一套实现。
- **判定**：接受。平台判定集中在各自的 `detect_os_arch` / `Get-HostArch`，包名映射集中在 `asset_name_for` / `Get-AssetName`。「要替换的应用正在运行时先确认再请求退出」只属于 macOS 分支：Windows 由 NSIS 安装向导处理运行中的实例，Linux 替换运行中的 AppImage 文件不影响已启动的进程。
- **退役条件**：三平台改用同一种分发方式（例如各平台的包管理器）时，按新事实改写本条。

### 7.14 workflow 宿主命令子进程的 POSIX 进程组信号终止（os-capability）

- **差异**：`extensions/universal/subagent-workflow/src/workflow/effect-registry.ts` 的内置 `git.exec` / `proc.exec` effect 在 spawn 时用 `detached: process.platform !== "win32"` 让 POSIX 子进程独立成进程组，取消/超时信号经 `signalProcessGroup` 优先向负 pid 进程组发信号（`process.kill(-pid, signal)`，失败回退 `child.kill`）；win32 不做独立 detached 组信号，直接走 `child.kill(signal)`。
- **根因**：POSIX 支持 `setsid` 独立会话/进程组与负 pid 组信号（能一次把子进程 fork 出的 git hook、shell 子命令等孙子进程一并终止）；Windows 不支持 POSIX 进程组与负 pid 信号语义（`process.kill(-pid)` 抛错或误语义）。禁止用延迟 SIGKILL 升级窗做树清理（ADR-0190 禁令）。
- **判定**：接受（os-capability）。平台判断只存在于 `effect-registry.ts` 的 spawn 选项与 `signalProcessGroup` 两处，统一只发调用方给定的 signal（如 SIGTERM），win32 由 `child.kill` 终止直接子进程。`ChromeCapabilities` 只覆盖窗口外壳，不承载子进程生命周期语义。
- **退役条件**：Node 跨平台进程树终止 API 或 libuv 统一了 win 与 POSIX 的子进程组信号语义时，收敛到该单一实现并删除本条与白名单条目。

---

## 八、路径与文件系统

### 8.1 大小写敏感（os-capability，继承既有裁决）

- **差异**：mac/Windows 默认不敏感、Linux 敏感。`isPathWithinTree` 不 casefold 是有意残差（`packaged-data-dir.ts` 注释已登记：Linux 上 casefold 会把真树外目录当 prod 树采信）。
- **判定**：继承。匹配点清单：`local-file-prefixes` 白名单 / `input-validators` fileRoot / `preloaded-update` 文件名正则——均大小写敏感匹配，在 mac/win「能用」在 Linux「同一路径可能被拒」。
- **退役条件**：Linux 用户报路径被误拒。

### 8.2 Windows MAX_PATH 260（pending）

- **差异**：win 上 `<home>\.taiji` + 深层 `ext-sessions/<sid>/...` 路径可能超 260；仓内未见 `\\?\` 前缀或长路径清单启用。
- **判定**：待真机验证（验收矩阵项）。超限则登记已知限制并评估长路径启用。
- **退役条件**：验证完成。

### 8.3 `~` 缩写 win 反斜杠 / 双候选路径归一（os-capability）

- **差异**：`GET_DATA_DIR` 的 `~` 缩写在 win 上产出 `~\.taiji`（反斜杠）；`encodeCwd` 双候选（`\` 与 `/`）只覆盖 `.tmp` 准入。
- **判定**：接受（win 原生形态）。renderer 消费方解析该串时归一；新增 win 路径入口时复核。
- **退役条件**：路径拼接混用 bug。

### 8.4 拖放 / 剪贴板（pending）

- **差异**：从系统文件管理器拖入在 mac/win/linux 拿到的是 `file://` URL 还是原生路径、Linux 依赖桌面环境——未经真机验收。
- **判定**：待验证（验收矩阵项）。
- **退役条件**：验证完成。

### 8.5 skill watcher darwin 恒走轮询（os-capability）

- **差异**：`packages/runtime/src/services/skill-registry.ts` 的 chokidar watcher（全局 + 项目级共用 `WATCH_OPTIONS`）在 darwin 恒走轮询（`usePolling: true`，`interval` 1500ms）；非 darwin（inotify / ReadDirectoryChangesW）无此缺陷，保持原生事件。
- **根因**：chokidar v4 无 native fsevents 绑定，macOS 的 fs.watch 底层是 libuv FSEvents，对「新建子目录」事件在 CPU 高负载下静默丢失（2026-12-08 dev-merge 质量门实测：coverage 插桩 + 3 worker 满并行跑 runtime 全套件时 W5a/W5b 双双 12s 零事件、其余 9787 用例全绿；同用例隔离跑亚秒级全绿——排除逻辑回归，确认为负载相关的 OS 级丢事件）。
- **判定**：接受。轮询的 stat 扫描只可能迟到、不可能丢失：watch 范围 = scan 范围（少量 skill 小目录），单轮 readdir+stat 开销可忽略；检测延迟上界 = interval + DEBOUNCE_MS ≈ 1.8s，远小于真实 skill 变更的感知粒度；stat 不占 fd，不重蹈 2026-07-22 EMFILE 事故。平台判定收敛在 `WATCH_OPTIONS` 单点（全局 + 项目级 watcher 的唯一配置出口），挂载方不判断平台。契约回归检查 = `packages/runtime/test/skill-registry-watcher-real.test.ts`（W5a/W5b「新建子目录必触发 rescan」）。
- **退役条件**：chokidar 恢复 native fsevents 绑定或 libuv fs.watch 修复负载下「新建子目录」事件丢失，届时 darwin 恢复原生事件，删除本条与对应白名单条目。


### 8.7 Pi-Bolt 构建/打包管线平台分支（build-tool）

- **差异**：`scripts/pi-bolt/build.mjs` 与 `package.mjs` 读取宿主 `process.platform`/平台字面量（darwin/linux/win32）选择 Pi-Bolt toolchain 目标与 npm 平台包布局；Pi-Bolt 只支持宿主原生构建，不具备交叉编译。
- **根因**：构建期工具链约束（`build-pi.sh` 使用宿主 Bun runtime 编译、`package.mjs` 按 `@zhushanwen/pi-binary-<platform>-<arch>` 既有命名落盘），与运行时平台能力位无关。
- **判定**：接受；豁免仅限 `scripts/pi-bolt/*` 的 `process-platform` / `platform-literal` 两种模式（`.githooks/check_platform_divergences.py` 登记），不进入任何应用运行时模块。Windows 宿主 Bolt 编译待 PowerShell 构建路径补丁验证前不走此管线（fallback 由官方 Pi 承载）。
- **退役条件**：Pi-Bolt 支持交叉编译或统一为平台无关构建描述时删除本条与白名单条目。

### 8.6 fs.watch filename 分隔符约定（os-convention）

- **差异**：Windows 的 `fs.watch` 回调 `filename` 用反斜杠（`src\lib\a.ts`）分隔；POSIX（darwin / linux）用斜杠，且 `\` 是合法文件名字符——`a\b.txt` 是真实存在的单层文件名。
- **根因**：OS 路径分隔符约定不同（Windows `\`；POSIX `/`）。
- **判定**：`CwdWatcher` 的 `normalizeWatchRelPath(filename, platform = process.platform)` 仅在 win32 把反斜杠归一为 `/`；POSIX 保持原字符不进改写（否则 `a\b.txt` 被压平成不存在的 `a/b.txt`，树父目录计算与预览 tab 路径比对失配——prune-attacks card04 P4-1）。平台分支收敛在该单一纯函数入口（可注入 platform 单测三平台）。
- **退役条件**：`fs.watch` 跨平台 filename 语义统一（上游变更）或不再以 `filename` 字符串作路径（改由消费方各自解析）时删除本条与白名单条目。

### 8.7 pi 分发宿主目标解析（platform-kind）

- **差异**：pi 二进制按 OS × 架构分包（darwin/win32/linux × arm64/x64），宿主解析必须读 `process.platform` 与 `process.arch` 三分支映射到 `PiPlatform`/`PiArch` 词表。
- **根因**：pi 上游按平台分发预编译二进制，包名矩阵（`piBinaryName`/`piPackageName`）是分发特性的领域事实；宿主侧安装器（runtime update/pi 域）必须解析自身运行平台才能选对包。
- **判定**：`packages/runtime/src/services/update/pi/pi-runtime-cache.ts` 的 `resolvePiHostTarget()` 平台分支收敛在该单一纯函数入口；词表与矩阵本体单源在 `packages/shared/src/pi-distribution.ts`（本函数是其运行时消费端，与该文件的既有白名单条目同族）。
- **退役条件**：pi 上游改用单包多平台形态（如 universal binary 或安装器自带平台探测）时删除本条与白名单条目。

### 8.8 curl 可执行文件路径解析（platform-kind）

- **差异**：升级下载双引擎的 curl 路径 macOS 固定 `/usr/bin/curl`，win/linux 走 PATH 解析（`curl`）。
- **根因**：macOS 系统 curl 由 Apple 签名——ad-hoc 授权失效场景的绕行依据（不依赖 PATH 防用户环境注入）；win/linux 无同款系统 curl 保证。
- **判定**：`upgrade-fetch.ts` 的 `curlExecutable()` 与 `curl-download.ts` 的 `getCurlPath()` 按同款 D6 规格解析（update download 域内聚，自 main update/ 整迁）。
- **退役条件**：双引擎退役或 macOS 系统 curl 路径策略变更（Apple 变更签名/路径）时删除本条与白名单条目。

### 8.9 macOS 本地网络权限的代理不可达分类（os-capability）

- **差异**：`EHOSTUNREACH` 在 macOS 上常见于「本地网络」权限未授予（代理在局域网时），win/linux 无同款权限模型。
- **根因**：macOS 的本地网络权限是系统级门控，代理不可达的用户指引完全不同（系统设置路径）。
- **判定**：`net-errors.ts` 的 `classifyProxyUnreachable()` 仅在 darwin 且私网代理（RFC1918 + ULA + loopback）时归 `UPDATE_PROXY_UNREACHABLE`（精确恢复指引），其余平台/公网代理落通用网络失败分类。
- **退役条件**：macOS 移除本地网络权限门控或代理配置不再走局域网场景时删除本条与白名单条目。

### 8.10 平台资产槽位选择（platform-kind）

- **差异**：release 安装包按 OS × 架构分发四个 asset 槽位（macArm64Dmg/macX64Dmg/winX64Exe/linuxX64AppImage），宿主侧必须按 `process.platform` + `process.arch` 选槽。
- **根因**：升级安装包本身就是按平台分发的领域事实（electron-builder artifactName 矩阵），与 pi 二进制分发同族。
- **判定**：`pick-platform-asset.ts` 的 `resolvePlatformAssetKey()` 平台分支收敛在该单一纯函数入口（platform/arch 均可注入供三平台单测）。
- **退役条件**：升级产物改用单包多平台形态（如 app-installer 自选包）时删除本条与白名单条目。

---

## 九、产品范围边界（非缺陷）

| 条目 | 判定 | 说明 |
|------|------|------|
| 终端主题不跟随六主题（硬编码 hex） | product-boundary | 终端配色独立演进面；改 design tokens 不联动终端色 |
| mermaid preset 主题（黛蓝/暖墨/青墨/朱印）不进 themeVariables | product-boundary | 六主题中四主题图表不跟随（代码注释自认） |
| `@starting-style` 双壳参数不同（桌面 240ms+translateY vs 移动 scale） | product-boundary | 双壳尺度体系不同源（16px 触控 vs 14px 阅读） |
| 无托盘/无系统通知 | product-boundary | 当前无后台驻留语义（关窗即退出）；立项时三系都要新建（mac bundle 授权 / win AppUserModelID+toast / linux freedesktop+.desktop） |
| cookie-refresher 隐藏窗口权限预期 | os-capability | mac 首次弹系统框、win/linux Electron 默认拒绝——用户报 SSO 失败时按平台归因 |
| 宽色域（P3）/ night light / HDR | rasterization | token 为 sRGB 定值，行为确定；系统级色温不可控 |
| 零文件监听 | product-boundary | 配置热生效靠 spawn 时刻现读（三平台无差异）；加 watcher 时注意 inotify 不递归/win rename 成对事件 |

---

## 附：机器对账


### pi 子进程回收平台分支（execution/pi/process/*，自 SDK 并入 core）

- **差异**：reaper / kill-chain / spawn 在 win32 走 taskkill 进程树终止与 `.cmd` 包装解析，POSIX 走负 pid 进程组信号。
- **根因**：OS 进程树终止语义不同（os-capability）。
- **判定**：接受。代码自原 `subagent-engine-sdk` 原样迁入 `packages/subagent-core/src/execution/pi/process/`，分支构造零新增。
- **退役条件**：OS 提供跨平台统一进程组终止 API 时收敛。

### ext-kit node-executor win32 `.cmd` 入口识别

- **差异**：`extensions/shared/ext-kit/src/node-executor.ts` 在 `platform === "win32"` 且入口以 `.cmd` 结尾时按 cmd 包装处理。
- **根因**：Windows `.cmd` 脚本不能直接 execFile 执行（os-capability）。
- **判定**：接受。原 `pi-subagent-cli` node-executor 并入 ext-kit 的既有分支，非新增。
- **退役条件**：Node 跨平台子进程启动统一支持 `.cmd` 直启时收敛。

### runner pi-invocation PATH 分隔符拆分

- **差异**：`packages/subagent-core/src/execution/pi/runner/pi-invocation.ts` 的 `pathDirs()` 按 `process.platform === "win32"` 用 `;` / `:` 拆 PATH 环境值目录。
- **根因**：PATH 环境值的目录分隔符是 OS 约定事实（win32 分号 / POSIX 冒号）（os-convention）。
- **判定**：接受。runner 在打包 pi（Bun 编译二进制）宿主进程内运行，目标是为 pi 可执行文件做 PATH 探测；ChromeCapabilities 只覆盖窗口外壳（ADR-0200），子进程 env 解析无能力位通道。与 ext-kit node-executor / spawn-args 同族（进程/环境层）。
- **退役条件**：Node/Bun 提供跨平台 PATH 拆分原语（如 `path.delimiter` 的统一封装被禁止的例外消失）或 pi 宿主自带探测时收敛。

- 门禁脚本 = `.githooks/check_platform_divergences.py`（staged 新增行扫描 + `PLATFORM_SITE_ALLOWLIST` 文件×模式豁免表）
- 能力契约 = `packages/shared/src/platform-capabilities.ts`（`ChromeCapabilities` + `deriveChromeCapabilities`）
- 单一判定 = `packages/renderer/src/composables/effects/usePlatformChrome.ts` 的 `detectPlatform()`（renderer）+ `process.platform`（main）
- 约束登记 = `docs/constraints.json` 的 `C-ui-01`（machine 型，本门禁的执行方式）
