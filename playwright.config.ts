import nextEnv from "@next/env";
import { defineConfig } from "@playwright/test";

const { loadEnvConfig } = nextEnv;
(process.env as Record<string, string | undefined>).NODE_ENV ??= "test";
loadEnvConfig(process.cwd());

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  outputDir: ".data-tmp/pw-results",
  use: {
    headless: true,
    launchOptions: {
      executablePath:
        process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
