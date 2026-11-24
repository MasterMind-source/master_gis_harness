/** Explicit deployment interpreter, roots and finite resource caps. */
export interface Config {
  python: string
  trustedRoots: string[]
  maxFileBytes: number
  maxSamples: number
  maxCells: number
  maxHullChecks: number
  maxOutputBytes: number
  memoryBytes: number
  timeoutMs: number
}

export interface Request { input: string; outputDir: string; layer: string; valueField: string; method: 'idw'; crs: string; extent: number[]; cellSize: number; valueUnit: string; observationSupport: string; duplicatePolicy: 'reject'; missingPolicy: 'reject' | 'exclude'; missingSentinels: number[]; extrapolation: 'inside_hull_only'; idw: { power: number; neighbors: number; maxPoints: number; radius: number }; validation: { scheme: 'spatial_block'; folds: number; blockSize: number; seed: number } }
