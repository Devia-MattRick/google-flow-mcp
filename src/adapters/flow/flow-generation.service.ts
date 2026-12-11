import type { AppConfig } from '../../config/env.js';
import type { SafetyEngine } from '../../domain/safety/safety-engine.js';
import { CircuitOpenError, CdpSessionError, SelectorNotFoundError } from '../../domain/errors/index.js';
import { FileChooserBridge } from '../cdp/file-chooser-bridge.js';
import { ProseMirrorDriver } from '../cdp/prosemirror-driver.js';
import type { FlowSessionContext } from './flow-session.runner.js';
import { FlowLibraryService, resolveSafeDownloadDir } from './flow-library.service.js';
import { FlowProjectService } from './flow-project.service.js';

export class FlowGenerationService {
  private readonly library: FlowLibraryService;
  private readonly projects = new FlowProjectService();

  constructor(
    private readonly config: AppConfig,
    private readonly safety: SafetyEngine,
  ) {
    this.library = new FlowLibraryService(safety.pacer);
  }

  public async attachIngredients(
    ctx: FlowSessionContext,
    filePaths: string[],
    acceptRightsDialog = true,
  ): Promise<{
    attachedFiles: string[];
    attachedAt: string;
    rightsDialogDetected: boolean;
    rightsDialogAccepted: boolean;
  }> {
    const addBtnSel = ctx.selectors.controls.addIngredientsButton;
    if (!addBtnSel) {
      throw new SelectorNotFoundError('Missing addIngredientsButton in selectors.json');
    }

    const uploadFragments =
      ctx.selectors.controls.uploadIngredientOption?.names ?? [
        'subir',
        'cargar',
        'desde el dispositivo',
        'upload',
        'from device',
      ];

    await ctx.ax.dismissOverlaysIfAny();

    const bridge = new FileChooserBridge(ctx.cdp);
    let attachedFiles: string[];
    try {
      try {
        attachedFiles = await bridge.uploadViaTrigger(async () => {
          await ctx.ax.clickControl(addBtnSel, 6000);
          await this.safety.pacer.pauseBetweenActions(400, 900);
          const uploadItem = await ctx.ax.findByAnyRoleAndNames(
            ['menuitem', 'button', 'option'],
            uploadFragments,
          );
          if (uploadItem) {
            await ctx.ax.clickNode(uploadItem);
          }
        }, filePaths, 6000);
      } catch (primaryErr) {
        const mediaMenuSel = ctx.selectors.controls.addMediaMenuButton;
        if (!mediaMenuSel) throw primaryErr;

        // Cleanly dismiss any open ingredient popover before trying the top-bar Add Media menu fallback
        await ctx.ax.dismissOverlaysIfAny();
        attachedFiles = await bridge.uploadViaTrigger(async () => {
          await ctx.ax.clickControl(mediaMenuSel, 5000);
          await this.safety.pacer.pauseBetweenActions(400, 900);
          const uploadItem = await ctx.ax.findByAnyRoleAndNames(
            ['menuitem', 'button', 'option'],
            uploadFragments,
          );
          if (uploadItem) {
            await ctx.ax.clickNode(uploadItem);
          }
        }, filePaths, 6000);
      }
    } catch (err) {
      // Always dismiss any lingering overlay so subsequent flow_generate calls are never blocked
      try {
        await ctx.ax.dismissOverlaysIfAny();
      } catch {
        // Non-fatal cleanup
      }
      throw err;
    }

    await this.safety.pacer.pauseBetweenActions(900, 1600);

    // Check for first-time Google Flow image rights confirmation dialog ("Derechos para usar esta imagen")
    let rightsDialogDetected = false;
    let rightsDialogAccepted = false;
    const acceptSel = ctx.selectors.controls.imageRightsAcceptButton;
    if (acceptSel) {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const acceptBtn = await ctx.ax.findOne(acceptSel);
        if (acceptBtn) {
          rightsDialogDetected = true;
          if (acceptRightsDialog) {
            await ctx.ax.clickNode(acceptBtn);
            await this.safety.pacer.pauseBetweenActions(800, 1500);
            rightsDialogAccepted = true;
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    return {
      attachedFiles,
      attachedAt: new Date().toISOString(),
      rightsDialogDetected,
      rightsDialogAccepted,
    };
  }

  private async verifyGenerationDispatched(
    ctx: FlowSessionContext,
    beforeApiAt: number,
    timeoutMs: number,
  ): Promise<boolean> {
    const genBtnSel = ctx.selectors.controls.generateButton;
    const pollMs = this.config.isTestEnv ? 25 : 300;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      // Signal 1: PassiveNetworkObserver saw a POST to Flow / Google Labs API origins
      const lastApiAt = ctx.observer.getLastApiMutationAt();
      if (lastApiAt !== null && lastApiAt > beforeApiAt) {
        return true;
      }

      // Signal 2: Generate button transitioned to disabled
      if (genBtnSel) {
        const btn = await ctx.ax.findOne(genBtnSel);
        if (!btn || btn.disabled) {
          return true;
        }
      }

      // Signal 3: ProseMirror prompt box cleared after submission
      try {
        const pmRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', {
          expression: `(document.querySelector('.ProseMirror')?.innerText || '').trim()`,
          returnByValue: true,
        });
        if (typeof pmRes.result?.value === 'string' && pmRes.result.value.length === 0) {
          return true;
        }
      } catch {
        // Ignore transient eval errors
      }

      await new Promise((r) => setTimeout(r, pollMs));
    }

    return false;
  }

  public async generateImage(
    ctx: FlowSessionContext,
    params: {
      prompt: string;
      waitForCompletion?: boolean;
      timeoutSeconds?: number;
      downloadDir?: string;
      fileNamePrefix?: string;
      pollIntervalMs?: number;
      quietWindowMs?: number;
      dispatchVerifyTimeoutMs?: number;
      onDispatched?: (projectId: string | null) => void;
    },
  ): Promise<Record<string, unknown>> {
    await ctx.ax.dismissOverlaysIfAny();

    const beforeInspection = await this.projects.inspectCurrentProject(ctx);
    const beforeLibrary = await this.library.listLibraryAssets(ctx);
    const beforeUrls = new Set(beforeLibrary.assets.map((a) => a.src).filter(Boolean));

    const proseMirror = new ProseMirrorDriver(ctx.cdp, ctx.ax, this.safety.pacer);
    const promptResult = await proseMirror.setPromptText(ctx.selectors, params.prompt);
    if (!promptResult.generateButtonEnabled) {
      throw new CdpSessionError(
        'Generate button remained disabled after injecting prompt into ProseMirror. Check Flow UI state.',
      );
    }

    const genBtnSel = ctx.selectors.controls.generateButton;
    if (!genBtnSel) {
      throw new SelectorNotFoundError('Missing generateButton in selectors.json');
    }

    const startedAt = Date.now();
    const verifyTimeoutMs = params.dispatchVerifyTimeoutMs ?? (this.config.isTestEnv ? 150 : 4500);
    const beforeApiAt = ctx.observer.getLastApiMutationAt() ?? 0;

    await this.safety.pacer.pauseBetweenActions(600, 1500);
    await ctx.ax.clickControl(genBtnSel, 5000);

    let dispatched = await this.verifyGenerationDispatched(ctx, beforeApiAt, verifyTimeoutMs);
    if (!dispatched) {
      // Single safe retry: clear any interfering overlay and retry the Generate click once
      await ctx.ax.dismissOverlaysIfAny();
      await this.safety.pacer.pauseBetweenActions(350, 750);
      await ctx.ax.clickControl(genBtnSel, 5000);
      dispatched = await this.verifyGenerationDispatched(ctx, beforeApiAt, verifyTimeoutMs);
    }

    if (!dispatched) {
      throw new CdpSessionError(
        'Generate button click did not trigger a Flow generation request (prompt remained unsubmitted). Check Flow UI focus/overlay state.',
      );
    }

    // Notify SafetyEngine only once dispatch is objectively verified
    params.onDispatched?.(beforeInspection.projectId);

    const waitForCompletion = params.waitForCompletion ?? true;
    if (!waitForCompletion) {
      return {
        projectId: beforeInspection.projectId,
        dispatched: true,
        waited: false,
        charCount: promptResult.charCount,
      };
    }

    const timeoutMs = Math.max(1_000, Math.min(240_000, (params.timeoutSeconds ?? 120) * 1000));
    const pollIntervalMs = params.pollIntervalMs ?? 2500;
    const quietWindowMs = params.quietWindowMs ?? 4000;
    const deadline = Date.now() + timeoutMs;
    const newAssetUrls = new Set<string>();
    let lastNewAssetAt: number | null = null;

    while (Date.now() < deadline) {
      // 1. Abort immediately if passive observer already tripped the Circuit Breaker
      const cb = this.safety.getCircuitBreakerState();
      if (cb.isOpen) {
        throw new CircuitOpenError(
          `Generation aborted because Circuit Breaker opened: ${cb.reason ?? 'Safety signal'}`,
          { circuit: cb },
        );
      }

      // 2. Actively inspect visible DOM text for rate-limit toasts or CAPTCHA challenges during polling
      try {
        const textRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', {
          expression: `(document.body?.innerText || '').slice(0, 3000)`,
          returnByValue: true,
        });
        const visibleText = textRes.result?.value ?? '';
        if (visibleText && ctx.observer.inspectDomTextForBlockSignals(visibleText)) {
          const openCb = this.safety.getCircuitBreakerState();
          throw new CircuitOpenError(
            `Generation aborted due to Flow UI safety signal: ${openCb.reason ?? 'Block signal detected'}`,
            { circuit: openCb },
          );
        }
      } catch (err) {
        if (err instanceof CircuitOpenError) throw err;
        // Ignore transient evaluation errors during navigation/render
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));

      const prevCount = newAssetUrls.size;
      const currentLib = await this.library.listLibraryAssets(ctx);
      for (const asset of currentLib.assets) {
        if (asset.src && !beforeUrls.has(asset.src)) {
          newAssetUrls.add(asset.src);
        }
      }

      if (newAssetUrls.size > prevCount) {
        lastNewAssetAt = Date.now();
      }

      // Quiet-window stabilization for x1..x4 batches: exit once no new variants appear for quietWindowMs
      if (newAssetUrls.size > 0 && lastNewAssetAt !== null && Date.now() - lastNewAssetAt >= quietWindowMs) {
        break;
      }
    }

    const urls = Array.from(newAssetUrls);
    const downloadedFiles: Array<{ filePath: string; bytes: number; mimeType: string; method: string }> = [];

    if (urls.length > 0 && params.downloadDir !== '') {
      const targetDir = resolveSafeDownloadDir(params.downloadDir, this.config.defaultDownloadDir);
      const prefix = params.fileNamePrefix ?? `flow_${beforeInspection.projectId ?? 'asset'}`;
      for (let i = 0; i < urls.length; i++) {
        const downloaded = await this.library.downloadAssetByUrl(ctx, urls[i]!, targetDir, `${prefix}_${i + 1}`);
        downloadedFiles.push(downloaded);
      }
    }

    return {
      projectId: beforeInspection.projectId,
      dispatched: true,
      completed: urls.length > 0,
      elapsedMs: Date.now() - startedAt,
      newAssetCount: urls.length,
      downloadedFiles,
    };
  }
}
