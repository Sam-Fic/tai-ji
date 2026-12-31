

import { parse as parseYaml } from "yaml";

import type {
  AgentMeta,
  ResourceKind,
  ResourceMeta,
  RoutingExample,
  WorkflowMeta,
} from "./resource-meta.ts";


const WORKFLOW_META_RE = /\/\*\s*@pi-meta\s*\n([\s\S]*?)\n\*\//;


const FRONTMATTER_RE = /---\r?\n([\s\S]*?)\r?\n---/;

/**
 * @returns 未匹配返 undefined；匹配返字符串（可能为空 ""）——调用方据 undefined 区分「未找到」。
 */
function extractBlock(content: string, kind: ResourceKind): string | undefined {
  const re = kind === "workflow" ? WORKFLOW_META_RE : FRONTMATTER_RE;
  return re.exec(content)?.[1];
}



function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}
function isString(v: unknown): v is string {
  return typeof v === "string";
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}


function typecheckMeta(raw: unknown, kind: ResourceKind): ResourceMeta | null {
  if (!isPlainObject(raw)) return null;
  const o = raw;

  
  if (!isNonEmptyString(o.name)) return null;
  if (!isString(o.description)) return null;
  const when = isString(o.when) ? o.when : undefined;
  const notFor = isString(o.notFor) ? o.notFor : undefined;

  if (kind === "workflow") {
    return typecheckWorkflowMeta(o, o.name, o.description, when, notFor);
  }
  return typecheckAgentMeta(o, o.name, o.description, when, notFor);
}


function hasAgentOnlyFields(o: Record<string, unknown>): boolean {
  return (
    o.examples !== undefined || o.tools !== undefined || o.model !== undefined
    || o.maxTurns !== undefined
    || o.disallowedTools !== undefined || o.skills !== undefined
  );
}


function hasWorkflowOnlyFields(o: Record<string, unknown>): boolean {
  return o.phases !== undefined || o.parameters !== undefined || o.usage !== undefined;
}


function typecheckPhases(rawPhases: unknown[]): WorkflowMeta["phases"] | null {
  const phases: WorkflowMeta["phases"] = [];
  for (const p of rawPhases) {
    if (isString(p)) {
      phases.push(p);
    } else if (isPlainObject(p) && isNonEmptyString(p.title)) {
      if (p.detail !== undefined && !isString(p.detail)) return null;
      phases.push(isString(p.detail) ? { title: p.title, detail: p.detail } : { title: p.title });
    } else {
      return null;
    }
  }
  return phases;
}


function buildWorkflowMeta(
  name: string,
  description: string,
  phases: WorkflowMeta["phases"],
  parameters: Record<string, unknown> | undefined,
  usage: string | undefined,
  when: string | undefined,
  notFor: string | undefined,
): WorkflowMeta {
  return {
    kind: "workflow",
    name,
    description,
    phases,
    ...(parameters !== undefined ? { parameters } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(when !== undefined ? { when } : {}),
    ...(notFor !== undefined ? { notFor } : {}),
  };
}


function typecheckWorkflowMeta(
  o: Record<string, unknown>,
  name: string,
  description: string,
  when: string | undefined,
  notFor: string | undefined,
): WorkflowMeta | null {
  
  if (hasAgentOnlyFields(o)) return null;
  
  const rawPhases = o.phases;
  if (!Array.isArray(rawPhases)) return null;
  const phases = typecheckPhases(rawPhases);
  if (phases === null) return null;
  
  const parameters = o.parameters;
  if (parameters !== undefined && !isPlainObject(parameters)) return null;
  const usage = isString(o.usage) ? o.usage : undefined;
  return buildWorkflowMeta(name, description, phases, parameters, usage, when, notFor);
}


function typecheckExamples(raw: unknown): RoutingExample[] | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const exs: RoutingExample[] = [];
  for (const e of raw) {
    if (
      isPlainObject(e) &&
      isString(e.match) &&
      isString(e.action) &&
      typeof e.positive === "boolean"
    ) {
      exs.push({ match: e.match, action: e.action, positive: e.positive });
    } else {
      return null;
    }
  }
  return exs;
}


function typecheckMaxTurns(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return raw;
}


function buildAgentMeta(
  name: string,
  description: string,
  examples: RoutingExample[] | undefined,
  tools: string[] | undefined,
  model: string | undefined,
  maxTurns: number | undefined,
  disallowedTools: string[] | undefined,
  skills: string[] | undefined,
  when: string | undefined,
  notFor: string | undefined,
): AgentMeta {
  return {
    kind: "agent",
    name,
    description,
    ...(examples !== undefined ? { examples } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(disallowedTools !== undefined ? { disallowedTools } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(when !== undefined ? { when } : {}),
    ...(notFor !== undefined ? { notFor } : {}),
  };
}


function typecheckAgentMeta(
  o: Record<string, unknown>,
  name: string,
  description: string,
  when: string | undefined,
  notFor: string | undefined,
): AgentMeta | null {
  
  if (hasWorkflowOnlyFields(o)) return null;
  const examples = typecheckExamples(o.examples);
  if (examples === null) return null;
  
  const tools = parseStringListField(o.tools);
  if (tools === null) return null;
  const model = isString(o.model) ? o.model : undefined;
  
  
  
  
  const maxTurns = typecheckMaxTurns(o.maxTurns);
  if (maxTurns === null) return null;
  const disallowedTools = parseStringListField(o.disallowedTools);
  if (disallowedTools === null) return null;
  const skills = parseStringListField(o.skills);
  if (skills === null) return null;
  return buildAgentMeta(name, description, examples, tools, model, maxTurns, disallowedTools, skills, when, notFor);
}


function parseStringListField(raw: unknown): string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    if (!raw.every(isString)) return null;
    return raw as string[];
  }
  if (isString(raw)) {
    const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 ? parts : undefined;
  }
  return null;
}


export function parseResourceMeta(
  content: string,
  kind: ResourceKind,
): ResourceMeta | null {
  const block = extractBlock(content, kind);
  if (block === undefined) return null;
  try {
    const raw = parseYaml(block);
    return typecheckMeta(raw, kind);
  } catch {
    return null;
  }
}


function getYamlLinePos(e: unknown): { line: number; col: number } | undefined {
  if (e !== null && typeof e === "object" && "linePos" in e) {
    const lp = (e as Record<string, unknown>).linePos;
    if (Array.isArray(lp) && lp.length > 0) {
      const first = lp[0];
      if (first !== null && first !== undefined && typeof first === "object"
          && "line" in first && "col" in first) {
        const f = first as Record<string, unknown>;
        if (typeof f["line"] === "number" && typeof f["col"] === "number") {
          return { line: f["line"], col: f["col"] };
        }
      }
    }
  }
  return undefined;
}



export type DetailedResult =
  | { ok: true; meta: ResourceMeta }
  | { ok: false; error: string; linePos?: { line: number; col: number } };


export function parseResourceMetaDetailed(
  content: string,
  kind: ResourceKind,
): DetailedResult {
  const block = extractBlock(content, kind);
  if (block === undefined) {
    return { ok: false, error: "未找到 meta 块（缺少 /* @pi-meta */ 或 frontmatter，或结束符 */ 不在行首）" };
  }
  let raw: unknown;
  try {
    raw = parseYaml(block);
  } catch (e) {
    
    const linePos = getYamlLinePos(e);
    return {
      ok: false,
      error: e instanceof Error ? e.message.split("\n")[0] : String(e),
      ...(linePos !== undefined ? { linePos } : {}),
    };
  }
  try {
    const meta = typecheckMeta(raw, kind);
    if (!meta) {
      return { ok: false, error: "meta 类型校验失败（缺 name/description、phases 非法、kind 字段串类或可选字段类型错）" };
    }
    return { ok: true, meta };
  } catch (e) {
    return { ok: false, error: `meta 类型校验异常: ${e instanceof Error ? e.message : String(e)}` };
  }
}
