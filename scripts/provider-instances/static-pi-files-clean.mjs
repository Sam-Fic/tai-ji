#!/usr/bin/env node
/**
 * L1 / L2 阴性静态扫描入口（acceptance.md 关联枝 pi-files-hygiene；判定实现与规则说明见
 * scripts/provider-instances/lib/pi-files-hygiene-scan.mjs 头注释）。
 *
 *   L1：node scripts/provider-instances/static-pi-files-clean.mjs --check models
 *       断言 runtime 生产代码的 models.json 写入入口（writeModels / upsertProvider / setProvider）
 *       不出现在任何处理实例数据的函数里 → 输出哨兵词 models-json-clean
 *   L2：node scripts/provider-instances/static-pi-files-clean.mjs --check auth
 *       断言 auth.json 写入入口（saveCredential / authStorage.set / applyProviderCredentials /
 *       setProvider）不出现在任何处理实例数据的函数里 → 输出哨兵词 auth-json-clean
 *
 * 退出码：0 通过 / 1 发现实例写分支 / 2 扫描器自身故障（参数错误、依赖缺失、检测器漂移）。
 */
import { runPiFilesCleanCli } from './lib/pi-files-hygiene-scan.mjs'

process.exitCode = runPiFilesCleanCli(process.argv.slice(2))
