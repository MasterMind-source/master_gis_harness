/** Preview workers receive one sealed file and bounded rendering parameters. */
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { basename, dirname, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Execution interface shared by the snapshot reader and the Host provider. */
export interface PreviewRunner {
  /**
   * @param args - Renderer, private snapshot and view parameters.
   * @param options - Caller lifetime and bounds.
   * @returns Bounded stdout. Coded sandbox and Broker failures retain their details.
   */
  run(args: string[], options: { signal: AbortSignal; timeoutMs: number; maxBytes?: number }): Promise<string>
}

/** Route dataset and thumbnail requests through the GIS sandbox.
 * @returns A renderer restricted to the two packaged preview workers.
 */
export function previewRunner(): PreviewRunner {
  return {
    async run([renderer, path, ...params], { signal, timeoutMs, maxBytes = 1048576 }) {
      if (!path || (renderer !== 'dataset' && renderer !== 'thumbnail')) throw new Error('Invalid preview request')
      const worker = fileURLToPath(new URL('../workers/' + renderer + '.py', import.meta.url))
      const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      const name = 'source' + extname(path)
      const limit = 512 * 2 ** 20
      try {
        return await withSandbox({ root: dirname(path), worker, inputs: [{ path: basename(path), name, maxBytes: limit }],
          inputBytes: limit, outputBytes: 1048576, stdoutBytes: maxBytes,
          ...(process.platform === 'win32' ? {} : { memoryBytes: 2 ** 30 }) },
        combined, async job => (await job.run({ args: ['/input/' + name, ...params] })).stdout)
      } catch (cause) {
        if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
          && (!combined.aborted || (cause.code !== 'CANCELLED' && cause.code !== 'ABORT_ERR'))) throw cause
        const code = signal.aborted ? 'CANCELLED' : combined.aborted ? 'TIMEOUT' : 'RUNTIME_FAILED'
        throw Object.assign(new Error(code, { cause }), { code })
      }
    },
  }
}
