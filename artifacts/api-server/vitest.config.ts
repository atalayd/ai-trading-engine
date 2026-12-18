import { defineConfig } from "vitest/config";
import { randomBytes } from "node:crypto";

export default defineConfig({
  test: {
    include: ["src/**/__tests__/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    env: {
      LOCAL_SECRET_KEY: randomBytes(32).toString("base64")
    }
  },
  resolve: {
    alias: {},
  },
});
