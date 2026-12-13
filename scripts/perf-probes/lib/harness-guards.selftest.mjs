// harness 值域守卫与隔离实例解析的锁定自检（prune 机器变异 reproCmd 载体，P-08-2 / P-08-3）。
// 两条不变式各一个负例/正例，任一不成立 exit 1：
//  ① assertProbeDataDirAllowed：~/.taiji（prod 树）必须 throw；dev 树与 tmpdir 必须放行；
//  ② resolveIsolatedInstance / resolveProbeInstance 必须是导出函数（P-08-2 身份通道存在）。
import os from 'node:os'
import path from 'node:path'
import { assertProbeDataDirAllowed, resolveIsolatedInstance, resolveProbeInstance } from './harness.mjs'

let failed = 0
function expect (cond, label) {
  if (cond) { console.log(`GUARD_OK ${label}`); return }
  failed += 1
  console.error(`GUARD_FAIL ${label}`)
}

// ① prod 树拒测
let threw = false
try { assertProbeDataDirAllowed(path.join(os.homedir(), '.taiji')) } catch { threw = true }
expect(threw, 'prod ~/.taiji rejected')
threw = false
try { assertProbeDataDirAllowed(path.join(os.homedir(), '.taiji', 'agent', 'sessions')) } catch { threw = true }
expect(threw, 'prod ~/.taiji/agent/sessions rejected')
// dev 树放行
let devOk = false
try { assertProbeDataDirAllowed(path.join(os.homedir(), '.taiji-dev', 'instances', 'x')); devOk = true } catch { devOk = false }
expect(devOk, 'dev tree allowed')
// tmp 放行
let tmpOk = false
try { assertProbeDataDirAllowed(path.join(os.tmpdir(), 'probe-x')); tmpOk = true } catch { tmpOk = false }
expect(tmpOk, 'tmpdir allowed')

// ② 身份通道导出
expect(typeof resolveIsolatedInstance === 'function', 'resolveIsolatedInstance exported')
expect(typeof resolveProbeInstance === 'function', 'resolveProbeInstance exported')

process.exit(failed === 0 ? 0 : 1)
