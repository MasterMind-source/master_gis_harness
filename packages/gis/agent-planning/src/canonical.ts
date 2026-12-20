/** Stable ordering and hashing shared by the GIS planning formats. */
import { createHash } from 'node:crypto'

/**
 * Compare identifiers in code unit order.
 * @param a - Left identifier.
 * @param b - Right identifier.
 * @returns Negative, zero or positive in identifier order.
 */
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

/**
 * Hash JSON data with sorted object keys and preserved array order.
 * @param value - JSON-serializable planning data.
 * @returns Lowercase hexadecimal SHA-256.
 */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

/** @param value - JSON-serializable data. @returns JSON with canonical object key order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown): unknown => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => compare(a, b)))
  })
}
