

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { countActiveFromEntries } from "@zhushanwen/pi-notify";
import { getDeliveryPort } from "@zhushanwen/pi-notify/delivery-port";

import type { DiscoveryRoot, HostServices, ResourceSource } from "@zhushanwen/subagent-core";
import type { LogLevel } from "@zhushanwen/subagent-core";
import type { NotifyDomainPorts } from "@zhushanwen/subagent-core";
import { toErrorMessage, getExtensionsRootEnv } from "@zhushanwen/pi-ext-kit/guards";


export const DISCOVERY_AGENT_DIRS_ENV = "TAIJI_AGENT_DISCOVERY_AGENT_DIRS";

interface DiscoveryAgentDirEntry {
  path: string;
  scope: "global" | "project";
}


function discoveryAgentRoots(): DiscoveryRoot[] {
  const raw = process.env[DISCOVERY_AGENT_DIRS_ENV];
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    getLogger("pi-host").warn(
      "[pi-host] discovery agent dirs env 解析失败——整体忽略（设置页目录不进扫描范围）",
      { reason: toErrorMessage(err) },
    );
    return [];
  }
  if (!Array.isArray(parsed)) {
    getLogger("pi-host").warn(
      "[pi-host] discovery agent dirs env 非 JSON 数组——整体忽略（设置页目录不进扫描范围）",
      { actual: typeof parsed },
    );
    return [];
  }
  const roots: DiscoveryRoot[] = [];
  for (const entry of parsed) {
    const e = entry as Partial<DiscoveryAgentDirEntry> | null;
    const scope = e?.scope;
    if (typeof e?.path !== "string" || !isAbsolute(e.path) || (scope !== "global" && scope !== "project")) {
      getLogger("pi-host").warn(
        "[pi-host] discovery agent dirs env 条目非法——丢弃该条（path 须为绝对路径、scope 限 global/project）",
        { entry },
      );
      continue;
    }
    
    
    const source = (scope === "global" ? "user-discovery" : "project-discovery") satisfies ResourceSource;
    roots.push({ dir: e.path, source });
  }
  return roots;
}


export function corePackageNpmRoot(moduleUrl: string = import.meta.url): string | undefined {
  // env 资源根（Pi-Bolt AOT 烘焙路径 → 运行时资源根 override）：命中优先于
  // require.resolve——AOT 编译后依赖被 inline，resolve 解析链不可用，运行时以 env
  // 指定的 staged scope 根直接作 npm 槽根（其下 pi-subagent-workflow/{workflows,agents}
  // 由 bundle-extensions.mjs 随包拷贝；builtinWorkflowsRoot / agent 扫描消费
  // <root>/pi-subagent-workflow/{workflows,agents}）。两目录均缺失（独立 pi /
  // 源码形态）不命中，走下方 require.resolve → staged 回退链，语义不变。
  const envRoot = getExtensionsRootEnv();
  if (
    envRoot !== undefined &&
    (existsSync(join(envRoot, "pi-subagent-workflow", "workflows")) ||
      existsSync(join(envRoot, "pi-subagent-workflow", "agents")))
  ) {
    return envRoot;
  }
  try {
    
    
    
    const require = createRequire(moduleUrl);
    const anchor = require.resolve("@zhushanwen/subagent-core/workflows/README.md");
    return dirname(dirname(dirname(anchor)));
  } catch (err) {
    const stagedRoot = stagedScopeRootFromModuleUrl(moduleUrl);
    if (stagedRoot !== undefined) {
      
      
      getLogger("pi-host").debug(
        "[pi-host] core 包经 staged scope 根注入（bundle 形态，无 node_modules 解析范围）",
        { root: stagedRoot },
      );
      return stagedRoot;
    }
    getLogger("pi-host").warn(
      "[pi-host] core 包 agents/ 注入根解析失败——10 内置角色可能不可发现",
      { reason: toErrorMessage(err) },
    );
    return undefined;
  }
}


export function builtinWorkflowsRoot(moduleUrl: string = import.meta.url): string | undefined {
  const slotRoot = corePackageNpmRoot(moduleUrl);
  if (slotRoot === undefined) return undefined;
  for (const pkgDir of ["subagent-core", "pi-subagent-workflow"]) {
    const dir = join(slotRoot, pkgDir, "workflows");
    if (existsSync(dir)) return dir;
  }
  return undefined;
}


export function stagedScopeRootFromModuleUrl(moduleUrl: string): string | undefined {
  try {
    const pkgDir = dirname(fileURLToPath(moduleUrl));
    const scopeDir = dirname(pkgDir);
    if (scopeDir === pkgDir) return undefined;
    const scopeName = scopeDir.split(/[\\/]/).pop() ?? "";
    return scopeName.startsWith("@") ? scopeDir : undefined;
  } catch {
    return undefined;
  }
}


function agentDirKindRoots(kind: "agents" | "workflows"): DiscoveryRoot[] {
  const agentDir = getAgentDir();
  
  
  
  
  
  
  const installBase = isTaijiHostInjected() ? dirname(agentDir) : agentDir;
  const roots: DiscoveryRoot[] = [
    
    
    
    
    ...(kind === "agents" ? discoveryAgentRoots() : []),
    
    { dir: join(agentDir, kind), source: "user-pi" },
    
    { dir: join(installBase, "npm", "node_modules"), source: "npm" },
    
    { dir: join(installBase, "extensions"), source: "npm-dev" },
  ];
  
  
  
  
    
  
  
  
  const coreNpmRoot = corePackageNpmRoot();
  if (coreNpmRoot !== undefined) {
    roots.push({ dir: coreNpmRoot, source: "npm" });
  }
  return roots;
}


function skillRoots(): DiscoveryRoot[] {
  const agentDir = getAgentDir();
  return [
    { dir: join(agentDir, "skills"), source: "user-pi" },
    { dir: join(agentDir, "npm", "node_modules"), source: "npm" },
  ];
}


export function createPiHostServices(): HostServices {
  return {
    
    
    dataRoot(): string {
      return getAgentDir();
    },

    
    
    log(level: LogLevel, component: string, message: string, data?: unknown): void {
      const logger = getLogger(component);
      if (level === "error") logger.error(message, data);
      else if (level === "warn") logger.warn(message, data);
      else if (level === "info") logger.info(message, data);
      else logger.debug(message, data);
    },

    discoveryRoots(): {
      agents?: DiscoveryRoot[];
      skills?: DiscoveryRoot[];
      workflows?: DiscoveryRoot[];
    } {
      return {
        agents: agentDirKindRoots("agents"),
        skills: skillRoots(),
        workflows: agentDirKindRoots("workflows"),
      };
    },

    
    
    
    extensionPaths(): string[] {
      return resolveGrandchildExtensionPaths(process.argv);
    },
  };
}


const GRANDCHILD_EXCLUDED_PKG_SEGMENTS: readonly (readonly string[])[] = [
  
  ["@zhushanwen", "pi-canvas"],
  ["taiji", "canvas"],
  
  
  
  ["@zhushanwen", "pi-goal"],
  ["universal", "goal"],
  
  
  ["@zhushanwen", "pi-session"],
  ["universal", "session"],
];


const GRANDCHILD_EXTENSION_NPM_PKG = "@zhushanwen/pi-base-tools";


export function resolveGrandchildExtensionPaths(
  argv: readonly string[],
  resolvePeer: () => string | undefined = resolveStructuredOutputPeer,
  resolveE2eFaux: () => string | undefined = resolveE2eFauxExtensionPath,
  managedDirBase: string = dirname(getAgentDir()),
): string[] {
  const stagedAll = collectExtensionFlagValues(argv);
  
  
  const inherited = stagedAll.filter(
    (p) => isManagedExtensionPath(p, managedDirBase) && !isGrandchildExcludedPath(p),
  );
  const e2eFaux = resolveE2eFaux();
  if (inherited.length > 0 || e2eFaux !== undefined) {
    return e2eFaux !== undefined ? [...inherited, e2eFaux] : inherited;
  }
  const peer = resolvePeer();
  return peer !== undefined ? [peer] : [];
}


function resolveE2eFauxExtensionPath(): string | undefined {
  if (process.env.TAIJI_E2E !== "1") return undefined;
  const fauxExtPath = join(getAgentDir(), "extensions", "faux-llm-ext.ts");
  return existsSync(fauxExtPath) ? fauxExtPath : undefined;
}


function toSlashPath(value: string): string {
  return value.split("\\").join("/");
}


function isManagedExtensionPath(value: string, managedDirBase: string): boolean {
  if (!value) return false;
  const normalized = toSlashPath(value);
  if (PACKAGED_APP_EXTENSIONS_RE.test(normalized)) return true;
  if (
    normalized.includes(`${DEV_REPO_EXTENSIONS_CHAIN}/`) ||
    normalized.endsWith(DEV_REPO_EXTENSIONS_CHAIN)
  ) {
    return true;
  }
  if (DEV_SOURCE_EXTENSIONS_RE.test(normalized)) return true;
  return (
    isPathUnderDir(normalized, join(managedDirBase, "extensions")) ||
    isPathUnderDir(normalized, join(managedDirBase, "npm"))
  );
}


const PACKAGED_APP_EXTENSIONS_RE = /\/[^/]+\.app\/Contents\/Resources\/extensions(?:\/|$)/;

const DEV_REPO_EXTENSIONS_CHAIN = "/apps/electron/resources/extensions";

const DEV_SOURCE_EXTENSIONS_RE = /\/extensions\/[^/]+\/[^/]+/;


function isPathUnderDir(value: string, root: string): boolean {
  if (!value.startsWith("/") || !root.startsWith("/")) return false;
  return value === root || value.startsWith(`${root}/`);
}


function isGrandchildExcludedPath(p: string): boolean {
  const segs = p.split(/[\\/]/).filter((s) => s.length > 0);
  return GRANDCHILD_EXCLUDED_PKG_SEGMENTS.some((wanted) =>
    segs.some((_, i) => wanted.every((w, j) => segs[i + j] === w)),
  );
}


function resolveStructuredOutputPeer(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    return dirname(require.resolve(`${GRANDCHILD_EXTENSION_NPM_PKG}/package.json`));
  } catch (err) {
    getLogger("pi-host").debug(
      "[pi-host] base-tools optional peerDep 未解析（独立形态未安装，孙进程扩展集回退空）",
      { reason: toErrorMessage(err) },
    );
    return undefined;
  }
}


const ARGV_VALUED_FLAGS = new Set<string>([
  // g4-allow: argv 有值 flag 解析词表（跳过非 extension flag 的值防误吃），非模型引用拼装
  "--extension", "-e",
  "--skill",
  
  "--model", "--system-prompt", "--append-system-prompt", // g4-allow: 同上——解析词表成员，非拼装
  "--tools", "-t", "--exclude-tools", "-xt",
  "--fork", "--session-dir", "--mode",
  "--thinking", "--models",
]);


const ARGV_FLAG_START = 2;


function isTaijiHostInjected(argv: readonly string[] = process.argv): boolean {
  return collectExtensionFlagValues(argv).length > 0;
}

function collectExtensionFlagValues(argv: readonly string[]): string[] {
  const values: string[] = [];
  const flagArgs = argv.length > ARGV_FLAG_START ? argv.slice(ARGV_FLAG_START) : [];
  for (let i = 0; i < flagArgs.length; i++) {
    const tok = flagArgs[i];
    const eqMatch = /^(--extension|-e)=(.*)$/.exec(tok);
    if (eqMatch !== null) {
      if (eqMatch[2]) values.push(eqMatch[2]);
      continue;
    }
    if (tok === "--extension" || tok === "-e") {
      const next = flagArgs[i + 1];
      
      if (next !== undefined && !next.startsWith("--") && next.length > 0) {
        values.push(next);
        i++;
      }
      continue;
    }
    if (ARGV_VALUED_FLAGS.has(tok)) {
      i++;
      continue;
    }
  }
  return values;
}


export function createPiNotifyDomainPorts(): NotifyDomainPorts {
  return {
    
    
    
    countActiveFromEntries(entries: unknown[], opts?: { currentSessionId?: string }): number {
      return countActiveFromEntries(entries, { currentSessionId: opts?.currentSessionId }).count;
    },

    
    getDeliveryPort,
  };
}
