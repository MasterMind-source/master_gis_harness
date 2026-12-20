/** Static non-training execution budgets for audited GIS tool and Host service owners. */
import { resourceBudgets, serviceWorkflowContracts } from './governance.generated.ts'

/** CPU and cache limits declared by a package, independent of current Host capacity. */
export type GisResourceBudget = (typeof resourceBudgets)[keyof typeof resourceBudgets]

/**
 * Read a declared non-training budget for an exact tool or Host service identity.
 * @param name - Static tool name or canonical service ID.
 * @returns A detached budget, or undefined when the package declares none.
 */
export function gisResourceBudget(name: string): GisResourceBudget | undefined {
  if (!Object.hasOwn(resourceBudgets, name)) return
  return { ...resourceBudgets[name as keyof typeof resourceBudgets] }
}

/**
 * Read a package-declared service workflow description for Host diagnostics.
 * @param id - Canonical service ID.
 * @returns Detached service semantics, with no tool registration or execution authority.
 */
export function gisServiceWorkflowContract(id: string):
  (typeof serviceWorkflowContracts)[keyof typeof serviceWorkflowContracts] | undefined {
  if (!Object.hasOwn(serviceWorkflowContracts, id)) return
  return structuredClone(serviceWorkflowContracts[id as keyof typeof serviceWorkflowContracts])
}
