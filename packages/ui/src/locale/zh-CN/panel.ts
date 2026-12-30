export default {
  // 模式 chip（u4 mode-visibility-chip；对话态只读 chip + hover popover）
  presetChip: {
    ariaLabel: '模式：{name}',
    replaceHint: '含替换提示词',
    lockNote: '模式在创建时确定，本会话内不能更换；模式定义可在设置页编辑（下次启动采用新定义）',
    newSession: '新建会话以使用其他模式',
    toolSurface: '工具范围',
    extensionSurface: '扩展范围',
    promptSegments: '提示词段数',
    builtin: '内置',
    deleted: '模式已删除（{id}）',
    // F1 回落披露（设计 `mode-system-composer-density` §7.5 E4）：两态文案
    // 严格区分——未回落只预告后果，已回落才声称「本次」。禁在未重启窗口内声称已用全工具。
    deletedFallbackPending: '会话重启后将回落全工具',
    deletedFellBack: '本次以全工具模式启动',
    unknownSurface: '—',
    toolAll: '全部工具',
    toolNone: '无工具',
    extAll: '全部扩展',
    extNone: '无扩展',
    allowCount: '允许 {count} 项',
    denyCount: '禁用 {count} 项',
    promptCount: '{count} 段',
  },
  // 模式声明行（u5 mode-declaration-row；消息流顶部的派生行，零新 entry 类型）
  modeDeclaration: {
    label: '模式：{name}',
    toolChip: '工具 · {surface}',
    promptChip: '提示词 · {count} 段',
    deleted: '模式已删除（{id}）',
    // F1 回落披露（设计 §7.5 E4）：与 panel.presetChip 同口径，两态文案区分（未回落只预告）。
    deletedFallbackPending: '会话重启后将回落全工具',
    deletedFellBack: '本次以全工具模式启动',
    newSession: '新建会话',
  },
  header: {
    toggleSidebarExpand: '展开侧栏',
    toggleSidebarCollapse: '收起侧栏',
    toggleSidebarAria: '切换侧栏',
    // 窄窗强制收起态（视口宽不大于窄窗阈值）下侧栏开关钮的悬停文案与点击提示（#79）：
    // 此时点击只记展开意图，拉宽窗口后自动展开
    sidebarNarrowTooltip: '窗口太窄，侧栏已自动收起；拉宽窗口后自动展开',
    sidebarNarrowHint: '侧栏因窗口太窄已收起。把窗口拉宽，侧栏会自动展开。',
    back: '后退',
    forward: '前进',
    // session JSONL 文件名按钮（PanelHeader，2026-10-14 用户裁决回归）：点击复制磁盘绝对路径
    copySessionFile: '复制 session 文件路径',
    // plugin 顶栏按钮区（HeaderActionsHost，E13 三态 tooltip；plugin-header-action-modal-points AP-1）
    pluginActionExtensionNotLoaded: '本会话未加载所需扩展',
    pluginActionRestoring: '会话恢复中，暂无法判定',
    pluginActionTemporarilyUnavailable: '暂不可用',
    // scheduler 快捷面板（SchedulerQuickCard，2026-10-19 左簇浮层优化）：
    schedulerPanelTitle: '定时任务',
    schedulerQuickOpen: '打开定时任务面板',
  },
  composer: {
    send: '发送',
    stop: '停止',
    // 压缩期终止钮 title（发送位 stop 态 + stopTarget='compacting'）：点击中止压缩流程，
    // 与执行中的「停止」（中止回合）区分——按钮回答「现在能中止什么」
    stopCompacting: '终止压缩',
    queueSend: '排队发送',
    sending: '发送中…',
    sendBusy: '会话正在处理中，请稍候再发送',
    sendEmptyHint: '请输入内容后再发送',
    sendHint: '输入内容后发送',
    steerHint: '想补充什么？⏎ 加入当前任务 · Alt+⏎ 排到下一轮 · Shift+⏎ 换行…',
    // 三卡化 2026-10-04：快捷键提示段移除——placeholder 伪元素脱文档流（光标语义），
    // 长文案窄宽度换行必然溢出叠字（结构性约束）；命令/文件/子代理提示经触发符 popover 自带发现性
    inputHint: '描述你想让 AI 做什么…',
    subagentInputHint: '给这个 subagent 发消息…',
    addContent: '添加内容（附件 / 命令）',
    attach: '附件',
    image: '图片',
    command: '命令',
    forkHint: '想从这条回复 fork 提问什么？（⏎ fork 并发送，Esc 退出）',
    forkChip: '将发到新分支 · 与主线隔离',
    forkSend: 'fork 并发送',
    forkExit: '退出 fork 模式',
    // staging banner 两段文案（demo .mode-banner 形态：粗体标题 + 「 · 」+ 描述）。
    // [HISTORICAL] 前身 mode-chip 单 key 标签（forkChip/handoffChip）+ placeholder 换文案
    // （forkHint/handoffHint）呈现通道已随 banner 形态退役（demo：图标染 accent 唯一染色点）
    forkBannerTitle: 'Fork 新分支',
    // [chat-flow-consistency U9 / S5] 补分叉点截断说明：锚点消息仍在流式时 pi 侧落盘不到它，
    // 实际分叉点会回退到最后一条已落盘消息——文案以条件语气承载（锚点已完成时该半句不激活），
    // 用户知情后自选等待或接受截断（不阻断）
    forkBannerDesc: '当前输入将发到新分支，与主线隔离；所选消息仍在生成中时，分叉点将落在它之前最新完成的消息',
    handoffHint: '输入内容将作为新 session 的首条消息发送给 AI（可选）…（⏎ 交接并发送，Esc 退出）',
    handoffChip: '交接到新 session · 当前输入将发送到新会话',
    handoffSend: '交接并发送到新 session',
    handoffExit: '退出交接模式',
    handoffBannerTitle: 'Handoff 交接',
    handoffBannerDesc: '发送后将生成会话摘要，交接给新会话继续',
    // handoff 入口/发送检查 toast（handoff-mode.ts enterGuard/beforeSend：源 session 流式中拦截）。
    // [HISTORICAL] key 自 D8 泛化即被引用但双侧 locale 漏定义（toast 显裸 key），同批补齐
    handoffBusy: '当前会话正在处理中，暂无法交接',
    bashPlaceholder: '运行 bash 命令…（!! 前缀排除出上下文）',
    // composer 命令动作表复制反馈（composer-pi-shortcuts 决策 4 / §3.5）
    copyLastReply: '已复制最后回复',
    copyLastReplyFailed: '复制失败',
    // ✎ 队列编辑（chat-flow-consistency D6）：锚定判定反馈 + edit 回执四值分型
    //（Q3 处置同构：失败形态的内容一律按普通新消息发出不丢，仅提示文案分型）
    queueEditConflict: '正在编辑另一条消息，请先放弃编辑',
    queueEditGone: '原消息已不在队列',
    queueEditPeekFailed: '取回原文失败：{msg}',
    queueEditDelivered: '原消息已投递，修改内容已作为新消息发送',
    queueEditCancelled: '原消息已撤销，修改内容已作为新消息发送',
    queueEditNotFound: '原消息已不在队列，修改内容已作为新消息发送',
    queueEditUnconfirmed: '原消息投递状态未确认，修改内容已作为新消息发送',
    queueEditBusy: '原消息正在投递，请稍后重试；修改内容已作为新消息发送',
  },
  message: {
    copy: '复制',
    working: '工作中',
    worked: '已工作',
    inProgress: '（进行中）',
    expandReasoning: '展开推理',
    collapseReasoning: '收起推理',
    expand: '展开',
    collapse: '收起',
    // [system-notice-rendering-upgrade U3] 展开块内滚动信息条与展开按钮（BlockScrollBox 消费，U7）：
    // 行区间含单位词（'{from}–{to} / {total} 行'）；展开态专用「展开全部」——既有 expand 键
    // 无「全部」语义（收起态复用 collapse，不另立键）
    blockScrollLines: '{from}–{to} / {total} 行',
    blockScrollExpandAll: '展开全部',
    // 过程块（第三族）header 前缀与细节条：前缀是「块类型标记」，细节条是技术统计
    thinkingBlock: '思考',
    // N6 思考行时长（ui-optimize-unified 决策 8）：摘要行尾槽「持续了 Ns」，mono dim，
    // duration 由 ThinkingBlock.startTime/endTime 差推导（缺值不渲染本段）
    thinkingDuration: '持续了 {duration}',
    subagent: '子代理',
    metaLines: '{n} 行',
    metaChars: '{n} 字符',
    metaCharsK: '{n}K 字符',
    imagePlaceholder: '图片缓存已满',
    imagePlaceholderDetail: '该会话图片缓存已达上限（64MB），历史图片仍可见，新图片显示占位',
    imageUnavailable: '图片不可用',
    forkAsk: 'fork 提问（在新分支追问，与主线隔离）',
    forkFailed: 'fork 后台失败：{error}',
    handoffAsk: '交接并备注（输入内容将作为新 session 的首条消息）',
    handoffFailed: '交接失败：{error}',
    handoffAbortFailed: '取消交接失败：{error}，交接仍在进行中。',
    editReplace: '编辑（替换并重新发送）',
    // [U5 消息撤回 D6/D2 附带裁决] 撤回按钮 tooltip（默认态 + 生成中置灰态）
    revoke: '撤回（回到发送前，原文回草稿）',
    revokeGenerating: '生成中，停止后可撤回',
    editAfterReplace: '编辑后替换并重新发送',
    cancel: '取消',
    viewCommandDoc: '查看命令文档',
    compressing: '压缩中',
    autoCompressing: '正在自动压缩上下文',
    // [system-notice-rendering-upgrade U3] 压缩中「待发 N」chip（ActivityStrip 消费，D4；
    // 形态从副文案长句变 chip，计数口径不变）
    compactingQueueChip: '待发 {count}',
    // [u4d-truncated-ui] 历史预算截断顶部条（loadMore 已被 loadEarlier 取代退役）
    loadedRecentTurns: '已加载最近 {count} 轮',
    loadEarlier: '加载更早',
    // [2026-10-15 pill 化] 续载进度文案：比 common.loading「加载中…」更说清在干什么
    // （顶部条 pill 的 loading 态；自动续载与手点共用同一状态位）
    loadingMore: '正在续载…',
    // [u8-pi-respawn] pi 崩溃恢复提示条（D7 / T4 文案）
    respawnPending: '会话引擎异常退出，正在自动恢复…可继续发消息，恢复完成后送达',
    respawnRestored: '会话引擎已从崩溃中恢复。中断的回合未保留；崩溃时进行中的后台任务与子代理已终止、不会自动恢复。可继续发消息。',
    respawnFailed: '引擎恢复失败，点此重试或新建会话',
    respawnFailedHint: '多次自动恢复未成功',
    respawnRetry: '重试恢复',
    respawnRetryFailed: '恢复失败，请稍后重试或新建会话',
    dispatching: '思考中…',
    waitingResponse: '等待响应',
    railInProgress: '进行中…',
    // [RD-2#1 渲染错误边界] 单条渲染失败占位行 + 重试入口；全局渲染异常上屏 toast
    itemRenderFailed: '本条渲染失败',
    itemRenderRetry: '重试',
    renderErrorToast: '界面渲染出现异常，已记录日志',
    // [chat-flow-consistency 缺陷 3/7] liveOnly 提示行文案（core 键注入，消费点 =
    // effects/notice-text.ts configureChatNoticeText 注入）
    chatNotice: {
      stoppedBeforeStart: '已停止：回复尚未开始',
      truncatedMaxTokens: '回复因达到长度上限被截断',
      truncatedContentFilter: '回复因内容过滤被终止',
    },
    // [RD-3#7] toast 在列上限溢出折叠摘要（droppedCount 的 UI 消费方）
    toastDropped: '还有 {count} 条通知未显示',
    toastDroppedDismiss: '关闭折叠通知提示',
    startConversation: '开始对话，或从左侧选择一个会话',
    scrollToBottom: '回到最新',
    // [system-notice-rendering-upgrade U3] 压缩完成行拆两段（D3）：主文案只留短语，
    // tokens 从文案拆出为钉右 mono meta（compactedTokens 去括号）
    compacted: '已压缩上下文',
    compactedTokens: '{tokens} tokens',
    // [chat-flow-consistency U9 / S6] 压缩摘要悬停详情标题（SystemNotice compaction 分支，
    // body = AI 生成的上下文摘要全文，附复制按钮）
    compactionSummaryLabel: '压缩摘要',
    // [chat-flow-consistency U9 / S2] 交接回合呈现：handoff turn 的固定 prompt（内容 ===
    // HANDOFF_PROMPT_TEMPLATE）折叠为系统行「交接指令（内部）」，原文进悬停详情；
    // 其后 assistant 回合（交接文档）在 TurnMeta 挂标签
    handoffInstruction: '交接指令（内部）',
    handoffInstructionLabel: '指令原文',
    handoffDocTag: '交接文档',
    branchCreated: '已创建分支（自 {from}）',
    branchCreatedNoFrom: '已创建分支',
    // [chat-flow-v2 G8] 模型切换行主体短语（SystemNotice modelSwitch 分支）；前后模型 id
    // 走钉右 mono meta（previous → next，技术串不进文案键）
    modelSwitchRow: '已切换模型',
    thinkCount: '思考 ×{count}',
    toolCount: '工具 ×{count}',
    // [u3 remove-turn-progress-bar] TurnMeta 已生成 token 数（TurnMeta.vue，设计 §2.1/§2.4；
    // 2026-09 口径改 token：整 turn 全部 LLM 调用的 usage.outputTokens 之和，不估算）
    generatedTokens: '已生成 {tokens} tokens',
    traceFailed: '含 {count} 次失败',
    // 过程卡卡头计数（chat-flow-v2）：步数 = 「{count} 步」；失败分句复用 traceFailed
    // （「含 M 次失败」），不另开键——语义域同属失败计数句式。
    // 工具类型词：进行中活动 chip 显示「此刻在做什么」时用（类型表内工具按类取名）。
    runGroupSteps: '{count} 步',
    runGroupExplore: '探索',
    runGroupEdit: '改动',
    runGroupExec: '执行命令',
    // [process-aggregate] 过程卡文案：卡头主词 / 运行态词（悬停浮层与思考行共用）/
    // 工具步行失败标记 / 悬停浮层完成态词。失败计数句式复用 traceFailed、
    // 思考词复用 thinkingBlock（语义域同源，不另立第二套键）——重试标记键不登记：
    // 终态③裁决默认不渲染重试标记（无结构判定源），键的需求方 = 0。
    aggProcessLabel: '过程',
    // mobile 密度聚合头主词（mobile-ui-next §9.2.3 / 原型 .process-head「本轮过程 · N 步」）：
    // 桌面保持「过程」单源不动，mobile 档另立键——桌面 DOM 字节不变红线（chat-density 快照）
    aggProcessLabelMobile: '本轮过程',
    aggGroupRunning: '进行中',
    aggRowFailed: '失败',
    // [auto-retry-aggregate 方案 A] 自动重试行族：卡头中性徽标（含 N 次重试）/ live 重试中
    // warn 胶囊（色系同 panel.retryIndicator.retrying，分组不同故另立键）/ 展开区 retry 行的
    // 短语与状态字 / 悬停浮层标题。retryOmitted 的中间失败不再作红字正文块，完整 error 原文
    // 由 retry 行悬停浮层承载。
    aggRetryBadge: '含 {count} 次重试',
    aggRetryOngoing: '重试中',
    aggRetryRowLabel: '自动重试',
    aggRetryRowRecovered: '已恢复',
    aggRetryDetailTitle: '重试尝试失败详情',
    // [chat-log perf-batch P4] 思考块流式期进度 chip 的字符数后缀（正文按需拉取，未点开时
    // 它是思考块唯一的可见反馈）
    thinkingProgressChars: '字',
    // 流式期未闭合代码块的尾部视窗提示（超过上限只呈现最后 N 行，完成后完整显示）
    streamingFenceTruncated: '前 {n} 行已到达，完成后完整显示',
    // 无详情宿主（MF-12）：移动壳无右抽屉，过程卡成员行转显式禁用态时的悬停提示
    aggToolRowNoDetail: '移动端暂无详情入口',
    // 过程卡窗口滚动提示（chat-flow-v2）：进行中贴底时写「更早 N 条」、上滚后写「回到最新」；
    // 落成后从第一条读起时写「下面还有 N 条」、滚到底后写「回到开头」
    procTapeEarlier: '更早 {count} 条',
    procTapeBelow: '下面还有 {count} 条',
    procTapeToTop: '回到开头',
    // 过程卡卡头计数（chat-flow-v2）：思考数
    procThinkCount: '思考 {count}',
    // 过程卡活动 chip：最后一个步骤已结束、回合仍在进行（等模型响应）时的类型词
    procChipThinking: '思考中',
    aggStatusDone: '已完成',
    // [process-aggregate] 单步详情抽屉（u-detail-drawer 装配）：抽屉标题（壳缺省与工具名
    // 后缀共用一词）/ 运行中注记 / 参数与输出小节标题。状态词复用上面三键
    // （aggGroupRunning/aggRowFailed/aggStatusDone），不另立第二套状态词。
    aggDetailTitle: '详情',
    aggDetailStillRunning: '仍在执行',
    aggDetailParams: '参数',
    aggDetailOutput: '输出',
    aggDetailMatches: '匹配',
    // toolCall tab 面板（renderer ToolCallDetailPanel，方案 A 检视器；2026-11-28 过程卡单步详情进右抽屉）
    aggDetailDiff: '差异',
    aggDetailContent: '内容',
    aggDetailResult: '结果',
    aggDetailRendered: '渲染',
    aggDetailSource: '源码',
    aggDetailLines: '{count} 行',
    aggDetailPrev: '上一步',
    aggDetailNext: '下一步',
    aggDetailMissing: '未找到该工具调用',
    aggDetailMissingHint: '会话已重载，或该步骤不在当前消息里；回到过程卡重新点击',
    // [tool-detail-rich] 工具展开富渲染标签（renderer ToolDetailRenderer 消费）：
    // write 懒加载 git diff 后的二分标注——空 patch = untracked = 新文件；非空 = 相对 HEAD 的累计差异。
    toolDetailNewFile: '新文件',
    toolDetailGitDiff: '相对 git HEAD',
    toolDetailDiffLoading: '加载 diff…',
    bashCancelled: '已取消',
    bashTimeout: '已超时',
    bashOutputTruncated: '输出已截断',
    bashNoOutput: '（无输出）',
    bashNoContext: '不进上下文',
    bashCancel: '取消',
    bashUnknownCommand: '(未知命令)',
    // [notice-family-phrase-detail 2026-09-18 方案 A] background-bash 行短语化：主体只留终态短语
    // （完成/失败/超时），命令原文移入悬停详情（HoverCard，只读 + 复制）；「后台」chip 随短语
    // 语义并入退役（bashBackgroundChip 键已删）。bashCancelled/bashTimeout 仍由 BashOutputBlock 消费
    bashFinished: '后台命令已完成',
    bashFinishedFailed: '后台命令执行失败',
    bashTimedOut: '后台命令已超时',
    // [notice-family-phrase-detail] 悬停详情面板标题（SystemNotice 结构化行 + ActivityStrip 执行行共用）
    bashCommandLabel: '完整命令',
    noticeDetailLabel: '通知全文',
    // [card-09-2] 跨会话 agent 文本（send_to_session）：来源短语只承载有界来源标注，
    // 完整原文（message.content，与 LLM 上下文同文）进悬停详情，不挤进行内把横线压塌。
    crossSessionSend: '来自会话 {source} 的 agent 消息',
    crossSessionSendDetailLabel: '消息原文',
    // [system-notice-polish 2026-11-29] smart-context 用户行（结构化 details → ui 组装）：
    // 主体恒为有界短语，数字进 mono meta，细则进悬停详情。为什么在 ui 侧：扩展只交事实
    // （tokens/percent/档位/触发时刻/原因），短语需要 i18n，两条文案源会产生漂移。
    smartContextThreshold: '上下文接近上限',
    smartContextThresholdLabel: '用量与建议',
    smartContextUsage: '触发时刻已用 {usage}（{percent}）',
    smartContextTierOrdinal: '已越过第 {ordinals} 档（共 {total} 档）· 阈值 {thresholds}',
    smartContextFiredAt: '触发 {time}',
    smartContextCompactionFailed: '压缩未完成',
    smartContextCompactionPaused: '压缩未完成，自动压缩已暂停',
    smartContextHalted: '已暂停',
    smartContextFailureLabel: '失败原因与恢复',
    smartContextCompactionBusy: '压缩进行中',
    smartContextCompactionNotStarted: '压缩未启动',
    // 四类用户 source 之外的中性短语（S-3：agent 注入 / 结果回执 / 落盘信号 / 第三方 source
    // 不猜语义，只报「这是条上下文通知」）
    smartContextGeneric: '上下文通知',
    // [system-notice-rendering-upgrade U3] 边界行拆主/从两段（D5，U6 消费）：计数主文案 +
    // 「已继续处理」从文案。值不带前导点——点号由消费侧按「有主文案才加」条件渲染
    // （设计 D5「无主文案时不带前导点」，分离号与文案两段）
    turnTriggerBgNotifySummary: '{count} 个后台任务完成',
    turnTriggerBgNotifyContinued: '已继续处理',
    // [system-notice-rendering-upgrade U6] 边界行失败分句（D5「· M 失败」，Turn.vue 消费）：
    // 专用键不复用 traceFailed（「含 {count} 次失败」属聚合块失败计数句式，两者语义域不同）
    turnTriggerBgNotifyFailed: '{count} 失败',
    // [bg-notice-fold] settle 收纳后轮头行折叠标签：按类型
    // 分段（发生序去重，「·」连接，耗时沿用 elapsed 段单数字）。托管会话为第四成员，折叠词
    // 待用户裁决（spec §6），暂按 fold-into-meta demo 提案值落地
    noticeFoldedBash: '已处理后台任务',
    noticeFoldedSubagent: '已处理 Subagent',
    noticeFoldedWorkflow: '已处理 Workflow',
    noticeFoldedManagedSession: '已处理托管会话',
    noticeFoldedQuotaWatch: '已处理额度守望',
    noticeFoldedSubagentGroup: '已处理 Subagent 组',
    // 折叠行失败词标（warn 色胶囊，不展开也可扫到异常终态）
    noticeFoldFailedTag: '{count} 项失败',
    // 类型词（解释卡词头 / 展开明细行类型列）
    noticeTypeBash: '后台任务',
    noticeTypeSubagent: 'Subagent',
    noticeTypeWorkflow: 'Workflow',
    noticeTypeManagedSession: '托管会话',
    noticeTypeQuotaWatch: '额度守望',
    noticeTypeSubagentGroup: 'Subagent 组',
    // 类型词解释卡词义（§3.5：一句词义 + 该类型汇总）
    noticeTypeDescBash: '后台命令：在你确认前已在后台启动的 shell 命令，完成时以通知到达，本轮结束时收进这条摘要。',
    noticeTypeDescSubagent: '后台子代理：独立运行的子代理任务，完成后汇报结果。',
    noticeTypeDescWorkflow: '后台 workflow：多步编排运行，完成后汇报整体结果。',
    noticeTypeDescManagedSession: '托管子会话：由主会话托管运行的子会话，终态以通知到达。',
    noticeTypeDescQuotaWatch: '额度守望：等待供应商额度窗口翻新的后台守望，等待结束或失败时以通知到达。',
    noticeTypeDescSubagentGroup: 'Subagent 组交付：同组全部成员落定后合并交付到产物文件，通知携带文件指针与每成员索引行。',
    // 解释卡该类型汇总（失败 K 仅在 K>0 时追加拼接）
    noticeTypeSummaryOk: '{total} 条 · 成功 {ok}',
    noticeTypeSummaryFail: '失败 {failed}',
    // 展开明细行状态词（bash 用 exit N 字面量；timeout 与非 bash 类型用词）
    noticeStatusSuccess: '成功',
    noticeStatusFailed: '失败',
    noticeStatusNeutral: '已取消',
    noticeStatusTimeout: '超时',
    // [W4 turn-attribution] bash 执行中瞬时行前缀（MessageStream.vue → ActivityStrip 行）
    executingBash: '正在执行',
    // [notice-family-phrase-detail 2026-09-18 方案 A] bash 执行行 elapsed meta——命令移入悬停
    // 详情后，行内保留计时观察维持执行期可见性
    executingBashElapsed: '已 {elapsed}',

    // ── 语音朗读（ai-voice-tts，key 消费方 = useTtsPlayer + TurnSummary 按钮态）──
    // toast 文案与设计 §5.4 失败表逐字对齐；title 四键 = 朗读按钮状态机（设计 §5.1）。
    speakTitle: '朗读',
    speakCancel: '取消',
    speakStop: '停止',
    speakStreaming: '回复生成中',
    speakEmpty: '没有可朗读的文本',
    speakTooLong: '文本过长（{count} 字符），暂不支持朗读',
    speakNotConfigured: '语音服务未配置',
    speakAuthFailed: '语音服务鉴权失败',
    speakQuotaExceeded: '语音合成额度不足',
    speakVendorError: '语音合成失败：{detail}',
    speakNetworkError: '语音合成请求失败：网络异常',
    speakFailed: '朗读失败，请稍后重试',
  },
  git: {
    commit: '提交',
    commitPlaceholder: '提交消息…',
    refresh: '刷新',
    stageAll: '暂存全部改动',
    unstageAll: '取消全部暂存',
    commitStaged: '提交暂存区',
    conflictBlock: '存在冲突，解决后才能提交',
    viewDiff: '查看 {path} 的差异',
    stage: '暂存',
    unstage: '取消暂存',
    pillClean: '干净',
    pillStaged: '已暂存',
    pillDirty: '有改动',
    pillConflict: '冲突',
    stagedTag: '已暂存',
    emptyClean: '工作区干净，新的修改会出现在这里',
    commitMessageRequired: '请输入提交信息',
    commitSuccess: '已提交 {count} 个文件',
    commitSuccessWithHash: '已提交 {count} 个文件 · {hash}',
    branches: '分支',
    currentBranch: '当前',
    unavailableTitle: 'Git 不可用，无法读取仓库状态',
  },
  quotaFloat: {
    // 对话流左侧套餐浮层（plan-quota-float）：全部 quota.enabled provider 的窗口用量
    //（pct=null 的窗口整格不渲染）
    title: '套餐额度',
    current: '当前',
    expand: '展开套餐面板',
    collapse: '折叠套餐面板',
    usedPct: '已用 {pct}%',
    fetchFailed: '额度查询失败',
  },
  context: {
    // 指标聚合入口（W3a 单图标聚合按钮；ui-optimize 决策 6 起对所有 fit 级常驻，hover 出容量+TTFT+速度+缓存四卡聚合页）title
    metricsAggregateTitle: '指标',
    capacity: '上下文容量',
    used: '已用',
    total: '总量',
    usageRate: '使用率',
    cacheHit: '缓存命中',
    unknown: '未知',
    noCodingPlan: '无 Coding Plan',
    configureCodingPlan: '配置',
    // coding-plan 额度查询（ContextCapacityCard + useQuotaDisplay）
    quotaQuerying: '查询中…',
    noQuotaData: '暂无额度数据',
    noCodingPlanData: '无 Coding Plan 数据',
    refresh: '刷新',
    refreshing: '…',
    queryFailed: '查询失败：{error}',
    // quota 失败 reason 简短文案（A2-4，quotaFailReasonText 映射；恢复指引长文案在 settings.providerEdit）
    quotaFailUnauthorized: '凭证可能已过期',
    quotaFailNetwork: '网络异常或服务不可用',
    quotaFailNoSubscription: '未检测到有效订阅',
    quotaFailParse: '额度响应解析失败',
    quotaFailNotConfigured: '未配置 Workspace，请在设置中填写后重试',
    quotaFailNoCredential: '未找到可用凭证，请到设置页检查额度查询配置',
    // 2026-10-18：Cookie 粘贴格式无效（无 name=value 对）——与「会话失效」分流：
    // 恢复动作是换复制路径重贴，不是重新登录。
    quotaFailCookieInvalidFormat: 'Cookie 格式无效（未解析出 name=value）——请在 DevTools → Network 选中任一请求，复制请求头里的 Cookie 整串',
    // RT-7#7：凭据文件读取失败（读盘/锁异常，非「没有凭证」）——指引用户查文件而非重填
    quotaFailCredentialUnavailable: '凭据文件读取失败，请检查磁盘与文件权限后重试',
    // RT-7#4：凭据形态不支持（! command 前缀 / 环境变量未定义）
    quotaFailCredentialUnsupported: '凭据形态暂不支持，请改用明文 API Key',
    window5h: '5h',
    windowWeek: '本周',
    windowMonth: '本月',
    timeAgoNow: '刚刚更新',
    timeAgoMinutes: '{n} 分钟前更新',
    timeAgoHours: '{n} 小时前更新',
    timeAgoDays: '{n} 天前更新',
    resetRemainingDays: '剩{d}d{h}h',
    resetRemainingHours: '剩{h}h{m}m',
    resetRemainingMinutes: '剩{m}m',
    resetRemainingSoon: '<1m',
    resetEmpty: '--',
    // composer-gen-stats 双触发器（D5）
    genStatsSpeedTitle: 'TOKEN 速度',
    genStatsCacheTitle: '缓存命中率',
    genStatsCurrent: '本次',
    // 「本次」label 的 hover 补句（C4）：current 无窗口过滤且为会话私有样本（本会话最近一次请求）
    genStatsCurrentNote: '本会话最近一次请求的记录',
    genStatsCurrentReq: '本次请求',
    genStatsDayShort: '今日加权（此模型）',
    // 分布矩阵（2026-10-24 用户裁决）：5 统计量列 × 3 窗口行。列头只写一次，
    // 行头只写窗口名——同一尺寸下信息量比「每窗口一行单值」高一个量级。
    genStatsColAvg: '平均',
    genStatsColP50: 'P50',
    genStatsColP99: 'P99',
    genStatsColP99Note: '最近秩百分位：样本不足 100 次时 P99 等于最大值（不插值，如实呈现）',
    genStatsColMax: '最大',
    genStatsColMin: '最小',
    genStatsWindowDay: '今日',
    genStatsWindowD7: '7 天',
    genStatsWindowD30: '30 天',
    genStatsSpeedNote: '「本次」为本会话最近一次请求；今日/7 天/30 天为该模型跨会话累计，逐请求速度的五量分布（等权平均，非按耗时分摊）；按单次 LLM 请求耗时计算，不含工具执行时间',
    genStatsCacheNote: '「本次」为本会话最近一次请求；今日加权为该模型跨会话累计；cacheRead ÷ (input + cacheRead + cacheWrite)；模型不支持缓存时显示「—」',
    // 归因降噪（2026-09-19 D-A）：预期内 0% 的成因文案——三值均非故障，以中性色呈现
    genStatsCacheMissColdStart: '首次请求',
    genStatsCacheMissIdle: '空闲过期',
    genStatsCacheMissCompaction: '压缩重建',
    genStatsCacheMissColdStartNote: '会话首个请求，缓存尚未建立（预期内未命中）',
    genStatsCacheMissIdleNote: '距上次请求已空闲 {duration}，provider 缓存已过期（预期内未命中）',
    genStatsCacheMissCompactionNote: '上下文压缩后前缀重建，本次请求必然未命中（预期内）',
    // [RD-2#6] idle-expiry 而 idleMs 缺失：时长未知不伪装成测量值（null=无数据/0=真值，D4）
    genStatsCacheMissIdleNoteUnknownDuration: '距上次请求空闲时长未知，provider 缓存已过期（预期内未命中）',
    // [RD-2#7] runtime 领先 renderer 的协议漂移（未知 reason）→ 通用文案兜底（default 分支 + warn）
    genStatsCacheMissUnknown: '缓存未命中',
    genStatsNoData: '暂无数据',
    // composer-genstats-ttft TTFT 卡（U4）。[HISTORICAL] 原有 genStatsTtftDay/D7/D30 三个
    // 「今日 p50（此模型）」式行 label，随分布矩阵（2026-10-24）退役——窗口名走共用
    // genStatsWindowDay/D7/D30，统计量名走共用 genStatsCol*，两侧语义不再需要专属键
    genStatsTtftTitle: '首字延迟 TTFT',
    genStatsTtftNote: '「本次」为本会话最近一次请求；今日/7 天/30 天为该模型跨会话累计，逐请求延迟的五量分布；P50 是典型体验、P99/最大是尾部体感（重尾分布下两者会明显背离）；「请求发出 → 首个输出 token 到达」的延迟，按单次 LLM 请求计算，不含工具执行时间',
  },
  sideDrawer: {
    title: '侧边抽屉',
    close: '关闭',
    noTerminal: '暂无终端输出',
    terminalHint: 'extension 推送 terminal widget 后显示实时输出',
    noBrowser: '暂无浏览器预览',
    browserHint: 'extension 推送 browser widget 后显示预览',
    noGit: '当前目录非 git 仓库',
    gitHint: '在 git 仓库内打开 session 后可查看状态并暂存/提交',
    noDoc: '未选择命令',
    docHint: '点击用户气泡中的命令 chip 查看命令/skill 文档',
    noFileSelected: '未选择文件',
    detailHint: '点击侧栏文件树中的文件预览内容',
    tabTerminal: '终端',
    tabBrowser: '浏览器',
    tabGit: 'Git',
    tabFiles: '文件',
    tabSubagent: '子代理',
    noSubagent: '未选中子代理',
    subagentHint: '点击对话中的子代理块查看详情',
    subagentReadonly: '只读 · 子代理为后台任务，无输入区',
    subagentCoarseHint: '{engine} 引擎：运行中（该引擎不支持实时流，结束后可查看完整对话）',
    subagentNoOutcome: '（无结果记录）',
    subagentStopReason: '上一轮为什么停（停因词，仅展示）',
    subagentLoadFailed: '加载失败',
    subagentRetry: '重试',
    unreadMessages: '抽屉打开期间有 {count} 条新消息',
    // 后台命令 tab（background-task-sidebar-view D5：drawer bashTask 详情）。
    // 术语裁决（设计 §1）：用户可见命名一律「后台命令」，与 subagent 的「后台任务」区分。
    // 入口提示（2026-09-16 回写）：入口唯一化后的列表承载 = composer 任务托盘的「后台命令」面板
    // （原侧栏 L2 视图已退役，设计 composer-task-tray.md D10/D11——已删除，git 可追溯）。
    tabBashTask: '后台命令',
    noBashTask: '未选中后台命令',
    bashTaskHint: '在 composer 工具条的任务托盘中打开「后台命令」面板，点击任务查看详情',
    bashTaskStatusRunning: '运行中',
    bashTaskStatusEnded: '已结束',
    bashTaskCommandTitle: '命令',
    bashTaskOutputTitle: '输出',
    bashTaskKVProcess: '进程',
    bashTaskKVStarted: '开始时间',
    bashTaskKVDuration: '运行时长',
    bashTaskKVExit: '退出码',
    bashTaskKVReason: '终止原因',
    bashTaskKVOutput: '输出',
    bashTaskOutputTailOnly: '仅显示尾部',
    bashTaskOutputFull: '全量',
    // subagent-model-switch §7.1（U1）：subagent / workflow run 执行模型切换。
    subagentOverrideBadge: '用户覆盖中',
    subagentModelSwitchTitle: '切换此子代理的执行模型（无活跃进程时记账，下次执行生效）',
    subagentModelActual: '当前实际使用模型：{model}',
    // 嵌套两层（叶键 = SubagentModelSource 值域）：消费点 useSubagentModel.ts 动态拼
    // `panel.sideDrawer.subagentModelSource[Title].${source}`，扁平键形态解析不到
    subagentModelSource: {
      explicit: '派发指定',
      frontmatter: 'agent 声明',
      preference: '偏好缺省',
      default: '引擎缺省',
    },
    subagentModelSourceTitle: {
      explicit: '派发时显式指定了模型（task 参数）',
      frontmatter: '模型来自 agent .md frontmatter 声明',
      preference: '未显式指定——由 settings 偏好（per-engine 默认模型）补缺',
      default: '未指定模型——由引擎自身缺省解析',
    },
    modelSwitchFailed: '切换模型失败：{msg}',
    bashTaskExitCode: 'exit {code}',
    // reason 五态（D6-en：killed = UI 代杀经 intent 读回；process-exit = 属主 pi 进程退出）
    bashTaskReasonNatural: '自然退出',
    bashTaskReasonTimeout: '超时终止',
    bashTaskReasonKilled: '手动终止',
    bashTaskReasonProcessExit: '进程退出',
    bashTaskReasonOrphaned: '孤儿回收',
    bashTaskOutputUnavailable: '输出不可用（文件已清理）',
    bashTaskOutputEmpty: '暂无输出',
    // D5：truncated 回执消费——输出超字节窗口（默认 32KB）提示仅显示尾部
    bashTaskOutputTruncated: '输出超过 32KB，仅显示尾部',
    bashTaskCopyCommand: '复制命令',
    bashTaskCopyOutputFile: '复制输出文件路径',
    bashTaskCopied: '已复制',
    bashTaskKill: '终止任务',
    bashTaskKillConfirm: '确认终止',
    bashTaskFootFollow: '输出跟随文件尾部',
    bashTaskFootConfirmHint: '再次点击确认终止该后台命令',
    bashTaskFootEnded: '任务已结束 · {reason}',
    bashTaskKilledToast: '已终止后台命令',
    // kill 回执分支④⑤ toast（设计 §3.1 失败路径原文）
    bashTaskAlreadyExited: '任务已结束',
    bashTaskIdentityUnverifiable: '无法验证进程身份，已拒绝终止（宁不杀勿误杀）',
    bashTaskWriteFailed: '操作未生效（数据写入失败），请重试',
    // 传输层失败（WS 断开/超时，非 D6 矩阵回执）：终止指令未送达，不静默（C-proc-21）
    bashTaskKillNotDelivered: '终止指令未送达（连接中断），连接恢复后可重试',
    // trace tab（session-trace 一级 tab：选中 trace 条目的详情页；未选中走空态 fallback）
    tabTrace: 'Trace',
    noTraceEntry: '未选中条目',
    traceHint: '切换到 Trace 视图后点击条目查看详情',
    // toolCall tab（过程卡单步详情载体，2026-11-28 用户裁决：进右抽屉 tab 不走浮层；未选中走空态 fallback）
    tabToolCall: '工具调用',
    noToolCall: '未选中工具调用',
    toolCallHint: '在对话流的过程卡中点击某个步骤查看详情',
  },
  browserPane: {
    overlayTitle: '浏览器',
    overlayClose: '关闭',
    createFailed: '内置浏览器打开失败',
    back: '后退',
    forward: '前进',
    reload: '重载',
    openExternal: '在系统浏览器打开',
    loadFailed: '无法加载页面',
    retry: '重试',
    empty: '在对话中点击链接以打开',
    urlPlaceholder: '输入网址或搜索',
    copyUrl: '复制链接',
    loginRequired: '此页可能需要登录',
    loginHint: '内嵌浏览器无法保持登录态，请在系统浏览器中打开',
    guideHint: '链接现在在此处打开，不会跳出应用',
  },
  terminal: {
    sendToAI: '发给 AI',
    writeRpcFailed: '终端命令发送失败：{error}',
    writeFailed: '终端输入可能丢失：{message}',
    queueDropped: '终端待写队列已满，已丢弃 {count} 条最早的命令',
    // RD-5#2：PTY spawn 失败 inline 错误条（复用 FileView error 态范式）
    spawnFailed: '终端启动失败：{error}',
    retry: '重试',
    // dmg-r1-4：kill RPC 通道类失败（非 unknown_terminal_id）——PTY 仍在运行，用户可见反馈
    closeFailed: '终端 {message} 关闭失败，实例仍在运行',
    toggle: '开关终端',
    // terminal-multi-instance §3.1：实例切换条（TerminalInstanceBar，head 一行形态）
    instanceName: '终端 {seq}',
    instanceCreate: '新建终端',
    instanceClose: '关闭终端',
    instanceCloseDisabled: '最后一个实例不可关闭',
    instanceEmpty: '暂无终端实例',
    collapse: '收起终端区',
  },
  mermaid: {
    rendering: '图表渲染中…',
    zoomIn: '放大',
    zoomOut: '缩小',
    fitWindow: '适应窗口',
    originalSize: '原始大小',
    renderFailed: '图表渲染失败',
    viewSource: '查看源码',
    copySource: '复制源码',
    clickToZoom: '点击放大',
    close: '关闭',
    fullscreenTitle: 'Mermaid 图表全屏查看',
    fullscreenDesc: '使用缩放控件查看 Mermaid 图表详情。',
  },
  // html-preview fence 内联预览容器（chat-html-support §6.3 D3，v16 形态变更；降级原因码一一对应）
  artifact: {
    comments: '评论',
    empty: '暂无产物',
    emptyHint: '等待 agent 登记或写入产物',
    loading: '加载产物中…',
    renderFailed: '渲染失败：{reason}',
    unavailable: '产物不可用',
    noRenderer: '无渲染器：kind={kind}',
    bridgeUnnegotiated: '尚未协商',
    autoRefreshFailed: '自动刷新失败，可手动重拉',
    refresh: '刷新',
    commentMode: '评论模式',
    commentModeUnavailable: '产物桥未协商，评论拾取暂不可用',
    pickFailed: '组件拾取失败（{reason}），已退出评论模式',
    sendToAgent: '发送给 agent',
    switchArtifact: '切换产物',
    draftPlaceholder: '写下评论…',
    submit: '提交',
    cancel: '取消',
    noComments: '暂无评论',
    agentNoResponse: 'agent 未响应',
    orphanGroup: '孤儿评论',
    orphanUnknown: '状态未知',
    openBench: '评审台打开',
    deliveryReason: '原因：{reason}',
    executeError: '评论操作失败（{code}）：{recover}',
    badge: {
      pending_send: '待发送',
      resolved: '已解决',
      needs_review: '待复核',
      delivering: '投递中',
      awaiting_response: '待响应',
      delivery_rejected: '投递被拒',
      delivery_cancelled: '已取消',
    },
    action: {
      resend: '重发',
      resolve: '标记解决',
      accept: '采纳',
      reopen: '重新打开',
    },
    anchor: {
      current: '当前',
      outdated: '基于旧版本',
      stale: '模糊匹配',
      lost: '未找到锚点',
    },
  },
  htmlPreview: {
    // 源码 | 预览切换（默认预览）+ 刷新 + 收起/展开（高度上限切换）
    tabPreview: '预览',
    tabSource: '源码',
    refresh: '刷新',
    expand: '展开',
    collapse: '收起',
    // 全屏预览（Dialog 内 iframe 占满视口）
    fullscreen: '全屏预览',
    fullscreenTitle: 'HTML 全屏预览',
    fullscreenDesc: '全屏查看 HTML 文件内容。',
    closeFullscreen: '关闭全屏预览',
    // URL 解析在途（artifactUrlOf 链路：readBinary → 缓存落盘 → loopback URL）
    loading: '加载预览…',
    // 源码态读取失败（deps.readArtifact reject → 错误占位 + 重试）
    sourceLoadFailed: '源码读取失败',
    // 预览加载失败（未映射原因兜底：通道不可用 / 写盘失败 / 网络失败等）
    loadFailed: '预览加载失败',
    // 路径非法：fence 内容 trim 后为空或含换行（单条路径语义）
    invalidPath: '路径非法',
    // 无法解析路径：相对路径 + resourceBaseDir / session cwd 皆缺（不静默猜基准）
    unresolvedPath: '无法解析路径',
    notFound: '文件不存在',
    isDir: '路径是目录',
    // 产物边界（白名单退役后的统一准入 = 票据 + 会话树归属）：会话外路径
    outOfScope: '不可预览（不在该会话产物内）',
    // 无法定位所属会话（sessionId 缺失，归属通道不可用）
    noSession: '无法定位所属会话',
    // 产物超过单文件大小上限（端点/通道显式拒绝）
    tooLarge: '产物过大，无法预览',
    // 权限不足（主机侧 EACCES/EPERM 拒绝读取）
    permissionDenied: '无读取权限',
    // 目标是非常规文件（FIFO/socket/device，不支持字节读）
    unsupportedFile: '目标不是常规文件，无法读取',
  },
  modelSelect: {
    noModel: '暂无可用模型，请先在设置中导入凭据或配置供应商',
    switchModel: '切换模型',
    searchPlaceholder: '搜索模型…',
    noMatch: '无匹配模型',
    placeholder: '\u2026',
    // 模型弹层行尾「默认」标签（demo .pt）：命中 config.defaults.defaultModel 的行显示
    defaultTag: '默认',
    // 模型路由组标题（U6）：聚合 provider 组在选择器的分组文案（i18n 定稿键——数据侧
    // providerName 是 runtime 固定中文，显示侧按 locale 出文案）
    routeGroupTitle: '模型路由',
    // 模型路由行尾徽标（U6/GL2）：路由条目与物理模型可区分
    routeBadge: '路由',
    // 路由行命中端点展示（M3 联动）：路由条目此刻按**条件**求值命中的端点名（行尾「条件命中 → 端点」）。
    // 口径限定（dmg-r1-1）：只覆盖时间窗 × 额度两维条件，不含 burnt 软避让——后者是 pi 侧
    // 选择层重排（状态持久化于 pi session，renderer 无通道可见），burn 存活期徽标 ≠ 实际路由端点。
    routeHitNow: '条件命中 → {name}',
    // 路由行此刻无命中（M3 联动）：路由定义在但条件全不满足
    routeNoHitNow: '路由 · 此刻无命中',
    // 模型聚合入口（W3a 单图标聚合按钮，click 出模型列表+思考档位）title
    modelThinkingAggregateTitle: '模型 · 思考等级',
  },
  thinkingLevel: {
    title: '思考级别',
    placeholder: '\u2026',
  },
  command: {
    title: '命令',
    builtin: '内置',
    noDescription: '该命令无详细描述',
    noDocBody: '该 skill 无文档正文',
    // [RD-2#3] SKILL.md 读取失败（两路守门均拒绝/IO 异常）显式失败态，区别于「无文档正文」空态
    loadFailed: 'SKILL.md 读取失败：',
    openDir: '打开所在目录',
    revealFailed: '打开目录失败',
    path: '路径',
    commandType: '扩展命令',
    builtinCommand: '内置命令',
    compactDesc: '压缩会话上下文',
    noFullDoc: '无完整文档（仅 description）',
    metaName: '名称',
    metaDesc: '描述',
    frontmatter: 'FRONTMATTER',
    copyFrontmatter: '复制 frontmatter',
    copyField: '复制 {key}',
    expand: '展开',
    collapse: '收起',
    // 四符号体系（@ subagent 浮层）
    newSubagent: '＋ 新建 subagent',
    newSubagentPlaceholder: '新任务',
    // skill 浮层已选项标记（多 skill 注入 D2）
    skillSelected: '已选',
    // $ file 浮层 landing cwd 路（D7）：截断 / 失败 / 无结果三态提示
    fileLoadFailed: '加载失败，点击重试',
    fileTruncated: '结果超过 5000 项已截断',
    fileNoResults: '当前目录无匹配文件',
    // 浮层 open 但无候选时的通用反馈行（键盘消费前提：每个 open 态都有可见行）
    loading: '加载中',
    noMatches: '无匹配项',
  },
  queueBubble: {
    pendingHint: '占用结束后发送',
    // [D1] 按占用类型分档的 hover 文案（小时级 bash 等长占用下「等什么结束」可操作）
    pendingHintCompacting: '等待上下文压缩完成后发送',
    pendingHintBash: '等待命令执行结束后发送',
    pendingHintHandingOff: '交接中，结束后投递',
    pendingHintSettling: '等待当前回合结束后发送',
    // 内核条目态文案（G3：每条未送达消息有明确形态与状态；failed 统一「发送未确认」——
    // 结果未确定（断连/受理失败两成因共用上界口径），行=状态、错误气泡=事件详情分层）
    stateQueued: '排队中',
    stateDelivering: '投递中',
    stateFailed: '发送未确认',
    cancelQueued: '撤销排队',
    cancelUnavailable: '消息已投递，无法撤销',
    cancelUnavailableWithReason: '无法撤销：{reason}',
    cancelFailed: '撤销失败：{msg}',
    // 撤销成功后的回草稿失败分型（失败域各自留痕：RPC ≠ 回草稿 ≠ 契约缺文本）
    restoreDraftFailed: '已撤销，但恢复到输入框失败：{msg}',
    restoreContentMissing: '消息已撤销，但原文未能取回——请重新输入',
    retry: '重试发送',
    // failed 行判重说明（行 hover title 第二行：重试入口不重复投递的保证，Q6）
    retryDedupHint: '点重试会自动判重，不会重复投递',
    retryFailed: '重试失败：{msg}',
    // 批量重试（Q5）；region 标签（堆叠区 aria-label，含条目计数）
    retryAll: '重试全部失败项',
    regionLabel: '排队消息 · {n} 条',
    // ✎ 编辑（chat-flow-consistency D6：peek 预填 + 锚定登记，全行可用含 failed——E7）
    editQueued: '编辑排队消息',
    // 编辑态提示条（锚定在册渲染；条目离场由帧驱动自动解除 → 提示条随之消失）
    editingBanner: '正在编辑排队消息 · 发送后原位替换',
    editingBannerAbandon: '放弃编辑',
    editingBannerAbandonHint: '解除保位并保留文本，可作为新消息发送',
  },
  contextChips: {
    removeFromContext: '从上下文移除',
  },
  changeset: {
    title: '变更集',
    generating: '生成中',
    // spec 状态词表（mobile-ui-next §9.2.3）：「待审阅」——审查语义中性词，桌面移动共用单源
    pendingReview: '待审阅',
    partiallyReviewed: '部分已审',
    resolved: '已完成',
    superseded: '已过期',
    viewDiff: '查看 {path} 的 diff',
  },
  forkNotice: {
    forkedPrefix: '已 fork 到后台',
    askedPrefix: '已在新分支提问',
    branchDone: '分支已完成',
    branchError: '分支出错',
    branchStopped: '分支已停止',
    view: '查看',
    viewBranch: '查看分支',
    dismiss: '关闭',
  },
  skillNotice: {
    // C5 补恢复动作：预算超限降级的可操作提示（减少 skill / 换大窗口模型）
    degradeBudget: '已按标记模式注入（预算超限），模型可自行读取 skill 文件；减少 skill 数量或切换更大窗口模型可恢复全文注入',
    degradeWindow: '窗口信息获取失败，已按标记模式注入',
    missing: 'skill {names} 不存在，已按原文透传',
    readFailed: 'skill {names} 读取失败，已按原文透传',
    malformed: 'skill 标记已损坏，已按原文透传',
    mappingUnavailable: 'skill 映射服务不可用，已按原文透传',
  },
  retryIndicator: {
    retrying: '重试中',
    autoRetrying: '正在自动重试',
    lastFailed: '上一次失败：{error}',
  },
  detail: {
    loading: '加载中...',
    cannotPreview: '无法预览此文件',
    binaryFile: '二进制文件',
    cannotShowDiff: '无法显示差异',
    truncated: '文件超过 1MB，已截断显示',
    showDiff: '显示 git diff',
    showPreview: '显示文件原始内容',
    loadFailed: '无法加载图片',
    noDiff: '无差异内容',
    // [RD-2#2] shiki 高亮失败显形降级（内容仍按原始行纯文本渲染）
    highlightFailed: '高亮失败，已降级纯文本',
    tabDiff: '差异',
    original: '原文',
    gitStatusTitle: 'Git 状态',
    emptyTitle: '未打开文件',
    emptyHint: '在 Git 面板点击文件，或从对话里的链接打开预览',
    outsideRepo: '仓库外',
    copyFilePath: '复制路径',
    injectFileRef: '加入文件引用到对话框',
    injectToNew: '引用到新对话',
    // [chat-html-support §6.9 D9] DetailPane 产物源码读取（localFile:read 白名单通道）真实失败原因
    // （cwd 通道兜底前的错误态文案；out_of_whitelist 不在此列——该原因落 cwd 通道兜底；
    // html 预览链已退出白名单通道，预览态原因由内联容器 panel.htmlPreview 承载）
    htmlReasonNotFound: '文件不存在',
    htmlReasonIsDir: '目标是一个目录',
  },
  panel: {
    sessionDead: '会话进程已退出',
    sessionDeadHint: '进程异常终止，对话不可继续。可尝试重新打开。',
    reopen: '重新打开',
    reopenFailed: '重新打开失败：{error}',
    sessionFileLost: '会话文件已丢失，无法恢复历史',
    deleteThisSession: '删除此项',
    // [crash-forensics-and-watchdog §3.3 D6 / u3b] 死态块导出诊断包入口按钮
    exportDiagnostics: '导出诊断信息',
    startConversation: '输入消息开始对话',
    selectSession: '选择左侧会话开始',
    taskFailed: '任务创建失败：{error}',
    // F7（remote-host-parity）：session.create 对不存在 cwd 显式报错的专属文案（error 含 runtime message 与目标目录）
    cwdNotFound: '所选目录在主机上不存在，未创建会话：{error}',
    sendFailed: '消息发送失败：{error}',
    // ── U4 模型/档位切换失败（model-switch-live-provider-sync §3.4 错误规格表）──
    // 4 个新码 + provider-aggregation 2 码（AGGREGATION_ROUTE_NOT_IN_SESSION /
    // AGGREGATION_EXTENSION_DISABLED，出处 provider-aggregation 设计 D1 ③/D9 ②）+ general；
    // 4 个既有透传码（SESSION_NOT_FOUND / MODEL_NOT_CONFIGURED /
    // RESTORE_FAILED / BUILTIN_EXTENSIONS_MISSING）走 general（toast 文本含后端 message）。
    modelSwitch: {
      general: '切换失败：{error}',
      sessionActivateFailed: '会话无法恢复，请在侧栏重新打开',
      modelNotFound: '该模型已不存在，请重新选择',
      providerCredentialMissing: '该 provider 未配置凭据，请到设置填写 API Key',
      engineModelMissing: '引擎未能加载该模型：已尝试自动刷新模型配置但仍失败，通常是 provider 配置有误，请到设置页检查该模型定义与 API Key',
      aggregationRouteNotInSession: '该模型路由在当前会话尚不可用（pi 在会话加载时注册路由），请新建会话后使用',
      aggregationExtensionDisabled: '模型路由扩展已被禁用，请在扩展管理中启用后使用',
      providerInstanceNotInSession: '该实例在当前会话尚不可用（新实例在会话加载时注册），请新建会话后使用',
    },
  },
  ambiguous: {
    title: '「{basename}」有 {count} 个匹配，选择要打开的文件',
  },
  trace: {
    viewChat: '对话',
    viewTrace: 'Trace',
    entriesCount: '共 {count} 条',
    inContextCount: '{count} 条在当前 context',
    compactionCount: '压缩 {count} 次',
    promptVersion: 'system prompt v{version}',
    promptNoTrace: 'system prompt 无留痕',
    chipAll: '全部',
    chipMessages: '消息',
    chipTools: '工具',
    chipSystem: '系统',
    chipLifecycle: '生命周期',
    chipBoundaries: '边界',
    searchPlaceholder: '搜索 trace 内容…',
    contextOnly: '仅当前 context',
    contextOnlyHint: '隐藏影子化与不进 context 的 entry——「模型此刻实际看到的上下文」视角',
    notInContext: '不进 context',
    notInContextBash: '不进上下文',
    shadowedHint: '已被压缩影子化（降透明显示，hover 恢复）',
    divider: '当前 context 边界 · 上方 entry 已影子化',
    emptyNotPersisted: 'session 尚未落盘（首条 assistant 回复到达后可见）',
    emptyNoRows: '暂无 trace entry',
    emptyFiltered: '当前过滤条件下无匹配行',
    // RPC 降级 banner（§3.1 失败路径：pi RPC 失败/非活跃 session 走文件直读，无实时增量）
    degradedFileSource: '来自磁盘文件（实时更新不可用）',
    // B11 条目清单截断降级（软上限停采后提示条目清单不完整，truncated 正交字段消费文案）
    truncatedLedger: '条目清单已达 5000 条上限，已停止追加',
    // SYSTEM 无留痕降级（§3.1：留痕包未装/被禁/旧 session——现取通道在常驻扩展，接线前按钮置灰）
    systemNoTraceHint: '无留痕（该时段留痕 extension 未启用）',
    systemFetchCurrent: '现取当前值',
    systemCurrentNotHistory: '当前值，非历史',
    // 现取结果/错误文案（§3.1 失败路径 C2 接线；code → 键映射在 TraceToolbar）
    systemFetchedSummary: '已现取 {count} 字符（{time}）',
    fetchNotActive: 'session 不活跃，无法现取（仅活跃 session 可用）',
    fetchBusy: 'session 正在生成/压缩中，稍后重试',
    fetchTimeout: '现取超时，请重试',
    fetchFailed: '现取失败，请重试',
    malformedOpenDir: '打开所在目录',
    malformedRevealFailed: '打开目录失败',
    // 溯源跳转（§3.1 样例 5：SESSION 行 parentSession 链接 → 源 session + forkEntryId 定位）
    jumpParent: 'fork 溯源',
    jumpParentTitle: '跳转到源 session 并定位 fork 点',
    jumpTargetNotFound: '未找到源 session（可能已被删除或不在列表中）',
    jumpLoadFailed: '源 session 的 trace 加载超时，请重试',
    loadFailed: '加载 trace 失败',
    loadFailedHint: '重新打开 Trace 视图重试；若持续失败，检查 session JSONL 文件是否可读',
    retry: '重试',
    loading: '加载中…',
    malformedLine: '无法解析的 entry（第 {line} 行）',
    malformedHint: 'JSONL 第 {line} 行损坏；可在文件管理器中检查 session JSONL 文件',
    // [RD-2#6] 损坏行无行号（协议/版本漂移防御）：不承诺行定位、不指引用户查不存在的行
    malformedLineUnknown: '无法解析的 entry（行号未知）',
    malformedHintUnknownLine: 'JSONL 存在损坏行（行号未知）',
    inspectorCopy: '复制',
    inspectorCopied: '已复制',
    inspectorSubtitle: '来自 Trace 视图 · 选中 entry 的完整详情',
    // drawer-restyle G13/F26：脚注 1 基（与头部定位同基准）
    inspectorBlockFootnote: '来源：session trace JSONL · 只读 · 第 {index} / {total} 个 block',
    inspectorRaw: '原始 entry JSON',
    // [RD-2#5] safeJson 检查文案：环形引用等不可序列化 / 超限截断
    rawJsonUnserializable: '（内容无法序列化展示）',
    rawJsonTruncated: '…（内容过大，已截断）',
    // usage 行尾弱标注（互斥桶语义：cacheRead > input 是缓存命中的常态）
    usageUncached: '未缓存',
    usageCacheRead: '缓存命中',
    usageCacheWrite: '缓存写入',
    usageInputTotal: '= 未缓存 + 命中 + 写入',
    usageReasoning: '含于 output',
    blockRedacted: '（thinking 已脱敏，原文不可见）',
    jumpToolResult: '查看该工具结果 →',
  },
  trayWidget: {
    // [RD-2#8] 第三方 widget meta.progress 数值非有限（NaN/Infinity）：不渲染进度条，显示无进度
    progressUnavailable: '无进度',
  },
}
