# 前端性能裁决（PERFORMANCE）

> **定位**：前端（renderer / ui 渲染链 / core 高频域）性能裁决的现行 SSOT 导航页——硬规则带机器防线，范式带登记处。实测数字、实验设计与过程档案在 [`docs/perf/`](perf/) 全族与各 ADR（[docs/adr/decisions.md](adr/decisions.md)），本文只写现行规则、理由与判定方式，不重述数字。
> **谁在什么阶段读**：写渲染链 / 动画 / 高频状态代码之前；性能审查、优化候选评估、收尾盘点时。
> **更新触发**：新增性能裁决、退役动效、防线脚本增删判据，同 commit 回写本文（§1/§2 的防线脚本是判据 SSOT，本文是导航与语义层）。

## §1 硬规则（机器防线；违反 = 性能回退或正确性事故）

| # | 规则 | 为什么 | 防线 / 验证 | 证据锚点 |
|---|------|--------|------------|---------|
| 1 | 常驻 / 重复播放的 SVG transform 动画必须挂 HTML 包装层并真提合成层（`translateZ(0)` 或 `will-change: transform`），禁止直接挂在 lucide / 内联 SVG 根上；一次性用户触发切换过渡（≤320ms、transform-only，如折叠箭头 90° 旋转）豁免（过渡结束即静止，无可累积成本） | Chromium 不合成 SVG transform，挂 SVG 根 = 每帧主线程重绘矢量；实测侧栏 logo 单项 idle CPU ~30%，14px spinner 9.3% GPU helper → 提层后 2.7%（只加 will-change 不提层无效） | `scripts/check-animation-source-guards.mjs`（TaijiLogo 形态判据 + translateZ/animation 同元素守卫）；TaijiLogo / ActivityStrip / PanelHeader / App.vue 同构 | style.css「旋转动画容器合成层提升」注记 |
| 2 | 常驻（无终点等待态）动画一律静态化：working / compacting / pending / retrying / 下载中 / 等用户回答等分钟-小时级状态，图标静态 + 语义靠字形 / 颜色承担；旋转只保留给秒-分钟级真实推进态（streaming、restarting） | 打包版后台跑期间 GPU helper 54-60% + renderer 85%；「一直有动画在跑」是布尔事实——全停才掉到地板，单项停零收益（dev 消融实测） | `scripts/check-animation-source-guards.mjs` 12 条判据（常驻动画零残留 / SessionItem 静态空心环等）；pre-commit staged 触发 | sessionStatus.ts 状态表 `animation` 字段 + `[perf:animation]` 注记 |
| 3 | 呼吸弧 loader 只允许两层形态：外层 HTML 容器单层旋转（可合成）+ SVG 弧段静态固定相位；SVG 弧段动画（dasharray 呼吸 / 摆动）与 offset-path 路径求解动效禁用 | stroke 几何逐帧重绘不可合成——实测流式场景只停 `.ld-arc` 一条，GPU helper 37.9% → 24.7%；offset-path 每帧路径求解是最贵形态 | `scripts/check-animation-source-guards.mjs`；RunningBlockIcon / Composer 挂点 | style.css `.ld-arc` 退役注记 |
| 4 | 窗口后台化 / 失焦暂停持续 CSS 动画并置 `backdrop-filter: none`（`<html>.app-hidden`）；对话内容的一次性入场动画必须继续播完 | `backgroundThrottling:false`（E1）的代价对冲：后台窗口无限动画照跑满帧 GPU 空转；判据 = `document.hidden ∨ !document.hasFocus()`，事件驱动零定时器。内容入场从透明帧起播，暂停会永久隐藏新内容 | `src/__tests__/boot/hidden-animation-pause.test.ts`；`e2e/visual/hidden-animation-pause.spec.ts`；style.css `.app-hidden` 块 | hidden-animation-pause.ts |
| 5 | shiki 必须 JS 正则引擎，禁回落 Oniguruma WASM；主线程降级路径与 Worker 共用同一装配导出（产物逐字节一致） | CSP `script-src 'self'` 拦 `WebAssembly.instantiate` → 全部 markdown 渲染静默降级纯文本（2026-08-21 v0.9.3 线上事故） | `.githooks/check_csp_compatibility.py`（源码级）+ postbuild-validate.sh（产物级） | shiki-highlight-core.ts 头注 |
| 6 | EdgeFade 渐焦只允许对话流及同族场景（经 MessageStream 复用）消费 | 防装饰性 blur / mask 面积扩散 | `.githooks/check_edge_fade_scope.mjs`（ALLOWLIST 逐条附理由） | EdgeFade.vue 消费范围门禁注释 |
| 7 | chat messages 必须 shallowRef + 不可变替换（新对象 → 新数组 → Map.set），禁止 mutate 字段、禁止改回 reactive 深解包 | 深响应式代理曾致 70-500MB 内存压力；这是性能决策不是风格偏好——WeakMap 引用恒等 memo（§3）也依赖它成立 | taste-lint / CR checklist；ADR-0039 / ADR-0041 | chat store.ts + mutations.ts 写 helper 单点 |
| 8 | per-session 状态必须走 `useSessionScopedState` Map 分区 + `updateFor(capturedSid)`；禁止实例级 session 状态与 watch(sessionId) 手动清空 | watch 清理派脆弱（切 session 忘清空 = 泄漏）；结构性消除切换竞态 | taste-lint `no-instance-level-session-state`（error 级）+ census 快照门禁（`scripts/check-session-scoped-state-census.mjs`）；ADR-0049 | use-session-scoped-state.ts |
| 9 | 动画 keyframes 只在全局 style.css 定义一次，组件经 animation-name 引用；组件私有动画必须带前缀 | scoped 内定义会被编译器哈希改名而失效；防重复定义 | `scripts/check-animation-source-guards.mjs`（keyframes 存在性）+ `check_css_tokens.py` 全局动画原语白名单 | style.css 动画 keyframes SSOT 注记 |
| 10 | 消息流渲染载体 = virtua `<Virtualizer>`；滚动跟随唯一入口 = useVirtuaFollow，其内允许 DOM 真值直写回底与 1px 自愈位移（白名单 = `scripts/check-scroll-follow.mjs` 检查 3）；白名单外禁止直操作 `el.scrollTop` | 视口外轮次根本不挂载；自研虚拟滚动方案已反转废弃（ADR-0045，被 virtua 取代）；外部 scrollTop 写由 virtua scroll 监听吸收，单一 owner 由唯一入口承载 | `scripts/check-scroll-follow.mjs`（检查 1/2/3）；MessageStream wire 测试 + `_virtua-mock-helper.ts`；STANDARDS §3.2 | MessageStream.vue 载体注记 |

## §2 动画与 GPU 规则（裁决明确，防线为静态断言抽查）

| # | 规则 | 为什么 |
|---|------|--------|
| 1 | backdrop-filter 是成本放大器：全屏 / 大面 blur 退役；EdgeFade 降为单层 4px 全高（`gpu-decision.md` §3.3 单层无条件裁决，取代早期「两层 + 条件触发」方案）；新 UI 头行禁渐变 / 模糊 / backdrop 底 | 干净环境 blur 占 GPU 主线程 ~26%；叠加动画 / 滚动时每帧合成重做 N 次 backdrop 采样 |
| 2 | 动画只动可合成属性（transform / opacity）；box-shadow 脉冲、height 过渡等不可合成动画禁用；确需保留的不可合成动画必须 `steps()` 量化（先例：text-sweep steps(6)） | box-shadow 每帧重绘；字形扫光无法提层，60fps → steps(8) 掉 2/3 是唯一低风险手段 |
| 3 | 状态点脉动用 `pulse-dot`（opacity，可合成）；`pulse-accent`（box-shadow 扩散涟漪）已退役并从 keyframes SSOT 删除（2026-11，消费方归零） | box-shadow 逐帧重绘；opacity 由合成器承担 |
| 4 | 滚动跟随禁止恒等 scroll 写：主路径（scrollEl 注入）按 DOM gap = `scrollHeight − scrollTop − clientHeight` ≤1px 跳过；兑底路径（scrollEl 未注入）按 virtua store 属性判据（含 endOffset + S 残留补偿） | 已贴底时目标被 clamp 成恒等写仍走 Blink scroll 更新路径；真机流式窗 3018 次写 85.7% 属此类，守卫后 DOM 写 −83%；真实底部判据需要 DOM 真值（virtua 缓存有 S 残留/估算偏差/占位冻结三类失真） |
| 5 | scroll / IO 回调零几何读——例外：useVirtuaFollow 白名单内的回底判据与自愈（读 scrollHeight/scrollTop 写入，真实底部判据需要 DOM 真值；真机实测无强制布局回归）；离顶判定等其余判据保持零几何读（离顶判定仍走贴顶哨兵 IntersectionObserver） | DOM 刚被写脏时读几何触发强制同步布局（EdgeFade.sync 0.546s → 归零） |
| 6 | wheel / touch 监听必须 passive（`@wheel.passive`） | 滚动路径不让浏览器等待 preventDefault 判定 |
| 7 | 减少动效双通道同语义：OS `prefers-reduced-motion` + 应用内开关（`<html data-reduce-motion>`，SSOT = SystemSettings.reduceMotion），均为「瞬切终态」 | 「跑长任务时风扇狂转」是性能诉求，OS 通道覆盖不了应用内降级口；两块声明逐字同步有守卫 |

## §3 响应式与状态范式（新代码沿用；登记处 = `taiji-renderer-optimize` skill references/renderer-map.md §3）

| # | 范式 | 说明 |
|---|------|------|
| 1 | WeakMap 按引用 memo（`@data-owner` 登记） | 引用同 ⇒ 内容同（依赖 §1-7 不可变替换）：rail 摘要（railMemoFor）、turn 展开段、markdown 前缀段缓存；对象被 GC 条目自动回收 |
| 2 | streaming 期 rail 摘要流式冻结 | append-only 下前 K 字符定形后摘要跨 delta 复用，四重守卫（同 id / 同前缀指纹 / 长度 / 触顶）全过才复用 |
| 3 | 派生 computed 实例复用 + 删除会话显式 invalidate | 每渲染新建 computed 立即丢弃 = 缓存机制完全失效（侧栏案例） |
| 4 | 热路径共享只读集合用模块级 frozen 单例（EMPTY_SET） | Set 引用变更触发下游无谓重渲染 |
| 5 | 传子组件的 props 引用稳定：每 delta 重建的对象改传稳定 getter / 标量 id | 让 Vue 的 shouldUpdateComponent 整体跳过更新（TurnSummary 案例） |
| 6 | v-memo deps 覆盖模板真实读取的全部响应式因子；禁止每帧重建的对象引用入键 | deps 缺失 = 缓存 vnode 不重渲染；键抖 = remount = 展开态丢 + 滚动锚点跳（Turn.vue 逐项注记） |
| 7 | 深度 watch 全仓管控（个位数存量），能监听浅 ref 替换就不 deep | deep watch 是 streaming 每 token 重算放大器 |
| 8 | 大字符串派生用尾部扫描替代全文 split（对拍测试锁定等价） | 几十 KB streaming 文本每 commit 全文 split O(len) |
| 9 | tool result 入 store 前按头部 4KB 截断 + 码点边界对齐（实时与回流同函数） | 大 output 不进 store 与渲染链（truncate-tool-output.ts 策略清单） |
| 10 | 会话派生缓存 LRU 驱逐 + 内存活性「维持不治为默认」（ADR-0069） | 多会话树内存有界化；翻案需新实测压力数据 |

## §4 渲染管线范式

| # | 范式 | 说明 |
|---|------|------|
| 1 | 流式只重建末位 turn（三路径：源引用未变零重算 / 尾部快路径 / 低频全量重扫），turn 对象逐引用复用 | 全量分组派生 O(n²)；引用恒等让视口内历史 Turn patch 量归零（message-turns.ts 头注） |
| 2 | streaming markdown 增量渲染：前缀段引用恒等缓存 + tail 段重建 + 未闭合 fence 占位；保守判定一律 fallback-full | 每 token 全量重渲不可接受；拼接等价是正确性判据（markdown-incremental 测试矩阵） |
| 3 | 流式渲染 rAF trailing 节流 + latest-wins 串行 | 每帧多次 content 变化合并单次渲染；并发会交叉改写增量缓存 |
| 4 | fence 闭合高亮移出主线程：shiki Web Worker；卸载 → 取消放弃，页面隐藏 → 主线程同步补高亮（两态语义） | 主线程突发 2.33s/5s 窗 → 归零；Worker 是唯一与块大小无关的解 |
| 5 | shiki highlighter / markdown-it 全局单例 + SHIKI_LANGS 显式 13 语言静态 import；在册语言外 fence 纯文本降级 | 创建昂贵（单例后首次 await 后续同步）；full bundle 有死语言 chunk |
| 6 | 跟随触发权归数据信号（streaming 文本总长 watch 主触发），RO 收窄为测量留守；RO loop 告警三条件聚合（ADR-0181） | 触发信号选在效果层必然晚一帧且随内容频率线性放大 |
| 7 | message.* 帧直推 store，不设合帧层（已退役） | 真机 242 delta 批大小恒 1，合帧结构性零命中纯空转 |
| 8 | HtmlPreviewInline 懒挂载（IntersectionObserver 到视口才挂；无 IO 立即挂——懒挂载是性能优化非正确性依赖） | 对话流内重 DOM 延迟实例化（ADR-0119 接受虚拟化代价为前提） |

## §5 数据与进程

| # | 规则 | 说明 |
|---|------|------|
| 1 | 数据同步拉为主推补充（ADR-0097）；推送减频用指纹跳推（ADR-0070：稳定字段不变不推，时间流逝不是状态变化）；功能域禁止推送补偿逻辑（constraints 红灯） | 推是性能提示允许丢失；逐域补偿是恶性循环 |
| 2 | 冷切查看与执行解耦（ADR-0178/0180）：getHistory 尾读快路径 + turn 边界索引增量续扫；执行就绪预热空 pi 单槽（ADR-0179，一次性消费 + 失败即空槽） | 「全量完成才返回」绑死首屏；预热省 spawn 段且失效自动退回现状路径 |
| 3 | 主窗口 `backgroundThrottling: false`，代价由 §1-4 `.app-hidden` 对冲；内容入场动画例外，必须后台播完以保证可见 | 后台 timer throttling 把 setTimeout 拉到 ~1s，发消息后切窗口是核心场景（对齐 VSCode/Cursor） |
| 4 | TTFT 口径锚定 pi `turn_start`、聚合用 p50（ADR-0085） | 度量口径漂移 = 优化评估失真 |
| 5 | renderer 原则上事件驱动；新增轮询是审查点（上位规则见 ADR-0190 时间机制禁令） | perf-signals 订阅与定时器信号 |

## §6 度量与流程纪律

| # | 纪律 | 说明 |
|---|------|------|
| 1 | 先测量后优化：收益陈述需 profile 证据，禁止「应该会更快」 | 测量资产 = `scripts/perf-probes/`（38 个脚本：scroll-count / scroll-churn / gap 断言等）+ `scripts/perf/cdp-profile.mjs` + 渲染采样管道（docs/testing/render-sampling.md） |
| 2 | 热路径证据准入：候选必须先证明在热路径（streaming 追加链 / 列表 render / patch / 滚动跟随 / Composer 输入） | 冷路径优化是负收益 |
| 3 | 行为分档：watch 收窄 / 节流参数 / computed 惰性化属 B 档（可观察行为变化），须显式列差异经用户确认 | renderer 的 watch/computed「简化」几乎都是 B 档 |
| 4 | 干净 harness：同 harness 双测量；GPU A/B 每臂新 session ×2 估噪声、注入必须验证生效、禁嵌套求和 | 首轮脏基线教训：后台降帧形态的 GPU 99.4% 数字不可引用 |
| 5 | GPU trace / profile 大文件不入库（.gitignore + md5 manifest 钉源） | 单 trace 230-260MB 超 GitHub 限制 |
| 6 | 覆盖率 gate + dev 冒烟闸门是性能简化的护栏；动模块加载期代码必跑 dev-smoke | 纯删除类简化拉低覆盖率；mock 轨验不了模块加载期副作用 |
| 7 | 性能问题的观测归诊断导出（手动触发，含 GPU 状态），不做常驻采样（ADR-0190） | 常驻采样本身就是常驻成本 |

## §7 已退役（只作背景，禁止回潮）

- ADR-0045 自研虚拟滚动（被 virtua 取代）；message.* 合帧层（结构性零命中已删）；EdgeFade「两层 + 条件触发」降档方案（被 gpu-decision §3.3 单层无条件取代）；sheen-x 底板扫光 / unreadBelow 未读标记（ADR-0131）；`pulse-accent` keyframes（2026-11 消费方归零后删除，状态脉动统一 `pulse-dot`）；GPU trace 入库；SVG 弧段呼吸 / 摆动动画（loader 两层形态裁决）。

## §8 资产索引

| 资产 | 内容 |
|------|------|
| [`docs/perf/`](perf/) | perf 线过程档案族：gpu-decision（GPU 终态裁决，§3.3 为终态）/ final-summary（各批累计）/ residual-risks-closure（R1-R9 闭环）/ batch*-comparison / final-measurement（脱敏归档）——引用数字与实验设计时指向这里 |
| ADR（[decisions.md](adr/decisions.md)） | ADR-0039（shallowRef 不可变替换）/ 0041 / 0049（Map 分区）/ 0069（内存不治默认）/ 0070（指纹跳推）/ 0085（TTFT 口径）/ 0097（拉为主）/ 0119（html-preview 内联）/ 0128（subagent 增量推送）/ 0131（扫光退役）/ 0178-0181（冷切与跟随）/ 0190（时间机制禁令，上位规则）/ 0199（测试基建口径） |
| 检查脚本 | `scripts/check-animation-source-guards.mjs`（动画 12 判据，pre-commit）/ `.githooks/check_css_tokens.py`（全局动画原语白名单 + token 规范）/ `.githooks/check_csp_compatibility.py`（shiki 引擎）/ `.githooks/check_edge_fade_scope.mjs`（EdgeFade 范围）/ `scripts/check-session-scoped-state-census.mjs`（分区 census） |
| 测量资产 | `scripts/perf-probes/`（38 脚本）/ `scripts/perf/cdp-profile.mjs` / 渲染采样管道（[docs/testing/render-sampling.md](testing/render-sampling.md)） |
| 范式登记处 | `taiji-renderer-optimize` skill（references/renderer-map.md §3「已有范式勿重复提议」清单 + references/perf-signals.md 护栏）——本文与该清单互为导航；发现范式漂移（清单说有、代码没有，或反之）以代码为准并回改清单 |
