#!/usr/bin/env node
/**
 * test-quota-layer.mjs —— @taiji/quota-fetchers 能力层验收包装入口（C2 / C7）。
 *
 * 为什么存在：两条验收命令需要多步编排（vitest 指定文件 + junit 报告落盘 +
 * 对账工具调用 / 集成门控 env 注入），验收 runner 只执行单条命令，此处收拢为
 * 一个包装入口；路径全部由本脚本位置推导，不依赖调用方 cwd。
 *
 * 模式：
 *   --parity --baseline <junit 文件|目录> --out-dir <目录> [--allow-relocation]
 *     在包内对随迁的三个引擎测试文件跑 vitest（junit 报告落 --out-dir），随后调
 *     scripts/check-test-junit-parity.mjs 对账基线（对账工具既有 usage 传参，
 *     --allow-relocation 原样透传）。判定输出含「用例多重集守恒」，退出码随对账结果。
 *   --runtime-tests
 *     置 TAIJI_TEST_INTEGRATION=1（真文件系统协作测试池门控开启，池内文件全数
 *     收集——门控关闭时该池只跑零头）后，在 packages/runtime 跑七组额度相关
 *     测试：额度服务 / 凭据链 / provider 配置 / 模型额度 / 配置服务 / 杂项
 *     handler / 远程配置。输出尾部含 passed 统计，退出码随测试结果。
 *
 * 退出码：0 = 通过；1 = 测试或对账失败；2 = 用法错误。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(SCRIPT_DIR, '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..')
const RUNTIME_ROOT = join(REPO_ROOT, 'packages', 'runtime')
const PARITY_TOOL = join(REPO_ROOT, 'scripts', 'check-test-junit-parity.mjs')

/** 随迁的三个引擎测试文件（包内相对路径；用例名与基线提交守恒）。 */
const RELOCATED_TEST_FILES = [
  'src/__tests__/fetchers.test.ts',
  'src/__tests__/opendesign.test.ts',
  'src/__tests__/declarative-extensions.test.ts',
]

/**
 * runtime 侧七组额度相关测试（C7）。前六个是 test-guard/integration-fs-pool.json
 * 的池登记文件（门控关闭时不收集），第七个 model-quota-bundle 恒收集；
 * remote-config2-bundle 覆盖改从能力层包取 guard 的两个 remote-config 模块。
 */
const RUNTIME_QUOTA_TEST_FILES = [
  'test/services/quota-service.test.ts',
  'test/services/quota-auth-chain.integration.test.ts',
  'src/services/__tests__/provider-config-bundle.test.ts',
  'src/services/__tests__/model-quota-bundle.test.ts',
  'src/services/__tests__/config-service.test.ts',
  'src/transport/handler-misc-bundle.test.ts',
  'src/services/remote-config/__tests__/remote-config2-bundle.test.ts',
]

const PREFIX = '[quota-layer]'
const usage = () => {
  console.error(
    `${PREFIX} usage: test-quota-layer.mjs --parity --baseline <junit 文件|目录> --out-dir <目录> [--allow-relocation]\n` +
    `${PREFIX}        test-quota-layer.mjs --runtime-tests`,
  )
  process.exit(2)
}

function option(name) {
  const index = process.argv.indexOf(name)
  if (index < 0) return null
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) {
    console.error(`${PREFIX} ${name} 需要一个参数`)
    process.exit(2)
  }
  return resolve(value)
}

function runVitest(cwd, files, extraArgs, env) {
  const result = spawnSync('pnpm', ['exec', 'vitest', 'run', ...files, ...extraArgs], {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  })
  if (result.error) {
    console.error(`${PREFIX} vitest 启动失败：${result.error.message}（恢复：确认 pnpm 在 PATH 且依赖已安装）`)
    process.exit(1)
  }
  return result.status ?? 1
}

function runParity() {
  const baseline = option('--baseline')
  const outDir = option('--out-dir')
  const allowRelocation = process.argv.includes('--allow-relocation')
  if (!baseline || !outDir) {
    console.error(`${PREFIX} --parity 必须同时提供 --baseline 与 --out-dir`)
    process.exit(2)
  }
  if (!existsSync(baseline)) {
    console.error(`${PREFIX} 基线 junit 不存在：${baseline}（基线留证须在基点提交上由宿主预先生成）`)
    process.exit(2)
  }
  mkdirSync(outDir, { recursive: true })
  const junitPath = join(outDir, 'quota-fetchers-junit.xml')

  console.log(`${PREFIX} parity: vitest run 随迁三文件（junit → ${junitPath}）`)
  const vitestStatus = runVitest(
    PACKAGE_ROOT,
    RELOCATED_TEST_FILES,
    ['--reporter=junit', `--outputFile=${junitPath}`],
    { TAIJI_SKIP_REAL_PI: '1' },
  )
  if (vitestStatus !== 0) {
    console.error(`${PREFIX} parity: 随迁测试未全绿（vitest exit ${vitestStatus}），跳过对账——先修测试再对账`)
    process.exit(vitestStatus)
  }
  if (!existsSync(junitPath)) {
    console.error(`${PREFIX} parity: vitest 未产出 junit 报告（${junitPath}），无法对账`)
    process.exit(1)
  }

  const parityArgs = [PARITY_TOOL, '--baseline', baseline, '--current', outDir]
  if (allowRelocation) parityArgs.push('--allow-relocation')
  const parity = spawnSync('node', parityArgs, { cwd: REPO_ROOT, stdio: 'inherit' })
  if (parity.error) {
    console.error(`${PREFIX} 对账工具启动失败：${parity.error.message}`)
    process.exit(1)
  }
  process.exit(parity.status ?? 1)
}

function runRuntimeTests() {
  console.log(`${PREFIX} runtime-tests: TAIJI_TEST_INTEGRATION=1 + vitest run 七组额度测试（cwd packages/runtime）`)
  const status = runVitest(RUNTIME_ROOT, RUNTIME_QUOTA_TEST_FILES, [], { TAIJI_TEST_INTEGRATION: '1' })
  if (status !== 0) {
    console.error(`${PREFIX} runtime-tests: 额度相关测试存在失败（vitest exit ${status}）`)
  } else {
    console.log(`${PREFIX} runtime-tests: 七组额度测试全绿`)
  }
  process.exit(status)
}

const modes = [process.argv.includes('--parity'), process.argv.includes('--runtime-tests')].filter(Boolean).length
if (modes !== 1) usage()
if (process.argv.includes('--parity')) runParity()
else runRuntimeTests()
