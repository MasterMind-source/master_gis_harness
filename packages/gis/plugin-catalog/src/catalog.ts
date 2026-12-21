/** Static catalog lookups for profile compilation and Agent activation planning. */
import catalog, { catalogSourceSummary, extensionModules } from './catalog.generated.ts'

/** Placement of a canonical entry in the core, on-demand local library, or deferred cloud catalog. */
export type GisCatalogSource = keyof typeof catalogSourceSummary

/** Audited entry metadata for selecting a module before observing or mounting it. */
export interface GisCatalogEntry {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly primaryClass: 'I' | 'II' | 'III'
  readonly professionalSubclass: 'III-A' | 'III-B' | null
  readonly designStatus: 'DESIGNED' | 'REVIEWED' | 'RESERVED'
  readonly source: GisCatalogSource
  readonly packageName: string
  /** Exact module identifier, including the subpath for a shared package entry. */
  readonly moduleSpecifier: string
  readonly tools: readonly string[]
  /** Selection requires a separate development grant regardless of catalog source. */
  readonly requiresSeparateAuthorization?: true
  /** The module needs an isolated Cordis mount when selected for an Agent. */
  readonly requiresIsolatedMount?: true
}

const modules: Readonly<Partial<Record<string, { specifier: string }>>> = extensionModules

/** All audited canonical entries in ID order, available without loading their implementations. */
export const gisCatalogEntries: readonly GisCatalogEntry[] = Object.freeze(catalog.entries.map(row => Object.freeze({
  ...row, tools: Object.freeze([...row.tools]), moduleSpecifier: modules[row.id]?.specifier ?? row.packageName,
})))

/** Counts of entries, distinct packages, tools and tool workflow contracts per source. */
export { catalogSourceSummary as gisCatalogSourceSummary } from './catalog.generated.ts'

/**
 * Resolve one canonical GIS catalog entry before mounting.
 * @param id - Exact canonical GIS plugin ID.
 * @returns The immutable declaration, or undefined when no entry owns that ID.
 */
export function getGisCatalogEntry(id: string): GisCatalogEntry | undefined {
  return gisCatalogEntries.find(entry => entry.id === id)
}

/**
 * Resolve all canonical entries contributed by one npm package.
 * @param packageName - Exact npm package name without an export subpath.
 * @returns Matching entries in ID order, or an empty array for an unknown package.
 */
export function getGisCatalogEntriesByPackage(packageName: string): readonly GisCatalogEntry[] {
  return gisCatalogEntries.filter(entry => entry.packageName === packageName)
}
