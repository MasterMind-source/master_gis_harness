/** Manifest capabilities are static grants. Runtime workspace authorization still applies. */
import table from './capabilities.generated.ts'

for (const row of Object.values(table)) {
  Object.freeze(row.permissions)
  if ('layoutDelivery' in row) Object.freeze(row.layoutDelivery)
  if ('batch' in row) {
    Object.freeze(row.batch.requiredFields)
    Object.freeze(row.batch)
  }
  Object.freeze(row)
}
Object.freeze(table)

type Row = typeof table[keyof typeof table]
/** The receipt profile pins the wire format independently of the installed plugin. */
export interface GisCapability {
  readonly id: string
  readonly permissions: readonly ('preview' | 'delivery' | 'readOnly' | 'batchRead')[]
  readonly receiptVersion: 0 | 1 | 2
  readonly profile?: Extract<Row, { profile: string }>['profile']
  readonly composite?: Extract<Row, { composite: string }>['composite']
  readonly version?: string
  readonly artifactKind?: string
  /** Same-Session print layout only. The production manifest remains ineligible for delivery. */
  readonly layoutDelivery?: { readonly mode: 'single-v1'; readonly file: 'layout.png' }
  readonly batch?: {
    readonly requiredFields: readonly string[]
    readonly missing: string
    readonly limitCode: string
    readonly exceeded: string
  }
}

/**
 * Look up the permissions of a registered GIS tool.
 * @param tool - Exact registered name.
 * @returns Declared grants, absent for unknown names.
 */
export function gisCapability(tool: unknown): GisCapability | undefined {
  if (typeof tool !== 'string' || !Object.hasOwn(table, tool)) return
  return table[tool as keyof typeof table]
}

/**
 * Check whether a tool may issue delivery receipts.
 * @param tool - Exact registered name.
 * @returns Only producers with an audited receipt profile.
 */
export function auditedProducer(tool: unknown): GisCapability | undefined {
  const row = gisCapability(tool)
  return row?.receiptVersion ? row : undefined
}
