#!/usr/bin/env node
/**
 * L3 存储单源静态扫描入口（acceptance.md 关联枝 pi-files-hygiene；判定实现与规则说明见
 * scripts/provider-instances/lib/pi-files-hygiene-scan.mjs 头注释）。
 *
 *   node scripts/provider-instances/static-single-writer.mjs
 *
 * 断言：引用 provider-instances.json 路径的生产文件全部在角色登记表内；写方恰好一个
 * （runtime ProviderInstancesStore）；组合根只把路径公式调用直接喂给该写方构造器；
 * extensions/ 侧引用者零 fs 变更调用与零子进程调用，且位于注册表注入调用点白名单的实例桥包
 * provider-live-sync 内
 * （约束 C-ext-32）→ 输出哨兵词 single-writer-ok。
 *
 * 退出码：0 通过 / 1 违规 / 2 扫描器自身故障。
 */
import { runSingleWriterCli } from './lib/pi-files-hygiene-scan.mjs'

process.exitCode = runSingleWriterCli(process.argv.slice(2))
