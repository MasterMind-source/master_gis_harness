/** Packed-package native execution and real on-disk process restart. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

for (const compression of ['default', 'none']) {
test(`native Loader (${compression}) retains two Sessions, references and metadata without replay`, async () => {
 const root=await mkdtemp(join(tmpdir(),'project-session-'))
 try {
  await mkdir(join(root,'data')); await mkdir(join(root,'state'))
  for (const phase of ['seed','recover','changed','detached','denied','limits','corrupt']) {
   const child=spawnSync(process.execPath,['tests/fixtures/host.mjs',root,phase,compression],{cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8',timeout:35000,env:process.env})
   assert.equal(child.signal,null,child.stderr);assert.equal(child.status,0,child.stdout+'\n'+child.stderr)
  }
 } finally { await rm(root,{recursive:true,force:true}) }
})
}
