/**
 * Pure WebSocket Chrome DevTools Protocol (CDP) Client
 * - Zero Playwright / Zero Puppeteer / Zero JS helper injection
 * - Strictly isolated to `https://flow.google.com/*` targets
 * - Inviolable Detach-Only policy: NEVER calls Browser.close or Target.closeTarget
 */

import WebSocket from 'ws';
import { CdpSessionError } from '../../domain/errors/index.js';
import { globalProfileLease } from './profile-lease.js';

export interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpClientTransport {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  on(event: string, listener: (params: Record<string, unknown>) => void): () => void;
  getTarget(): CdpTargetInfo;
  disconnect(): Promise<void>;
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const FORBIDDEN_METHODS = new Set(['Browser.close', 'Target.closeTarget']);

export class RawCdpClient implements CdpClientTransport {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private target: CdpTargetInfo | null = null;
  private leasedProfileDir: string | null = null;

  constructor(
    private readonly cdpUrl: string,
    private readonly profileDir: string,
    private readonly allowedOrigin = 'https://flow.google.com',
  ) {}

  public async listTargets(): Promise<CdpTargetInfo[]> {
    const res = await fetch(`${this.cdpUrl}/json/list`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new CdpSessionError(`Failed to query CDP target list at ${this.cdpUrl}: HTTP ${res.status}`);
    }
    return (await res.json()) as CdpTargetInfo[];
  }

  public async findFlowTarget(): Promise<CdpTargetInfo | null> {
    const targets = await this.listTargets();
    return (
      targets.find(
        (t) =>
          t.type === 'page' &&
          typeof t.url === 'string' &&
          t.url.startsWith(this.allowedOrigin) &&
          Boolean(t.webSocketDebuggerUrl),
      ) ?? null
    );
  }

  public async connect(acquireLease = true): Promise<CdpTargetInfo> {
    if (acquireLease) {
      await globalProfileLease.acquire(this.profileDir);
      this.leasedProfileDir = this.profileDir;
    }

    try {
      const target = await this.findFlowTarget();
      if (!target || !target.webSocketDebuggerUrl) {
        throw new CdpSessionError(
          `No open Google Flow tab (${this.allowedOrigin}) found in Chrome at ${this.cdpUrl}. Open ${this.allowedOrigin} in your debug Chrome first.`,
        );
      }

      this.target = target;
      await this.openWebSocket(target.webSocketDebuggerUrl);
      return target;
    } catch (err) {
      if (this.leasedProfileDir) {
        globalProfileLease.release(this.leasedProfileDir);
        this.leasedProfileDir = null;
      }
      throw err;
    }
  }

  private openWebSocket(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new CdpSessionError(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, 8000);

      ws.once('open', () => {
        clearTimeout(timeout);
        this.ws = ws;
        resolve();
      });

      ws.once('error', (err) => {
        clearTimeout(timeout);
        reject(new CdpSessionError(`CDP WebSocket error: ${err.message}`));
      });

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString('utf8')) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { code: number; message: string };
          };

          if (typeof msg.id === 'number') {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(new CdpSessionError(`CDP error (${msg.error.code}): ${msg.error.message}`));
            } else {
              entry.resolve(msg.result ?? {});
            }
          } else if (msg.method) {
            const set = this.listeners.get(msg.method);
            if (set) {
              for (const fn of set) {
                try {
                  fn(msg.params ?? {});
                } catch {
                  // Isolate listener errors
                }
              }
            }
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.on('close', () => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new CdpSessionError('CDP WebSocket closed while command was in flight'));
        }
        this.pending.clear();
        this.ws = null;
      });
    });
  }

  public getTarget(): CdpTargetInfo {
    if (!this.target) {
      throw new CdpSessionError('CDP client is not connected to a target');
    }
    return this.target;
  }

  public send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    if (FORBIDDEN_METHODS.has(method)) {
      return Promise.reject(
        new CdpSessionError(`Method '${method}' is strictly forbidden by Detach-Only safety policy.`),
      );
    }

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new CdpSessionError(`CDP WebSocket is not open (cannot send ${method})`));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpSessionError(`CDP command '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      this.ws!.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new CdpSessionError(`Failed to send CDP command '${method}': ${err.message}`));
        }
      });
    });
  }

  public on(event: string, listener: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  /**
   * Detach-Only disconnect: closes only the debug WebSocket and releases the ProfileLease.
   * Never closes the browser or any tab.
   */
  public async disconnect(): Promise<void> {
    this.listeners.clear();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      await new Promise<void>((resolve) => {
        if (socket.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          socket.terminate();
          resolve();
        }, 1500);
        socket.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.close();
      });
    }

    if (this.leasedProfileDir) {
      globalProfileLease.release(this.leasedProfileDir);
      this.leasedProfileDir = null;
    }
  }
}
