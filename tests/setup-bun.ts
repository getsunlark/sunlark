import { mock } from 'bun:test';

// Force UTC so date/time tests behave identically locally and in CI.
process.env.TZ = 'UTC';

// Provide a lightweight stub for Cloudflare Workers virtual module in unit tests.
// Handlers fall back cleanly to locals.env / locals.runtime.env when injected.
mock.module('cloudflare:workers', () => ({
  env: {},
}));
