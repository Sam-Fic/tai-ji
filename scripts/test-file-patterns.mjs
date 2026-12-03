/**
 * 测试文件判定正则的唯一权威常量（L6 后缀统一，dev-0.13.8 测试耗时防劣化设计）。
 *
 * 此前项目内三套检查各自维护测试文件正则且互不一致：
 *   .githooks/check-test-extremes.mjs  = /\.test\.(ts|mjs)$|\.spec\.ts$/（漏 .test.tsx / .spec.mjs 等）
 *   .githooks/check-test-blind-wait.mjs = /\.(test|spec)\.tsx?$/（漏 .mjs/.cjs/.js 等）
 *   scripts/run-unit-tests.mjs          = /\.(test|spec)\.(ts|tsx|mjs)$/（漏 .js/.cjs/.jsx 等）
 * 计数与门控因此各有一层盲区，统一为下方单源常量，三处同源引用。
 *
 * 形态与 vitest 默认 include（glob：星号星号/星号.{test,spec}.?(c|m)[jt]s?(x)）的全集对齐：
 * 覆盖 .test/.spec × ts/tsx/js/jsx/mjs/cjs/mts/cts。
 *
 * 不带 `__tests__/` 路径段：那是 coverage 测量的排除语义（测量时按目录排除测试文件），
 * 与「识别测试文件」的用途不同，不在本常量混入。各包 vitest include 本身异构
 * （runtime 只收 .test.ts、shared 收 __tests__/**）也属另一层（include 清单登记任务），此处不统一。
 */
export const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/
