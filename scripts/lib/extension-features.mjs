/**
 * extension-features.mjs —— mandatory-extensions.json 的 features 声明结构校验（零依赖纯函数）。
 *
 * 口径单源：packages/shared/src/extension-features.ts 的 validateExtensionFeatureDeclarations
 * （runtime 启动 fail-fast 消费 TS 版）。脚本侧零依赖，不 import TS —— 两处规则文本同构，
 * 任一侧改规则两侧同改（本文件头即口径登记；tests = scripts/__tests__/check-extension-features.test.mjs）。
 *
 * 校验规则（条目 features 字段可选）：
 * - features 若存在必须是数组；每项必须是对象且仅含 { id, label, default } 三键（未知键报错）
 * - id 匹配 /^[a-z][A-Za-z0-9]*$/（camelCase，与 `npm:<pkg>#<id>` 子键一致）且同包内唯一
 * - label 非空字符串；default 布尔
 */
export const EXTENSION_FEATURE_ID_PATTERN = /^[a-z][A-Za-z0-9]*$/

const DECLARATION_KEYS = ['id', 'label', 'default']

/**
 * 校验 mandatory-extensions.json 全部条目的 features 声明。
 * @param {unknown} entries mandatory-extensions.json 解析值
 * @returns {string[]} 问题清单（空 = 合法）
 */
export function validateMandatoryFeatures(entries) {
  if (!Array.isArray(entries)) return ['mandatory-extensions.json 必须是数组']
  const problems = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) {
      problems.push('mandatory 条目必须是对象')
      continue
    }
    const name = typeof entry.name === 'string' ? entry.name : '(未命名条目)'
    const features = entry.features
    if (features === undefined) continue
    if (!Array.isArray(features)) {
      problems.push(`${name}: features 必须是数组`)
      continue
    }
    const seen = new Set()
    features.forEach((raw, index) => {
      const where = `${name}: features[${index}]`
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        problems.push(`${where} 必须是对象`)
        return
      }
      for (const key of Object.keys(raw)) {
        if (!DECLARATION_KEYS.includes(key)) {
          problems.push(`${where} 含未知字段 ${key}`)
        }
      }
      const id = raw.id
      if (typeof id !== 'string' || !EXTENSION_FEATURE_ID_PATTERN.test(id)) {
        problems.push(`${where}.id 必须是 matching ${EXTENSION_FEATURE_ID_PATTERN.source} 的字符串`)
      } else if (seen.has(id)) {
        problems.push(`${where}.id 重复: ${id}`)
      } else {
        seen.add(id)
      }
      if (typeof raw.label !== 'string' || raw.label.trim() === '') {
        problems.push(`${where}.label 必须是非空字符串`)
      }
      if (typeof raw.default !== 'boolean') {
        problems.push(`${where}.default 必须是布尔`)
      }
    })
  }
  return problems
}
