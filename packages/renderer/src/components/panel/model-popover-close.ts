import type { InjectionKey, Ref } from 'vue'

/**
 * 模型弹层关闭信号（drawer-restyle F7/E27）。
 *
 * PanelContainer 在抽屉一级 tab 变化时递增该版本 ref（provide 给整棵子树）；
 * ModelSelectPopover / ModelThinkingAggregate 在 setup 期 inject 并 watch 版本变化，
 * 把受控 open 置 false —— 主 composer 的模型弹层不在抽屉内，换 tab 不会随抽屉面板
 * 卸载自动关，不主动关会遮挡新面板。事件驱动（无时间窗、无模块级状态）。
 */
export const DRAWER_TAB_SWITCH_KEY: InjectionKey<Ref<number>> = Symbol('drawer-tab-switch')
