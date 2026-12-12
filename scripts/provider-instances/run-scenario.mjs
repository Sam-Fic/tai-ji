// verify-taiji 技能 runner 的入库薄启动器：tree-plant 等门禁的 case 命令必须是已入库路径，
// 而 verify-taiji 技能实体在 .agents（worktree 内 symlink 共享，不入 git）——本文件按仓库根
// 相对定位共享 runner 并透传参数与退出码，不写死任何本机绝对路径。
// 用法：node scripts/provider-instances/run-scenario.mjs <scenario> [runner 原参数...]
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runner = path.join(repoRoot, '.agents/skills/verify-taiji/scripts/run.mjs');
if (!fs.existsSync(runner)) {
  console.error(`[run-scenario] verify-taiji runner 不存在：${runner}（.agents symlink 未部署？）`);
  process.exit(2);
}
const argv = process.argv.slice(2);
const res = spawnSync(process.execPath, [runner, ...argv], { stdio: 'inherit' });
process.exit(res.status ?? 1);
