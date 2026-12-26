/** Enforce the GIS companion supply-chain policy on workspace and delivery inputs. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { load as parseYaml } from 'js-yaml'
import { parse as parseToml } from 'smol-toml'
import { createEvidenceManifest, validateEvidenceManifest } from '../gis-doctor/evidence-schema.mjs'

const root = join(import.meta.dirname, '..', '..')
const packageScopes = ['packages/**', 'apps/**', 'vendor/*', 'native/system/**']
const deliveryRoots = ['packages/gis/bundle-manifest', 'scripts/gis-pack', 'apps/gis-launcher-desktop', 'deploy', 'docker']
const inventory = [
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'native/system/package.json', 'benchmarks/package.json', 'website/package.json', 'python/sdk-runtime/package.json',
  ...packageScopes.map(scope => `:(glob)${scope}/package.json`),
  ...deliveryRoots, ':(glob).github/workflows/gis-*.yml', ':(glob).github/workflows/gis-*.yaml',
]

const blockedPackage = /(?<![\w.-])dsh-whaley(?=\.git(?:$|[\s'"#?])|[-.]\d[^/\s'"]*\.tgz\b|$|[^\w.-])/iu
const companionArtifact = /\b(?:companion|whaley|sidecar)[\w.-]*\.(?:exe|msi|dll|so|dylib|bin|app|dmg|zip|tgz|tar\.gz)\b/iu
const binaryArtifact = /\.(?:exe|msi|dll|so(?:\.\d+)*|dylib|bin|app|dmg)(?=$|[\s'"?/#\\])/iu
const binaryFields = new Set([
  'externalbin', 'externalbinaries', 'binaries', 'executables', 'sidecars', 'sidecar',
  'sidecarbinary', 'sidecarbinaries', 'sidecarexecutables',
  'companionbinary', 'companionbinaries', 'companionexecutable', 'companionexecutables',
])
const resourceFields = new Set(['resources', 'extraresources', 'extrafiles', 'files', 'asarunpack'])

function findManifestReferences(manifest, { delivery = false, packageJson = false, workflow = false } = {}) {
  const violations = []
  const ancestors = new Set()
  const forbidden = (value, resource) => blockedPackage.test(value)
    || (delivery && (companionArtifact.test(value) || (resource && binaryArtifact.test(value))))

  function visit(value, path, resource = false) {
    if (typeof value === 'string' && forbidden(value, resource)) violations.push(`${path} has a prohibited reference`)
    if (value === null || typeof value !== 'object') return
    assert(!ancestors.has(value), `${path} contains a cyclic manifest alias`)
    ancestors.add(value)
    for (const [key, child] of Object.entries(value)) {
      const location = `${path}.${key}`
      if (forbidden(key, resource)) violations.push(`${location} is a prohibited key`)
      if (workflow && key === 'run' && typeof child === 'string' && /^\$\.jobs\.[^.]+\.steps\.\d+$/u.test(path)) {
        for (const violation of findScriptReferences(child)) violations.push(`${location} ${violation}`)
        continue
      }
      if (typeof child === 'string' && ((packageJson && path === '$' && key === 'description')
        || (workflow && key === 'name' && /^\$(?:\.jobs\.[^.]+(?:\.steps\.\d+)?)?$/u.test(path)))) continue

      const field = key.toLowerCase().replace(/[-_]/gu, '')
      const empty = child === null || (typeof child === 'object' && Object.keys(child).length === 0)
      if (delivery && binaryFields.has(field) && !empty) violations.push(`${location} declares an external binary`)
      visit(child, location, resource || (delivery && resourceFields.has(field)))
    }
    ancestors.delete(value)
  }

  visit(manifest, '$')
  return violations
}

function findScriptReferences(source) {
  return source.split(/\r?\n/u).flatMap((line, index) => {
    if (/^\s*(?:#|\/\/)\s/u.test(line)) return []
    return blockedPackage.test(line) || companionArtifact.test(line) ? [`line ${index + 1} has a prohibited reference`] : []
  })
}

function readReferences(path, delivery) {
  const workflow = path.startsWith('.github/workflows/')
  const packageJson = path === 'package.json' || path.endsWith('/package.json')
  const source = readFileSync(join(root, path), 'utf8')
  if (path.endsWith('.json')) return findManifestReferences(JSON.parse(source), { delivery, packageJson })
  if (/\.ya?ml$/u.test(path)) {
    const manifest = parseYaml(source)
    if (path === 'pnpm-lock.yaml') {
      for (const section of ['importers', 'packages', 'snapshots']) {
        assert(Object.keys(manifest?.[section] ?? {}).length > 0, `${path} is missing ${section}`)
      }
    }
    return findManifestReferences(manifest, { delivery, workflow })
  }
  if (path.endsWith('.toml')) return findManifestReferences(parseToml(source), { delivery })
  return findScriptReferences(source)
}

test('workspace and GIS delivery inputs exclude the prohibited package and external companion binaries', () => {
  // Include staged and unstaged source files while excluding ignored dependencies and build outputs.
  const paths = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...inventory], {
    cwd: root, encoding: 'utf8',
  }).split('\0').filter(Boolean))
  for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'apps/cli/package.json',
    'packages/gis/bundle-manifest/package.json', 'scripts/gis-pack/distribute.mjs',
    'apps/gis-launcher-desktop/src-tauri/tauri.conf.json', 'deploy/conda/gis-runtime-core.yml', 'docker/build.py']) {
    assert(paths.has(path), `Supply-chain inventory is missing ${path}`)
  }

  const violations = []
  for (const path of paths) {
    const delivery = deliveryRoots.some(directory => path.startsWith(`${directory}/`)) || path.startsWith('.github/workflows/')
    if (!path.endsWith('/package.json') && (path.endsWith('.i18n.yaml')
      || /(?:^|\/)(?:tests?|fixtures)\/|(?:\.test\.[^.]+|_test\.py)$|(?:^|\/)test_[^/]+\.py$/u.test(path))) continue
    if (blockedPackage.test(path) || (delivery && binaryArtifact.test(path))) violations.push(`${path} is a prohibited input`)
    if (!/\.(?:json|ya?ml|toml|[cm]?js|ts|py|rs|sh|ps1|lock|txt)$/u.test(path) && !/Dockerfile/u.test(path)) continue
    for (const violation of readReferences(path, delivery)) violations.push(`${path} ${violation}`)
  }
  assert.deepEqual(violations, [], violations.join('\n'))
})

test('redline rejects dependency aliases, transitive lock entries, commands and sidecar declarations', () => {
  for (const manifest of [
    { optionalDependencies: { 'dsh-whaley': '1.0.0' } },
    { devDependencies: { hidden: 'npm:dsh-whaley@1.0.0' } },
    { pnpm: { overrides: { 'parent>dsh-whaley': '-' } } },
    { scripts: { postinstall: 'pnpm dlx dsh-whaley@1.0.0' } },
    parseYaml('snapshots:\n  "dsh-whaley@1.0.0(peer@2.0.0)": {}'),
    parseYaml('packages:\n  hidden@1.0.0:\n    resolution: {tarball: "https://example.invalid/dsh-whaley-1.0.0.tgz"}'),
    parseYaml('importers:\n  .:\n    dependencies:\n      hidden: {specifier: "npm:dsh-whaley@1.0.0", version: "dsh-whaley@1.0.0"}'),
    { bundle: { externalBin: ['runtime/helper'] } },
    { companion_binaries: { linux: 'helper' } },
    { bundle: { resources: { 'vendor/helper.exe': 'bin/helper.exe' } } },
    parseToml('[bundle]\nexternalBin = ["vendor/helper"]'),
    { download: 'https://example.invalid/gis-companion-linux.tar.gz' },
  ]) assert.notEqual(findManifestReferences(manifest, { delivery: true }).length, 0, JSON.stringify(manifest))
  const workflow = parseYaml('jobs:\n  install:\n    steps:\n      - run: npm install dsh-whaley')
  assert.notEqual(findManifestReferences(workflow, { delivery: true, workflow: true }).length, 0)
  assert.notEqual(findScriptReferences('npm install dsh-whaley').length, 0)
})

test('redline permits policy prose, exact-name lookalikes and ordinary GIS resources', () => {
  const manifest = parseYaml(`
# Supply-chain policy excludes dsh-whaley.
description: The GIS package excludes dsh-whaley.
dependencies: {dsh-whaley-lookalike: 1.0.0}
bundle: {externalBin: [], resources: [assets/map.png]}
`)
  assert.deepEqual(findManifestReferences(manifest, { delivery: true, packageJson: true }), [])
  assert.deepEqual(findScriptReferences('# Supply-chain policy excludes dsh-whaley.'), [])
  const workflow = parseYaml(`
jobs:
  policy:
    steps:
      - name: Reject dsh-whaley
        run: |
          # Supply-chain policy excludes dsh-whaley.
          node --test scripts/gis-e2e/check-supply-chain.test.mjs
`)
  assert.deepEqual(findManifestReferences(workflow, { delivery: true, workflow: true }), [])
})

const evidence = {
  schemaVersion: 1, tier: 'Cloud OS Runner', os: 'linux', arch: 'x64', engine: null,
  commit: 'a'.repeat(40), checks: [{ id: 'native', status: 'PASS', label: 'Native smoke' }],
  missingReason: null, artifactDigest: `sha256:${'b'.repeat(64)}`,
}

test('evidence manifests round-trip for every tier and outcome', () => {
  const { schemaVersion, ...fields } = evidence
  for (const tier of ['Cloud OS Runner', 'Virtualized', 'Physical Hardware']) {
    const manifest = createEvidenceManifest({ ...fields, tier })
    assert.equal(manifest.schemaVersion, schemaVersion)
    assert.notEqual(manifest.checks, evidence.checks)
    assert.notEqual(manifest.checks[0], evidence.checks[0])
    assert.equal(validateEvidenceManifest(JSON.parse(JSON.stringify(manifest))), true)
  }
  for (const status of ['PASS', 'FAIL', 'LIMITED', 'PENDING']) {
    assert.equal(validateEvidenceManifest({ ...evidence, engine: 'docker', artifactDigest: null,
      missingReason: 'OCI artifact unavailable', checks: [{ id: 'oci', status, reason: 'Runner coverage' }] }), true)
  }
})

test('evidence manifests reject missing fields, unrecognized tiers and invalid check records', () => {
  for (const field of Object.keys(evidence)) {
    const missing = { ...evidence }
    delete missing[field]
    assert.equal(validateEvidenceManifest(missing), false, field)
    if (field !== 'schemaVersion') assert.throws(() => createEvidenceManifest(missing), TypeError)
  }
  for (const invalid of [
    { schemaVersion: 2 }, { tier: 'Hardware' }, { os: '' }, { arch: [] }, { commit: null },
    { engine: {} }, { missingReason: false }, { artifactDigest: 'sha256:invalid' }, { rawLog: 'extra' },
    { checks: null }, { checks: Array(1) }, { checks: [{ status: 'PASS' }] }, { checks: [{ id: 'native' }] },
    { checks: [{ id: 'native', status: 'ready' }] }, { checks: [{ id: 'native', status: 'PASS', label: 42 }] },
    { checks: [{ id: 'native', status: 'PASS', reason: null }] }, { checks: [...evidence.checks, ...evidence.checks] },
  ]) assert.equal(validateEvidenceManifest({ ...evidence, ...invalid }), false, JSON.stringify(invalid))
})
