/** Compile only this renderer, using the checkout's TypeScript installation. */
import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { createRequire } from 'node:module'

process.chdir(import.meta.dirname)
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { stdio: 'inherit' })
for (const file of ['index.html', 'style.css']) copyFileSync('src/' + file, 'dist/' + file)
