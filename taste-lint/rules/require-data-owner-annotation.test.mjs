/**
 * require-data-owner-annotation 规则用例（data-source-governance R3）。
 *
 * W4 首版（stores/ 范围）+ W24 扩围（renderer/core 全域 + 空容器口径 + 登记表运行时解析）。
 * vitest + eslint Linter 直挂规则；条目校验经 taste-lint/lib/parse-registry.mjs
 * 读真实登记表（登记表驱动）。parser 换 typescript-eslint：扩围用例含 TS 泛型
 * ref<Set<string>>(new Set()) 真实形态（useChat 同款）。
 * 运行：npx vitest run taste-lint（仓库根，builtin-ext-bundle.test.mjs 同款跑法）
 */
import { test, expect } from 'vitest';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import vueParser from 'vue-eslint-parser';
import rule from './require-data-owner-annotation.mjs';
import { loadRegistryEntries } from '../lib/parse-registry.mjs';

const RULE_ID = 'taste/require-data-owner-annotation';
const STORES_FILE = 'packages/renderer/src/stores/probe.ts';

function lint(code, filename = STORES_FILE) {
  const linter = new Linter();
  return linter.verify(
    code,
    {
      files: ['**/*.ts'],
      languageOptions: { parser: tseslint.parser },
      plugins: { taste: { rules: { 'require-data-owner-annotation': rule } } },
      rules: { [RULE_ID]: 'error' },
    },
    { filename },
  );
}

// .vue 双载体（2026-10-04，dmg-r3-1）：vue-eslint-parser + TS 内嵌 parser，挂载形态对齐
// taste-lint/vue.mjs 的 .vue 块（parserOptions.parser + extraFileExtensions）
function lintVue(code, filename = 'packages/mobile-renderer/src/views/probe.vue') {
  const linter = new Linter();
  return linter.verify(
    code,
    {
      files: ['**/*.vue'],
      languageOptions: {
        parser: vueParser,
        parserOptions: { parser: tseslint.parser, extraFileExtensions: ['.vue'] },
      },
      plugins: { taste: { rules: { 'require-data-owner-annotation': rule } } },
      rules: { [RULE_ID]: 'error' },
    },
    { filename },
  );
}

// ── W4 首版用例（保留）────────────────────────────────────────────────────

test('R3: 模块级 new Map 无注解 → 报错且文案指向登记表', () => {
  const messages = lint('const cache = new Map()\nexport const size = () => cache.size\n');
  expect(messages).toHaveLength(1);
  expect(messages[0].message).toMatch(/@data-owner/);
  expect(messages[0].message).toMatch(/data-source-registry\.md/);
});

test('R3: 模块级 ref 无注解 → 报错', () => {
  const messages = lint('const counter = ref(0)\nexport const read = () => counter.value\n');
  expect(messages).toHaveLength(1);
});

test('R3: 相邻上方注释 @data-owner #1 → 通过', () => {
  const messages = lint('// @data-owner #1\nconst cache = new Map()\n');
  expect(messages).toHaveLength(0);
});

test('R3: 同行尾注释 @data-owner P1 → 通过', () => {
  const messages = lint('const cache = new Map() // @data-owner P1\n');
  expect(messages).toHaveLength(0);
});

test('R3: 引用不存在的登记条目 → 报错（条目必须真实——登记表解析驱动）', () => {
  // 「不存在」的编号必须按当前登记表动态取：硬编码编号会被后续真实条目占用
  //（#99 已是 chat-log 回合级在途标记条目），用例本身失真。
  const entries = loadRegistryEntries();
  let probe = 1000;
  while (entries.has(`#${probe}`)) probe += 1;
  const unknown = `#${probe}`;
  const messages = lint(`// @data-owner ${unknown}\nconst cache = new Map()\n`);
  expect(messages).toHaveLength(1);
  expect(messages[0].message).toContain(unknown);
});

test('R3: 函数作用域内声明（非模块级）→ 通过', () => {
  const messages = lint(
    'export function setup() {\n  const local = new Map()\n  return local\n}\n',
  );
  expect(messages).toHaveLength(0);
});

test('R3: 测试文件豁免 → 通过', () => {
  const messages = lint('const cache = new Map()\n', 'packages/renderer/src/stores/probe.test.ts');
  expect(messages).toHaveLength(0);
});

test('R3: useSessionScopedState 原语本体豁免 → 通过', () => {
  const messages = lint(
    'const registry = new Set()\nexport const add = (fn) => registry.add(fn)\n',
    'packages/core/src/foundation/use-session-scoped-state.ts',
  );
  expect(messages).toHaveLength(0);
});

test('R3: 行内豁免注释 taste:allow-no-data-owner → 通过', () => {
  const messages = lint('// taste:allow-no-data-owner\nconst cache = new Map()\n');
  expect(messages).toHaveLength(0);
});

// ── W24 扩围用例 ──────────────────────────────────────────────────────────

test('R3/W24: composables/ 模块级缓存（W4 范围外）→ 报错（扩围生效）', () => {
  const messages = lint(
    'const cache = new Map()\nexport const read = () => cache.size\n',
    'packages/renderer/src/composables/probe.ts',
  );
  expect(messages).toHaveLength(1);
});

test('R3/W24: core 包模块级缓存 → 报错（扩围生效）', () => {
  const messages = lint(
    'const cache = new Map()\nexport const read = () => cache.size\n',
    'packages/core/src/coordination/probe.ts',
  );
  expect(messages).toHaveLength(1);
});

test('R3/W24: runtime 包模块级缓存 → 通过（范围外：runtime 非 GUI 数据层）', () => {
  const messages = lint(
    'const cache = new Map()\nexport const read = () => cache.size\n',
    'packages/runtime/src/services/session/probe.ts',
  );
  expect(messages).toHaveLength(0);
});

test('R3/W24: 常量查表（字面量初始化容器）→ 通过（W24 检测口径）', () => {
  const messages = lint(
    "const EXTS = new Set(['png', 'jpg'])\nexport const is = (e) => EXTS.has(e)\n" +
      "const NAMES = new Map([['a', 1]])\nexport const get = (k) => NAMES.get(k)\n",
  );
  expect(messages).toHaveLength(0);
});

test('R3/W24: TS 泛型响应式声明 ref<Set<string>>(new Set()) → 报错（useChat 真实形态）', () => {
  const messages = lint(
    'const flags = ref<Set<string>>(new Set())\nexport const has = (k) => flags.value.has(k)\n',
  );
  expect(messages).toHaveLength(1);
});

test('R3/W24: 扩围后豁免注释对 composables 生效 → 通过', () => {
  const messages = lint(
    '// taste:allow-no-data-owner\nconst timers = new Map()\nexport const clear = () => timers.clear()\n',
    'packages/renderer/src/composables/features/probe.ts',
  );
  expect(messages).toHaveLength(0);
});

test('R3/W24: export const 声明 + 紧贴豁免注释 → 通过（attach 边界：注释挂外层 ExportNamedDeclaration）', () => {
  const messages = lint(
    '// taste:allow-no-data-owner\nexport const signal = ref(null)\n',
    'packages/core/src/domain/drawer/probe.ts',
  );
  expect(messages).toHaveLength(0);
});

test('R3/W24: docstring 块中部的 @data-owner → 归属下方声明（源码行回溯）', () => {
  const messages = lint(
    '/**\n * 模块级缓存说明。\n * @data-owner #2\n */\nconst cache = new Map()\n',
  );
  expect(messages).toHaveLength(0);
});

// ── .vue 双载体用例（dmg-r3-1：.ts 短路曾对 .vue 整体放行，SubagentStatusLine 形态零拦截）──

const PLAIN_SCRIPT_SFC = [
  '<script lang="ts">',
  '/** 模块级分区说明 */',
  'const records = shallowRef(new Map())',
  'export function apply(sid: string): void { records.value.set(sid, []) }',
  '</script>',
  '',
  '<template><p>t</p></template>',
].join('\n');

test('R3/dmg-r3-1: .vue 普通 <script> 块模块级 shallowRef 无注解 → 报错（双载体生效）', () => {
  const messages = lintVue(PLAIN_SCRIPT_SFC);
  expect(messages).toHaveLength(1);
  expect(messages[0].message).toMatch(/@data-owner/);
});

test('R3/dmg-r3-1: .vue 普通 <script> 块带 @data-owner #8 → 通过（SubagentStatusLine 真实形态）', () => {
  const messages = lintVue(
    PLAIN_SCRIPT_SFC.replace(
      '/** 模块级分区说明 */',
      '/**\n * 模块级分区说明。\n * @data-owner #8\n */',
    ),
  );
  expect(messages).toHaveLength(0);
});

test('R3/dmg-r3-1: .vue <script setup> 顶层 ref 无注解 → 通过（setup 块无模块级形态）', () => {
  const messages = lintVue(
    [
      '<script setup lang="ts">',
      'const count = ref(0)',
      '</script>',
      '',
      '<template><p>{{ count }}</p></template>',
    ].join('\n'),
  );
  expect(messages).toHaveLength(0);
});

test('R3/dmg-r3-1: 双 script 块——普通块报错、setup 块不报（Program.body 平铺按块区间收窄）', () => {
  const messages = lintVue(
    [
      '<script lang="ts">',
      'const modLevel = shallowRef(new Map())',
      '</script>',
      '',
      '<script setup lang="ts">',
      'const instState = ref(0)',
      '</script>',
      '',
      '<template><p>{{ instState }}</p></template>',
    ].join('\n'),
  );
  expect(messages).toHaveLength(1);
  expect(messages[0].line).toBe(2); // 只命中普通块第 2 行的 modLevel
});

test('R3/dmg-r3-1: .vue 范围外包（runtime 非 GUI 数据层）→ 通过（SCOPE_RE 口径不变）', () => {
  const messages = lintVue(PLAIN_SCRIPT_SFC, 'packages/runtime/src/views/probe.vue');
  expect(messages).toHaveLength(0);
});
