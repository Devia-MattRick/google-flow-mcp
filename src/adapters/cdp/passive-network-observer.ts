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

const DEFAULT_RPC_ERROR_SIGNALS = [
  'PUBLIC_ERROR_UNUSUAL_ACTIVITY',
  'RESOURCE_EXHAUSTED',
  'PERMISSION_DENIED',
  'RECAPTCHA_FAILED',
  'RATE_LIMIT_EXCEEDED',
];

export class PassiveNetworkObserver {
  private unsubResponse: (() => void) | null = null;
  private unsubLoadingFinished: (() => void) | null = null;
  private unsubRequest: (() => void) | null = null;
  private unsubFrameNav: (() => void) | null = null;
  private readonly observedImages: ObservedImageAsset[] = [];
  private readonly observedVideos: ObservedImageAsset[] = [];
  private readonly pendingRpcRequests = new Map<string, string>();
  private lastApiMutationAt: number | null = null;

  constructor(
    private readonly cdp: CdpClientTransport,
    private readonly safety: SafetyEngine,
    private readonly selectors: FlowSelectorsConfig,
  ) {}

  private isWatchedOrigin(url: string): boolean {
    const watchedOrigins =
      Array.isArray(this.selectors.apiOrigins) && this.selectors.apiOrigins.length > 0
        ? this.selectors.apiOrigins
        : [this.selectors.origin];
    return watchedOrigins.some((origin) => url.startsWith(origin));
  }

  private getRpcErrorSignals(): string[] {
    return Array.isArray(this.selectors.rpcErrorSignals) && this.selectors.rpcErrorSignals.length > 0
      ? this.selectors.rpcErrorSignals
      : DEFAULT_RPC_ERROR_SIGNALS;
  }

  public async start(): Promise<void> {
    await this.cdp.send('Network.enable');
    await this.cdp.send('Page.enable');

    this.unsubRequest = this.cdp.on('Network.requestWillBeSent', (params) => {
      const request = params.request as { url?: string; method?: string } | undefined;
      if (!request?.url || String(request.method ?? '').toUpperCase() !== 'POST') return;
      if (this.isWatchedOrigin(request.url)) {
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
      const watched = this.isWatchedOrigin(url);

      // 1. Rate-limit or block detection on Flow & Google Labs API origins
      if (watched && (status === 429 || status === 403)) {
        this.safety.tripCircuitBreaker(
          `HTTP ${status} detected on Google Flow endpoint (${url.slice(0, 120)})`,
          `HTTP_${status}`,
        );
        return;
      }

      // 1b. Track batchexecute / API RPC responses for passive gRPC error inspection on loadingFinished
      if (
        watched &&
        status === 200 &&
        requestId &&
        (url.includes('/batchexecute') || url.includes('aisandbox-pa.googleapis.com'))
      ) {
        if (this.pendingRpcRequests.size >= 50) {
          const oldestKey = this.pendingRpcRequests.keys().next().value;
          if (oldestKey) this.pendingRpcRequests.delete(oldestKey);
        }
        this.pendingRpcRequests.set(requestId, url);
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

      // 3. Passively record generated high-res image & video URLs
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
      } else if (
        (status === 200 || status === 206) &&
        (mimeType.startsWith('video/') || /\.mp4(?:\?|$)/i.test(url)) &&
        (url.includes('googleusercontent.com') || url.includes('storage.googleapis.com') || url.includes('flow.google.com'))
      ) {
        this.observedVideos.push({
          requestId,
          url,
          mimeType: mimeType || 'video/mp4',
          observedAt: Date.now(),
        });
      }
    });

    // Passively inspect completed batchexecute / API RPC bodies for HTTP-200 gRPC blocks (e.g., PUBLIC_ERROR_UNUSUAL_ACTIVITY)
    this.unsubLoadingFinished = this.cdp.on('Network.loadingFinished', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : null;
      if (!requestId || !this.pendingRpcRequests.has(requestId)) return;
      const url = this.pendingRpcRequests.get(requestId)!;
      this.pendingRpcRequests.delete(requestId);

      void this.inspectRpcResponseBody(requestId, url);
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

  private async inspectRpcResponseBody(requestId: string, url: string): Promise<void> {
    try {
      const bodyRes = await this.cdp.send<{ body?: string; base64Encoded?: boolean }>(
        'Network.getResponseBody',
        { requestId },
        5000,
      );
      if (!bodyRes.body) return;
      const text = bodyRes.base64Encoded
        ? Buffer.from(bodyRes.body, 'base64').toString('utf8')
        : bodyRes.body;
      const upper = text.toUpperCase();
      for (const token of this.getRpcErrorSignals()) {
        if (upper.includes(token.toUpperCase())) {
          this.safety.tripCircuitBreaker(
            `Google Flow RPC block signal "${token}" detected in HTTP 200 response (${url.slice(0, 120)})`,
            `RPC_ERROR:${token}`,
          );
          return;
        }
      }
    } catch {
      // Non-fatal: body may be evicted or connection already closed
    }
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

  public findObservedVideoByUrl(url: string): ObservedImageAsset | undefined {
    for (let i = this.observedVideos.length - 1; i >= 0; i--) {
      const item = this.observedVideos[i];
      if (item && item.url === url) {
        return item;
      }
    }
    return undefined;
  }

  public getObservedVideosSince(sinceMs: number): ObservedImageAsset[] {
    return this.observedVideos.filter((v) => v.observedAt >= sinceMs);
  }

  public getLastApiMutationAt(): number | null {
    return this.lastApiMutationAt;
  }

  public stop(): void {
    this.unsubRequest?.();
    this.unsubResponse?.();
    this.unsubLoadingFinished?.();
    this.unsubFrameNav?.();
    this.unsubRequest = null;
    this.unsubResponse = null;
    this.unsubLoadingFinished = null;
    this.unsubFrameNav = null;
    this.pendingRpcRequests.clear();
  }
}
