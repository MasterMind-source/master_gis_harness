/** Data declarations for the shipped template entries in the GIS library index. */
import type { AssetFile, AssetPackKind } from './types.ts'

/** One official data-only template with its registry import kind and indexed file. */
export interface LibraryTemplateEntry {
  readonly id: string
  readonly kind: 'template'
  readonly version: string
  readonly packKind: Extract<AssetPackKind, 'template' | 'rule-pack' | 'symbol-pack'>
  readonly files: readonly [AssetFile]
}

// Existing fixture imports use these declarations' original module path.
export { packIndex, snapshotIndex } from './validation.ts'
