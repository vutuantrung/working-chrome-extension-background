import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/sidepanel/**/*.test.{ts,tsx}"],
    environment: "node",
    clearMocks: true,
    restoreMocks: true,
  },
});
