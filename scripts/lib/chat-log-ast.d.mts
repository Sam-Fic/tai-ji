export interface SourceFileLike { readonly fileName: string }
export interface AppendEntryCall { readonly line: number; readonly value: string | undefined }
export interface NamedCall { readonly line: number; readonly firstArgument: unknown }
export type ImportResolver = (fromFile: string, moduleSpecifier: string) => SourceFileLike | undefined
export declare function scriptContent(source: string, fileName: string): string
export declare function parseScript(source: string, fileName?: string): SourceFileLike
export declare function findNamedCalls(source: string, name: string, fileName?: string): NamedCall[]
export declare function findAppendEntryCalls(source: string, fileName?: string, resolveImport?: ImportResolver): AppendEntryCall[]
export declare function hasTruthyProperty(source: string, name: string, fileName?: string): boolean
export declare function createImportResolver(readSource: (absolutePath: string) => string | undefined): ImportResolver
