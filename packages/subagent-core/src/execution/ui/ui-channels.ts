// UI 通道 marker 解析与通道注册表（原 SDK ui-channels.ts 吸收，宿主为 core 进程内形态）。

const NUL = "\0";


export interface ParsedChannel {
  
  channel?: string;
  
  channelPayload?: unknown;
}


export interface ExtensionUiRequestLike {
  method: string;
  
  title?: string;
  
  options?: string[];
  
  widgetKey?: string;
  
  widgetLines?: string[] | undefined;
  
  [key: string]: unknown;
}


export type ChannelHandler = (req: unknown) => Promise<unknown>;


export interface UiChannelRegistry {
  register(channel: string, handler: ChannelHandler): void;
  resolve(channel: string): ChannelHandler | undefined;
  list(): string[];
}


function normalizeChannelName(markerLiteral: string): string {
  let name = markerLiteral;
  
  if (name.startsWith("TAIJI_")) {
    name = name.slice("TAIJI_".length);
  }
  
  if (name.endsWith(":")) {
    name = name.slice(0, -1);
  }
  return name.toLowerCase();
}


function parseMarkerFromField(str: string): string | undefined {
  if (!str.startsWith(NUL)) return undefined;
  
  const literal = str.slice(NUL.length);
  if (literal === "") return undefined;
  return normalizeChannelName(literal);
}


function parseInlineMarkerFromField(str: string): { channel: string } | undefined {
  if (!str.startsWith(NUL)) return undefined;
  const rest = str.slice(NUL.length);
  
  
  const colonIdx = rest.indexOf(":");
  let literal: string;
  if (colonIdx >= 0) {
    literal = rest.slice(0, colonIdx + 1); 
  } else {
    literal = rest;
  }
  if (literal === "") return undefined;
  return { channel: normalizeChannelName(literal) };
}


function parseFromMarkerString(
  title: string | undefined,
  options: string[] | undefined,
): ParsedChannel {
  if (title === undefined) return {};
  const channel = parseMarkerFromField(title);
  if (channel === undefined) return {};
  
  let payload: unknown;
  if (options !== undefined && options.length > 0) {
    try {
      payload = JSON.parse(options[0]);
    } catch {
      payload = undefined; 
    }
  }
  return { channel, channelPayload: payload };
}


function parseFromMarkerArray(
  widgetLines: string[] | undefined,
): ParsedChannel {
  if (widgetLines === undefined || widgetLines.length === 0) return {};
  const firstLine = widgetLines[0];
  if (typeof firstLine !== "string") return {};
  const parsed = parseInlineMarkerFromField(firstLine);
  if (parsed === undefined) return {};
  
  let payload: unknown;
  const rest = firstLine.slice(NUL.length);
  const colonIdx = rest.indexOf(":");
  if (colonIdx >= 0) {
    const jsonStr = rest.slice(colonIdx + 1);
    if (jsonStr !== "") {
      try {
        payload = JSON.parse(jsonStr);
      } catch {
        payload = undefined; 
      }
    }
  }
  return { channel: parsed.channel, channelPayload: payload };
}

/**
 * @param req ExtensionUiRequestLike（method + 对应字段）
 * @returns ParsedChannel（channel/channelPayload 可选）
 */
export function parseChannel(req: ExtensionUiRequestLike): ParsedChannel {
  switch (req.method) {
    case "select":
      return parseFromMarkerString(req.title, req.options);
    case "setWidget":
      return parseFromMarkerArray(req.widgetLines);
    default:
      return {};
  }
}


export function createUiChannelRegistry(): UiChannelRegistry {
  const handlers = new Map<string, ChannelHandler>();
  return {
    register(channel: string, handler: ChannelHandler): void {
      handlers.set(channel, handler);
    },
    resolve(channel: string): ChannelHandler | undefined {
      return handlers.get(channel);
    },
    list(): string[] {
      return Array.from(handlers.keys());
    },
  };
}
