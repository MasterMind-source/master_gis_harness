/** Fixed-program execution through the existing local subprocess provider. */
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
/** Execution interface shared by the snapshot reader and the Host provider. */
export interface PreviewRunner {
  /** @param args - fixed Python arguments. @param options - caller lifetime and deadline. @returns bounded stdout. */
  run(args: string[], options: { signal: AbortSignal; timeoutMs: number; maxBytes?: number }): Promise<string>
}
/**
 * Launch isolated preview jobs with a bounded output buffer.
 * @param subprocess - existing Host provider.
 * @param python - configured absolute Python path.
 * @param cwd - deployment workspace.
 * @returns a bounded runner.
 */
export function previewRunner(subprocess: SubprocessRuntime, python: string, cwd: string): PreviewRunner {
  return {
    async run(args, { signal, timeoutMs, maxBytes = 1048576 }) {
      signal.throwIfAborted()
      const deadline = AbortSignal.timeout(timeoutMs)
      const combined = AbortSignal.any([signal, deadline])
      const argv = args[0] === '-I' && args[1] === '-c' && args[2] !== undefined
        ? [python, '-I', '-c', 'import os, resource; resource.setrlimit(resource.RLIMIT_AS, (1024**3, 1024**3)); os.set_blocking(1, True); os.set_blocking(2, True)\n' + args[2], ...args.slice(3)]
        : [python, ...args]
      const handle = subprocess.spawn({ argv, cwd,
        stdio: { stdin: 'ignore', stdout: { maxBytes }, stderr: { maxBytes: 8192 } },
        graceMs: 100, signal: combined,
        env: { GDAL_PAM_ENABLED: 'NO', GDAL_DISABLE_READDIR_ON_OPEN: 'EMPTY_DIR', PROJ_NETWORK: 'OFF', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1' },
      })
      const stop = () => { handle.terminate() }
      combined.addEventListener('abort', stop, { once: true })
      try {
        if (combined.aborted) stop()
        const [outcome, exited] = await Promise.all([handle.done, handle.waitForExit()])
        if (combined.aborted) throw Object.assign(new Error('Preview cancelled'), { code: signal.aborted ? 'CANCELLED' : 'TIMEOUT' })
        const output = handle.collected.stdout?.readFrom(0)
        if (!exited || outcome.exitCode !== 0 || !output || output.lossy) throw Object.assign(new Error('Preview renderer unavailable'), { code: 'RENDER_FAILED' })
        return output.text
      } finally { combined.removeEventListener('abort', stop) }
    },
  }
}
