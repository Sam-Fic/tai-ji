import { SampleContract as Contract1 } from "./sample"

export function toContractFileName(customType: string): string {
  return customType.split('/').map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, '__')).join('/') + '.ts'
}

export const CONTRACTS = {
  "sample": Contract1,
}
