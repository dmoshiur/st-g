import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 20000,
    hookTimeout: 20000,
    pool: "threads",
  },
  resolve: {
    alias: {
      "@platform": new URL("./src", import.meta.url).pathname,
    },
  },
});
