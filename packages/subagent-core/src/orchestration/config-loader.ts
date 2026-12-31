


import { resolve } from "node:path";


import type { WorkflowSource } from "./models/workflow-script.ts";
import type { WorkflowMeta } from "../shared/resource-meta.ts";
import { getCachedFile, getCachedFileContent, clearFileCache } from "../shared/resource-discovery.ts";
import { parseResourceMeta } from "../shared/meta-parser.ts";
import { normalizeRef, WORKFLOW_REF_EXT } from "../shared/agent-ref.ts";
export type { WorkflowMeta, WorkflowSource };

import { getHostServices } from "../core/host-services.ts";
import { getLogger } from "../core/logger.ts";

const logger = getLogger("config-loader");

import {
  discoverResources,
  findWorkspaceRoot,
  type ResourceSource,
  type ScanConfig,
} from "../shared/resource-discovery.ts";



export interface CachedWorkflowMeta extends WorkflowMeta {
  
  path: string;
  
  available: boolean;
  
  source: WorkflowSource;
}



interface CacheEntry {
  meta: CachedWorkflowMeta;
  
  // bigint 纳秒 mtime 作缓存键（Bun 1.3.x mtimeMs 毫秒截断会漏同毫秒内变更，
  // 单源登记见 resource-discovery.ts MtimeCacheEntry）
  mtimeNs: bigint;
}


const cache = new Map<string, Map<string, CacheEntry>>();

function getCacheBucket(workspaceRoot: string): Map<string, CacheEntry> {
  let bucket = cache.get(workspaceRoot);
  if (!bucket) {
    bucket = new Map<string, CacheEntry>();
    cache.set(workspaceRoot, bucket);
  }
  return bucket;
}

function isCacheValid(entry: CacheEntry): boolean {
  
  const file = getCachedFile(entry.meta.path);
  return file !== null && file.mtimeNs === entry.mtimeNs;
}

/** 文件不在盘时的占位 mtime（永不与真实 mtimeNs 相等，恒 miss 缓存） */
const NO_FILE_MTIME_NS = 0n;


function stem(filePath: string): string {
  const base = filePath.split("/").pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}


function toWorkflowSource(source: ResourceSource): WorkflowSource {
  return source === "project-pi-tmp" ? "tmp" : "saved";
}


function deriveResourceSource(filePath: string, workspaceRoot: string): ResourceSource {
  const tmpDir = resolve(workspaceRoot, ".pi/workflows/.tmp");
  const normalized = resolve(filePath);
  return normalized === tmpDir || normalized.startsWith(`${tmpDir}/`) ? "project-pi-tmp" : "user-pi";
}


async function toCachedMeta(
  filePath: string,
  source: ResourceSource,
): Promise<CachedWorkflowMeta> {
  const fallbackName = stem(filePath);
  const wfSource = toWorkflowSource(source);
  try {
    const content = getCachedFileContent(filePath); 
    if (content === null) throw new Error("file not readable");
    const meta = parseResourceMeta(content, "workflow");
    if (meta && meta.kind === "workflow") {
      return { ...meta, path: filePath, available: true, source: wfSource };
    }
    
    
    logger.warn(
      `[config-loader] ${filePath}: 未解析到 @pi-meta 元数据（旧 const meta 格式需迁移）→ available=false`,
    );
  } catch (err) {
    
    logger.debug(`[config-loader] skip unreadable workflow file ${filePath}`, {
      reason: err instanceof Error ? err.message : String(err),
    });
  }
  return {
    kind: "workflow",
    name: fallbackName,
    description: "",
    phases: [],
    path: filePath,
    available: false,
    source: wfSource,
  };
}


export interface WorkflowScanConfig {
  
  projectDir: string;
  
  userDir: string;
  
  tmpDir: string;
  
  npmDirs: string[];
}


function toScanConfig(
  configOrCwd: Partial<WorkflowScanConfig> & { cwd?: string } | undefined,
): ScanConfig {
  
  if (configOrCwd?.projectDir) {
    const workspaceRoot = resolve(configOrCwd.projectDir, "../..");
    return {
      kind: "workflows",
      workspaceRoot,
      hostRoots: [],
      includeTmp: true,
    };
  }

  
  const cwd = configOrCwd?.cwd;
  const workspaceRoot = findWorkspaceRoot(cwd);
  return {
    kind: "workflows",
    workspaceRoot,
    hostRoots: getHostServices().discoveryRoots?.()?.workflows ?? [],
    includeTmp: true,
  };
}

/**
 * @param configOrCwd 完整 WorkflowScanConfig（隔离用）、部分字段（覆盖默认）、
 */
export async function discoverWorkflows(
  configOrCwd?: Partial<WorkflowScanConfig> & { cwd?: string },
): Promise<CachedWorkflowMeta[]> {
  const scanConfig = toScanConfig(configOrCwd);
  const workspaceRoot = scanConfig.workspaceRoot;

  
  const resources = await discoverResources(scanConfig);

  const mergedMap = new Map<string, CachedWorkflowMeta>();
  for (const resource of resources) {
    const cachedMeta = await toCachedMeta(resource.path, resource.source);
    
    if (!cachedMeta.available && mergedMap.has(cachedMeta.name)) {
      continue;
    }
    mergedMap.set(cachedMeta.name, cachedMeta);
  }

  
  
  const merged = Array.from(mergedMap.values()).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  
  const bucket = getCacheBucket(workspaceRoot);
  for (const wf of merged) {
    const file = getCachedFile(wf.path);
    bucket.set(wf.name, { meta: wf, mtimeNs: file?.mtimeNs ?? NO_FILE_MTIME_NS });
  }

  return merged;
}


export async function loadWorkflows(): Promise<CachedWorkflowMeta[]> {
  return discoverWorkflows();
}


export async function getWorkflow(name: string): Promise<CachedWorkflowMeta | undefined> {
  const workspaceRoot = findWorkspaceRoot();
  const bucket = getCacheBucket(workspaceRoot);
  const cached = bucket.get(name);
  if (cached && isCacheValid(cached)) {
    return cached.meta;
  }

  const workflows = await loadWorkflows();
  return workflows.find((wf) => wf.name === name);
}


export async function getWorkflowByPath(ref: string): Promise<CachedWorkflowMeta | undefined> {
  const filePath = normalizeRef(ref, WORKFLOW_REF_EXT);
  if (filePath === null) return undefined;
  const workspaceRoot = findWorkspaceRoot();
  const bucket = getCacheBucket(workspaceRoot);
  const cached = bucket.get(filePath);
  if (cached && isCacheValid(cached)) {
    return cached.meta;
  }
  
  const meta = await toCachedMeta(filePath, deriveResourceSource(filePath, workspaceRoot));
  const file = getCachedFile(filePath);
  if (file) bucket.set(filePath, { meta, mtimeNs: file.mtimeNs });
  return meta;
}


export function invalidateCache(): void {
  
  clearFileCache();
  cache.clear();
}
