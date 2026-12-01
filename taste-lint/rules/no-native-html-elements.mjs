/**
 * 品味规则：禁止 Vue 模板中的原生 HTML 表单元素
 *
 * @taiji/ui / 本地 ui 原语提供了统一的组件替代原生元素，保持视觉一致性。
 * 跳过 components/ui/ 目录（本地 ui 原语实现层需要使用原生元素）。
 *
 * 由于 eslint-plugin-vue 的 processor 会将 .vue 拆分为纯 JS blocks，
 * Vue AST 节点（VElement 等）在 lint 阶段不可用。
 * 因此使用 Program:exit + 源码正则扫描。
 */
const BANNED_ELEMENTS = {
  button: 'Button',
  select: 'Select',
  textarea: 'Textarea',
  dialog: 'Dialog',
  table: 'Table',
}

/**
 * 定位 <template> 内容区：配对取「首个 <template…> 到最后一个 </template>」——非贪婪
 * 正则会在第一个内层 </template>（如 <template v-if> 局部闭合）处截断，盲区漏检
 * （2026-11-28 对抗式审查 D1：ToolCallDetailPanel 原生 button 因内层 template 漏检）。
 * 无 template / 闭合早于开标签 → null（无内容可扫）。
 */
function extractTemplate(text) {
  const firstOpen = text.search(/<template[^>]*>/)
  if (firstOpen < 0) return null
  const lastClose = text.lastIndexOf('</template>')
  if (lastClose < firstOpen) return null
  const offset = text.indexOf('>', firstOpen) + 1
  return { offset, content: text.slice(offset, lastClose) }
}

/** 行号映射工厂（源码偏移量 → 行号），行起点表一并返回供列号计算复用。 */
function createLineMapper(text) {
  const lineStarts = [0]
  for (const line of text.split('\n')) {
    lineStarts.push(lineStarts[lineStarts.length - 1] + line.length + 1)
  }
  function offsetToLine(offset) {
    for (let i = lineStarts.length - 1; i >= 0; i--) {
      if (lineStarts[i] <= offset) return i + 1
    }
    return 1
  }
  return { lineStarts, offsetToLine }
}

/** 行级豁免标记：`taste:allow-native-button <理由>`（与违规同行或上一行）——
 *  合法例外 = HTML 禁 button 嵌套场景（如 PopoverListItem 行内悬浮 icon 钮，
 *  入 Button 内层会产出嵌套 button）。标记登记于 AGENTS.md 豁免标记盘点表。 */
function hasAllowMarker(text, lineStarts, offsetToLine, offset) {
  const lineStart = offsetToLine(offset) - 1
  const prev = lineStart > 0 ? text.slice(lineStarts[lineStart - 1], lineStarts[lineStart]) : ''
  const current = text.slice(lineStarts[lineStart], lineStarts[lineStart + 1] ?? text.length)
  return /taste:allow-native-button/.test(prev) || /taste:allow-native-button/.test(current)
}

/** 原生表单元素命中（小写标签名，PascalCase Vue 组件天然不匹配）。 */
function collectBannedElementIssues(templateContent, templateOffset) {
  const issues = []
  for (const [element, replacement] of Object.entries(BANNED_ELEMENTS)) {
    // 不用 i 标志，只匹配小写（原生元素），PascalCase（如 <Button>）不会匹配
    const re = new RegExp(`<(${element})(?![a-z])`, 'g')
    let m
    while ((m = re.exec(templateContent)) !== null) {
      issues.push({ element, replacement, offset: templateOffset + m.index })
    }
  }
  return issues
}

/** <input> 命中（带 type 的非 checkbox/radio + 无 type 的裸 input）。 */
function collectInputIssues(templateContent, templateOffset) {
  const issues = []
  // 检测小写 <input>，跳过 checkbox/radio
  const inputRe = /<input\s[^>]*type\s*=\s*["']([^"']+)["'][^>]*\/?\/?>/g
  let m
  while ((m = inputRe.exec(templateContent)) !== null) {
    if (m[1] === 'checkbox' || m[1] === 'radio') continue
    issues.push({ element: 'input', replacement: 'Input', offset: templateOffset + m.index })
  }
  // 没有 type 属性的裸 <input> 也应标记
  const bareInputRe = /<input(?=\s|\/|>)(?![^>]*type\s*=)/g
  while ((m = bareInputRe.exec(templateContent)) !== null) {
    issues.push({ element: 'input', replacement: 'Input', offset: templateOffset + m.index })
  }
  return issues
}

export default {
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow native HTML form elements in Vue templates — use @taiji/ui components' },
    messages: {
      noNativeElement: 'Use @taiji/ui <{{replacement}} /> instead of native <{{element}}>',
    },
    fixable: null,
  },
  create(context) {
    const filename = context.filename || ''
    if (!filename.endsWith('.vue')) return {}
    // 本地 ui 原语实现层允许使用原生元素
    if (filename.includes('components/ui/') || filename.includes('design-system/components/')) return {}

    const sourceCode = context.sourceCode || context.getSourceCode()
    const text = sourceCode.getText()

    // 只扫描 <template> 部分（配对策略见 extractTemplate 注释）
    const template = extractTemplate(text)
    if (!template) return {}

    // 收集行号映射（偏移量 -> 行号）
    const { lineStarts, offsetToLine } = createLineMapper(text)

    // 豁免标记只作用于表单元素族（标记名即 allow-native-button，不含 input——
    // input 的合法例外走别的通道，不被 button 标记扩大）
    const issues = [
      ...collectBannedElementIssues(template.content, template.offset).filter(
        (issue) => !hasAllowMarker(text, lineStarts, offsetToLine, issue.offset),
      ),
      ...collectInputIssues(template.content, template.offset),
    ]

    return {
      // 使用 Program:exit 确保 sourceCode 可用
      'Program:exit'(node) {
        for (const issue of issues) {
          // 找到最接近的 AST 节点用于报告
          const line = offsetToLine(issue.offset)
          const column = issue.offset - lineStarts[line - 1]
          context.report({
            node,
            loc: { line, column },
            messageId: 'noNativeElement',
            data: { element: issue.element, replacement: issue.replacement },
          })
        }
      },
    }
  },
}
