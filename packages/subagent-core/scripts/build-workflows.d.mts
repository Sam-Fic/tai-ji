// 类型声明：build-workflows.mjs（D8 单平台构建器单入口）的导出面。
// 仅覆盖跨文件消费的导出；内部常量（EXPECTED_* 表、词法改写规则）不属公共契约。

export declare const PROJECT_WORKFLOW_NAMES: readonly string[];

export declare const PRIVATE_PROJECT_WORKFLOW_NAMES: readonly string[];

export declare function piProductOutDir(name: string): string;

export declare function piProductPath(name: string): string;

export declare const PRIMITIVE_TYPE_KEYS: Set<string>;

export declare const NATIVE_DISPATCH_MARK: string;

export declare function extractSchemaKeys(piTpl: string): string[];

export declare function translateNativeAsk(
  src: string,
  schemaKeys: string[],
  name: string,
  opts?: { expectedDispatch?: number },
): string;

export declare function buildProjectWorkflows(options?: { sourceDir?: string }): {
  pi: Record<string, string>;
};

export declare function runBuildOrCheck(opts: { check: boolean }): { dirty: number };
