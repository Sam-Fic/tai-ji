/**
 * model-tiers composer 档位入口文案（F8/F9/F11/F15/F17，model-tiers wave-2）。
 * 运行时 key = panel.modelTiers.*（locales/zh-CN.ts panel 命名空间浅合并，workflow-viz 同款）。
 * 结构对齐方案 A：标题行极简（无副题 / 无继承提示 / 无底注 / 不展示路径）。
 */
export default {
  modelTiers: {
    /** 触发按钮 title（图标按钮无文案，全称落 title） */
    title: '派发模型档位',
    /** popover 标题 */
    heading: '档位',
    /** 继承态（无会话覆盖文件）：标题行右侧状态字 */
    sourceGlobal: '全局默认',
    /** 覆盖态标题行右侧链接（删除会话覆盖文件，回到全局默认表） */
    restoreInherit: '恢复全局',
    /** 空态（demo .empty） */
    empty: '还没有档位',
    addTier: '新档位',
    addPlaceholder: '档位名',
    addConfirm: '添加',
    addCancel: '取消',
    /** 新增名校验失败（与 extension-protocol MODEL_TIER_ID_PATTERN 同口径的用户向文案） */
    addInvalidName: '档位名需 2-24 字符：小写字母开头，只含小写字母、数字、下划线、连字符',
    addDuplicate: '档位名已存在',
    /** F15 模型不可用（名字位固定文案 + 配置值落 title） */
    modelMissing: '模型不可用',
    modelMissingSub: '{model}（已从目录消失）',
    pickModel: '选择模型',
    pickLevel: '思考等级',
    /** 档位未自带 thinkingLevel（缺省 = 派发时该模型最高可用档） */
    levelDefault: '默认',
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
    /** 单飞锁命中（writing 期间标题行显示） */
    writing: '保存中…',
  },
}
