import fs from 'node:fs'
import path from 'node:path'
import { check, finish, read, exists, repoRoot } from './_assert.mjs'

check('msg-id-mapper 已删', !exists('extensions/taiji/host-internals/src/msg-id-mapper.ts'))
const srcDir = path.join(repoRoot, 'extensions/taiji/host-bridge/src/internals')
const sources = fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts')).map((f) => read(`extensions/taiji/host-bridge/src/internals/${f}`))
const joined = sources.join('\n')
check('host-internals 注册 context 钩子', /on\(\s*['"]context['"]/.test(joined))
check('context 钩子过滤 marker（stripMarkers / 窄镜像）', joined.includes('stripMarkers') || joined.includes('taiji:msg') || /strip.*marker/i.test(joined))
const idx = read('extensions/taiji/host-bridge/src/internals/index.ts')
check('index 不再装配 registerMsgIdMapper', !idx.includes('registerMsgIdMapper'))
check('taiji.client-msg-id 契约文件已删', !exists('packages/extension-protocol/src/contracts/taiji.client-msg-id.ts'))
const contracts = read('packages/extension-protocol/src/contracts/index.ts')
check('契约索引不再登记 taiji.client-msg-id', !contracts.includes('taiji.client-msg-id'))
const quota = read('extensions/universal/provider-aggregation/src/quota-watch/command.ts')
check('quota-watch 窄镜像同步新 uuid 形态（旧宽松 token 正则已删）', !quota.includes('[A-Za-z0-9-]+'))

finish()
