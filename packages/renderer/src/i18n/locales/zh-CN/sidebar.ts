export default {
  newTask: '新建任务',
  search: '搜索',
  developer: '开发者',
  settingsTitle: '设置',
  remoteConnect: '远程连接',
  quickAppearance: '外观快捷设置',
  quickThemeTitle: '主题',
  selectSessionHint: '选择会话查看文件',
  sessionListLoadFailed: '会话列表加载失败（{error}）',
  switchSessionFailed: '切换会话失败：{msg}',
  // 会话切换幕布（session-switch-veil）chip 文案：等待期报出目标会话名
  switchingTo: '正在打开「{name}」',
  newTaskFailed: '新建任务失败：{msg}',
  // 归档发起 toast（session-archive §5.1 成功路径；压缩后台进行，文案不宣称已压缩）
  archiveSessionDone: '已归档「{name}」',
  archiveSessionFailed: '归档失败：{msg}',
  // 工具组归档入口（D10：Archive 图标 + count 角标，0 隐藏）
  archiveEntry: {
    title: '已归档会话（{count}）',
  },
  deleteFolderFailed: '删除文件夹会话失败：{msg}',
  // S3：带首个失败原因（error 占位符），让用户感知失败根因。zh-CN 无复数形态。
  deleteFolderPartialFailed: '{count} 个会话删除失败：{error}',
  // failed[].code='delete_generating'（runtime delete 生成中拒绝门）的本地化短语，作
  // deleteFolderPartialFailed 的 error 占位（替代 runtime 中文原文——原文对 en 用户不可读）。
  // 封闭枚举新增码时同 commit 补词条 + useSidebarSessionActions 映射。
  deleteFolderGenerating: '会话正在生成中，已跳过删除',
  renameFailed: '重命名失败：{msg}',
  retry: '重试',
  update: {
    newVersion: '新版本可用',
    newVersionWithVersion: '发现新版本 v{version}',
    versionTransition: '当前 v{from} → v{to}',
    downloading: '下载中 {percent}%',
    replacing: '替换中',
    restarting: '即将重启',
    error: '升级失败',
    goToDownload: '前往下载',
    // downloaded = 完整语义（title / 确认弹窗语境）；restart = 侧边栏行内短文案（单行宽度契约）
    downloaded: '已下载，重启安装',
    restart: '重启',
    restartInstall: '重启并安装更新',
    confirmInstall: '新版本 v{version} 已下载完成。立即重启将中断当前所有任务（包括正在进行的 AI 会话），确定继续吗？',
    confirmInstallKeptAlive: '新版本 v{version} 已下载完成。重启应用不会中断 pi，正在进行的任务会继续运行，确定继续吗？',
    confirmInstallIncompatible: '新版本 v{version} 与当前运行环境不兼容，或无法确认兼容性。升级需要完全退出应用，当前所有任务（包括正在进行的 AI 会话）都会中断，确定继续吗？',
    piInterruptionKeptAlive: '重启不中断 pi',
    piInterruptionInterrupted: '兼容升级，但当前执行层尚未就绪，重启会中断 pi',
    piInterruptionFullExit: '需完全退出应用',
    exitAndUpgrade: '退出并升级',
    postpone: '稍后',
    installLater: '稍后再说',
    installNow: '立即重启安装',
    retry: '重试',
    // 启动结果 toast（D5：升级成功/失败/回滚通知）
    upgradedToast: '已升级到 v{version}',
    upgradeFailed: '上次升级未完成',
    rolledBack: '上次升级未完成，已恢复到 v{version}',
    // A-D1：失败原因码细分文案（错误码→key 映射见 useAppUpdate LAUNCH_FAILURE_ERROR_KEYS）
    upgradeFailedReadOnly: '应用位于只读位置（如 DMG），请移入应用程序文件夹后重试',
    upgradeFailedBackup: '备份旧版本失败，请检查磁盘空间后重试',
    upgradeFailedExtract: '解压新版本失败，请检查磁盘空间后重试',
    upgradeFailedInternal: '升级过程内部错误，请重新检查更新并重试',
    upgradeFailedMove: '替换文件失败，请检查磁盘空间后重试',
    upgradeFailedSha: '新版本文件校验失败，请重新下载更新',
    upgradeFailedSwap: '替换应用失败，请检查磁盘空间后重试',
    upgradeFailedAppRunning: '升级因应用未退出而中断，请重启应用后重试',
    upgradeFailedInstaller: '安装程序执行失败，请重新下载更新',
    // 升级渡口拒绝（COMPAT_FERRY_REJECTED，main 只发结构化 errorCode；renderer 按 reason 统一一条）
    upgradeFerryRejected: '升级后无法保留会话，已重新启动 pi',
    // 磁盘升级事实文件损坏（UPDATE_DISK_FACT_CORRUPT，runtime 只发结构化 errorCode；
    // message/suggestion 均以 i18n 文案替代英文技术串）
    diskCorruptMessage: '升级数据文件损坏，本次升级检查已停止',
    diskCorruptSuggestion: '请删除数据目录 update/ 下提示损坏的文件后重试检查更新',
    // RM2.3：限流退避中的非侵入提示（非错误，不进 error 态；多源后信号泛化为全源限流）
    rateLimited: '更新检查服务限流，约 2 小时内暂停自动检查',
    staleRelease: '检测到更新的版本，已为你刷新更新信息',
    // update-network-resilience D9：网络/代理类错误的 suggestion 末尾追加手动下载逃生通道指引
    manualDownloadHint: '也可从 release 页手动下载安装包，放入手动升级目录后重试（目录路径见 设置 → 更新 → 手动升级通道）',
  },
  sessionItem: {
    rename: '重命名',
    delete: '删除',
    deleteConfirm: '确认删除？',
    // 归档（session-archive D6/D12/D13，u-renderer-entry）：悬停归档钮两段确认 + 生成中禁用 title
    archive: '归档',
    archiveConfirm: '再次点击确认归档',
    archiveGenerating: '生成中不可归档',
    forkFrom: 'fork 自',
    markDone: '标记完成',
    unmarkDone: '取消标记',
    archived: '已归档',
    // 悬停详情卡消息计数：末行「时间 · N 条消息」两段，
    // 文案语气对齐 demo sessions.js msgs 段（'42 条消息'）
    msgCount: '{count} 条消息',
    // 导出 JSONL：右键菜单项；unavailable = sessionFile
    // 缺失（pi 延迟写入窗口）时的禁用态 title 提示
    exportJsonl: '导出 JSONL',
    exportJsonlUnavailable: '会话尚未产生记录文件（首条消息落盘后可导出）',
    assignToProject: '归入项目',
    // 右键菜单「移动到项目」分组标签（demo .ctx-label 权威文案，与 ghost 钮 title 的「归入项目」分开登记）
    moveToProject: '移动到项目',
    quoteToComposer: '引用到输入区',
    // agent-managed-session U8：agent 创建的 session 标记 badge（语言无关 token，两侧同文案）
    agentBadge: 'AI',
    viewParent: '查看父 session',
    // 强制退出（右键两段确认）：卡死 session 无停止按钮时的逃生入口
    forceQuit: '强制退出',
    forceQuitConfirm: '确认强制退出？',
    // 软停止（右键两段确认，ForkGroup 退役后迁入通用行）：运行中菜单项「停止」
    stop: '停止',
    stopConfirm: '确认停止？',
    // 子会话计数徽标（D9）：父条目右侧中性 chip 的 tooltip。数字口径 = 未完成子会话数
    // （非绿点：active / error / stopped / dead 都计入），故文案用「未完成」而非「运行中」。
    childCount: '{n} 个子会话未完成',
    // 已交接徽标（chat-flow-consistency U9 / S8）：源会话完成 handoff 交接后的常驻小徽标
    // （badge 本体）+ 悬停 title（{target} = 目标会话显示名，目标已删回退目标 id 前缀）。
    handoffBadge: '已交接',
    handedOffTo: '已交接至 {target}',
  },
  sessionList: {
    // R6.2 锚定分组（2026-10-11）：区头标题 + 组内空态 + 组头「+」提示；
    // 原「最近会话」区头与全局空态（empty/newSession）随项目分组形态退役
    header: '项目与会话',
    groupEmpty: '暂无会话，点组头「+」在此新建任务',
    newSessionInProject: '在此项目新建任务',
    // DefaultProjectHead 轻量头行「+」：锚定默认项目后新建（修复锚定切走后新会话进不了默认区）
    newSessionInDefault: '在默认项目新建任务',
    newSessionInFolder: '在此目录新建会话',
    deleteFolderConfirm: '确认删除此文件夹下所有会话？',
    // N8 A/C 双模式（ui-optimize-unified 决策 9）：双段图标开关的模式名（title 悬停提示）
    modeFlat: '平铺列表',
    modeGroup: '按目录分组',
    // 项目域失败状态条（connection-datasync-ssot §6.5/§6.7：失败原因 + 重试钮）
    projectLoadFailed: '项目数据加载失败（{error}）',
    projectLoadRetry: '重试',
    // 无数据形态加载占位（§6.7：idle / 从未成功加载过的 loading）
    projectsLoading: '正在加载项目…',
    // 编辑入口禁用原因提示（§6.9：无有效数据形态禁用，title 悬停可见）
    projectEditDisabledHint: '项目数据未加载，编辑暂不可用',
  },
  // 项目编辑命令失败 toast（§6.6：loaded 态单条命令失败——内存保持命令前状态，错误出声）
  projectCommandFailed: '项目操作失败：{msg}',
  assignProjectFailed: '归入项目失败：{msg}',
  // 「移动到项目」迁移成功反馈（spec sessions §3.3：点击即迁移 + toast）
  movedToProject: '已移动到项目「{name}」',
  // 导出 JSONL 反馈（canceled 静默，无 toast）
  exportJsonlSuccess: '会话已导出到 {path}',
  exportJsonlFailed: '导出失败（{code}）：{message}',
  forceQuitFailed: '强制退出失败：{msg}',
  // [投递所有权内核 u3c / D10] 强制退出后 delivery.drain 回收内核未送达条目进 Composer 草稿的显式提示
  forceQuitQueueRecovered: '{count} 条排队消息已收回草稿',
  // drain RPC 失败（pi 已死/传输错误）——回收文本不可再生，必须出声（错误可操作：条目仍在 runtime 内核）
  forceQuitQueueRecoverFailed: '排队消息回收失败：{msg}',
  // 条目内容为空（写不回草稿且内核条目已 drain，不可再生）——计入失败出声，成功 toast 不虚报
  forceQuitQueueRecoverEmpty: '{count} 条排队条目内容为空，未能收回草稿',
  segmentedTab: {
    session: '会话',
    file: '文件',
    plugin: '插件',
    // tablist 容器 aria-label（spec sidebar §3.1）
    viewLabel: '侧栏视图',
  },
  // R6.2 锚定分组（原 projectSwitcher.* 键段随卡片网格退役更名：项目管理侧 = 会话视图内项目分组）
  projectGroup: {
    defaultName: '默认项目',
    currentChip: '当前',
    newProject: '新建项目',
    namePlaceholder: '项目名称，Enter 确认',
    renameProject: '重命名项目',
    deleteProject: '删除项目',
    deleteTitle: '删除项目',
    // 二次确认写明后果（spec sidebar §3.7：「N 个会话将归回默认项目，项目本身将被删除」）
    deleteDesc: '删除项目「{name}」？该项目下 {count} 个会话将归回默认项目，项目本身将被删除。',
    deleteConfirm: '删除',
    cancel: '取消',
  },
  fileTree: {
    loading: '加载…',
    loadFailed: '加载失败（点击重试）',
    emptyDir: '（空目录）',
  },
  fileView: {
    filterPlaceholder: '过滤文件',
    loadingTree: '加载文件树…',
    loadFailed: '加载失败（{reason}）',
    retry: '重试',
    noMatch: '无匹配文件',
    noFile: '暂无文件',
    clearFilter: '清空过滤',
  },
  renameDialog: {
    title: '重命名会话',
    desc: '修改会话的显示名称',
    nameLabel: '名称',
    namePlaceholder: '输入会话名称',
    cancel: '取消',
    confirm: '确认',
    validationRequired: '请输入名称',
    validationMaxLength: '名称不能超过 {max} 个字符',
    validationPattern: '不允许换行符，最大 {max} 个字符',
  },
  // [HISTORICAL] 2026-09-16 侧栏任务 tab 退役：子代理列表 / 子代理筛选栏 / 工作流列表 /
  // 「后台命令」L2 视图四处死键全量删除——消费组件同批退役，任务文案现行承载 =
  // composer 任务托盘 `panel.tray.*`（locales/zh-CN/tray.ts）。
  workflowDetail: {
    terminate: '终止',
    terminateConfirm: '确认终止？',
    pendingHint: '等待执行中',
    agentsLabel: '{count} 个代理',
    turnsUnit: 'turns',
  },
}
