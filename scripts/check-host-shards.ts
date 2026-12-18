/** Bound TypeScript's diagnostic caches while keeping the full Host program in every worker. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import ts from 'typescript'

const shards = 3

function check(diagnostics: readonly ts.Diagnostic[]): void {
  if (diagnostics.length === 0) return
  console.error(ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: name => name,
    getCurrentDirectory: () => process.cwd(),
    getNewLine: () => ts.sys.newLine,
  }))
  process.exit(1)
}

function diagnose(index: number) {
  const config = ts.getParsedCommandLineOfConfigFile(resolve('tsconfig.host.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { check([diagnostic]) },
  })
  assert(config)
  check(config.errors)
  assert(config.options.noEmit && !config.options.noCheck && config.projectReferences?.length)
  const program = ts.createProgram({
    rootNames: config.fileNames,
    options: config.options,
    projectReferences: config.projectReferences,
  })
  check(program.getConfigFileParsingDiagnostics())
  check(program.getSyntacticDiagnostics())
  check(program.getOptionsDiagnostics())
  check(program.getGlobalDiagnostics())

  const files = program.getSourceFiles()
  const hash = createHash('sha256')
  for (const file of files) hash.update(file.fileName).update('\0').update(file.text).update('\0')
  const targets = files.filter((_, position) => position % shards === index)
  for (const file of targets) check(program.getSemanticDiagnostics(file))
  if (config.options.declaration || config.options.composite) {
    for (const file of targets) check(program.getDeclarationDiagnostics(file))
  }
  return { index, checked: targets.length, total: files.length, hash: hash.digest('hex') }
}

if (process.argv[2] === undefined) {
  let first: ReturnType<typeof diagnose> | undefined
  let covered = 0
  for (let index = 0; index < shards; index++) {
    const output = execFileSync(process.execPath, [import.meta.filename, String(index)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    })
    const result = JSON.parse(output) as ReturnType<typeof diagnose>
    first ??= result
    assert(result.index === index && result.total === first.total && result.hash === first.hash, 'Host program changed between shards')
    covered += result.checked
    console.log(output.trim())
  }
  assert(covered > 0 && covered === first?.total, 'Incomplete Host diagnostics')
} else {
  console.log(JSON.stringify(diagnose(Number(process.argv[2]))))
}
