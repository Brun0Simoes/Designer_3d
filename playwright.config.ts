import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60000,
  use: {
    baseURL: "http://127.0.0.1:8126",
    headless: true
  },
  webServer: {
    command:
      'powershell -NoProfile -Command "$env:PORT=\'8126\'; $env:DESIGNER3D_DATA_ROOT=\'E:\\Designer_3d\\tests\\e2e-data\'; npm run start -w @designer3d/server"',
    url: "http://127.0.0.1:8126/health",
    reuseExistingServer: true,
    timeout: 120000
  }
});
