import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  timeout: 45000,
  use: {
    baseURL: 'http://127.0.0.1:15387',
    launchOptions: existsSync(chrome) ? { executablePath: chrome } : {},
  },
  webServer: {
    command: 'node e2e/server.mjs',
    url: 'http://127.0.0.1:15387/api/setup/status',
    timeout: 30000,
  },
})
