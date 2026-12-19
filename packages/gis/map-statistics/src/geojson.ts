/** Extract a single property from a bounded GeoJSON FeatureCollection in feature order. */
import { ClassificationError, classificationLimits } from './thematic.ts'

/**
 * Read a numeric column with no coercion. Absent and null properties are missing observations.
 * @param collection - Parsed GeoJSON FeatureCollection.
 * @param field - Exact property key.
 * @returns A series aligned with the input features.
 */
export function readNumericColumn(collection: unknown, field: string): (number | null)[] {
  function invalid(): never {
    throw new ClassificationError('INVALID_REQUEST', 'Use a GeoJSON FeatureCollection and a numeric property column.')
  }
  if (!collection || typeof collection !== 'object' || !('type' in collection) || collection.type !== 'FeatureCollection'
    || !('features' in collection) || !Array.isArray(collection.features)) return invalid()
  if (collection.features.length > classificationLimits.observations) {
    throw new ClassificationError('BUDGET_EXCEEDED', 'Submit at most 100000 features.')
  }
  return collection.features.map((feature: unknown) => {
    if (!feature || typeof feature !== 'object' || !('type' in feature) || feature.type !== 'Feature'
      || !('properties' in feature)) return invalid()
    const { properties } = feature
    if (properties === null) return null
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return invalid()
    const value = Object.hasOwn(properties, field) ? (properties as Record<string, unknown>)[field] : null
    return value === null || typeof value === 'number' ? value : invalid()
  })
}
