import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vitest/config";

const MAINNET_DESCRIPTION =
  "Ask Kleros Court to switch a GatewayLightbulb and follow the dispute across the Veashi gateways on Base and Arbitrum One. Real funds.";

/**
 * Each build ships only its own config file: the mainnet bundle never carries public/devnet.json and the default
 * bundle never carries public/mainnet.json, and the mainnet build says so in its description.
 */
function modeBundle(mode: string): Plugin {
  const mainnet = mode === "mainnet";
  let outDir = "dist";
  let root = process.cwd();
  return {
    name: "veashi-mode-bundle",
    configResolved(config) {
      outDir = config.build.outDir;
      root = config.root;
    },
    transformIndexHtml(html) {
      return mainnet
        ? html.replace(/(<meta name="description" content=")[^"]*(")/, `$1${MAINNET_DESCRIPTION}$2`)
        : html;
    },
    closeBundle() {
      rmSync(join(resolve(root, outDir), mainnet ? "devnet.json" : "mainnet.json"), { force: true });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), modeBundle(mode)],
  server: { host: "127.0.0.1" },
  preview: { host: "127.0.0.1" },
  build: { chunkSizeWarningLimit: 2000 },
  // Unit tests only (the data and component tests, and the scripts' own tests: node); the Playwright e2e lives in
  // e2e/ and is never collected, nor are the devnet:smoke driver (*.smoke.ts) and the Playwright specs.
  test: { include: ["src/**/*.test.ts", "src/**/*.test.tsx", "scripts/**/*.test.ts"], environment: "node" },
}));
