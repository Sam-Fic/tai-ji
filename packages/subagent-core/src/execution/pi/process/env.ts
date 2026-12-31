// task pi 子进程出站 env 构建（buildOutboundChildEnv；
// deny 清单 = ENGINE_ENV_DENY_LIST 全集：TAIJI_AGENT_PACKAGED / TAIJI_RUNTIME_TOKEN /
// TAIJI_AGENT_API_KEY / TAIJI_PRESET_FALLBACK_FROM / TAIJI_PRESET_FALLBACK_TO / TAIJI_RUNTIME_ID，
// 与入站准入正交——入站管准入、出站管外泄；宿主执行器侧键（ELECTRON_RUN_AS_NODE 等）
// 由 workflow effect-registry 的 stripHostEngineEnv 单独剥离，两表分工不重叠）。

export const ENGINE_ENV_DENY_LIST: readonly string[] = [
  'TAIJI_AGENT_PACKAGED',
  'TAIJI_RUNTIME_TOKEN',
  'TAIJI_AGENT_API_KEY',
  
  
  'TAIJI_PRESET_FALLBACK_FROM',
  'TAIJI_PRESET_FALLBACK_TO',
  
  
  
  'TAIJI_RUNTIME_ID',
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
  const loweredPrefixes =
    opts.prefixes !== undefined
      ? opts.prefixes.map((p) => p.toLowerCase())
      : null;
  for (const [key, value] of Object.entries(opts.parentEnv)) {
    if (value === undefined) continue;
    if (loweredPrefixes !== null) {
      const loweredKey = key.toLowerCase();
      if (!loweredPrefixes.some((prefix) => loweredKey.startsWith(prefix))) continue;
    }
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
