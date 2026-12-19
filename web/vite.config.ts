import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";

function nativeAppBuildTime(): Plugin {
  let builtAt: string;
  return {
    name: "nativeapp-build-time",
    apply: "build",
    buildStart() {
      const epoch = process.env.SOURCE_DATE_EPOCH;
      const instant = epoch === undefined ? new Date() : new Date(Number(epoch) * 1000);
      if (epoch !== undefined && (!/^\d+$/.test(epoch) || !Number.isFinite(instant.getTime()))) {
        throw new Error("SOURCE_DATE_EPOCH must be a valid Unix timestamp in whole seconds.");
      }
      builtAt = instant.toISOString();
    },
    transformIndexHtml() {
      return [{ tag: "meta", attrs: { name: "nativeapp-build-at", content: builtAt } }];
    },
  };
}

export default defineConfig({
  plugins: [react(), nativeAppBuildTime()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:4173", changeOrigin: false },
    },
  },
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    exclude: ["**/node_modules/**", "**/e2e/**"],
  },
});
