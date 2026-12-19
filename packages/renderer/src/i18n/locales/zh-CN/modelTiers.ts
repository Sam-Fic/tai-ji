/**
 * model-tiers composer 档位入口文案（F8/F9/F11/F15/F17，model-tiers wave-2）。
 * 运行时 key = panel.modelTiers.*（locales/zh-CN.ts panel 命名空间浅合并，workflow-viz 同款）。
 * 文案语义对齐基准 demo docs/model-tiers/baseline/model-tiers-demo.html 的
 * renderTiersPopover / tierRowHTML 各槽位。
 */
export default {
  modelTiers: {
    /** 触发按钮 title + popover 标题（demo `.bar-btn[data-act="open-tiers"]` title） */
    title: '派发模型档位',
    /** 副题（demo .p-sub）：本表的派发语义一句话 */
    subtitle: '主 agent 派发 subagent / workflow 时只传档位名',
    /** 来源徽标两态（E24，由会话覆盖文件存在性派生） */
    sourceSession: '本会话覆盖',
    sourceGlobal: '继承全局默认',
    /** 继承态提示（demo .inherit-hint）：编辑即复制默认表落会话覆盖 */
    inheritHint: '当前使用设置里的全局默认档位表。编辑任意一项会为本会话创建覆盖（复制当前表），不影响其它会话。',
    /** 空态（demo .empty） */
    empty: '还没有档位。点下方「添加档位」开始，或在设置的全局默认里添加。',
    addTier: '添加档位',
    addPlaceholder: '档位名（自定义，如 fast / deep）',
    addConfirm: '添加',
    addCancel: '取消',
    /** 新增名校验失败（与 extension-protocol MODEL_TIER_ID_PATTERN 同口径的用户向文案） */
    addInvalidName: '档位名需 2-24 字符：小写字母开头，只含小写字母、数字、下划线、连字符',
    addDuplicate: '档位名已存在',
    /** 底注（demo .p-foot：改动即保存 + 生效边界） */
    footer: '改动即保存 · 下一条消息生效',
    restoreInherit: '恢复继承全局默认',
    /** F15 模型不可用（demo .pick-btn.missing：l1 固定文案 + l2 配置值加注） */
    modelMissing: '模型不可用',
    modelMissingSub: '{model}（已从目录消失）',
    pickModel: '选择模型',
    pickLevel: '思考等级',
    /** 档位未自带 thinkingLevel（缺省 = 派发时该模型最高可用档） */
    levelDefault: '默认最高档',
    remove: '删除档位',
    /** 「已生效」flash（E24：写成功事实驱动，reply 回读即显） */
    flash: '已生效',
    /** 表损坏态（view.status = invalid：显式报错不回落，B9 同族 UI 呈现） */
    invalidTitle: '档位表损坏',
    invalidHint: '{path}：{reason}',
    /** 拉取失败（loadError 显式呈现，ADR-0122 ⑧） */
    loadError: '档位表读取失败：{msg}',
    /** 写入失败（writeError 显式呈现，表保持写前值） */
    writeError: '保存失败：{msg}',
    /** 单飞锁命中（writing 期间按钮禁用，title 提示） */
    writing: '保存中…',
  },
}
