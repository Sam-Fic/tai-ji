// task pi 子进程出站 env 构建（buildOutboundChildEnv；
// deny 清单 = ENGINE_ENV_DENY_LIST 全集：TAIJI_AGENT_PACKAGED / TAIJI_RUNTIME_TOKEN /
// TAIJI_AGENT_API_KEY / TAIJI_PRESET_FALLBACK_FROM / TAIJI_PRESET_FALLBACK_TO / TAIJI_RUNTIME_ID，
// 与入站准入正交——入站管准入、出站管外泄；宿主执行器侧键（ELECTRON_RUN_AS_NODE 等）
// 由 workflow effect-registry 的 stripHostEngineEnv 单独剥离，两表分工不重叠）。
//
// 本文件与 @taiji/shared spawn-env-contract 的对账关系（同名构建器双实现，本包 npm
// 独立发布不可依赖 private 的 @taiji/shared——F9 自包含约束，见 pi-rpc env.ts 头注释）：
//   - 缺省 prefixes = DEFAULT_OUTBOUND_ENV_PREFIXES（shared 入站白名单 SSOT
//     ENV_WHITELIST_PREFIXES 的镜像），不再缺省全量继承父 env——与 shared 缺省语义
//     一致（deny-by-default：无消费证据的产品变量不随 spawn 出站）；显式传 prefixes
//     仍可覆盖（main→runtime 产品内边界先例同构）。
//   - ENGINE_ENV_DENY_LIST ⊇ shared SPAWN_ENV_OUTBOUND_DENY_LIST（本包多 deny 三个
//     本域键），两约束由机器对账测试锁定（process/__tests__/env.test.ts 对拍
//     @taiji/shared SSOT），漂移即测试红。

export const ENGINE_ENV_DENY_LIST: readonly string[] = [
  'TAIJI_AGENT_PACKAGED',
  'TAIJI_RUNTIME_TOKEN',
  'TAIJI_AGENT_API_KEY',


  'TAIJI_PRESET_FALLBACK_FROM',
  'TAIJI_PRESET_FALLBACK_TO',



  'TAIJI_RUNTIME_ID',
];

/**
 * 缺省出站白名单前缀（shared constants.ts ENV_WHITELIST_PREFIXES 的镜像）。
 * 值必须与 SSOT 逐项一致——一致性由 env.test.ts 机器对账断言，改 SSOT 时本表
 * 同步更新，漏改即测试红。
 */
export const DEFAULT_OUTBOUND_ENV_PREFIXES: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LANG', 'TERM',
  'NODE_', 'NVM_', 'TAIJI_', 'XDG_', 'PI_',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'SYSTEMROOT', 'TEMP', 'TMP',
  'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_PROFILE',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GCLOUD_PROJECT', 'CLOUDSDK_REGION',
  'OPENDESIGN_API_KEY',
];


function deleteEnvKeysCaseInsensitive(
  env: Record<string, string>,
  names: readonly string[],
): void {
  const lowered = new Set(names.map((n) => n.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (lowered.has(key.toLowerCase())) delete env[key];
  }
}


export type BuildOutboundChildEnvOptions = {

  parentEnv: Record<string, string | undefined>;

  extras?: Record<string, string | undefined>;

  prefixes?: readonly string[];
};

export function buildOutboundChildEnv(
  opts: BuildOutboundChildEnvOptions,
): Record<string, string> {
  const out: Record<string, string> = {};
  const loweredPrefixes = (
    opts.prefixes ?? DEFAULT_OUTBOUND_ENV_PREFIXES
  ).map((p) => p.toLowerCase());
  for (const [key, value] of Object.entries(opts.parentEnv)) {
    if (value === undefined) continue;
    const loweredKey = key.toLowerCase();
    if (!loweredPrefixes.some((prefix) => loweredKey.startsWith(prefix))) continue;
    out[key] = value;
  }
  if (opts.extras !== undefined) {
    for (const [key, value] of Object.entries(opts.extras)) {
      if (value !== undefined) out[key] = value;
      else delete out[key];
    }
  }
  deleteEnvKeysCaseInsensitive(out, ENGINE_ENV_DENY_LIST);
  return out;
}
