/**
 * no-native-html-elements 规则用例：基础命中 + 外层模板配对（2026-11-28 修复的盲区——
 * 旧实现非贪婪正则在第一个内层 </template> 处截断，嵌套 template 之后的原生元素漏检）
 * + 行级豁免标记 taste:allow-native-button（HTML 禁 button 嵌套场景，AGENTS.md 豁免
 * 标记盘点表登记）。跑法 = no-instance-level-session-state.test.mjs 同款（vue-eslint-parser
 * 外层 + typescript-eslint 内层，真实 .vue SFC 形态）。
 * 运行：npx vitest run taste-lint（仓库根）
 */
import { test, expect } from 'vitest';
import { Linter } from 'eslint';
import vueParser from 'vue-eslint-parser';
import tseslint from 'typescript-eslint';
import rule from './no-native-html-elements.mjs';

const RULE_ID = 'taste/no-native-html-elements';
const VUE_FILE = 'packages/renderer/src/components/panel/probe.vue';

function lintVue(code, filename = VUE_FILE) {
  const linter = new Linter();
  return linter.verify(
    code,
    {
      files: ['**/*.vue'],
      languageOptions: {
        parser: vueParser,
        parserOptions: { parser: tseslint.parser, extraFileExtensions: ['.vue'] },
      },
      plugins: { taste: { rules: { 'no-native-html-elements': rule } } },
      rules: { [RULE_ID]: 'error' },
    },
    { filename },
  );
}

test('基础命中：原生 button/input 报告并给替换建议', () => {
  const messages = lintVue('<template>\n  <div><button>go</button><input type="text" /></div>\n</template>\n<script setup>\nconst ok = true\n</script>');
  expect(messages).toHaveLength(2);
  expect(messages[0].messageId).toBe('noNativeElement');
  // 替换建议进消息文本（LinterMessage.data 结构不跨版本承诺）
  expect(messages[0].message).toContain('Button');
});

test('外层模板配对：内层 </template> 之后（嵌套 template 局部闭合）的原生元素不再漏检', () => {
  const code = [
    '<template>',
    '  <div>',
    '    <template v-if="ok">',
    '      <span>fine</span>',
    '    </template>',
    '    <button data-testid="after-inner">missed-by-old-scan</button>',
    '  </div>',
    '</template>',
    '<script setup>const ok = true</script>',
  ].join('\n');
  const messages = lintVue(code);
  expect(messages).toHaveLength(1);
  expect(messages[0].messageId).toBe('noNativeElement');
});

test('taste:allow-native-button 行级豁免：上一行标记生效', () => {
  const withMarker = [
    '<template>',
    '  <div>',
    '    <!-- taste:allow-native-button HTML 禁 button 嵌套（行内悬浮钮不可入列表项内层） -->',
    '    <button aria-label="pin" />',
    '  </div>',
    '</template>',
  ].join('\n');
  expect(lintVue(withMarker)).toHaveLength(0);
});

test('taste:allow-native-button 行级豁免：同线标记生效', () => {
  const withMarker = [
    '<template>',
    '  <div>',
    '    <button aria-label="pin" /> <!-- taste:allow-native-button 同线标记 -->',
    '  </div>',
    '</template>',
  ].join('\n');
  expect(lintVue(withMarker)).toHaveLength(0);
});

test('无标记的原生 button 仍然命中（豁免不放大）', () => {
  expect(lintVue('<template>\n  <div><button /></div>\n</template>')).toHaveLength(1);
});
