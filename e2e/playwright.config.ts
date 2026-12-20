import { defineConfig } from '@playwright/test';
import type { E2eOptions } from './fixtures';

// Only the `web` project loads http://127.0.0.1:5186. Skip building and serving the web bundle
// when the caller explicitly selects only non-web projects (e.g. `--project parity` in CI).
function needsWebServer(argv: string[]): boolean {
  const projects: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project' && argv[i + 1]) projects.push(argv[++i]);
    else if (arg.startsWith('--project=')) projects.push(arg.slice('--project='.length));
  }
  return projects.length === 0 || projects.includes('web');
}

export default defineConfig<E2eOptions>({
  testDir: './tests',
  // Each test gets its own app profile and backends on random ports, so tests run in parallel.
  fullyParallel: true,
  workers: '50%',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  ...(needsWebServer(process.argv)
    ? {
        webServer: {
          command:
            'corepack pnpm --filter @sa/desktop build:web && corepack pnpm --filter @sa/desktop serve:web --host 127.0.0.1 --port 5186',
          url: 'http://127.0.0.1:5186',
          timeout: 120_000,
        },
      }
    : {}),
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'electron',
      testMatch: ['desktop.spec.ts', 'os-certificates.spec.ts', 'error-reports.spec.ts'],
    },
    {
      name: 'web',
      testMatch: ['map-options.spec.ts', 'shell-scroll.spec.ts', 'codemode-ui.spec.ts'],
    },
    // The agent's browser as users get it (fixtures.ts, `parity`), and the app's --self-test.
    { name: 'parity', testMatch: 'parity.spec.ts', use: { parity: true } },
  ],
});
