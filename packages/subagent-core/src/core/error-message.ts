// toErrorMessage 本地实现（原为 SDK re-export；runner 迁入 core 后 SDK 实现吸收至此断链）。


export function toErrorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  }
  return String(e);
}
