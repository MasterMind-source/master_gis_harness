import { defineConfig } from "tsdown"
export default defineConfig({ entry: ["src/index.ts"], outDir: "lib", platform: "node", format: "esm", copy: [{ from: "src/backend.py", to: "lib/backend.py" }, { from: "src/runtime.py", to: "lib/runtime.py" }] })
