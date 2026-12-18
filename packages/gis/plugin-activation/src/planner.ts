import type { ActivationDiagnostic, ActivationIntent, ActivationOperation, ActivationPreview, ActivationSnapshot, DiagnosticCode, Row } from './contract.ts'

/** @param rows - normalized operator mapping. @param snapshot - current native facts. @param intent - validated selection request.
 * @returns Review-only bundle operations when every required selection is safe to propose. */
export function previewSelection(rows: ReadonlyMap<string, Row>, snapshot: ActivationSnapshot,
  intent: ActivationIntent): ActivationPreview {
  const observed = new Map(snapshot.entries.map(entry => [entry.id, entry]))
  const excluded = new Set(intent.disable)
  const include = [...intent.enable].sort()
  const disable = [...intent.disable].sort()
  const diagnostics = new Map<string, ActivationDiagnostic>()
  const note = (code: DiagnosticCode, id: string, related: string | null = null, level: ActivationDiagnostic['level'] = 'blocker') => {
    diagnostics.set(JSON.stringify([code, id, related]), { code, id, related, level })
  }
  const ordered: string[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (id: string, parent: string | null = null) => {
    if (visiting.has(id)) {
      note('DEPENDENCY_CYCLE', id, parent)
      return
    }
    if (visited.has(id)) return
    const row = rows.get(id)
    if (!row) {
      if (parent === null) note('UNKNOWN_PLUGIN', id)
      else note('DEPENDENCY_MISSING', parent, id)
      return
    }
    visiting.add(id)
    for (const required of row.requires) visit(required, id)
    visiting.delete(id)
    visited.add(id)
    ordered.push(id)
  }
  for (const id of include) visit(id)
  const requiredClosure = [...ordered]
  const enabling = new Set(requiredClosure)
  if (excluded.size) {
    for (const row of snapshot.entries) {
      if ((row.bundle?.selected || row.loader?.enabled) && !excluded.has(row.id)) visit(row.id)
    }
  }

  const operations: ActivationOperation[] = []
  for (const id of ordered) {
    if (excluded.has(id)) note('DEPENDENCY_IN_USE', id)
  }
  function plan(id: string, selection: 'enable' | 'disable') {
    const state = observed.get(id)
    if (!state) {  note('UNKNOWN_PLUGIN', id); return }
    if (!state.binding) {  note('UNMAPPED_PLUGIN', id); return }
    const bundle = state.bundle
    if (!bundle || bundle.availability === 'missing') {  note('BUNDLE_UNAVAILABLE', id); return }
    if (bundle.error) {  note('BUNDLE_ERROR', id); return }
    if (bundle.declaredRow !== 'matched') {  note('BUNDLE_MAPPING_CONFLICT', id); return }
    if (selection === 'enable' && state.readiness !== 'ready' && state.readiness !== 'not-required') {
      note('BACKEND_NOT_READY', id)
    }
    if (bundle.selected === (selection === 'enable')) {
      if (selection === 'enable' && state.loader?.phase !== 'active') note('LOADER_INACTIVE', id, null, 'warning')
      return
    }
    if (!bundle.separateRow) {  note('BUNDLE_HAS_OTHER_ROWS', id); return }
    if (bundle.protected) {  note('BUNDLE_PROTECTED', id); return }
    operations.push({ id, bundle: state.binding.bundle, selection })
  }
  for (const id of requiredClosure) {
    const row = rows.get(id)
    for (const optional of row?.optional ?? []) {
      const target = observed.get(optional)
      if (excluded.has(optional) || (!enabling.has(optional) &&
        (!target?.bundle?.selected || target.bundle.error || target.bundle.declaredRow !== 'matched' ||
          (target.readiness !== 'ready' && target.readiness !== 'not-required')))) {
        note('OPTIONAL_UNAVAILABLE', id, optional, 'warning')
      }
    }
    plan(id, 'enable')
  }
  for (const id of disable) plan(id, 'disable')
  const items = [...diagnostics.values()]
  const ready = items.every(item => item.level === 'warning')
  return {
    schemaVersion: 1, snapshotId: snapshot.snapshotId, scope: snapshot.scope, disposition: 'review-only',
    ready, requested: { enable: include, disable }, requiredClosure,
    operations: ready ? operations : [], diagnostics: items,
    application: !ready ? 'unknown' : !operations.length ? 'none' : snapshot.nativeHmrObserved ? 'unknown' : 'restart-required',
    liveSessionCount: snapshot.liveSessionCount, impact: snapshot.impact,
  }
}
