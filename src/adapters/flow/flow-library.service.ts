import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FlowLibraryAsset, LibraryCardType, ProjectSection, ResolutionTier } from '../../domain/models/index.js';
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
  section?: ProjectSection;
  mediaTypeFilter?: LibraryCardType | 'all';
  searchQuery?: string;
  favoritesOnly?: boolean;
  sortBy?: 'newest' | 'oldest';
  scrollPages?: number;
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
    // Optional read-only section switch (sidebar filter buttons inside the project)
    if (options.section === 'characters' && ctx.selectors.controls.charactersNavButton) {
      const btn = await ctx.ax.findOne(ctx.selectors.controls.charactersNavButton);
      if (btn && !btn.pressed) await ctx.ax.clickNode(btn);
    } else if (options.section === 'scenes' && ctx.selectors.controls.scenesNavButton) {
      const btn = await ctx.ax.findOne(ctx.selectors.controls.scenesNavButton);
      if (btn && !btn.pressed) await ctx.ax.clickNode(btn);
    } else if (options.section === 'all' && ctx.selectors.controls.libraryAllMediaButton) {
      const btn = await ctx.ax.findOne(ctx.selectors.controls.libraryAllMediaButton);
      if (btn && !btn.pressed) await ctx.ax.clickNode(btn);
    }

    // Optional controlled virtual-scroll pagination to hydrate off-screen cards
    const scrollPages = Math.max(0, Math.min(5, options.scrollPages ?? 0));
    for (let s = 0; s < scrollPages; s++) {
      await ctx.cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const main = document.querySelector('main');
          if (main) main.scrollBy(0, Math.max(600, window.innerHeight * 0.8));
          else window.scrollBy(0, 800);
        })()`,
      });
      await this.pacer.pauseBetweenActions(250, 500);
    }

    const evalRes = await ctx.cdp.send<{ result?: { value?: FlowLibraryAsset[] } }>('Runtime.evaluate', {
      expression: `(() => {
        const isProjectView = /\\/project\\//.test(location.href);
        const chromeAria = /^(marcar como favorito|favorite|reutilizar petición|reuse prompt|más opciones|more options)$/i;
        const results = [];
        const seenSrc = new Set();

        // 1. Video elements
        const videos = Array.from(document.querySelectorAll('main video'));
        for (const vid of videos) {
          const src = vid.currentSrc || vid.src || vid.querySelector('source')?.src || null;
          const posterSrc = vid.poster || null;
          if (src && seenSrc.has(src)) continue;
          if (src) seenSrc.add(src);
          const parent = vid.parentElement;
          let semanticLabel = '';
          let isFavorite = false;
          if (parent) {
            const btns = Array.from(parent.querySelectorAll('button[aria-label]'));
            const titleBtn = btns.find(b => {
              const a = (b.getAttribute('aria-label') || '').trim();
              return a && !chromeAria.test(a);
            });
            if (titleBtn) semanticLabel = (titleBtn.getAttribute('aria-label') || '').trim();
            const favBtn = btns.find(b => /favorit/i.test(b.getAttribute('aria-label') || ''));
            if (favBtn) isFavorite = favBtn.getAttribute('aria-pressed') === 'true';
          }
          const durationText = Number.isFinite(vid.duration) && vid.duration > 0 ? Math.round(vid.duration) + 's' : null;
          results.push({
            index: results.length,
            label: (semanticLabel || 'video_' + results.length).slice(0, 120),
            mediaType: 'video',
            src,
            posterSrc,
            width: vid.videoWidth || vid.clientWidth || null,
            height: vid.videoHeight || vid.clientHeight || null,
            durationText,
            resolutionBadge: (vid.videoHeight || 0) >= 1080 ? '1080p' : (vid.videoHeight || 0) >= 720 ? '720p' : null,
            isFavorite,
          });
        }

        // 2. Image elements
        const imgs = Array.from(document.querySelectorAll('main img'));
        for (const img of imgs) {
          const src = img.currentSrc || img.src || '';
          if (!isProjectView && src.includes('gstatic.com/aitestkitchen/website/flow/')) continue;
          if (!((img.naturalWidth || 0) >= 256 || (img.width || 0) >= 120)) continue;
          if (src && seenSrc.has(src)) continue;
          if (src) seenSrc.add(src);
          let semanticLabel = '';
          let isFavorite = false;
          const parent = img.parentElement;
          if (parent) {
            const btns = Array.from(parent.querySelectorAll('button[aria-label]'));
            const titleBtn = btns.find(b => {
              const a = (b.getAttribute('aria-label') || '').trim();
              return a && !chromeAria.test(a);
            });
            if (titleBtn) semanticLabel = (titleBtn.getAttribute('aria-label') || '').trim();
            const favBtn = btns.find(b => /favorit/i.test(b.getAttribute('aria-label') || ''));
            if (favBtn) isFavorite = favBtn.getAttribute('aria-pressed') === 'true';
          }
          const fallbackLabel = (img.alt || img.getAttribute('aria-label') || 'asset_' + results.length).trim();
          results.push({
            index: results.length,
            label: (semanticLabel || fallbackLabel).slice(0, 120),
            mediaType: 'image',
            src: src || null,
            posterSrc: null,
            width: img.naturalWidth || img.width || null,
            height: img.naturalHeight || img.height || null,
            durationText: null,
            resolutionBadge: (img.naturalWidth || 0) >= 3840 ? '4K' : (img.naturalWidth || 0) >= 2048 ? '2K' : null,
            isFavorite,
          });
        }

        return results;
      })()`,
      returnByValue: true,
    });

    let rawAssets = evalRes.result?.value ?? [];
    if (options.mediaTypeFilter && options.mediaTypeFilter !== 'all') {
      rawAssets = rawAssets.filter((a) => (a.mediaType ?? 'image') === options.mediaTypeFilter);
    }
    if (options.favoritesOnly) {
      rawAssets = rawAssets.filter((a) => a.isFavorite === true);
    }
    if (options.searchQuery?.trim()) {
      const needle = options.searchQuery.trim().toLowerCase();
      rawAssets = rawAssets.filter((a) => a.label.toLowerCase().includes(needle));
    }
    if (options.sortBy === 'oldest') {
      rawAssets = [...rawAssets].reverse();
    }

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
        mediaType: a.mediaType ?? 'image',
        src: includeUrls ? a.src : null,
        posterSrc: includeUrls ? (a.posterSrc ?? null) : null,
        width: a.width,
        height: a.height,
        durationText: a.durationText ?? null,
        resolutionBadge: a.resolutionBadge ?? null,
        isFavorite: a.isFavorite ?? false,
      };
    });

    const compactLabels = assets.map((a) => `#${a.index}[${a.mediaType ?? 'image'}]:${a.label}`).join(' | ');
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
    const observed = ctx.observer.findObservedImageByUrl(assetUrl) ?? ctx.observer.findObservedVideoByUrl(assetUrl);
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

    const ext = mime.includes('mp4')
      ? '.mp4'
      : mime.includes('webm')
        ? '.webm'
        : mime.includes('jpeg') || mime.includes('jpg')
          ? '.jpg'
          : mime.includes('webp')
            ? '.webp'
            : '.png';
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
    resolution: ResolutionTier,
    downloadDir: string,
    fileNamePrefix = 'flow_upscale',
    timeoutMs = 90_000,
  ): Promise<{
    filePath: string;
    bytes: number;
    mimeType: string;
    resolution: ResolutionTier;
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
      const mime =
        ext === '.mp4'
          ? 'video/mp4'
          : ext === '.webm'
            ? 'video/webm'
            : ext === '.jpg' || ext === '.jpeg'
              ? 'image/jpeg'
              : ext === '.webp'
                ? 'image/webp'
                : 'image/png';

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

  /**
   * Exports the entire active project archive via top-right "Más opciones" -> "Descargar proyecto"
   * using 2PC Anti-TOCTOU staging directory.
   */
  public async downloadProjectArchive(
    ctx: FlowSessionContext,
    downloadDir: string,
    fileNamePrefix = 'flow_project',
    timeoutMs = 120_000,
  ): Promise<{ filePath: string; bytes: number; mimeType: string; method: 'cdp_project_export' }> {
    const safeDir = resolveSafeDownloadDir(downloadDir, downloadDir);
    const stagingDir = join(safeDir, `.staging_${randomUUID()}`);
    mkdirSync(stagingDir, { recursive: true });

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
      if (state === 'completed') downloadCompleted = true;
      else if (state === 'canceled') downloadFailed = 'Project archive download was canceled';
    });

    try {
      await ctx.ax.dismissOverlaysIfAny();
      const moreBtn = await ctx.ax.findByAnyRoleAndNames(['button'], ['Más opciones', 'More options']);
      if (!moreBtn) {
        throw new SelectorNotFoundError('Could not locate top-bar "Más opciones" / "More options" button');
      }
      await ctx.ax.clickNode(moreBtn);
      await this.pacer.pauseBetweenActions(400, 800);

      const dlProjSel = ctx.selectors.controls.downloadProjectMenuItem;
      const dlProjItem =
        (dlProjSel ? await ctx.ax.findOne(dlProjSel) : null) ??
        (await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], ['Descargar proyecto', 'Download project']));
      if (!dlProjItem || dlProjItem.disabled) {
        throw new SelectorNotFoundError('"Descargar proyecto" / "Download project" menu item not found or disabled');
      }
      await ctx.ax.clickNode(dlProjItem);

      const deadline = Date.now() + timeoutMs;
      let resolvedPath: string | null = null;
      while (Date.now() < deadline) {
        if (downloadFailed) throw new CdpSessionError(downloadFailed);
        const currentFiles = readdirSync(stagingDir).filter((f) => !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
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
        throw new CdpSessionError(`Timed out waiting for project archive download after ${timeoutMs}ms`);
      }

      const ext = extname(resolvedPath) || '.zip';
      const safePrefix = basename(fileNamePrefix).replace(/[^a-zA-Z0-9_-]/g, '_');
      const finalPath = join(safeDir, `${safePrefix}_${Date.now()}${ext}`);
      renameSync(resolvedPath, finalPath);

      return {
        filePath: finalPath,
        bytes: statSync(finalPath).size,
        mimeType: ext === '.zip' ? 'application/zip' : 'application/octet-stream',
        method: 'cdp_project_export',
      };
    } finally {
      unsubBegin();
      unsubProgress();
      try {
        await ctx.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
      } catch {
        // Non-fatal
      }
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Non-fatal
      }
    }
  }
}
