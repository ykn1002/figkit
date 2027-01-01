import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules", "dist"],
    // Browser renders and process round-trips can queue up when the whole suite runs in parallel.
    testTimeout: 20_000,
    // Tests never ask npm for updates, print update notices, write command logs or real user config.
    env: {
      FIGKIT_NO_UPDATE_CHECK: "1",
      FIGKIT_LOG_LEVEL: "silent",
      FIGKIT_TOKEN_DIR: path.join(tmpdir(), "figkit-test-tokens"),
    },
  },
});
