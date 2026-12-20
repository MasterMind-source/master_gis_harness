/** Sandbox fields shared by the reviewed runner and its advisory tabular plans. */
import { z } from 'zod'

/** Review-bound image selection and optional resource requests. */
export const scienceFields = {
  image: z.enum(['gis-oci-cpu', 'sci']).optional(),
  memoryTierGiB: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional(),
  stagingBytes: z.int().positive().optional(),
}

/** Tool metadata for the pinned CPU images and sandbox budgets. */
export const scienceParameters = {
  image: { type: 'string', enum: scienceFields.image.unwrap().options, description: 'Offline image profile. Use sci for the pinned scientific Python stack.' },
  memoryTierGiB: { type: 'integer', enum: [1, 2, 4], description: 'Optional sandbox memory tier in GiB.' },
  stagingBytes: { type: 'integer', description: 'Optional sandbox private staging limit in bytes.' },
} as const

/** @param request - Validated, optional CPU sandbox settings.
 * @param fallback - CPU profile selected for this experiment.
 * @returns Arguments to include in the independent experiment review.
 */
export function plannedSandbox({ image, memoryTierGiB, stagingBytes }: z.infer<z.ZodObject<typeof scienceFields>>,
  fallback: 'gis-oci-cpu' | 'sci') {
  return { image: image ?? fallback, ...(memoryTierGiB !== undefined && { memoryTierGiB }),
    ...(stagingBytes !== undefined && { stagingBytes }) }
}
