// Shared runtime JSON coercion helpers for parsing untrusted vendor CLI wire frames.

export type Fields = Record<string, unknown>

export const object = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
export const fields = (v: unknown): Fields => (object(v) ? v : {})
export const str = (v: unknown): string => (typeof v === 'string' ? v : '')
export const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
export const rows = (v: unknown): Fields[] => (Array.isArray(v) ? v.map(fields) : [])
export const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
export const count = (v: unknown): number => (nonNegInt(v) ? v : 0)
export const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}
