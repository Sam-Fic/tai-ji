#!/usr/bin/env node
/** 在线安装器预下载入口；失败写待首启标记并 exit 1，不重试。 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { predownloadPi } from '../../apps/electron/main/update/pi-guidance.ts'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const dataDir = process.argv[2]
if (!dataDir) throw new Error('usage: predownload.mjs <data-dir> [pi-version]')
const result = await predownloadPi(dataDir, process.argv[3])
if (!result.ready) {
  console.error(`pi-predownload-pending:${result.reason}`)
  process.exitCode = 1
} else console.log('pi-predownload-ready')
void root
