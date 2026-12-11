import type { AppConfig } from '../../config/env.js';
import type { SafetyEngine } from '../../domain/safety/safety-engine.js';
import { RawCdpClient, type CdpClientTransport, type CdpTargetInfo } from '../cdp/raw-cdp-client.js';
import { AxLocator } from '../cdp/ax-locator.js';
import { PassiveNetworkObserver } from '../cdp/passive-network-observer.js';
import { loadSelectors, type FlowSelectorsConfig } from '../cdp/selectors-loader.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';

export interface FlowSessionContext {
  cdp: CdpClientTransport;
  ax: AxLocator;
  observer: PassiveNetworkObserver;
  selectors: FlowSelectorsConfig;
}

export interface FlowSessionRunnerDeps {
  cdpFactory?: (selectors: FlowSelectorsConfig) => CdpClientTransport;
  listTargetsOverride?: () => Promise<CdpTargetInfo[]>;
}

export class FlowSessionRunner {
  constructor(
    private readonly config: AppConfig,
    private readonly safety: SafetyEngine,
    private readonly deps: FlowSessionRunnerDeps = {},
  ) {}

  public async withSession<T>(fn: (ctx: FlowSessionContext) => Promise<T>): Promise<T> {
    const selectors = loadSelectors(this.config.selectorsPath);
    let cdp: CdpClientTransport;
    if (this.deps.cdpFactory) {
      cdp = this.deps.cdpFactory(selectors);
    } else {
      const realCdp = new RawCdpClient(this.config.cdpUrl, this.config.chromeProfileDir, selectors.origin);
      await realCdp.connect(true);
      cdp = realCdp;
    }
    const ax = new AxLocator(cdp, this.safety.pacer);
    const observer = new PassiveNetworkObserver(cdp, this.safety, selectors);

    try {
      await observer.start();
      return await fn({ cdp, ax, observer, selectors });
    } finally {
      observer.stop();
      await cdp.disconnect();
    }
  }

  public async checkHealth(): Promise<Record<string, unknown>> {
    const selectors = loadSelectors(this.config.selectorsPath);

    try {
      const targets = this.deps.listTargetsOverride
        ? await this.deps.listTargetsOverride()
        : await new RawCdpClient(this.config.cdpUrl, this.config.chromeProfileDir, selectors.origin).listTargets();
      const flowTarget = targets.find(
        (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(selectors.origin),
      );
      const authRedirected = targets.some(
        (t) =>
          t.type === 'page' &&
          selectors.authRedirectHosts.some((h) => typeof t.url === 'string' && t.url.includes(h)),
      );

      const rawTitle = flowTarget?.title ?? '';
      const l1Risk = evaluateL1Risk(rawTitle);
      const sanitizedTitle = rawTitle ? sanitizeUntrustedText(rawTitle) : null;

      return {
        cdpReachable: true,
        cdpUrl: this.config.cdpUrl,
        totalOpenPages: targets.filter((t) => t.type === 'page').length,
        flowTabFound: Boolean(flowTarget),
        flowTabTitle: sanitizedTitle,
        flowTabTitleProvenance: sanitizedTitle ? wrapContextProvenance('flow_health_check', rawTitle) : null,
        l1RiskScore: l1Risk.score,
        flowTabUrl: flowTarget?.url ?? null,
        authRedirectDetected: authRedirected,
        circuitBreaker: this.safety.getCircuitBreakerState(),
        quota: this.safety.getQuotaSnapshot(),
        liveMutationsEnabled: this.config.liveMutationsEnabled,
      };
    } catch (err) {
      return {
        cdpReachable: false,
        cdpUrl: this.config.cdpUrl,
        error: err instanceof Error ? err.message : String(err),
        circuitBreaker: this.safety.getCircuitBreakerState(),
        quota: this.safety.getQuotaSnapshot(),
        liveMutationsEnabled: this.config.liveMutationsEnabled,
      };
    }
  }
}
