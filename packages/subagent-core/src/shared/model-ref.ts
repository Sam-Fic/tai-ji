
export interface ModelRef {
  provider: string;
  id: string;
}


export interface SplitModelRef {
  
  provider: string;
  
  id: string;
  
  name: string;
}


export function splitModelRef(modelStr: string): SplitModelRef {
  const slashIdx = modelStr.indexOf("/");
  if (slashIdx > 0) {
    return { provider: modelStr.slice(0, slashIdx), id: modelStr.slice(slashIdx + 1), name: modelStr };
  }
  return { provider: "", id: modelStr, name: modelStr };
}


export function joinModelRef(ref: SplitModelRef): string {
  return ref.provider === "" ? ref.id : `${ref.provider}/${ref.id}`;
}


export interface ModelRefSource {
  getAvailable(): ReadonlyArray<{ provider: string; id: string }>;
}


export const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;


export type ThinkingLevel = (typeof THINKING_ORDER)[number];


const MODEL_LIST_LIMIT = 20;


export function assertThinkingLevel(level: string | undefined): ThinkingLevel | undefined {
  if (level === undefined) return undefined;
  const hit = THINKING_ORDER.find((l) => l === level);
  if (hit === undefined) {
    throw new Error(
      `Invalid thinkingLevel "${level}". Allowed values: ${THINKING_ORDER.join(", ")}. ` +
        `Retry with one of the allowed values, or omit the param.`,
    );
  }
  return hit;
}


import { parseModelRef } from "@zhushanwen/extension-protocol/model-ref";


export interface ParsedModelSelector {
  
  readonly input: string;
  
  readonly ref: string;
  
  readonly provider: string;
  
  readonly id: string;
  
  readonly thinkingLevel?: ThinkingLevel;
}


export function parseModelSelector(input: string): ParsedModelSelector {
  const parsed = parseModelRef(input, { allowedThinkingLevels: THINKING_ORDER });
  const level =
    parsed.thinkingLevel !== undefined
      ? 
    
      THINKING_ORDER.find((l) => l === parsed.thinkingLevel)
      : undefined;
  return {
    input: parsed.input,
    ref: parsed.ref,
    provider: parsed.provider,
    id: parsed.id,
    ...(level !== undefined ? { thinkingLevel: level } : {}),
  };
}


export function isModelRef(input: string): boolean {
  const { provider, id } = parseModelSelector(input);
  return provider.length > 0 && id.length > 0;
}


function collectCaseVariants(
  provider: string,
  id: string,
  source: ModelRefSource,
): string[] {
  const lowerId = id.toLowerCase();
  return source
    .getAvailable()
    .filter((m) => m.provider === provider && m.id !== id && m.id.toLowerCase() === lowerId)
    .map((m) => `${m.provider}/${m.id}`);
}


function ambiguousVariantError(ref: string, variants: string[]): Error {
  return new Error(
    `Model "${ref}" matches a registry entry exactly, but registry contains ambiguous case variants ` +
      `for ${ref}: [${variants.join(", ")}].\n` +
      `Recovery: remove the duplicate case variant from models.json (or the models-store cache) ` +
      `so exactly one case form remains, then retry with the exact registry string.`,
  );
}


export function modelRefFromVerified(
  info: { provider: string; id: string },
  source: ModelRefSource,
): ModelRef {
  const twins = collectCaseVariants(info.provider, info.id, source);
  if (twins.length > 0) {
    throw ambiguousVariantError(`${info.provider}/${info.id}`, [`${info.provider}/${info.id}`, ...twins]);
  }
  return { provider: info.provider, id: info.id };
}


function findCaseVariantSuggestions(
  provider: string,
  id: string,
  source: ModelRefSource,
): string[] {
  const lowerId = id.toLowerCase();
  return source
    .getAvailable()
    .filter((m) => m.provider === provider && m.id.toLowerCase() === lowerId)
    .map((m) => `${m.provider}/${m.id}`);
}


function findSimilarSuggestions(
  provider: string,
  id: string,
  source: ModelRefSource,
  exclude: ReadonlySet<string>,
): string[] {
  const lowerId = id.toLowerCase();
  const lowerProvider = provider.toLowerCase();
  return source
    .getAvailable()
    .map((m) => `${m.provider}/${m.id}`)
    .filter((full) => {
      if (exclude.has(full)) return false;
      const slashIdx = full.indexOf("/");
      const mProvider = full.slice(0, slashIdx);
      const mId = full.slice(slashIdx + 1);
      const lowerMId = mId.toLowerCase();
      const lowerMProvider = mProvider.toLowerCase();
      return (
        lowerMId.includes(lowerId) ||
        lowerId.includes(lowerMId) ||
        lowerMProvider.includes(lowerProvider) ||
        lowerProvider.includes(lowerMProvider)
      );
    })
    .slice(0, MODEL_LIST_LIMIT);
}


interface NotFoundMarker {
  refNotFound: true;
  
  refInput: string;
}


function notFoundError(
  input: string,
  prefix: string,
  provider: string,
  id: string,
  source: ModelRefSource,
): Error & NotFoundMarker {
  const lines = [
    `Model "${input}"${prefix} is not a registry entry. ` +
      `Registry match is case-sensitive — the string must equal a registry entry exactly, including letter case.`,
  ];

  const caseVariants = id.length > 0 ? findCaseVariantSuggestions(provider, id, source) : [];
  if (caseVariants.length > 0) {
    lines.push(`Did you mean one of these?`);
    for (const full of caseVariants) {
      lines.push(`  ${full}   ← case variant of "${id}"`);
    }
    const similar = findSimilarSuggestions(provider, id, source, new Set(caseVariants));
    if (similar.length > 0) {
      lines.push(`Other models you may have meant (similar id/provider):`);
      for (const full of similar) lines.push(`  ${full}`);
    }
  } else {
    const available = source.getAvailable().map((m) => `${m.provider}/${m.id}`);
    if (available.length === 0) {
      lines.push(`Registry has no available models.`);
    } else {
      const similar = findSimilarSuggestions(provider, id, source, new Set());
      if (similar.length > 0) {
        lines.push(`Other models you may have meant (similar id/provider):`);
        for (const full of similar) lines.push(`  ${full}`);
      } else {
        lines.push(`No similar models found.`);
        lines.push(`Available models:`);
        for (const full of available.slice(0, MODEL_LIST_LIMIT)) lines.push(`  ${full}`);
      }
    }
  }

  lines.push(`Or omit the \`model\` param to inherit the main agent model.`);
  const err = new Error(lines.join("\n")) as Error & NotFoundMarker;
  err.refNotFound = true;
  err.refInput = input;
  return err;
}


export function assertCanonicalModelRef(
  input: string,
  source: ModelRefSource,
  opts: { source?: string } = {},
): ModelRef {
  const prefix = opts.source ? ` (${opts.source})` : "";
  const { provider, id } = parseModelSelector(input);

  if (provider.length > 0 && id.length > 0) {
    const exact = source
      .getAvailable()
      .find((m) => m.provider === provider && m.id === id);
    if (exact) {
      const twins = collectCaseVariants(exact.provider, exact.id, source);
      if (twins.length > 0) {
        throw ambiguousVariantError(`${exact.provider}/${exact.id}`, [
          `${exact.provider}/${exact.id}`,
          ...twins,
        ]);
      }
      return { provider: exact.provider, id: exact.id };
    }
  }

  throw notFoundError(input, prefix, provider, id, source);
}
