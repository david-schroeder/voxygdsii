import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  // Some tests compare thousands of shapes, which takes several seconds while the computer is busy.
  test: { include: ["src/**/*.test.ts"], testTimeout: 20_000 },
});
