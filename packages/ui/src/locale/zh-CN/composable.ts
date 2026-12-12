export default {
  sendFailed: '消息发送失败：{msg}',
  // vid RPC 门拒绝（session_vid_rejected）：subagent/agentcall 快照视图只读，动作类 RPC
  //（编辑重发/撤回）被门拒绝——专属文案指引回主会话视图，不落通用失败文案。
  vidViewReadonly: '当前视图为会话快照，该操作仅支持在主会话视图执行',
  nextTurnSendFailed: '下轮消息发送失败：{msg}',
  // [fix-chat-flow-stuck C-4] 停止请求 65s 兜底超时：pi 大概率挂死（abort RPC 无回执），
  // 唯一收敛出口 = 侧栏右键「强制退出」——toast 指引恢复动作，不得静默
  abortTimedOut: '停止请求超时：会话可能已无响应，请在侧边栏右键该会话选择「强制退出」',
  // C2 /compact 后台化：受理回执（info，命令回显口径，文案与扩展 busy/完成回执同一事实描述）
  compactStarted: '后台压缩已启动，可继续对话；完成后会收到结果通知。',
  compactStartFailed: '后台压缩启动失败：{msg}',
  bashFailed: 'Bash 执行失败：{msg}',
  // [prune RV2-12] segments sidecar 上界淘汰（drop-oldest）可见诊断：最旧结构化段重载不再
  // 回填（badge 退化占位文本）——每会话首次淘汰弹一次（warning），后续同会话淘汰只留日志
  segmentsSidecarEvicted: '本会话的结构化消息记录已达上限，最旧的 {count} 条已在本地淘汰；更早的图片 / 文件等标记在重开后会话后将不再回显',
  // [U5 消息撤回 D8] 撤回编排 toast 文案（D8 错误规格表呈现列为 SSOT，与 core useChat 的
  // REVOKE_ERROR_TOAST_KEYS 六键一一对应）+ 在途 cancel 路径与 RPC 传输失败文案
  revokeFailed: '撤回失败：{msg}',
  revokeCancelFailed: '撤销投递失败：{msg}',
  revokeDeliveredRace: '消息刚已送达，请再次点击撤回',
  revokeRestoreContentMissing: '撤回成功，但原文恢复失败（内容缺失）',
  revokeBusy: '生成中，停止后可撤回',
  revokeNoMapping: '该消息不支持撤回，可尝试刷新对话流后重试',
  revokeExtensionMissing: '撤回组件未就绪，建议重启会话',
  revokeNavFailed: '撤回未完成，请重试',
  revokePiReclaimed: '会话进程已回收，恢复失败请重试',
  revokeWorkflowRunning: '后台任务运行中，完成或停止后再撤回',
  // [edit-resend] 编辑重发失败 toast 文案（映射表 = core useChat 的
  // EDIT_RESEND_ERROR_TOAST_KEYS，撤回六键一一对应 + content-blocked / cancel race 两键
  // wave-1 修复新增；文案指向编辑，不写「撤回」——失败的动作用户感知是「编辑」）。
  // {msg} = 原因段（P-05-04 wave-1：runtime reply reason / envelope message，缺席回退码名）
  editResendBusy: '生成中，停止后再编辑重发（{msg}）',
  editResendNoMapping: '该消息不支持编辑重发，可尝试刷新对话流后重试（{msg}）',
  editResendExtensionMissing: '编辑重发组件未就绪，建议重启会话（{msg}）',
  editResendNavFailed: '编辑重发未完成，请重试（{msg}）',
  editResendPiReclaimed: '会话进程已回收，恢复失败请重试（{msg}）',
  editResendWorkflowRunning: '后台任务运行中，完成或停止后再编辑重发（{msg}）',
  // [edit-resend wave-1] content-blocked（P-04-01）：编辑稿以 `/` 开头会被会话当内部命令
  // 执行（树回退/审计锚伪造），runtime 受理前拒绝——文案指引用户去掉行首斜杠
  editResendContentBlocked: '编辑内容不能以「/」开头（会被当作内部命令），请调整后再重试（{msg}）',
  // [edit-resend wave-1] P-07-1：未送达条目收回被拒（点击瞬间已送达/条目不在册/持久化失败）
  // → 不截断不重发，指引重新发起（重试将按已送达形态路由树回退编排）
  editResendCancelRace: '消息状态已变化，请重新点击编辑重发（{msg}）',

  // 回执不可达（断连/超时收不到 reply）：命令可能已执行——不得说「失败」（会诱导重发双执行），
  // 恢复动作 = 先看对话流确认后再决定是否重跑
  bashOutcomeUnknown: '命令状态未知：可能已开始执行，请先查看对话流确认后再决定是否重跑（{msg}）',
  // `@` 定向消息（U2b）：空文本挡 + RPC 失败（错误可读，S8 恢复动作 = 重试 / 重新 @ 选择）
  subagentDirectiveEmpty: '定向消息内容为空，请输入发送给 subagent 的内容',
  subagentDirectiveFailed: '定向消息发送失败：{msg}',
  // 扩展命令执行失败 toast（pi1-disposition-chat-flow U2③ / D10③）：仅命令来源错误进
  // toast（useChat 过滤 errorEvent === 'command'），{name} = 剥前缀补斜杠的命令名
  extensionCommandFailed: '命令执行失败：{name} — {msg}',
  providerNameRequired: '供应商名称不能为空',
  revealApiKeyUnavailable: '读取已保存的 API Key 失败：该供应商没有可回显的凭据',
  oauthSwitchNeedsKey: '改用 API Key 需要输入新的 API Key（保存后将替换 OAuth 凭证）',
  duplicateHeaderKey: '存在重复的 header key，将以最后出现的值为准',
  modelNameRequired: '模型名称不能为空',
  modelAlreadyExists: '模型「{name}」已存在',
  discoveredModels: '已发现 {count} 个模型，{merged}',
  newMerged: '新增 {count} 个已合并',
  allExisted: '均已存在',
  discoverFailed: '发现失败',
  dirNotExist: '目录 {dir} 已不存在，已切换到主目录',
  // E7（D10）cwd 两空 toast：landing 未选目录且无 defaultCwd，静默落主目录的显式提示
  cwdFallbackToHome: '未选择目录，已在主目录创建',
  imageMigratePartialFailed: '{count} 张图片迁移失败（临时文件可能已清理），将尝试用原路径发送',
  loadFailed: '加载失败',
  copyLabel: '复制',
  removeLabel: '移除',
  // skill chip tooltip（C5）：告知发送时注入行为与体量上限（50KB = 注入预算上限）
  skillChipTitle: '发送时注入该 skill 全文（最大 50KB）',
  yesterday: '昨天',
  daysAgo: '{days} 天前',
  dateFormat: '{month} 月 {day} 日',
  // 思考等级显示（W2）
  thinkingLevel: {
    off: '关',
    minimal: '极简',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最高',
    on: '开',
    default: '思考',
  },
  // 思考策略预设（W2）
  thinkingStrategy: {
    allLevels: '全部档位',
    onOff: '开 / 关',
    highMax: '高 / 最高',
  },
}
