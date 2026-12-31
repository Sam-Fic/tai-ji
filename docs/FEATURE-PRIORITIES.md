# 功能与用例分级（P0-P3）

> **本文件是 taiji 全部功能模块与用例分级的 SSOT**。三个用途：① tech-design 设计期风险打分的锚定源（见「维护规则」）；② 测试回归与审查资源的排序依据（P0 全量每版、P2 抽样）；③ dev-flow 交付时的同步登记目标。
>
> 姊妹指针：[AGENTS.md](../AGENTS.md) 文档索引 · [TEST-STRATEGY.md](TEST-STRATEGY.md) 回归排序 · 各 extension 包内文档头注（有 ARCHITECTURE.md / docs/ 的包）。

## 1. 分级判据

| 级 | 定义（以「挂掉后用户视角」判） |
|----|------------------------------|
| **P0** | 最核心部分。挂了，整个项目对用户毫无价值 |
| **P1** | 核心部分。挂了，项目大体还能用一部分，但用户体验非常差 |
| **P2** | 非核心部分。挂了，项目基本可用，用户能稍微忍受 |
| **P3** | 无关紧要部分。挂了影响很少，甚至只有特定人群受影响 |

**判定视角 [2026-09-12 用户裁决]**：按**功能的业务价值**判，不看技术系统归属——对 agent GUI harness 必不可少、不能出错的能力 = P0（多会话管理、模型控制、中断、渲染、扩展装载、subagent 派发、设置、插件、agent↔用户交互闭环都在此列），即使它们「只是 UI/配置层」。

其他规则：按「挂掉后果」而非代码量/复杂度判；一个模块跨级时按其最高级用例整模块取级；拿不准时查「边界判例」节先例，无先例按后果更严重侧判并在判例节补记。

### 分级与错误处理契约（行为规范）[2026-09-12 用户裁决]

分级不只是资源排序依据，还是各功能面**错误处理策略的契约**：

| 级 | 错误处理契约 |
|----|-------------|
| **P0 / P1** | **重点保障，fail-fast 常态化**：故障要响亮——快速失败 + 结构化日志（含排查指引可定位到恢复动作），禁止静默吞错或启发式兜底掩盖。宁可显式报错也不带病运行（带病运行造成的数据损坏/状态污染比崩溃更难恢复） |
| **P2 / P3** | **降级隔离，不拖垮核心**：主流程衔接 P2/P3 功能的接入点必须有降级边界——catch + 日志 + 功能关闭/占位兜底，禁止 P2/P3 的异常向上传播打断 P0/P1 主流程。降级 ≠ 吞错：日志照记，只是不阻断 |

跨级调用点的判定：P0/P1 主流程调用 P2/P3 能力时，**接入点按被调功能的契约降级隔离**（调用方不因辅助功能故障而崩），被调功能内部按自身级的契约处理。

执行切入点：分支审查维度见 `dev-merge/agents/review-business-logic.md`（grading-error-policy 类别）；流水线审查见 dev-flow 阶段 3 reviewer 模板。

## 2. P0 — 必不可少（挂了 = harness 对用户毫无价值）

核心链路：

| 模块 | 关键用例组 | 代码锚点 |
|------|-----------|---------|
| 应用启动与进程编排 | Electron 窗口创建、runtime 子进程拉起、WS 握手、renderer 加载、单实例锁 | `apps/electron/main/` + `packages/runtime/src/server.ts` |
| 会话创建与首发 | 新建任务旅程（Landing → 选目录 → 首发提交）、模式选择（landing 第三 chip，模式 id 创建时锁定）、pi 进程绑定 | `useSidebar` / `SessionService`（testing 01） |
| 对话发送与流式渲染 | composer 发送位内容驱动双形态（有内容=发送±队列角标 / 无内容=停止·禁用占位，spinner 最高优先）、发送、流式 delta 回显、错误作为 assistant 消息入流、occupancy 四维状态机驱动收起时机（工作态回合不收起 + 计时持续、回合结束定格）、回合中插话入队与回流开新回合、settling 窗口追问即时受理（steer）、队列区原位编辑（✎ 编辑保位 / × 撤销回填）与反复操作幂等、停滞辅助提示（静默超提示阈值活动条 stall 行温和提示「已静默 N 分钟，可点停止或继续等待」——呈现层只做辅助，判定权在 runtime 健康分层，第 1/2 层判死有自动处置出口） | composer / `run-send-stream`（testing 02/03）+ verify-taiji p1-turn-interject-collapse / p1-settling-steer-delivery / A10a 发送位双形态状态矩阵（composer-send-button-states.test.ts 节点封装，见 verify-taiji P0-P1-COVERAGE 登记；无独立 p1 剧本）/ p1-queue-inline-edit / p1-queue-ops-idempotent（chat-flow-consistency 交付） |
| pi RPC 适配 | EventAdapter 协议翻译、session-pool、sendCommand success 检查、pi stdout tee 落盘 | `packages/runtime/src/` pi 适配层 |
| session 持久化与恢复 | pi session 文件延迟写入、live ≡ reload（同一 applyEntry reducer）、重开一致、全 entry 类型 | entry reducer 链（关键规则 9） |
| per-session 隔离 | 消息 sessionId 路由三层过滤、ADR-0049 Map 分区、updateFor(capturedSid) | `useSessionScopedState` 工厂（ADR-0049） |

harness 必备能力（业务价值视角，2026-09-12 用户裁决）：

| 模块 | 关键用例组 | 为什么 P0 |
|------|-----------|----------|
| 多会话管理 | 侧边栏会话列表、切换 13 步链（步 9 getHistory 已与 switchSession 并行发出——session-cold-switch-perf u3 最小切口）、删除清理编排、LRU、未读标记 | harness 的本质 = 多 agent 工作流并行管理；单会话裸跑不构成工作台 |
| 模型与 thinking level | 能力注册表、生效回执（RPC 状态化）、模型切换（主对话 + subagent/workflow 执行域：覆盖记账 + 热切 + run 级全切聚合，ADR-0129） | 用户控制 agent 智能水平/成本的核心旋钮；锁死单模型不可用 |
| 模型路由（provider 聚合） | 多渠道登记为一个路由条目、每请求按时间窗/额度条件自动选端点（pi 虚拟模型每请求求值）、设置页两屏（供应商接入页 + 模型路由页：端点与条件编辑写 routes 域、排序与开关写回 scopedModels 既有通道）、选择器聚合条目呈现、运行中编辑下一请求生效（route 求值前 mtime 重读，零定时器）、删除/停用结构化错误带恢复指引、主/子会话路由行为一致 | 被选为会话模型后路由故障直接影响模型控制主链（触及「设置页 provider 管理」与「模型与 thinking level」两个 P0 面）；决策登记 ADR-0192～0195 |
| 中断/取消 | turn 取消链、取消后状态一致性 | 失控 agent 无法停止 = 持续烧 token 不可用 |
| Markdown 渲染 | shiki 高亮、HTML 分通道净化（可信段摘出回填 + 用户 HTML DOMPurify 白名单）、相对资源通道（resourceBaseDir 双通道）、html-preview 块渲染（对话流内联容器 HtmlPreviewInline，sandbox iframe 原位渲染，v16/ADR-0119）、全屏预览与「在浏览器打开」（Dialog 单实例 + 主进程 `localFile:open-in-browser`，HTML 扩展名闸）、产物文件抽屉恢复源码高亮（v16 渲染态退役）、CSP 兼容、降级路径 | 对话内容呈现主体；纯文本降级已属不可读（曾 CSP 事故） |
| 扩展装载框架 | builtin 21 包装载、分组检查（infrastructure 不可禁）、worker 隔离 | 所有进阶能力的装载底座，挂了 feature 扩展全灭 |
| 设置页 | provider/API key 管理、系统提示词编辑、**模式（预设）编辑 + 模式提示词卡**、主题、**字体（界面正文 / 代码与等宽 / 终端三行选择 + 本地字体文件导入，font-system）**、settings.json 写侧（跨进程锁 + 字段域 merge + 损坏拒入——settings.json 是「设置」功能的载体，写坏影响全部会话；codemode 启动迁移/开关写入同域，写方与字段域归属见 data-source-registry §6） | provider 配置是首次使用必经路径，配不了连会话都起不了；字体挂掉后果 = 回落到构建期系统栈，文字仍可读、对话主链不受影响（降级形态见 ADR-0191） |
| 插件系统 | PluginService、trusted/sandbox 隔离、statusBar、交互点位（headerAction 顶栏按钮区 / modal 弹层 / action-bar 交互原语 + 条目镜像数据范围）、**Provider 来源接入**（插件作为模型来源：家族卡数据源 / `provider.authorize` 与 `provider.detail-extra` 渲染挂载位 / `plugin.invoke` 业务方法与 `plugin:event` 状态上报 / `providers.*` 受控读写通道） | harness 可扩展能力主体（testing 13）；交互点位是管理侧类需求的规范底座，modal/徽标链路挂了 = 插件无法提供任何可交互入口；Provider 来源接入是插件提供模型来源的唯一入口，挂了 = 插件形态的 provider 无法授权/管理 |
| 统一提问表单 FormOverlay | agent 提问浮层（ask-user/scheduler/plan 三方统一）、Other 保留、pi 恢复 turn | agent↔用户交互闭环的唯一通道（边界判例 #3，2026-09-12 升 P0） |

## 3. P1 — 核心体验（挂了 = 大体能用，体验非常差）

| 模块 | 关键用例组 | 备注 |
|------|-----------|------|
| 文件树与文件查看 | 懒加载、过滤、git 角标、文件预览 | testing 04；主链路（对话+agent 干活）完整 |
| 工具调用过程展示 | bash/edit/read 过程与结果渲染、变更集展示 | 挂了只见黑盒 |
| 权限审批闭环 | permission extension + GUI 审批浮层、approve/deny 透传 | yolo 模式不经审批；approve 模式下挂了工具卡死（边界判例 #7） |
| 消息撤回 | direct/steer 投递路径撤回、草稿回填、派生面板随树重建（plan/todo/goal/scheduler）、上下文裁剪（撤回后模型不引用被撤内容）、定时任务不复活 | ADR-0076（产品承诺方向：会话树）；挂了 = 发错消息无法补救 + 派生残影误导（P1 契约 = 六错误码 fail-fast + 结构化 warn，已按此实现） |
| 派发模型档位（model-tiers） | 全局默认表 + 会话覆盖两级档位表（读侧三态 ok/empty/invalid）、五入口派发展开（subagent_start / subagent_set_model / workflow_run run 级 / workflow 脚本 agent() 逐调用 / create_managed_session·set_session_model 按名展开为模型+思考等级）、run 级快照、系统提示注入段、composer 档位 popover 与行内联动/恢复继承/多视图同步/窄宽密度、设置页「模型档位」分区 | 挂了 = 派发回退失败可见：档位解析失败经现有分类化错误回执（tier_not_found / no_tiers / tier_table_invalid，含恢复动作），派发数 0 不产生半态；直接传具体模型串的派发不受影响（档位是可选便捷层，不动 P0 派发主链）。P1 契约 = fail-fast + 结构化错误（写侧九种非法表整条拒绝零落盘）；四象限解析规则表与模型解析共用单一语义源（ADR-0218）；验收 = e2e-map E2E-TIERS-01（探针族 + 七 UI 薄壳，verify-taiji P1 覆盖矩阵行） |

## 4. P2 — 常用辅助（挂了 = 基本可用，稍微忍受）

| 模块 | 关键用例组 |
|------|-----------|
| 搜索 modal | ⌘K 四类搜索、recents、跳转（testing 06） |
| 自动更新 | 更新检查、下载、安装（update-e2e） |
| 通知系统 | 桌面通知、pending-notifications 汇聚、collect_results 批量收取（agent 一次收割并行后台任务结果） |
| session（reader 子上下文） | 通知链 session_read 指针解析、跨进程读（pi 与 zcode 会话源均覆盖，zcode 只读；`@zhushanwen/pi-session` 子开关恒开） |
| smart-context | 自动压缩（后台化：触发立即返回、执行期对话不受限、完成下次请求自动切换，ADR-0182；/compact 与溢出恢复保持同步）、双模式摘要接管、分档提醒 |
| structured-output / plan / todo 面板 | workflow 结构化输出、计划面板（审批闸口三决策：修订/执行/搁置 + 降级「重新提交审批」），todo 渲染、plan 执行方式选择（无 plan-exec 技能时直通不弹表单；goal 桥派发 / plan-exec skill / goal） |
| i18n | zh/en 切换、消息键完整（边界判例 #1） |
| 快捷键与 side drawer | 全局快捷键、composer pi 对齐快捷键（shift+tab 档位循环 / ctrl+p、ctrl+shift+p 模型双向循环 / ctrl+x 复制最后回复）、文件预览/diff/git tab（testing 05）；终端展示容器（右抽屉迁底抽屉）：底抽屉全宽开关（`` ⌃` `` / 顶栏终端按钮）双入口，终端**多实例**（关键用例组：多实例并行——实例切换条新建/切换/关闭/空态与实例间输出隔离；实例级生命周期——主动关闭·自然退出·会话删除级联·runtime shutdown 级联；刷新与世代恢复——⌘R 对账重建·runtime 重启世代重置·同世代闪断不重置） |
| 浮层浏览器（应用内网页预览） | 对话流 localhost 链接点击进浮层（OverlayShell + BrowserPane）、地址栏/复制链接/在系统浏览器打开、错误占位与重试、切 session 浮层随行。**挂掉后果 = dev server 链接退回系统浏览器打开，预览能力基本可用但上下文切换中断**（基本可用稍可忍受） |
| session 导入 | 多源统一入口：来源选择（pi/zcode）、候选列表、导入；zcode 源真实宿主库只读转换（session-import-sources 指南；SessionImportSource SPI） |
| 后台命令观察入口（composer 任务托盘 bash 面板） | background task 展示（testing 02） |
| 对话流时间戳 | 行尾耗时·时刻槽、TurnMeta 首末区间、reload endTime 回填（chat-flow-timestamp；TurnMeta/Block/apply-entry-convert 单测 + live≡reload 等价性） |
| btw 旁路提问（drawer 辅助对话流） | composer btw 按钮入口、fork 快照线（独立 pi 进程 / 键 = pi 真实会话 id（W4a 身份统一起 btw 虚拟 id 退役，一个会话一个键）/ `<dataDir>/ext-sessions/<mainSid>/btw/` 目录隔离〔session-store-layout 域 7，分区键 = 主会话 id 无 encodeCwd 层〕）、消息分区、主删级联与持久恢复、交互 drawer 路由（D8）。**挂掉后果 = 主对话链路完整可用**（btw 创建/提问/面板失效仅损失辅助提问面，不动 P0 对话主链；设计原文口径「触及最高 P 级 P2——btw 为常用辅助面，挂掉后主链路完整可用」）。错误处理按 §1「P2/P3 降级隔离不拖垮核心」契约：接入点 catch + 日志 + 功能关闭/占位兜底，禁向上传播打断 P0/P1 主流程，降级 ≠ 吞错（运行时错误码 `fork_failed / spawn_state_invalid / state_mismatch / line_not_found / thread_file_missing` 供 runtime 分流与日志归因；renderer 呈现 = 通用降级文案 + 原因透传 + 行内可重试入口，不按码分流——2026-09-22 一致性审查对账修正） |
| 远程访问（手机浏览器经 LAN 直连，P2） | 设置 → 远程连接（服务端卡）开关与 token 轮换、移动壳同源托管、remote token 验身（关态默认纯回环零暴露；开关为运行期 `runtime.remoteAccess` 帧热换绑，失败后果：换绑回滚也失败时监听面全灭、需重启 runtime）；移动壳 v2 = 三目的域信息架构（会话/进行中/设置 + 聊天详情页，五态路由 + popstate 返回接管）、会话管理（搜索/分组/未读/长按删除二次确认）、聊天全功能（流式跟流/中断/队列状态机/撤回/bash 停止/模型与思考档切换/命令面板/出错重试）、三通道作答 Sheet 化（表单/权限/简单 dialog，底部条 + 聚合屏 + 单例 Sheet）、子代理运行带与两级面板、新建任务项目 chip、断线重连收敛、主题字号偏好持久化（remote-use-mobile-v2）；工具详情 / diff 审阅只读承接（过程卡成员行 → toolDetail Sheet、变更集卡与 Markdown 文件链接 → diffReview Sheet，mobile-v3 P0）。**挂掉后果 = 桌面主链完整可用**（远程访问关闭/移动壳不可用仅损失手机侧查看与操作面，桌面 renderer 全功能不受影响，不动 P0 对话主链；设计原文口径「移动壳本体 = 远程访问 P2」）。错误处理按 §1 P2 降级隔离契约：偏好读写失败静默回默认、项目 RPC 失败降级手输路径；但「答」通道（权限/表单回传）属 P0 关联用例——回传失败显式保留请求 + 内联错误行（不静默不假成功），断连对账由事实源收敛（getPendingRequests reconcile） |
| 远程互连（桌面连远程 runtime，P2） | 设置 → 远程连接 · 客户端卡：远程主机存档 CRUD（名称 / 地址 / 端口 / token，盘上 safeStorage 信封）、连接串粘贴解析（`taiji-connect://<host>:<port>/<token>`）、连接对话框四步进度与失败分类（超时 / 鉴权拒绝 / 版本不兼容 / 协议错误 / 对端断开 / 存档缺失）、侧栏状态条与主机列表（心跳 RTT、重连轮次、断开）。**挂掉后果 = 桌面连不上远程 runtime**（本机 runtime、本机对话主链与全部本地功能完整可用）。错误处理按 §1 P2 降级隔离契约：连接失败进 failed 终态 + 分类文案与恢复动作，本机链不受影响 |
| 语音朗读（TTS） | assistant 回复朗读按钮三态（idle/loading/playing，生成中置灰）、设置页「语音」菜单（三家 provider 表单：凭据/基础/音频/风格/长尾，Key 联动带入 + MiMo baseUrl 集群预填）、runtime `tts.*` 四 RPC（三家 driver + 分句合成 + WAV 缓存 + 双条件 FIFO 封顶）、错误码 toast 分流（§5.4 六码）。**挂掉后果 = 对话主链路完整可用**（朗读按钮不渲染/合成失败仅损失听觉通道，不动 P0 对话主链；ai-voice-tts 设计原文口径 P2）。错误处理按 §1 P2 降级隔离契约：u6 播放器 catch + 错误码 toast + 回 idle，runtime `tts_*` 错误码词表（`tts_not_configured / tts_auth_failed / tts_quota_exceeded / tts_vendor_error / tts_network_error / tts_text_too_long / tts_empty_text`），缓存写失败日志不阻断（磁盘治理失败下次写入收敛）。总开关关闭时 idle 朗读本地拦截不发 RPC（data-source-registry #45） |
| Code Mode（codemode） | 模型写 JavaScript 脚本调用工具（pi 1.0 内置扩展，QuickJS 沙箱：脚本内并行调用/过滤过大结果/生成图片）：常驻默认启用（启动迁移幂等写 `+codemode`，字段已配置不碰）、设置页「系统」Code Mode 开关（`config.getCodemodeEnabled` / `config.setCodemodeEnabled`，损坏错误态）、嵌套脚本调用事件过滤（对话流单工具块，live ≡ reload）、脚本调用工具块与图片条渲染（复用既有通用工具块 + 图片条通道，零新渲染组件）。**挂掉后果 = 对话主链路完整可用**（codemode 未激活/脚本报错仅损失脚本调用能力，普通工具调用不受影响，不动 P0 对话主链；codemode 设计原文口径「功能本体 P2——codemode 故障时对话主链路完整可用，同 TTS/btw 口径」）。错误处理按 §1 P2 降级隔离契约：启动迁移失败不阻塞启动（warn 留痕 + 下次启动幂等补跑）；开关操作遇 settings.json 损坏呈错误态（Switch 禁用 + 完整路径可复制 + 修复指引，不静默重置不代偿）。**P0 关联**：写入域本身是 P0（§2 设置页行——settings.json 写坏影响全部会话），本功能对它的义务 = 只动 `defaultTools` 的 codemode 相关系目 + 写前损坏拒入，见 data-source-registry §6 tools 域行 |
| MCP 服务器管理 | 设置页 MCP 分区：服务器清单（用户级，坏条目「配置有误」标注不阻塞）、表单/代码双模式添加与编辑（stdio 本地命令 / http 远程地址，表单外键原样保留）、启停/删除确认、连接测试（spawn `pi mcp list --json` 真实连接，逐服务器状态与失败原因）；配置由新启动的会话读取（运行中会话保持不变，页头说明该语义）。**挂掉后果 = 无法在界面管理 MCP 服务器**（分区/清单/连接测试失效仅损失管理侧，手编 `<数据目录>/agent/mcp.json` 与终端 `pi mcp` 命令仍可用，不动 P0 对话主链；pi-mcp-management 设计原文口径 P2——「挂掉后果：界面无法管理 MCP，高级用户仍可手编配置文件，harness 其余功能不受影响」）。错误处理按 §1 P2 降级隔离契约：读写层 fail-fast（保存校验不过不落盘、文件损坏拒入报错不静默重置——不覆盖外部手编内容，修复指引含文件路径）；连接测试为辅助功能，失败/超时降级为状态显示（保留上次结果），不阻塞清单读写；域内错误经 reply 信封结构化返回（错误码 + 修复动作文案），不向上传播打断 P0/P1 主流程 |
| fast-handoff 会话交接 | 源 session 一键交接：runtime 让源 session 跑 handoff turn 生成交接文档（agent-driven）→ 新建承接 session 注入文档首条 → 广播跳转（`HandoffService`；Staging Mode 模型/思考档位继承，ADR-0056）。**挂掉后果 = 一键交接失效**（手动新建 session + 自行迁移上下文仍可用，不动 P0 对话主链）。错误处理按 §1 P2 降级隔离契约：失败经 message.error 通道广播到源 session 对话流（空文档 / pi 出错重试用尽 / timeout / abort / pi 中途退出各分支显式 reject——重试中间消息 willRetry 跳过 + 终态 error 消息拒绝，pi1-disposition-chat-flow U3② 修复的「首个 agent_end 即收尾」重试误杀），不向上传播打断 P0/P1 主流程 |
| 工具延迟加载（exposure deferred + tool_search） | 低频工具不逐请求常驻的加载形态：低频工具（session_read、rename_session、bash_output、bash_kill、subagent_manage、message_manage、workflow_control、session-manager 五件套等，defer 名单见 ADR-0136）注册声明 `exposure: "deferred"`（不声明给模型），pi 内置检索工具 tool_search（BM25）经启动迁移默认启用（settings `defaultTools` 幂等追加 `+tool_search`，复用 codemode 迁移通道，ADR-0136）；模型需要时经 tool_search 检索激活，下一轮起直接调用；跨进程 fork/resume 后激活态退场、重搜一次即恢复（pi 语义边界）。**挂掉后果 = 低频工具不可被发现 → 模型用 bash 兜底，功能可用性不灭**（高频工具 bash/todo/ask_user/subagent_start/workflow_run 等恒 direct 在场，对话主链路完整可用；tool_search 搜索无果返回空结果，模型自然回落 bash，行为与无该工具时一致）。错误处理按 §1 P2 降级隔离契约：启动迁移失败不阻塞启动（warn 留痕 + 下次启动幂等补跑，同 codemode 通道形态），不向上传播打断 P0/P1 主流程。**P0 关联**：写入域本身是 P0（§2 设置页行——settings.json 写坏影响全部会话），本功能对它的义务 = 只动 `defaultTools` 的 tool_search 相关系目，与 codemode 条目同域不同条目 |
| LLM 网络代理（按 provider 规则分流） | settings「网络代理」菜单页三卡（代理服务器 + 测试连接两段归因 / 规则与 noProxy + provider 快速添加 / 请求统计）、pi extension 全局分发器分流（命中规则经代理、未命中委托 pi 原生通道）、ext-config 热生效（turn 粒度指纹比对）。**挂掉后果 = 无法按规则走代理，请求直连**（直连在无墙环境本就可用；关闭开关或禁用扩展即恢复直连基线，对话主链路完整可用；llm-network-proxy 设计原文口径 P2——「默认禁用零行为变化，启用故障降级为全直连」）。错误处理按 §1 P2 降级隔离契约：坏配置不炸 pi（校验失败回落默认禁用 + error 日志含恢复动作文案，验收场景 10）、分流器构造失败不安装全直连（首败即停，配置修正自然重试）、分流器安装/卸载任何一步失败不触碰 LLM 请求链路本身；统计写失败日志不阻断（计数是观测用途非请求链）；runtime RPC 错误经 reply 信封结构化返回。**P0 关联**：分流接管的是进程级全局分发器槽——接管语义经「未命中委托原分发器」保持 pi 原生 env 路由/连接调优不变（验收场景 13），该通道行为回退由 pi 上游漂移探针（场景 7 资产）+ TROUBLESHOOTING 排障条目承载 |
| session 归档（可恢复的会话整理） | 侧边栏删除钮语义迁移为归档（悬停两段确认，Archive 归档箱图标）、归档列表视图（入口角标 / 行结构 / 恢复 + 彻底删除悬停双钮 / 空态）、摘要免解压查看（banner + 用户消息与每 turn agent 末段文本摘要流 + agent 引用视图 tab + 三类占位）、恢复回原路径原分组、agent 经 session_read 引用归档 session 只见摘要（session-reader 第五扫描根簿记收集器，显式「已归档」标注）。**挂掉后果 = 归档/恢复失效仅损失整理能力**（列表/对话/创建主链完整，同 btw 旁路提问条目口径；session-archive 设计原文口径「功能本体 P2」）。错误处理**不按 §1 P2 降级隔离而按 P0 契约 fail-fast**（显式例外，理由 = 归档/恢复涉及用户数据搬移 + zstd 压缩，属数据迁移形态，静默失败会造成数据丢失——七错误码 `archive_generating / archive_held / archive_already_archived / archive_restore_conflict / archive_corrupted / archive_not_found / archive_io_error` 经 error envelope 结构化返回，恢复路径见 ADR-0153 条 5/6；中途崩溃由启动自愈六类中间态（ADR-0153 条 6）归位）。**P0 关联**：删除钮改造触及 §2「多会话管理」行的删除清理编排（杀 pi 前置五步逐项复刻 delete 分支），真删除入口移到归档列表（purgeArchive 复用 cascade 级联原语 + 簿记存在性门拦截对在场 session 的误删） |
| 羊毛 provider（已登录 AI IDE 额度接入） | Provider「插件 Provider」来源（家族卡 WorkBuddy·腾讯 / Trae·字节 / Qoder·阿里，数据来自 `v2-plugins.json` 清单）+ 三个 taiji 插件包（`@zhushanwen/plugin-wool-*`：家族元数据、授权/提取/状态/目录刷新方法、`GuiComponent` 树渲染）；三个 pi provider 扩展包（`@zhushanwen/pi-wool-*`：`registerProvider` + `streamSimple` 私有协议翻译 + `refreshModels` 读 `models.json` 条目 + `oauth` 凭据钩子，实装在 pi 会话进程内——无独立进程、无常驻监听端口）；凭据与模型目录经 `providers.write` 收敛进 `models.json`（单一权威源，`models.json` 之外无第二落点）；pi 扩展成员由宿主薄模块按 `v2-plugins.json` 配对版本安装（`VERSION_PAIR_MISMATCH` 拒绝/热更新自愈）；管理动作在插件进程内执行（无隐藏 pi 会话、无冷起进程）。**挂掉后果 = 对话主链路完整可用**（羊毛条目/插件授权失效仅损失 IDE 额度接入面，既有 provider 对话与扩展装载不受影响；原 wool-provider 设计 P2 口径沿用）。错误处理按 §1 P2 降级隔离契约：清单不可达/损坏阻断重试不降级直装（结构化错误 + 恢复指引）、安装失败走既有安装链回滚、`providers.credential` 越权两态拒绝（`NAMESPACE_MISMATCH` / `PERMISSION_DENIED`，无凭据外泄）、插件崩溃不拖垮 provider 列表。**P0 关联**：设置页 provider 管理是 P0 载体，羊毛条目持久在 `models.json` 且与既有 provider 同管道（`model.list` 聚合特例已删）——义务 = 既有 provider 管理与模型列表行为零回归；扩展安装只消费既有 extension-service 机制，不改装载行为 |
| no-ask 全托管模式 | `/no-ask on\|off` 进入退出（状态 = goal-state 契约 `noAsk` 字段，goal 非 active 自动熄灭，ADR-0215）、拦截面（ask_user 主进程/孙进程、permission 审批自动 approve、plan 自动批准与直通、canvas/scheduler/delete_session 入口固定文案）、必停清单机器闸门（九条 git 破坏形态，归一化判定含解释器包裹解包与别名注入通道封堵，checkPermission 顶部 + processToolCall 双消费点四档生效）、双阈值空转出口（软阈值升级文案 → 硬阈值转 blocked）、孙进程 env 快照传播。**挂掉后果 = 托管失效退回逐项人工问答/审批，各功能面单独可用**（谓词 fail-open：goal 禁用或 slot 缺席即不拦截，对话与工具主链路完整；ADR-0190 边界 = 双阈值是轮次事实计数触达后的显式停止，非时间判死）。错误处理按 §1 P2 降级隔离契约：拦截与快照均为读侧纯函数（无写侧故障面），env 快照缺席按未托管处理（零错误通道），字面量单源 `packages/extension-protocol/src/extensions/no-ask.ts` |

## 5. P3 — 特定人群/低影响

| 模块 | 关键用例组 | 受影响人群 |
|------|-----------|-----------|
| cache-probe（scripts/perf-probes/cache-probe，非扩展包） | 前缀指纹采集、analyze.py 归因 | 缓存分析用户 |
| goal | 目标管理 | goal 用户 |
| scheduler | 定时调度 | 定时任务用户 |
| session（manager 子上下文，`manage` 子开关） | agent-managed session 9 工具 | 高级编排用户（**调度模式内置预设的工具范围承载**——8 工具全部列入该预设 allowlist，含 archive_session / delete_session，裁决见 ADR-0136 补记；调度模式不可用时仅该模式降级，8 工具本身仍属高级编排，判例 #8） |
| session（rename / autoTitle 子开关） | 会话重命名 / 自动标题 | 全体但低频、有手动路径 |
| system-prompt-trace | taiji:system-prompt 留痕 | 观测/调试 |
| 用量统计页 | Settings → 用量 W1-W5 | 配额敏感用户 |
| 视觉细节与动画 | 过渡动画、traffic light 布局数值；跨平台窗口外壳（win/linux 自绘圆点交互态/拖拽条带/圆角策略/窗口尺寸持久化） | 全体但纯视觉 |
| 生成指标（gen-stats） | composer 指标聚合按钮 hover 聚合页：速度 t/s · 缓存命中率 · TTFT 首字延迟；速度与 TTFT 的窗口口径 = **五量分布矩阵**（平均 / P50 / P99 / 最大 / 最小 × 今日 / 7 天 / 30 天，`GenStatsDistribution`），缓存为本次/今日加权单值（`ComposerMetricsAggregate` + runtime gen-stats 管道，设计 docs/design/composer-genstats-ttft.md） | 观测敏感用户（挂掉仅指标缺失，对话主链路不受影响——gen-stats 接入点均降级边界 + warn 日志） |
| 局域网扫描（设置 → 远程连接 · 扫描行，P3） | 用户触发的一次性 `/health` 探针：main 枚举本机网卡网段并发探测（单探超时 300ms / 并发上限 256），只采信 `app === 'taiji'` 的响应；running 期逐台渐进渲染、done 用终态快照对账，结果行一键带入连接表单（token 仍需手填或粘贴）。**挂掉后果 = 需手动输入地址**（不记得对端 IP 的用户失去发现入口，连接能力本体与远程互连不受影响；无周期轮询，重扫即恢复） | 不记得对端地址的远程互连用户 |
| Mock 开发层 | VITE_MOCK 拦截层 | 仅开发者 |

已移除条目（2026-09-12 用户裁决，功能已不存在）：双 Panel / split mode（UI 无活跃实现，仅 store 层 PanelTree 类型残留）；cw-tool / coding-workflow。

已移除条目（2026-10-04 用户裁决「直接废除 bridge」，功能已不存在）：plugin-bridge（插件工具接入 pi 的通路暂缺）。

已移除条目（2026-12-29 用户裁决，随多引擎抽象退役 subagent-engine-collapse，功能已不存在）：zcode 引擎（引擎插件化 / 引擎路由 / 引擎切换 / 引擎凭据链整体退役，单 pi 引擎内建于 `packages/subagent-core/src/execution/pi/`；zcode 保留 session 导入源，见 §4 session 导入行）。

## 6. 引擎与 extension 分级表

**引擎**：pi 单引擎（多引擎抽象已退役，2026-12-29，无引擎路由/切换面，内建于 `packages/subagent-core/src/execution/pi/`）= **P0**（主力，唯一不可替代）；原 zcode 第二引擎分级（P2，边界判例 #4）随退役失效。

| 包 | 组 | 分级 | 依据 |
|----|----|------|------|
| permission（@zhushanwen/pi-permission，W7 合并包：permission + ask_user；子开关 askUser） | universal | **P0**（askUser）/ P1（审批闭环） | ask_user 边界判例 #3（2026-09-12 用户裁决升 P0）；审批闭环边界判例 #7 |
| subagent-workflow | universal | **P0** | 边界判例 #2（2026-09-12 用户裁决升 P0） |
| host-internals | taiji | P1 | taiji 集成基座，挂了集成能力降级但 pi 主链路存活 |
| base-tools（@zhushanwen/pi-base-tools，W7 合并包：base-tool-enhance + structured-output） | universal | P1（bash 增强）/ P2（structured_output） | bash 前台链挂了 agent 失去执行能力（原生回退仅保底）；2026-10-31 增前台空闲转后台机制（静默超阈值自动转后台 + 完成通知 + 可查可杀，挂了回到停滞假象事故形态，fix-chat-flow-stuck）；structured_output = workflow 模式依赖（P2） |
| provider（@zhushanwen/pi-provider，W6 合并包：provider-aggregation + provider-live-sync + network-proxy + retry-rules） | universal | **P0**（live-sync 快照同步） | 挂了 = 运行中会话看不到新增/变更的 provider·模型·凭据，切新模型报 `Model not found` 且只能重开会话；[HISTORICAL] 目录投喂（catalog overlay）原挂于此包，已删除（pi 自身合并 pi.dev 目录）；overlay-only 模型的旧形态是「对新会话不可见」（模型控制主链路的实时性前提；与 ask-user/subagent-workflow 同族的「能力静默失效」形态，故 tier=infrastructure 不可禁）。子功能分级：provider-aggregation 路由 P1（§2「模型路由」功能行按最高级用例判 P0；本子功能按挂掉后果判 P1——主链完整、路由能力失效）/ quota-watch P2 / network-proxy P2（挂掉 = 请求全部直连）/ retry-rules P2（挂掉 = 尊重 pi 原生重试词表） |
| system-prompt | taiji | P1 | 挂了 agent 裸人格、所有会话质量崩 |
| notify（@zhushanwen/pi-notify） | universal | P2 | 通知汇聚 + collect_results 批量收取（一次阻塞等待批量收割并行后台任务终态）。挂掉后果：批量收取面失效，agent 失去 collect_results——后台任务结果退回逐条 push 唤醒，N 任务 = N 轮碎片 turn（result-collect phase 2 交付）。**活跃差集是 goal 防线的输入**（挂掉 = goal 在后台任务运行中仍催 continuation，见 ADR-0202） |
| goal（@zhushanwen/pi-goal，W3 合并包：goal + plan + todo + scheduler） | universal | P2（子功能 plan P2 / todo P2 / goal P3 / scheduler P3） | 合并包（子开关 plan / todo / scheduler，goal 本体恒开）：plan 面板能力 + 审批闸口（修订/执行/搁置 + 降级重新提交）+ 执行方式选择；todo 面板能力；goal 目标管理；scheduler 定时调度 |
| session（reader 子上下文） | universal | P2 | 通知链依赖（覆盖 pi 与 zcode 会话源回读，zcode 只读；挂掉后果不变） |
| smart-context | universal | P2 | 压缩生成接管 + 后台化（ADR-0182）。挂掉后果：压缩退回 pi 原生同步行为——阻塞对话但功能不丢（接管失效时 pi 内置自动压缩兜底） |
| canvas（@zhushanwen/pi-canvas） | taiji | P2 | 问题解决画布（tech-design-wf 之前的方向规划层）；挂掉 = 对话与 subagent/workflow 派发主链完整可用，用户回到无画布状态（同 btw 口径） |
| pi-wool-qoder（@zhushanwen/pi-wool-qoder） | universal | P2 | 羊毛 provider Qoder 家族（非 builtin，npm 按需安装）；挂掉 = IDE 额度接入面失效，对话主链路完整可用（§4 羊毛 provider 行） |
| pi-wool-trae（@zhushanwen/pi-wool-trae） | universal | P2 | 羊毛 provider Trae 家族（非 builtin，npm 按需安装）；挂掉后果同 pi-wool-qoder（§4 羊毛 provider 行） |
| pi-wool-workbuddy（@zhushanwen/pi-wool-workbuddy） | universal | P2 | 羊毛 provider WorkBuddy 家族（非 builtin，npm 按需安装）；挂掉后果同 pi-wool-qoder（§4 羊毛 provider 行） |
| cache-probe（scripts/perf-probes，非扩展包） | — | P3 | 特定人群 |
| session（rename 子上下文） | universal | P3 | 低频有手动路径 |
| session（manager 子上下文） | universal | P3 | 高级编排人群 |
| system-prompt-trace | taiji | P3 | 观测留痕 |
| unified-hooks（deprecated） | universal | — | 已废弃，残留安装需先卸载 |

**包内标注规则**：包内有 `ARCHITECTURE.md` / `docs/*.md` 的（当前：permission/docs/ask-user-architecture.md、goal/docs、session/docs 等），文件头加一行 `> 功能分级：P<x>（依据见 docs/FEATURE-PRIORITIES.md §6）`；只有 CHANGELOG/README 的包**只登记本表**（CHANGELOG 是发布记录、README 面向用户，均不作登记载体）。

## 7. 维护规则 [MANDATORY]

1. **dev-flow 收尾同步**：交付引入新功能/新用例，或既有功能的「挂掉后果」变化导致分级依据改变 → 同 commit 更新本表对应行 + 受影响包内头注；纯内部重构/等价修复不触发（规则落点：dev-flow `flow/acceptance.md` 收尾节）
2. **tech-design 风险锚定**：设计文档头部标注「本设计触及的最高 P 级」；每方案风险分 = P 级基数（P0=9 / P1=7 / P2=4 / P3=2）+ 可逆性修正（数据迁移/协议变更/不可逆 +1）+ 新颖度修正（仓内无先例机制 +1），clamp 1-10（规则落点：tech-design skill）。现行设计登记：ui-redesign-combined（对话流信噪比 + workflow 运行态浮层两线合流，2026-10）风险分 10/10 = P0 基数 9 + 可逆性修正 0（纯渲染层与令牌值改动，无数据迁移/协议变更/不可逆操作，git 可逐 token 回退）+ 新颖度修正 1（「连续多个 bash 折成一组」仓内无先例，且新增 bash 组与既有 `TraceCompactorRow` 是两个并存的聚合概念）；其中 workflow 浮层线自身 9/10（模板重排与样式类，无新机制）；session-archive（session 归档压缩，2026-10）风险分 10/10 = P0 基数 9（触及 §2「多会话管理」删除链路与侧边栏清理编排）+ 可逆性修正 1（文件搬移 + zstd 压缩属数据迁移形态）+ 新颖度修正 1（压缩归档仓内无先例）；subagent-observability（subagent 轮回执事实化与债权可见，2026-10-24，[ADR-0158]～[ADR-0163]）风险分 10/10 = P0 基数 9（subagent/workflow 派发，边界判例 #2）+ 可逆性修正 1（轮停因词表与事件格式、通知契约、RunOutcome 值域等落盘变更）+ 新颖度修正 0（债权模型有 ADR-0087 先例、宿主重启清点有 run 级先例、结构化码表有 quota-fetchers 管道先例）；connection-datasync-ssot（连接目标与领域数据同步权威源收敛，2026-10）风险分 10/10 = P0 基数 9（触及 §2「应用启动与进程编排」「多会话管理」两行）+ 可逆性修正 1（auth 应答字段扩展、runtime-port 推送负载变更、project 写通道协议新增，均协议变更）+ 新颖度修正 1（supervisor 目标快照与进程实例标识机制仓内无先例）；remote-use-mobile-v2（移动壳 v2 重写，2026-10-25）风险分 10/10 = P0 基数 9（经 @taiji/ui 共享组件 ChatView 族触及桌面 P0 对话渲染链）+ 可逆性修正 0（纯 UI 增量、无数据迁移）+ 新颖度修正 1（仓内无移动 variant 先例）；session-cold-switch-perf（会话冷切换性能优化，2026-10-29，[ADR-0178]～[ADR-0180]）风险分 10/10 = P0 基数 9（触及 §2「多会话管理」切换链）+ 可逆性修正 1（WS 协议新增历史缓存就绪通知帧；该帧随 turn-boundary-index 索引读模型退役）+ 新颖度修正 1（预热进程机制仓内无先例）；subagent-workflow-capability-architecture（subagent/workflow 执行能力终态架构，2026-10-31）风险分 10/10 = P0 基数 9（subagent/workflow 面板与派发，边界判例 #2）+ 可逆性修正 1（新增执行事件日志与对外状态协议，需数据迁移）+ 新颖度修正 0（runtime 托管引擎、事件日志、修订号快照在仓内均有先例）；startup-readiness-and-current-state（启动就绪能力契约与当前态统一，2026-10-31）风险分 10/10 = P0 基数 9（触及 §2「应用启动与进程编排」「session 持久化与恢复」两行）+ 可逆性修正 1（协议新增三处：readiness 消息 / not_ready 错误码 / client.ready 阶段）+ 新颖度修正 1（就绪契约仓内无先例）；async-compaction（上下文压缩后台化，2026-11-01，[ADR-0182]）风险分 5/10 = P2 基数 4（压缩属体验优化，失效退回现状同步行为，功能不丢）+ 可逆性修正 0（无数据迁移/协议变更，落盘沿用 pi compaction entry 现有形态，git 可整体回退）+ 新颖度修正 1（扩展直调上游 SessionManager 落盘仓内无先例，配存在性探测与测试套件回归兜住）；turn-boundary-index（历史读取 turn 边界索引读模型，2026-11-03，[ADR-0178 修订]～[ADR-0180 修订]）风险分 10/10 = P0 基数 9（触及 §2「多会话管理」「session 持久化与恢复」两行）+ 可逆性修正 1（新增持久索引格式并退役既有通知协议）+ 新颖度修正 0（读模型方向有 ADR-0180 先例）；chat-flow-process-aggregate（对话流聚合块——过程段切段与三态容器替换四层折叠编排，2026-11-06）风险分 10/10 = P0 基数 9（触及 §2「对话发送与流式渲染」，2026-09-12 裁决明列渲染为 P0）+ 可逆性修正 0（纯渲染层改动，无数据迁移 / 协议变更 / 持久化格式变化，git 可逐文件回退）+ 新颖度修正 1（以 text 边界切段的聚合块概念仓内无先例——ui-redesign-combined 登记亦记「连续 bash 折成一组」无先例，且本次是新的聚合概念）
；3. **测试回归排序**：P0 每版全量、P1 每版核心用例、P2 抽样/变更触发、P3 变更触发（指针见 TEST-STRATEGY.md）
4. **新增/删除 extension 或功能模块**：更新 AGENTS.md 列举时同步本表登记；功能整体移除时在 §5「已移除条目」记录而非静默删行

## 8. 边界判例（拿不准项的判决记录，新判例追加于此）

| # | 项 | 判决 | 理由 |
|---|----|------|------|
| 1 | i18n | P2 | fallback 英文可用、功能无损；中文体验降级明显但不到「非常差」 |
| 2 | subagent/workflow 派发 | **P0**（2026-09-12 用户裁决，自 P2 升） | 业务价值视角：agent 生产力的核心形态，对 GUI harness 必不可少、不能出错 |
| 3 | ask-user overlay | **P0**（2026-09-12 用户裁决，自 P2 升） | agent↔用户交互闭环的唯一通道；低频不改变「必备」属性 |
| 4 | zcode 引擎 | P2（已失效：2026-12-29 随多引擎抽象退役，判例保留作历史记录） | 对 zcode 用户群挂了=完全不可用，但 pi 引擎可用时主链路完整 |
| 5 | base-tool-enhance | P1 | bash 是 agent 执行能力的主体；原生工厂回退只保底不保等价（后台模式/审计全失） |
| 6 | 设置页 / 插件系统 / 扩展装载 | P0（2026-09-12 用户裁决） | provider 配置是首次使用必经路径；插件/扩展是 harness 可扩展能力主体 |
| 7 | permission 审批闭环 | P1（待复核） | yolo 模式不经过审批、主链路可走；approve 模式下挂了工具卡死。业务价值视角下若审批是主用法则应升 P0 |
| 8 | 模式体系（预设→模式）/ 调度模式 / composer 密度策略 | **不改分级**（2026-09 复核） | 三者均落在既有 P0 面之内，不新增独立功能模块：模式选择属「会话创建与首发」、模式编辑属「设置页」、密度与托盘属 composer/托盘 P0 面（composer 发送位在任何宽度不退化，属 P0 不可用面）；调度模式复用「subagent/workflow 面板与派发」（P0）与 session-manager（P3）既有能力，无「挂掉后果」阶跃；无新协议/新数据格式，不产生新的可逆性修正 |
