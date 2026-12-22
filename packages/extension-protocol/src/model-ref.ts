/**
 * 模型引用串判据（provider/modelId 语法单源）——零依赖、零 IO、零 env，单列子入口
 * 不进桶出口（aggregation / model-tiers 同型：自足纯模块 + 顶层 exports 语义子入口）。
 *
 * 为什么单源收在本包（B-1/C-1）：「provider/modelId」的权威语法此前在
 * @zhushanwen/subagent-core shared/model-ref.ts（parseModelSelector），档位表写读
 * 校验（model-tiers.ts）另写了一份更窄的正则（拒 modelId 段含 `/` 与任何 `:`）——
 * 网关型多段 modelId（openrouter/anthropic/claude-x）与 ollama tag
 * （ollama/llama3:8b）在派发侧合法、在档位表被拒，档位表不能比派发校验更窄。
 * subagent-core 依赖本包（单向；本包禁止 import subagent-core），判据只能下沉到
 * 依赖箭头的下游：本模块持语法本体，subagent-core parseModelSelector/isModelRef
 * 委托至此（白名单传 THINKING_ORDER），model-tiers 写读校验消费 isPureModelRef
 * （白名单透传调用方枚举）——三处同判，不再漂移。
 *
 * 语法：`provider/id[:thinkingLevel]`——`/` 取第一个（id 自身可含 `/`）；`:level`
 * 后缀仅在取值命中白名单时才不构成 id（`foo:bar` 这类冒号仍属 id）。白名单经参数
 * 传入（D2「枚举参数化」裁决先例，validateModelTiers opts.allowedThinkingLevels
 * 同型）：本包零运行时依赖，不内联第四份 thinking level 枚举，调用方各传自己的
 * 同源常量（写侧 runtime 传 PI_THINKING_LEVELS，宿主读侧/委托方传 THINKING_ORDER）。
 */

/** 无损解析产物（与 subagent-core ParsedModelSelector 同形；字段语义见 parseModelRef）。 */
export interface ParsedModelRef { // oe-exempt:20261220:framework:仓内模型引用语法单一权威（model-ref.ts 单源契约，先立接口防漂移；审计 B-1 修复）
	/** 原始输入串（未处理）。 */
	readonly input: string
	/** 剥掉白名单命中的 `:level` 后缀后的串（身份裁决与 registry 匹配用）。 */
	readonly ref: string
	/** ref 里的 provider（无 `/` 或 `/` 在首位时为空串）。 */
	readonly provider: string
	/** ref 里的 id（无 `/` 时为空串；可含 `/` 与非白名单冒号）。 */
	readonly id: string
	/** 串里显式写明的思考档位（仅命中白名单时给出）。 */
	readonly thinkingLevel?: string
}

/** 判据选项：`:level` 后缀白名单（调用方传入，见文件头 D2 枚举参数化）。 */
export interface ParseModelRefOptions { // oe-exempt:20261220:framework:枚举参数化契约（D2 裁决先例 validateModelTiers 同形态），单实现常态
	allowedThinkingLevels: readonly string[]
}

/**
 * 模型引用串的无损解析（语法单点；档位随串返回，调用方不允许自己再切一次）。
 *
 * 纯语法函数：不判空白、不判段非空（那些属 isPureModelRef 的「纯引用」判定），
 * 与 subagent-core parseModelSelector 既有语义等价（同白名单下逐字节同结果）。
 */
export function parseModelRef(input: string, opts: ParseModelRefOptions): ParsedModelRef {
  // 按长度降序拼正则避免短串误匹配（白名单值应为纯词字符）；空白名单用 (?!)
  // 防退化成「剥掉末尾冒号」的误匹配。
  const alt =
		opts.allowedThinkingLevels.length > 0
		  ? [...opts.allowedThinkingLevels].sort((a, b) => b.length - a.length).join("|")
		  : "(?!)"
  const ref = input.replace(new RegExp(`:(${alt})$`), "")
  const level = ref === input ? undefined : input.slice(ref.length + 1)
  const slashIdx = ref.indexOf("/")
  const provider = slashIdx > 0 ? ref.slice(0, slashIdx) : ""
  const id = slashIdx > 0 ? ref.slice(slashIdx + 1) : ""
  return {
    input,
    ref,
    provider,
    id,
    ...(level !== undefined ? { thinkingLevel: level } : {}),
  }
}

/**
 * 纯 `provider/modelId` 引用判据（无 `:level` 后缀形态；档位表 model 字段用）：
 * provider 段非空、id 段非空（多斜杠 id 放行——第一个 `/` 之后全是 id）、整串无
 * 空白、`:level` 后缀未命中白名单（命中即「带档位形态」，不属纯引用——档位的思考
 * 档走 tier.thinkingLevel 字段，不藏在 model 串里；非白名单冒号仍属 id，放行）。
 */
export function isPureModelRef(input: string, opts: ParseModelRefOptions): boolean {
  if (/\s/.test(input)) return false
  const parsed = parseModelRef(input, opts)
  return parsed.thinkingLevel === undefined && parsed.provider.length > 0 && parsed.id.length > 0
}
