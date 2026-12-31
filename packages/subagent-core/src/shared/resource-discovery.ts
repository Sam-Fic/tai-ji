

import * as fsSync from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import type { DiscoveryRoot } from "../core/host-services.ts";
import { getLogger } from "../core/logger.ts";


const logger = getLogger("subagents");


const shadowWarnDedup = new Set<string>();
const MAX_SHADOW_WARN_DEDUP = 1024;


export function __testResetShadowDedup(): void {
  shadowWarnDedup.clear();
}


export function __testInjectShadowDedupKey(key: string): void {
  shadowWarnDedup.add(key);
}


export type ResourceKind = "agents" | "workflows";


export interface DiscoveredResource {
  
  path: string;
  
  source: ResourceSource;
  
  available: boolean;
  
  reason?: string;
}


export type ResourceSource =
  | "user-discovery"
  | "project-discovery"
  | "user-pi"
  | "user-agents"
  | "npm"
  | "npm-dev"
  | "user-extension-paths"
  | "project-pi"
  | "project-pi-tmp"
  | "project-agents";


export interface ScanConfig {
  
  kind: ResourceKind;
  
  workspaceRoot: string;
  
  hostRoots: DiscoveryRoot[];
  
  includeTmp?: boolean;
}


const MACHINE_SOURCES: ReadonlySet<ResourceSource> = new Set<ResourceSource>([
  "npm",
  "npm-dev",
  "user-extension-paths",
  "project-pi",
  "project-pi-tmp",
  "project-agents",
]);


export function isMachineSource(source: ResourceSource): boolean {
  return MACHINE_SOURCES.has(source);
}


const WORKSPACE_ROOT_MAX_DEPTH = 20;


function isDirectChildOfWorkspaceRoot(dir: string, workspaceRoot: string): boolean {
  return resolve(dir, "..") === workspaceRoot;
}



interface MtimeCacheEntry {
  // 缓存键用 bigint 纳秒 mtime（statSync {bigint:true} 的 mtimeNs），不用 number 型
  // mtimeMs：Bun 1.3.x 的 mtimeMs 为毫秒整数截断（node 有亚毫秒小数），同毫秒内
  // 文件重写后 mtime 不变，缓存会漏掉变更返回旧内容（bun 趟探针实证：mtimeNs 纳秒
  // 精度在 bun/node 两侧一致、5 次快写 5 个不同值）。持久化 sidecar 的 stamp 字段
  // 仍用 mtimeMs（JSON 序列化不收 BigInt），但均配 size 双判，不受本差异影响。
  mtimeNs: bigint;
  content: string;
}

const mtimeCache = new Map<string, MtimeCacheEntry>();


const workspaceRootCache = new Map<string, string>();


interface ManifestCacheEntry {
  mtimeNs: bigint;
  pi: Record<string, unknown> | undefined;
}

const manifestCache = new Map<string, ManifestCacheEntry>();


function piToManifest(pi: Record<string, unknown> | undefined, kind: ResourceKind): string[] | undefined {
  if (!pi) return undefined;
  const entries = pi[kind];
  if (!Array.isArray(entries)) return undefined;
  return entries.filter((p): p is string => typeof p === "string");
}


function parsePiField(content: string): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const pi: unknown = (parsed as Record<string, unknown>).pi;
  return typeof pi === "object" && pi !== null && !Array.isArray(pi)
    ? (pi as Record<string, unknown>)
    : undefined;
}


export function getCachedFile(filePath: string): { mtimeNs: bigint; content: string } | null {
  let mtimeNs: bigint;
  try {
    mtimeNs = fsSync.statSync(filePath, { bigint: true }).mtimeNs;
  } catch {
    mtimeCache.delete(filePath);
    return null;
  }
  const entry = mtimeCache.get(filePath);
  if (entry && entry.mtimeNs === mtimeNs) return entry;
  let content: string;
  try {
    content = fsSync.readFileSync(filePath, "utf-8");
  } catch {
    
    
    mtimeCache.delete(filePath);
    return null;
  }
  const cached = { mtimeNs, content };
  mtimeCache.set(filePath, cached);
  return cached;
}


export function getCachedFileContent(filePath: string): string | null {
  return getCachedFile(filePath)?.content ?? null;
}


const parsedCache = new Map<string, { mtimeNs: bigint; parsed: unknown }>();


export function getCachedParsed<T>(filePath: string, parse: (content: string) => T): T | null {
  const file = getCachedFile(filePath);
  if (!file) {
    parsedCache.delete(filePath);
    return null;
  }
  const entry = parsedCache.get(filePath);
  if (entry && entry.mtimeNs === file.mtimeNs) return entry.parsed as T;
  const parsed = parse(file.content);
  parsedCache.set(filePath, { mtimeNs: file.mtimeNs, parsed });
  return parsed;
}


export function clearFileCache(): void {
  mtimeCache.clear();
  workspaceRootCache.clear();
  manifestCache.clear();
  parsedCache.clear();
}

export function findWorkspaceRoot(cwd?: string): string {
  const dir = cwd ?? process.cwd();
  const memo = workspaceRootCache.get(dir);
  if (memo !== undefined) return memo;
  const root = computeWorkspaceRoot(dir);
  workspaceRootCache.set(dir, root);
  return root;
}

function computeWorkspaceRoot(dir: string): string {
  const root = resolve("/");

  
  let probe = dir;
  for (let i = 0; i < WORKSPACE_ROOT_MAX_DEPTH; i++) {
    if (fsSync.existsSync(resolve(probe, ".bare"))) {
      
      if (probe !== dir && isDirectChildOfWorkspaceRoot(dir, probe) && fsSync.existsSync(resolve(dir, ".pi"))) {
        return dir;
      }
      return probe;
    }
    if (probe === root) break;
    probe = resolve(probe, "..");
  }

  
  let topLevel = dir;
  probe = dir;
  for (let i = 0; i < WORKSPACE_ROOT_MAX_DEPTH; i++) {
    if (fsSync.existsSync(resolve(probe, ".git"))) {
      topLevel = probe;
    }
    if (probe === root) break;
    probe = resolve(probe, "..");
  }
  if (topLevel !== dir) {
    return topLevel;
  }

  
  probe = dir;
  for (let i = 0; i < WORKSPACE_ROOT_MAX_DEPTH; i++) {
    if (fsSync.existsSync(resolve(probe, ".pi"))) {
      return probe;
    }
    if (probe === root) break;
    probe = resolve(probe, "..");
  }

  return dir;
}


export function isTargetFile(name: string, kind: ResourceKind): boolean {
  
  if (name.startsWith("_")) return false;
  if (kind === "agents") {
    return name.endsWith(".md") && !name.endsWith(".chain.md");
  }
  return name.endsWith(".js") || name.endsWith(".mjs");
}


function stem(filePath: string): string {
  const base = filePath.split("/").pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}


async function scanDirectory(dirPath: string, kind: ResourceKind): Promise<string[]> {
  try {
    await access(dirPath);
  } catch {
    return [];
  }

  const entries = await readdir(dirPath, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    if (!isTargetFile(e.name, kind)) continue;
    const absPath = resolve(dirPath, e.name);
    
    if (e.isFile()) {
      files.push(absPath);
    } else if (e.isSymbolicLink()) {
      const targetStat = await stat(absPath).catch(() => null);
      if (targetStat?.isFile()) files.push(absPath);
    }
  }
  return files;
}


async function readPackageManifest(pkgDir: string, kind: ResourceKind): Promise<string[] | undefined> {
  const pkgJsonPath = resolve(pkgDir, "package.json");
  let mtimeNs: bigint;
  try {
    mtimeNs = (await stat(pkgJsonPath, { bigint: true })).mtimeNs;
  } catch {
    
    manifestCache.delete(pkgJsonPath);
    return undefined;
  }
  const entry = manifestCache.get(pkgJsonPath);
  if (entry && entry.mtimeNs === mtimeNs) return piToManifest(entry.pi, kind);
  let pi: Record<string, unknown> | undefined;
  try {
    const content = await readFile(pkgJsonPath, "utf-8");
    pi = parsePiField(content);
  } catch {
    
    return undefined;
  }
  manifestCache.set(pkgJsonPath, { mtimeNs, pi });
  return piToManifest(pi, kind);
}


async function processPackage(
  pkgDir: string,
  kind: ResourceKind,
): Promise<DiscoveredResource[]> {
  const manifestPaths = await readPackageManifest(pkgDir, kind);

  
  if (manifestPaths && manifestPaths.length > 0) {
    const results: DiscoveredResource[] = [];
    let allFailed = true;

    for (const relPath of manifestPaths) {
      const absPath = resolve(pkgDir, relPath);
      const fileStat = await stat(absPath).catch(() => null);
      if (!fileStat) {
        
        
        results.push({
          path: absPath,
          source: "npm",
          available: false,
          reason: "manifest declared path not found",
        });
        continue;
      }

      if (fileStat.isDirectory()) {
        const files = await scanDirectory(absPath, kind);
        for (const f of files) {
          results.push({ path: f, source: "npm", available: true });
          allFailed = false;
        }
      } else if (fileStat.isFile()) {
        results.push({ path: absPath, source: "npm", available: true });
        allFailed = false;
      }
    }

    
    if (allFailed) {
      return results;
    }
    return results;
  }

  
  const conventionDir = resolve(pkgDir, kind);
  const files = await scanDirectory(conventionDir, kind);
  return files.map((f) => ({ path: f, source: "npm", available: true }));
}


async function scanNpmDir(
  nodeModulesDir: string,
  kind: ResourceKind,
): Promise<DiscoveredResource[]> {
  let entries: string[];
  try {
    entries = await readdir(nodeModulesDir);
  } catch {
    return [];
  }

  
  
  
  
  const perEntry = await Promise.all(
    entries.map(async (entry): Promise<DiscoveredResource[]> => {
      const entryPath = resolve(nodeModulesDir, entry);

      if (entry.startsWith("@")) {
        
        let scopedEntries: string[];
        try {
          scopedEntries = await readdir(entryPath);
        } catch {
          return [];
        }
        const perScoped = await Promise.all(
          scopedEntries.map((scopedPkg) => processPackage(resolve(entryPath, scopedPkg), kind)),
        );
        return perScoped.flat();
      }
      
      return processPackage(entryPath, kind);
    }),
  );

  return perEntry.flat();
}


interface ScanTarget {
  dir: string;
  source: ResourceSource;
  
  enabled: boolean;
}


function readExtensionPaths(): string[] {
  const raw = process.env.TAIJI_EXTENSION_PATHS;
  if (!raw) return [];
  const paths = raw
    .split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => (p.startsWith("~") ? join(homedir(), p.slice(1)) : p));
  return [...new Set(paths)];
}


function userAgentsConventionRoot(kind: ResourceKind): string {
  return join(homedir(), ".agents", kind);
}


function projectPiConventionRoot(workspaceRoot: string, kind: ResourceKind): string {
  return join(workspaceRoot, ".pi", kind);
}


function projectPiTmpConventionRoot(workspaceRoot: string, kind: ResourceKind): string {
  return join(workspaceRoot, ".pi", kind, ".tmp");
}


function projectAgentsConventionRoot(workspaceRoot: string, kind: ResourceKind): string {
  return join(workspaceRoot, ".agents", kind);
}


export function conventionRootDirs(
  config: Pick<ScanConfig, "kind" | "workspaceRoot" | "includeTmp">,
): string[] {
  const { kind, workspaceRoot, includeTmp } = config;
  const roots = [
    userAgentsConventionRoot(kind),
    projectPiConventionRoot(workspaceRoot, kind),
  ];
  if (includeTmp) {
    roots.push(projectPiTmpConventionRoot(workspaceRoot, kind));
  }
  roots.push(projectAgentsConventionRoot(workspaceRoot, kind));
  return roots;
}


function buildScanTargets(config: ScanConfig): ScanTarget[] {
  const { kind, workspaceRoot, hostRoots, includeTmp } = config;

  
  
  const hostDirsBySource = new Map<string, string[]>();
  for (const root of hostRoots) {
    const list = hostDirsBySource.get(root.source);
    if (list) list.push(root.dir);
    else hostDirsBySource.set(root.source, [root.dir]);
  }
  const hostTargets = (source: ResourceSource): ScanTarget[] =>
    (hostDirsBySource.get(source) ?? []).map((dir) => ({ dir, source, enabled: true }));

  const targets: ScanTarget[] = [];
  
  
  
  
  
  
  targets.push(...hostTargets("user-discovery"));
  targets.push(...hostTargets("project-discovery"));
  
  targets.push(...hostTargets("user-pi"));
  
  
  targets.push(...hostTargets("user-agents"));
  targets.push({ dir: userAgentsConventionRoot(kind), source: "user-agents", enabled: true });
  
  targets.push(...hostTargets("npm"));
  
  targets.push(...hostTargets("npm-dev"));
  
  
  
  targets.push(
    ...readExtensionPaths().map((dir) => ({ dir, source: "user-extension-paths" as const, enabled: true })),
  );
  
  targets.push({ dir: projectPiConventionRoot(workspaceRoot, kind), source: "project-pi", enabled: true });

  
  if (includeTmp) {
    targets.push({
      dir: projectPiTmpConventionRoot(workspaceRoot, kind),
      source: "project-pi-tmp",
      enabled: true,
    });
  }

  
  targets.push(...hostTargets("project-agents"));
  targets.push({
    dir: projectAgentsConventionRoot(workspaceRoot, kind),
    source: "project-agents",
    enabled: true,
  });

  return targets.filter((t) => t.enabled);
}


export async function discoverResources(config: ScanConfig): Promise<DiscoveredResource[]> {
  const targets = buildScanTargets(config);

  
  
  
  
  
  
  const allBySource: Array<{ source: ResourceSource; resources: DiscoveredResource[] }> = await Promise.all(
    targets.map(async (target) => {
      if (target.source === "npm" || target.source === "npm-dev") {
        
        const resources = await scanNpmDir(target.dir, config.kind);
        
        const tagged = resources.map((r) => ({ ...r, source: target.source }));
        return { source: target.source, resources: tagged };
      }
      if (target.source === "user-extension-paths") {
        
        const resources = await processPackage(target.dir, config.kind);
        const tagged = resources.map((r) => ({ ...r, source: target.source }));
        return { source: target.source, resources: tagged };
      }
      
      const files = await scanDirectory(target.dir, config.kind);
      const resources = files.map((f) => ({ path: f, source: target.source, available: true }));
      return { source: target.source, resources };
    }),
  );

  
  
  
  
  const realpathKeys: string[][] = await Promise.all(
    allBySource.map(async ({ resources }) =>
      Promise.all(resources.map((r) => realpath(r.path).catch(() => r.path))),
    ),
  );

  
  
  const merged = new Map<string, DiscoveredResource>();
  
  
  const realpathOwner = new Map<string, string>();

  for (let si = 0; si < allBySource.length; si++) {
    const { resources } = allBySource[si]!;
    for (let ri = 0; ri < resources.length; ri++) {
      const r = resources[ri]!;
      const key = stem(r.path);
      const rp = realpathKeys[si]![ri]!;
      
      
      const owner = realpathOwner.get(rp);
      if (owner !== undefined && owner !== key) {
        continue;
      }
      const existing = merged.get(key);
      
      if (!r.available && existing) {
        continue;
      }
      
      
      
      
      
      if (existing && existing.path !== r.path) {
        const msg =
          `[resource-discovery] duplicate ${config.kind} "${key}" from ${r.source} shadows ${existing.source}`;
        const data = { shadowed: existing.path, kept: r.path };
        if (isMachineSource(existing.source) || isMachineSource(r.source)) {
          
          logger.debug(msg, data);
        } else {
          
          const dedupKey = `${config.kind}|${key}|${existing.path}|${r.path}`;
          if (!shadowWarnDedup.has(dedupKey)) {
            if (shadowWarnDedup.size >= MAX_SHADOW_WARN_DEDUP) {
              shadowWarnDedup.clear();
            }
            shadowWarnDedup.add(dedupKey);
            logger.warn(msg, data);
          }
        }
      }
      merged.set(key, r);
      realpathOwner.set(rp, key);
    }
  }

  return Array.from(merged.values());
}

