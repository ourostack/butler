import * as path from "node:path"
import { defineConfig, type Plugin } from "vitest/config"

/** The harness's source at the version package.json pins. Tests use and replace any part of it; the built package is what ships. */
const checkout = path.resolve(import.meta.dirname, ".harness")
const harness = path.join(checkout, "src")

/**
 * Packages his code and tests name (`openai`, `better-sqlite3`) load from the harness's copy. With a copy on each side,
 * a test would replace one while the harness went on using the other. Vite looks beside the importing file only if that
 * file exists, so this names one that does.
 */
const onePackageCopy: Plugin = {
  name: "one-package-copy",
  enforce: "pre",
  async resolveId(source, importer) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/|$)/u.test(source) || source.startsWith("node:") || importer?.startsWith(harness)) return null
    return await this.resolve(source, path.join(checkout, "package.json"), { skipSelf: true })
  },
}

export default defineConfig({
  plugins: [onePackageCopy],
  resolve: {
    alias: [
      { find: /^@(?:harness|ouro\.bot\/cli)\/(.*)$/u, replacement: `${harness}/$1` },
    ],
  },
  test: {
    globals: true,
    include: ["src/__tests__/**/*.test.ts"],
    // CI adds up the four shards' coverage and fails below 100%, so no line of his ships untested.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: [".harness/**", "src/__tests__/**", "src/**/*.d.ts"],
      reporter: ["text-summary", "json"],
      ...(process.argv.some((arg) => arg.startsWith("--merge-reports")) ? { reporter: ["text-summary", ["text", { skipFull: true }]], thresholds: { 100: true } } : {}),
    },
    // Need Docker.
    exclude: ["src/__tests__/eval/*.integration.test.ts"],
    setupFiles: [...["test-helpers/isolated-tmpdir", "nerves/global-capture", "test-helpers/trusted-uid", "test-helpers/no-built-in-desk", "test-helpers/no-image-product", "test-helpers/in-memory-a2a-keys"].map((file) => `${harness}/__tests__/${file}.ts`), "src/__tests__/patient-wait.ts"],
    // These only end a test that hangs. A machine ten times slower than usual must still pass, so give no test less, and
    // never measure speed by the clock on the wall: count processor time, or compare with the same work done smaller.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    expect: { poll: { timeout: 60_000 } },
  },
})
