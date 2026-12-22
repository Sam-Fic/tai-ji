/**
 * viewed-vids-linkage —— [B9] renderer 装配点：panel 枚举 → core 查看态豁免查询源
 * （内存审计 ADR-0069，原文档 §3.3-B9 已删除 git 可追溯）。
 *
 * 职责（单件事）：把 renderer panel store 的「全部 panel focusedSessionId 列表」注册进
 * core drawer control 的豁免查询源（bindViewedVidPanels）。惰性 computed——首次求值发生
 * 在 LRU 驱逐时（pinia 已 active），对齐 useSideDrawer 的 bindDrawerSessionId 模式。
 * split 模式恢复时多 panel 全查（panel store panels 即全部叶子）。
 *
 * 消费方 = core lru getViewedVids（subagent 虚拟分区驱逐豁免：正在查看的 subagent 分区
 * 存活，drawer 不白屏）与 useMessageEffects 懒建门。
 *
 * 依赖方向：本文件是 features 层装配模块，可自由 import stores（stores 间禁止互相
 * import 的编排外置约定）。
 */
import { computed } from 'vue'
import { bindViewedVidPanels } from '@taiji/core/domain/drawer'
import { usePanelStore } from '@/stores/panel'

// panel 枚举绑定（模块顶层一次）：豁免查询源 = 逐 panel 的 focusedSession → drawer 分区
// 当前选中 vid（core control.getViewedVids 组合）。lazy 调 usePanelStore()（computed
// 首次求值时 pinia 已 active，避免模块加载期 pinia 未初始化）。
bindViewedVidPanels(computed(() => usePanelStore().panels.map((p) => p.sessionId)))
