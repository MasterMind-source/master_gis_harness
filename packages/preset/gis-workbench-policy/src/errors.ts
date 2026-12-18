/** Stable failure codes shared by GIS Host consumers. */
import { HarnessError } from '@deepseek-ai/dsh-llm'

import { gisRetryPolicyFor, type GisRetryPolicy } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

export {
  GisErrorTaxonomy, GisStatus, gisRetryPolicies, gisRetryPolicyFor, type GisErrorCode, type GisRetryPolicy,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

/** GIS failure with a machine-readable code preserved by the native tool pipeline. */
export class GisHarnessError extends HarnessError {
  /** Conditions under which the caller may repeat the operation. */
  readonly retryPolicy: GisRetryPolicy

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.retryPolicy = gisRetryPolicyFor(code)
  }
}
