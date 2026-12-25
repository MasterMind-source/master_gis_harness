/** Deployment budgets for GIS context and per-turn selection details. */
import { GIS_CONTEXT_LIMITS } from '@deepseek-ai/dsh-gis-agent-context'
import { resolveHistoricalCodePolicy, type HistoricalCodePolicy } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

/** Optional settings accepted on the GIS bridge row. Sizes count UTF-8 bytes. */
export interface GisContextBudgetConfig {
  /** Serialized model context budget, from 128 to 4096 bytes. */
  maxBytes?: number
  /** Maximum displayed workspace items. */
  maxItems?: number
  /** Maximum file references sent for inspection, capped by the service. */
  maxReferences?: number
  /** Snapshot byte ceiling, capped by the service. */
  snapshotBytes?: number
  /** Complete serialized selection details budget per turn, up to 32768 bytes. */
  selectionTurnBytes?: number
  /** Session history thresholds for model requests, token measurement and compaction. */
  historicalCodePolicy?: Partial<HistoricalCodePolicy>
}

/** Validate explicit limits and resolve the bridge defaults. */
export const gisContextBudgetSchema = z.object({
  maxBytes: z.int().min(128).max(4096).default(4096),
  maxItems: z.int().min(1).max(GIS_CONTEXT_LIMITS.maxReferences).default(8),
  maxReferences: z.int().min(1).max(GIS_CONTEXT_LIMITS.maxReferences).default(24),
  snapshotBytes: z.int().min(1).max(GIS_CONTEXT_LIMITS.snapshotBytes).default(32_768),
  selectionTurnBytes: z.int().min(1).max(32_768).default(32_768),
  historicalCodePolicy: z.unknown().optional().transform(value => resolveHistoricalCodePolicy(value)),
})
