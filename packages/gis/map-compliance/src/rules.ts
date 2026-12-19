/** Validate pinned declarative rules before admitting them to the sandbox. */

const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
const field = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fields(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

function identifier(value: unknown) {
  return typeof value === 'string' && id.test(value)
}

function dimension(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 10000
}

/**
 * @param value - Parsed JSON from an immutable rule-pack file.
 * @returns Whether the file uses only declared technical checks and legal review markers.
 */
export function validRulePack(value: unknown): boolean {
  if (!object(value) || !fields(value, ['schemaVersion', 'ruleSetId', 'rules'], ['ruleSetVersion'])
    || value.schemaVersion !== 1 || !identifier(value.ruleSetId)
    || (value.ruleSetVersion !== undefined && !identifier(value.ruleSetVersion))
    || !Array.isArray(value.rules) || value.rules.length < 1 || value.rules.length > 64) return false
  const ids = new Set<unknown>()
  return value.rules.every((rule: unknown) => {
    const common = ['id', 'category', 'type']
    if (!object(rule) || !identifier(rule.id) || ids.has(rule.id)) return false
    ids.add(rule.id)
    if (rule.category === 'legal') return fields(rule, common) && rule.type === 'human_review'
    if (rule.category !== 'technical'
      || (rule.severity !== undefined && rule.severity !== 'fail' && rule.severity !== 'warn')) return false
    if (rule.type === 'metadata_required') {
      return fields(rule, [...common, 'field'], ['severity']) && typeof rule.field === 'string' && field.test(rule.field)
    }
    return rule.type === 'png_dimensions' && fields(rule, [...common, 'expected'], ['severity'])
      && object(rule.expected) && fields(rule.expected, ['width', 'height'])
      && dimension(rule.expected.width) && dimension(rule.expected.height)
  })
}
