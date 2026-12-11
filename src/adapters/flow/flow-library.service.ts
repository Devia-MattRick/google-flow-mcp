import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FlowLibraryAsset } from '../../domain/models/index.js';
import { CircuitOpenError, InvalidPathError, CdpSessionError, FlowError, SelectorNotFoundError } from '../../domain/errors/index.js';
import { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';
import type { FlowSessionContext } from './flow-session.runner.js';

export function resolveSafeDownloadDir(requestedDir: string | undefined, defaultDir: string): string {
  const raw = requestedDir?.trim() ? requestedDir.trim() : defaultDir;
  if (raw.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
    throw new InvalidPathError('Path traversal or null byte is not allowed in downloadDir');
  }
  const target = resolve(raw);
  if (existsSync(target)) {
    if (lstatSync(target).isSymbolicLink()) {
      throw new InvalidPathError('Symbolic links are strictly forbidden in downloadDir');
    }
  } else {
    mkdirSync(target, { recursive: true });
  }
  return target;
}

export interface ListLibraryOptions {
  limit?: number;
  offset?: number;
  includeUrls?: boolean;
}

export class FlowLibraryService {
  constructor(
    private readonly pacer: BiomimeticPacer = new BiomimeticPacer(),
    private readonly getCircuitState?: () => { isOpen: boolean; reason: string | null },
  ) {}

  public async resolveAssetIndex(
    ctx: FlowSessionContext,
    selector: { assetIndex?: number; assetQuery?: string },
  ): Promise<{ assetIndex: number; src: string | null; label: string }> {
    const { assets } = await this.listLibraryAssets(ctx, { limit: 100, offset: 0, includeUrls: true });
    if (selector.assetQuery?.trim()) {
      const needle = selector.assetQuery.trim().toLowerCase();
      const matched = assets.find((a) => a.label.toLowerCase().includes(needle));
      if (!matched) {
        throw new FlowError('ASSET_NOT_FOUND', `No library asset matching "${selector.assetQuery}" found in active project`);
      }
      return { assetIndex: matched.index, src: matched.src, label: matched.label };
    }
    if (selector.assetIndex !== undefined) {
      const asset = assets[selector.assetIndex];
      if (!asset) {
        throw new FlowError('ASSET_NOT_FOUND', `Library asset #${selector.assetIndex} not found (total=${assets.length})`);
      }
      return { assetIndex: asset.index, src: asset.src, label: asset.label };
    }
    throw new FlowError('INVALID_INPUT', 'Either assetIndex or assetQuery must be provided to resolve a library asset');
  }

  public async listLibraryAssets(
    ctx: FlowSessionContext,
    options: ListLibraryOptions = {},
  ): Promise<{
    assets: FlowLibraryAsset[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
    l1MaxRisk: number;
    provenanceWrapped: string;
  }> {
    const evalRes = await ctx.cdp.send<{ result?: { value?: FlowLibraryAsset[] } }>('Runtime.evaluate', {
      expression: `(() => {
        const isProjectView = /\\/project\\//.test(location.href);
        const imgs = Array.from(document.querySelectorAll('main img'));
        const chromeAria = /^(marcar como favorito|favorite|reutilizar petición|reuse prompt|más opciones|more options)$/i;
        return imgs
          .filter(img => {
            const src = img.currentSrc || img.src || '';
            if (!isProjectView && src.includes('gstatic.com/aitestkitchen/website/flow/')) return false;
            return (img.naturalWidth || 0) >= 256 || (img.width || 0) >= 120;
          })
          .map((img, index) => {
            let semanticLabel = '';
            const parent = img.parentElement;
            if (parent) {
              const btns = Array.from(parent.querySelectorAll('button[aria-label]'));
              const titleBtn = btns.find(b => {
                const a = (b.getAttribute('aria-label') || '').trim();
                return a && !chromeAria.test(a);
              });
              if (titleBtn) {
                semanticLabel = (titleBtn.getAttribute('aria-label') || '').trim();
              }
            }
            const fallbackLabel = (img.alt || img.getAttribute('aria-label') || 'asset_' + index).trim();
            return {
              index,
              label: (semanticLabel || fallbackLabel).slice(0, 120),
              src: img.currentSrc || img.src || null,
              width: img.naturalWidth || img.width || null,
              height: img.naturalHeight || img.height || null
            };
          });
      })()`,
      returnByValue: true,
    });

    const rawAssets = evalRes.result?.value ?? [];
    const total = rawAssets.length;
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(100, options.limit ?? 20));
    const includeUrls = options.includeUrls ?? true;

    let l1MaxRisk = 0;
    const sliced = rawAssets.slice(offset, offset + limit);
    const assets: FlowLibraryAsset[] = sliced.map((a) => {
      const risk = evaluateL1Risk(a.label ?? '');
      if (risk.score > l1MaxRisk) l1MaxRisk = risk.score;
      return {
        index: a.index,
        label: sanitizeUntrustedText(a.label),
        src: includeUrls ? a.src : null,
        width: a.width,
        height: a.height,
      };
    });

    const compactLabels = assets.map((a) => `#${a.index}:${a.label}`).join(' | ');
    return {
      assets,
      total,
      limit,
      offset,
      hasMore: offset + assets.length < total,
      l1MaxRisk,
      provenanceWrapped: wrapContextProvenance('flow_library_list', compactLabels),
    };
  }

  /**
   * Downloads an image asset using a 2-tier Pure-CDP strategy:
   * 1. Passive CDP `Network.getResponseBody` when the asset's requestId was observed (zero CORS, zero extra traffic).
   * 2. In-context authenticated fetch (`credentials: 'include'`, fallback `'omit'`) for pre-existing assets.
   */
  public async downloadAssetByUrl(
    ctx: FlowSessionContext,
    assetUrl: string,
    downloadDir: string,
    fileNamePrefix = 'flow_4k',
  ): Promise<{ filePath: string; bytes: number; mimeType: string; method: 'cdp_network_body' | 'in_context_fetch' }> {
    const safeDir = resolveSafeDownloadDir(downloadDir, downloadDir);

    let buffer: Buffer | null = null;
    let mime = 'image/png';
    let method: 'cdp_network_body' | 'in_context_fetch' = 'in_context_fetch';

    // Tier 1: Pure CDP Network.getResponseBody (zero CORS issues, zero extra requests)
    const observed = ctx.observer.findObservedImageByUrl(assetUrl);
    if (observed?.requestId) {
      try {
        const bodyRes = await ctx.cdp.send<{ body?: string; base64Encoded?: boolean }>(
          'Network.getResponseBody',
          { requestId: observed.requestId },
          20_000,
        );
        if (bodyRes.body) {
          buffer = bodyRes.base64Encoded
            ? Buffer.from(bodyRes.body, 'base64')
            : Buffer.from(bodyRes.body, 'utf8');
          mime = observed.mimeType || 'image/png';
          method = 'cdp_network_body';
        }
      } catch {
        // Fall through to Tier 2 in-context fetch if body was evicted from DevTools buffer
      }
    }

    // Tier 2: In-context fetch with CORS fallback
    if (!buffer) {
      const evalRes = await ctx.cdp.send<{
        result?: { value?: { ok: boolean; base64?: string; mimeType?: string; error?: string } };
      }>(
        'Runtime.evaluate',
        {
          expression: `(async (url) => {
            const tryFetch = async (credentials) => {
              const resp = await fetch(url, { credentials });
              if (!resp.ok) throw new Error('HTTP ' + resp.status);
              const mimeType = resp.headers.get('content-type') || 'image/png';
              const buf = await resp.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let binary = '';
              const chunk = 0x8000;
              for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
              }
              return { ok: true, base64: btoa(binary), mimeType };
            };
            try {
              return await tryFetch('include');
            } catch (firstErr) {
              try {
                return await tryFetch('omit');
              } catch (secondErr) {
                return { ok: false, error: String(firstErr) + ' | fallback: ' + String(secondErr) };
              }
            }
          })(${JSON.stringify(assetUrl)})`,
          awaitPromise: true,
          returnByValue: true,
        },
        45_000,
      );

      const payload = evalRes.result?.value;
      if (!payload?.ok || !payload.base64) {
        throw new CdpSessionError(`In-context asset download failed: ${payload?.error ?? 'empty response'}`);
      }

      mime = payload.mimeType ?? 'image/png';
      buffer = Buffer.from(payload.base64, 'base64');
      method = 'in_context_fetch';
    }

    const ext = mime.includes('jpeg') || mime.includes('jpg') ? '.jpg' : mime.includes('webp') ? '.webp' : '.png';
    const safePrefix = basename(fileNamePrefix).replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `${safePrefix}_${Date.now()}${ext}`;
    const filePath = join(safeDir, fileName);

    // 2PC Anti-TOCTOU staging write + atomic rename
    const stagingPath = join(safeDir, `.staging_${randomUUID()}${ext}`);
    try {
      writeFileSync(stagingPath, buffer);
      if (lstatSync(safeDir).isSymbolicLink()) {
        throw new InvalidPathError('Target downloadDir became a symlink during staging');
      }
      renameSync(stagingPath, filePath);
    } finally {
      if (existsSync(stagingPath)) {
        rmSync(stagingPath, { force: true });
      }
    }

    return {
      filePath,
      bytes: buffer.length,
      mimeType: mime,
      method,
    };
  }

  /**
   * Downloads an asset at a specific server-side resolution (1K / 2K / 4K upscale)
   * using Google Flow's native card menu ("Más opciones" -> "Descargar" -> "2K"/"4K")
   * and Pure CDP `Browser.setDownloadBehavior` + `Browser.downloadProgress`.
   */
  public async downloadAssetWithUpscale(
    ctx: FlowSessionContext,
    assetIndex: number,
    resolution: '1K' | '2K' | '4K',
    downloadDir: string,
    fileNamePrefix = 'flow_upscale',
    timeoutMs = 90_000,
  ): Promise<{
    filePath: string;
    bytes: number;
    mimeType: string;
    resolution: '1K' | '2K' | '4K';
    method: 'cdp_native_upscale';
  }> {
    const safeDir = resolveSafeDownloadDir(downloadDir, downloadDir);
    // 2PC Anti-TOCTOU isolated staging directory for native Chrome download
    const stagingDir = join(safeDir, `.staging_${randomUUID()}`);
    mkdirSync(stagingDir, { recursive: true });

    // Configure Chrome native download behavior to save into isolated stagingDir with progress events
    await ctx.cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: stagingDir,
      eventsEnabled: true,
    });

    let suggestedFilename: string | null = null;
    let downloadCompleted = false;
    let downloadFailed: string | null = null;

    const unsubBegin = ctx.cdp.on('Browser.downloadWillBegin', (params) => {
      if (typeof params.suggestedFilename === 'string' && params.suggestedFilename) {
        suggestedFilename = params.suggestedFilename;
      }
    });
    const unsubProgress = ctx.cdp.on('Browser.downloadProgress', (params) => {
      const state = String(params.state ?? '');
      if (state === 'completed') {
        downloadCompleted = true;
      } else if (state === 'canceled') {
        downloadFailed = 'Browser download was canceled';
      }
    });

    try {
      // 1. Locate the "Más opciones" button inside the #assetIndex image card
      const btnRectRes = await ctx.cdp.send<{
        result?: { value?: { found: boolean; x?: number; y?: number; width?: number; height?: number } };
      }>('Runtime.evaluate', {
        expression: `((idx) => {
          const imgs = Array.from(document.querySelectorAll('main img')).filter(
            img => (img.naturalWidth || 0) >= 256 || (img.width || 0) >= 120
          );
          const img = imgs[idx];
          if (!img || !img.parentElement) return { found: false };
          img.scrollIntoView({ block: 'center', behavior: 'instant' });
          const moreBtn = Array.from(img.parentElement.querySelectorAll('button')).find(b => {
            const aria = (b.getAttribute('aria-label') || '').toLowerCase();
            return aria.includes('más opciones') || aria.includes('more options');
          });
          if (!moreBtn) return { found: false };
          const r = moreBtn.getBoundingClientRect();
          return { found: true, x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) };
        })(${assetIndex})`,
        returnByValue: true,
      });

      const rect = btnRectRes.result?.value;
      if (!rect?.found || rect.x === undefined || rect.y === undefined) {
        throw new SelectorNotFoundError(`Could not locate 'Más opciones' button for library asset #${assetIndex}`);
      }

      // Click "Más opciones" via pure CDP mouse events with BiomimeticPacer jitter & press duration
      const point = this.pacer.jitterPointInBox({
        x: rect.x,
        y: rect.y,
        width: rect.width ?? 10,
        height: rect.height ?? 10,
      });
      const pressMs = this.pacer.samplePressDurationMs();
      await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await ctx.cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      if (pressMs > 0) {
        await new Promise((r) => setTimeout(r, pressMs));
      }
      await ctx.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      await this.pacer.pauseBetweenActions(550, 1100);

      // 2. Hover + Click "Descargar" / "Download" menu item if present (opens resolution submenu or triggers download)
      const downloadItem =
        (await ctx.ax.findByRoleAndText('menuitem', 'descargar')) ??
        (await ctx.ax.findByRoleAndText('menuitem', 'download')) ??
        (await ctx.ax.findByRoleAndText('button', 'descargar')) ??
        (await ctx.ax.findByRoleAndText('button', 'download'));

      if (downloadItem) {
        if (downloadItem.backendDOMNodeId) {
          try {
            const dlRect = await ctx.ax.getBoundingRect(downloadItem.backendDOMNodeId);
            const hoverPt = this.pacer.jitterPointInBox(dlRect);
            await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverPt.x, y: hoverPt.y });
            await this.pacer.pauseBetweenActions(200, 450);
          } catch {
            // Non-fatal: proceed directly to clickNode
          }
        }
        await ctx.ax.clickNode(downloadItem);
        await this.pacer.pauseBetweenActions(400, 800);
      }

      // 3. Poll briefly for the requested resolution option (1K / 2K / 4K) inside the submenu
      const submenuDeadline = Date.now() + 2500;
      let resOption = null;
      while (Date.now() < submenuDeadline) {
        if (this.getCircuitState?.().isOpen) {
          const cb = this.getCircuitState();
          throw new CircuitOpenError(
            `Upscale download aborted because Circuit Breaker opened: ${cb.reason ?? 'Safety signal'}`,
            { circuit: cb },
          );
        }
        resOption =
          (await ctx.ax.findByRoleAndText('menuitem', resolution)) ??
          (await ctx.ax.findByRoleAndText('menuitemradio', resolution)) ??
          (await ctx.ax.findByRoleAndText('button', resolution)) ??
          (await ctx.ax.findByRoleAndText('option', resolution));
        if (resOption) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      if (!resOption) {
        throw new SelectorNotFoundError(
          `Resolution option '${resolution}' not found in Google Flow download menu for asset #${assetIndex}`,
        );
      }

      await ctx.ax.clickNode(resOption);

      // 4. Wait for CDP download completion or newly written non-.crdownload file in stagingDir
      const deadline = Date.now() + timeoutMs;
      let resolvedPath: string | null = null;

      while (Date.now() < deadline) {
        if (this.getCircuitState) {
          const cb = this.getCircuitState();
          if (cb.isOpen) {
            throw new CircuitOpenError(
              `Upscale download aborted immediately because Circuit Breaker opened: ${cb.reason ?? 'Safety signal'}`,
              { circuit: cb },
            );
          }
        }
        if (downloadFailed) {
          throw new CdpSessionError(downloadFailed);
        }
        const currentFiles = readdirSync(stagingDir).filter(
          (f) => !f.endsWith('.crdownload') && !f.endsWith('.tmp'),
        );
        if (downloadCompleted && suggestedFilename && existsSync(join(stagingDir, suggestedFilename))) {
          resolvedPath = join(stagingDir, suggestedFilename);
          break;
        }
        if (currentFiles.length > 0 && (downloadCompleted || statSync(join(stagingDir, currentFiles[0]!)).size > 0)) {
          await new Promise((r) => setTimeout(r, 250));
          resolvedPath = join(stagingDir, currentFiles[0]!);
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      if (!resolvedPath || !existsSync(resolvedPath)) {
        throw new CdpSessionError(`Timed out waiting for ${resolution} upscale download after ${timeoutMs}ms`);
      }

      if (lstatSync(resolvedPath).isSymbolicLink() || lstatSync(safeDir).isSymbolicLink()) {
        throw new InvalidPathError('Symbolic link detected during 2PC upscale download commit');
      }

      // 2PC Commit: promote downloaded file atomically from stagingDir to safeDir
      const ext = extname(resolvedPath) || '.png';
      const safePrefix = basename(fileNamePrefix).replace(/[^a-zA-Z0-9_-]/g, '_');
      const finalPath = join(safeDir, `${safePrefix}_${resolution}_${Date.now()}${ext}`);
      renameSync(resolvedPath, finalPath);

      const size = statSync(finalPath).size;
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';

      return {
        filePath: finalPath,
        bytes: size,
        mimeType: mime,
        resolution,
        method: 'cdp_native_upscale',
      };
    } finally {
      unsubBegin();
      unsubProgress();
      try {
        await ctx.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
      } catch {
        // Non-fatal cleanup
      }
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Non-fatal cleanup
      }
    }
  }
}
