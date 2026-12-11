/**
 * Passive Network & Safety Signal Observer (Read-Only)
 * Listens to Network.responseReceived without intercepting or modifying requests.
 * Automatically trips the Circuit Breaker upon 429, 403, auth redirects, or CAPTCHA challenges.
 */

import type { CdpClientTransport } from './raw-cdp-client.js';
import type { SafetyEngine } from '../../domain/safety/safety-engine.js';
import type { FlowSelectorsConfig } from './selectors-loader.js';

export interface ObservedImageAsset {
  requestId: string | null;
  url: string;
  mimeType: string;
  observedAt: number;
}

export class PassiveNetworkObserver {
  private unsubResponse: (() => void) | null = null;
  private unsubRequest: (() => void) | null = null;
  private unsubFrameNav: (() => void) | null = null;
  private readonly observedImages: ObservedImageAsset[] = [];
  private lastApiMutationAt: number | null = null;

  constructor(
    private readonly cdp: CdpClientTransport,
    private readonly safety: SafetyEngine,
    private readonly selectors: FlowSelectorsConfig,
  ) {}

  public async start(): Promise<void> {
    await this.cdp.send('Network.enable');
    await this.cdp.send('Page.enable');

    this.unsubRequest = this.cdp.on('Network.requestWillBeSent', (params) => {
      const request = params.request as { url?: string; method?: string } | undefined;
      if (!request?.url || String(request.method ?? '').toUpperCase() !== 'POST') return;
      const watchedOrigins =
        Array.isArray(this.selectors.apiOrigins) && this.selectors.apiOrigins.length > 0
          ? this.selectors.apiOrigins
          : [this.selectors.origin];
      if (watchedOrigins.some((origin) => request.url!.startsWith(origin))) {
        this.lastApiMutationAt = Date.now();
      }
    });

    this.unsubResponse = this.cdp.on('Network.responseReceived', (params) => {
      const response = params.response as
        | { url?: string; status?: number; mimeType?: string }
        | undefined;
      if (!response?.url) return;

      const requestId = typeof params.requestId === 'string' ? params.requestId : null;
      const url = response.url;
      const status = Number(response.status ?? 0);
      const mimeType = String(response.mimeType ?? '');
      const watchedOrigins =
        Array.isArray(this.selectors.apiOrigins) && this.selectors.apiOrigins.length > 0
          ? this.selectors.apiOrigins
          : [this.selectors.origin];

      // 1. Rate-limit or block detection on Flow & Google Labs API origins
      if (watchedOrigins.some((origin) => url.startsWith(origin)) && (status === 429 || status === 403)) {
        this.safety.tripCircuitBreaker(
          `HTTP ${status} detected on Google Flow endpoint (${url.slice(0, 120)})`,
          `HTTP_${status}`,
        );
        return;
      }

      // 2. Auth redirect detection
      for (const authHost of this.selectors.authRedirectHosts) {
        if (url.includes(authHost) && status >= 200 && status < 400 && mimeType.includes('text/html')) {
          this.safety.tripCircuitBreaker(
            `Google session redirected to ${authHost}. Re-authenticate manually in Chrome 9222.`,
            'AUTH_REDIRECT',
          );
          return;
        }
      }

      // 3. Passively record generated high-res image URLs
      if (
        status === 200 &&
        mimeType.startsWith('image/') &&
        (url.includes('googleusercontent.com') || url.includes('storage.googleapis.com') || url.includes('flow.google.com'))
      ) {
        this.observedImages.push({
          requestId,
          url,
          mimeType,
          observedAt: Date.now(),
        });
      }
    });

    this.unsubFrameNav = this.cdp.on('Page.frameNavigated', (params) => {
      const frame = params.frame as { url?: string; parentId?: string } | undefined;
      if (!frame?.url || frame.parentId) return;
      for (const authHost of this.selectors.authRedirectHosts) {
        if (frame.url.includes(authHost)) {
          this.safety.tripCircuitBreaker(
            `Top-level frame navigated to ${authHost}. Session requires manual login.`,
            'FRAME_AUTH_REDIRECT',
          );
        }
      }
    });
  }

  public inspectDomTextForBlockSignals(visibleText: string): boolean {
    const lower = visibleText.toLowerCase();
    for (const phrase of this.selectors.limitOrBlockPhrases) {
      if (lower.includes(phrase.toLowerCase())) {
        this.safety.tripCircuitBreaker(
          `Safety phrase detected in Google Flow UI: "${phrase}". Stopping immediately for manual review.`,
          `DOM_SIGNAL:${phrase}`,
        );
        return true;
      }
    }
    return false;
  }

  public getObservedImagesSince(sinceMs: number): ObservedImageAsset[] {
    return this.observedImages.filter((img) => img.observedAt >= sinceMs);
  }

  public findObservedImageByUrl(url: string): ObservedImageAsset | undefined {
    for (let i = this.observedImages.length - 1; i >= 0; i--) {
      const item = this.observedImages[i];
      if (item && item.url === url) {
        return item;
      }
    }
    return undefined;
  }

  public getLastApiMutationAt(): number | null {
    return this.lastApiMutationAt;
  }

  public stop(): void {
    this.unsubRequest?.();
    this.unsubResponse?.();
    this.unsubFrameNav?.();
    this.unsubRequest = null;
    this.unsubResponse = null;
    this.unsubFrameNav = null;
  }
}
