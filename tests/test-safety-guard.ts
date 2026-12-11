/**
 * Air-Gap Test Guardian
 * Must be imported first in every test suite.
 * Forces NODE_ENV=test, FLOW_LIVE_MUTATIONS_ENABLED=false, and intercepts globalThis.fetch
 * to guarantee zero live traffic to flow.google.com or Chrome CDP 9222 during automated tests.
 */

process.env.NODE_ENV = 'test';
process.env.FLOW_LIVE_MUTATIONS_ENABLED = 'false';

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.includes('flow.google.com') || url.includes('127.0.0.1:9222') || url.includes('localhost:9222')) {
    throw new Error(
      `CRITICAL_SECURITY_VIOLATION: Blocked outbound fetch to '${url}' during air-gapped test execution.`,
    );
  }
  return originalFetch(input, init);
}) as typeof fetch;
