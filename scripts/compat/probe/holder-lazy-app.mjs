// 探针 2 的「pi」负载：每收到一行 stdin，就惰性读 dirname(execPath)/theme/dark.json 并回显；EOF 退出
// 对齐 pi：getPackageDir() = dirname(process.execPath)（Bun 分支），getBuiltinThemes 惰性读 theme/dark.json
import { readFileSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', () => {
  try {
    const res = readFileSync(path.join(path.dirname(process.execPath), 'theme', 'dark.json'), 'utf-8')
    process.stdout.write(`ok:${res}\n`)
  } catch (e) {
    process.stdout.write(`err:${e.code}\n`)
  }
})
rl.on('close', () => process.exit(0))
