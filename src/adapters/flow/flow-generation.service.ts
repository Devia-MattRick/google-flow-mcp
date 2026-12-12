import type { AppConfig } from '../../config/env.js';
import type { SafetyEngine } from '../../domain/safety/safety-engine.js';
import { CircuitOpenError, CdpSessionError, SelectorNotFoundError } from '../../domain/errors/index.js';
import { FileChooserBridge } from '../cdp/file-chooser-bridge.js';
import { ProseMirrorDriver } from '../cdp/prosemirror-driver.js';
import type { FlowSessionContext } from './flow-session.runner.js';
import { FlowLibraryService, resolveSafeDownloadDir } from './flow-library.service.js';
import { FlowProjectService } from './flow-project.service.js';

export type IngredientTab = 'all' | 'images' | 'videos' | 'voices' | 'characters' | 'avatars' | 'uploads';

export interface AttachIngredientsOptions {
  filePaths?: string[];
  assetIndex?: number;
  assetQuery?: string;
  tab?: IngredientTab;
  sourceProjectName?: string;
  searchQuery?: string;
  frameSlot?: 'ingredient' | 'start_frame' | 'end_frame';
  clearExisting?: boolean;
  acceptRightsDialog?: boolean;
}

export interface AttachIngredientsResult {
  attachedFiles: string[];
  attachedLibraryAsset?: {
    method: 'card_menu_add_to_prompt' | 'ingredient_modal_add_to_prompt';
    assetIndex?: number;
    assetQuery?: string;
    selectedLabel?: string;
  };
  attachedAt: string;
  rightsDialogDetected: boolean;
  rightsDialogAccepted: boolean;
}

export class FlowGenerationService {
  private readonly library: FlowLibraryService;
  private readonly projects = new FlowProjectService();

  constructor(
    private readonly config: AppConfig,
    private readonly safety: SafetyEngine,
  ) {
    this.library = new FlowLibraryService(safety.pacer);
  }

  private async clickCardMoreOptions(ctx: FlowSessionContext, assetIndex: number): Promise<void> {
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

    const point = this.safety.pacer.jitterPointInBox({
      x: rect.x,
      y: rect.y,
      width: rect.width ?? 10,
      height: rect.height ?? 10,
    });
    const pressMs = this.safety.pacer.samplePressDurationMs();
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
  }

  private async attachExistingLibraryAsset(
    ctx: FlowSessionContext,
    opts: {
      assetIndex?: number;
      assetQuery?: string;
      tab?: IngredientTab;
      sourceProjectName?: string;
      searchQuery?: string;
    },
  ): Promise<{
    method: 'card_menu_add_to_prompt' | 'ingredient_modal_add_to_prompt';
    assetIndex?: number;
    assetQuery?: string;
    selectedLabel?: string;
  }> {
    const addToPromptMenuNames = ctx.selectors.controls.addToPromptMenuItem?.names ?? [
      'Añadir a la petición',
      'Añadir a petición',
      'Add to prompt',
    ];
    const addToPromptModalNames = ctx.selectors.controls.addToPromptModalButton?.names ?? [
      'Añadir a petición',
      'Añadir a la petición',
      'Add to prompt',
    ];

    const needsModalFeatures = Boolean(opts.tab || opts.sourceProjectName || opts.searchQuery);

    // Route 1: Direct card "Más opciones" (⋮) -> "Añadir a la petición" when assetIndex is provided without modal filters
    if (opts.assetIndex !== undefined && !opts.assetQuery && !needsModalFeatures) {
      try {
        await ctx.ax.dismissOverlaysIfAny();
        await this.clickCardMoreOptions(ctx, opts.assetIndex);
        await this.safety.pacer.pauseBetweenActions(450, 900);

        const deadline = Date.now() + (this.config.isTestEnv ? 300 : 3500);
        let addMenuItem = null;
        while (Date.now() < deadline) {
          addMenuItem = await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], addToPromptMenuNames);
          if (addMenuItem) break;
          await new Promise((r) => setTimeout(r, this.config.isTestEnv ? 25 : 200));
        }

        if (addMenuItem) {
          await ctx.ax.clickNode(addMenuItem);
          await this.safety.pacer.pauseBetweenActions(600, 1200);
          return {
            method: 'card_menu_add_to_prompt',
            assetIndex: opts.assetIndex,
          };
        }
      } catch {
        // Fall through to Route 2 (Ingredient modal picker)
        try {
          await ctx.ax.dismissOverlaysIfAny();
        } catch {
          // Non-fatal
        }
      }
    }

    // Route 2: "+" ("Añadir ingredientes") modal -> select resource option -> "Añadir a petición"
    const addBtnSel = ctx.selectors.controls.addIngredientsButton;
    if (!addBtnSel) {
      throw new SelectorNotFoundError('Missing addIngredientsButton in selectors.json');
    }

    await ctx.ax.dismissOverlaysIfAny();
    await ctx.ax.clickControl(addBtnSel, 6000);
    await this.safety.pacer.pauseBetweenActions(450, 900);

    try {
      // Optional cross-project selection inside the Ingredient modal
      if (opts.sourceProjectName?.trim()) {
        const projComboSel = ctx.selectors.controls.ingredientProjectCombobox;
        const projCombo =
          (projComboSel ? await ctx.ax.findOne(projComboSel) : null) ??
          (await ctx.ax.findByAnyRoleAndNames(['combobox', 'button'], ['Seleccionar proyecto', 'Select project']));
        if (projCombo) {
          await ctx.ax.clickNode(projCombo);
          await this.safety.pacer.pauseBetweenActions(350, 750);
          const projOption =
            (await ctx.ax.findByRoleAndText('option', opts.sourceProjectName.trim())) ??
            (await ctx.ax.findByRoleAndText('menuitem', opts.sourceProjectName.trim()));
          if (projOption) {
            await ctx.ax.clickNode(projOption);
            await this.safety.pacer.pauseBetweenActions(450, 900);
          }
        }
      }

      // Optional tab selection (7 tabs: Todo, Imágenes, Vídeos, Voces, Caracteres, Avatares, Subidas)
      if (opts.tab) {
        const tabLabels: Record<IngredientTab, string[]> = {
          all: ['Todo', 'All'],
          images: ['Imágenes', 'Images'],
          videos: ['Vídeos', 'Videos'],
          voices: ['Voces', 'Voices'],
          characters: ['Caracteres', 'Personajes', 'Characters'],
          avatars: ['Avatares', 'Avatars'],
          uploads: ['Subidas', 'Uploads'],
        };
        const tabNode = await ctx.ax.findByAnyRoleAndNames(['tab', 'button'], tabLabels[opts.tab]);
        if (tabNode) {
          await ctx.ax.clickNode(tabNode);
          await this.safety.pacer.pauseBetweenActions(350, 750);
        }
      }

      // Optional native modal search ("Buscar recursos")
      if (opts.searchQuery?.trim()) {
        const searchSel = ctx.selectors.controls.ingredientSearchTextbox;
        const searchBox =
          (searchSel ? await ctx.ax.findOne(searchSel) : null) ??
          (await ctx.ax.findByAnyRoleAndNames(['textbox'], ['Buscar recursos', 'Search assets', 'Search resources']));
        if (searchBox) {
          await ctx.ax.clickNode(searchBox);
          await ctx.cdp.send('Input.insertText', { text: opts.searchQuery.trim() });
          await this.safety.pacer.pauseBetweenActions(450, 900);
        }
      }

      const deadline = Date.now() + (this.config.isTestEnv ? 400 : 4500);
      let options: Awaited<ReturnType<typeof ctx.ax.getAXNodes>> = [];
      while (Date.now() < deadline) {
        const nodes = await ctx.ax.getAXNodes();
        options = nodes.filter((n) => n.role === 'option' && n.name.length > 0);
        if (options.length > 0) break;
        await new Promise((r) => setTimeout(r, this.config.isTestEnv ? 25 : 250));
      }

      if (options.length === 0) {
        throw new SelectorNotFoundError('No resource options found in Google Flow ingredient picker modal');
      }

      let chosen = options[0]!;
      if (opts.assetQuery) {
        const needle = opts.assetQuery.toLowerCase().trim();
        const matched = options.find(
          (o) => o.name.toLowerCase().includes(needle) || o.description.toLowerCase().includes(needle),
        );
        if (!matched) {
          throw new SelectorNotFoundError(`No library asset matching '${opts.assetQuery}' found in ingredient modal`);
        }
        chosen = matched;
      } else if (opts.assetIndex !== undefined) {
        const byIdx = options[opts.assetIndex];
        if (!byIdx) {
          throw new SelectorNotFoundError(
            `Library asset index #${opts.assetIndex} out of range (found ${options.length} option(s) in ingredient modal)`,
          );
        }
        chosen = byIdx;
      }

      await ctx.ax.clickNode(chosen);
      await this.safety.pacer.pauseBetweenActions(350, 750);

      // In newer Flow builds, clicking the resource option immediately attaches the ingredient and closes the modal.
      const btnDeadline = Date.now() + (this.config.isTestEnv ? 300 : 3500);
      let confirmBtn = null;
      let attachedDirectly = false;
      while (Date.now() < btnDeadline) {
        confirmBtn = await ctx.ax.findByAnyRoleAndNames(['button'], addToPromptModalNames);
        if (confirmBtn && !confirmBtn.disabled) break;
        const ingredientChip = await ctx.ax.findByAnyRoleAndNames(['button'], ['Ingrediente', 'Ingredient']);
        if (ingredientChip) {
          attachedDirectly = true;
          break;
        }
        await new Promise((r) => setTimeout(r, this.config.isTestEnv ? 25 : 200));
      }

      if (!attachedDirectly) {
        if (!confirmBtn) {
          throw new SelectorNotFoundError("Could not find 'Añadir a petición' / 'Add to prompt' button in ingredient modal");
        }
        await ctx.ax.clickNode(confirmBtn);
        await this.safety.pacer.pauseBetweenActions(600, 1200);
      }

      return {
        method: 'ingredient_modal_add_to_prompt',
        assetIndex: opts.assetIndex,
        assetQuery: opts.assetQuery,
        selectedLabel: chosen.name,
      };
    } catch (err) {
      try {
        await ctx.ax.dismissOverlaysIfAny();
      } catch {
        // Non-fatal cleanup
      }
      throw err;
    }
  }

  public async attachIngredients(
    ctx: FlowSessionContext,
    input: string[] | AttachIngredientsOptions,
    acceptRightsDialogArg = true,
  ): Promise<AttachIngredientsResult> {
    const opts: AttachIngredientsOptions = Array.isArray(input)
      ? { filePaths: input, acceptRightsDialog: acceptRightsDialogArg }
      : input;
    const acceptRightsDialog = opts.acceptRightsDialog ?? acceptRightsDialogArg;

    let attachedLibraryAsset: AttachIngredientsResult['attachedLibraryAsset'];
    let attachedFiles: string[] = [];

    if (opts.clearExisting) {
      const removeBtns = (await ctx.ax.getAXNodes()).filter(
        (n) => n.role === 'button' && /quitar ingrediente|eliminar ingrediente|remove ingredient|clear ingredient/i.test(n.name),
      );
      for (const btn of removeBtns) {
        await ctx.ax.clickNode(btn);
        await this.safety.pacer.pauseBetweenActions(250, 500);
      }
    }

    if (opts.assetIndex !== undefined || opts.assetQuery || opts.tab || opts.sourceProjectName || opts.searchQuery) {
      attachedLibraryAsset = await this.attachExistingLibraryAsset(ctx, {
        assetIndex: opts.assetIndex,
        assetQuery: opts.assetQuery,
        tab: opts.tab,
        sourceProjectName: opts.sourceProjectName,
        searchQuery: opts.searchQuery,
      });
    }

    if (opts.filePaths && opts.filePaths.length > 0) {
      const addBtnSel = ctx.selectors.controls.addIngredientsButton;
      if (!addBtnSel) {
        throw new SelectorNotFoundError('Missing addIngredientsButton in selectors.json');
      }

      const uploadFragments =
        ctx.selectors.controls.uploadIngredientOption?.names ?? [
          'subir archivo multimedia',
          'subir archivo',
          'subir',
          'cargar',
          'desde el dispositivo',
          'upload media',
          'upload file',
          'upload',
          'from device',
        ];

      const waitForUploadTrigger = async (timeoutMs: number) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const item = await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button', 'option'], uploadFragments);
          if (item) return item;
          await new Promise((r) => setTimeout(r, this.config.isTestEnv ? 25 : 200));
        }
        return null;
      };

      await ctx.ax.dismissOverlaysIfAny();

      const bridge = new FileChooserBridge(ctx.cdp);
      try {
        try {
          attachedFiles = await bridge.uploadViaTrigger(async () => {
            await ctx.ax.clickControl(addBtnSel, 6000);
            await this.safety.pacer.pauseBetweenActions(400, 900);
            const uploadItem = await waitForUploadTrigger(this.config.isTestEnv ? 200 : 4000);
            if (uploadItem) {
              await ctx.ax.clickNode(uploadItem);
            }
          }, opts.filePaths, 8000);
        } catch (primaryErr) {
          const mediaMenuSel = ctx.selectors.controls.addMediaMenuButton;
          if (!mediaMenuSel) throw primaryErr;

          // Cleanly dismiss any open ingredient popover before trying the top-bar Add Media menu fallback
          await ctx.ax.dismissOverlaysIfAny();
          attachedFiles = await bridge.uploadViaTrigger(async () => {
            await ctx.ax.clickControl(mediaMenuSel, 5000);
            await this.safety.pacer.pauseBetweenActions(400, 900);
            const uploadItem = await waitForUploadTrigger(this.config.isTestEnv ? 200 : 4000);
            if (uploadItem) {
              await ctx.ax.clickNode(uploadItem);
            }
          }, opts.filePaths, 8000);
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
    }

    // Check for first-time Google Flow image rights confirmation dialog ("Derechos para usar esta imagen")
    let rightsDialogDetected = false;
    let rightsDialogAccepted = false;
    const acceptSel = ctx.selectors.controls.imageRightsAcceptButton;
    if (acceptSel && attachedFiles.length > 0) {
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
      ...(attachedLibraryAsset ? { attachedLibraryAsset } : {}),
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
      mediaType?: 'image' | 'video';
      waitForCompletion?: boolean;
      timeoutSeconds?: number;
      downloadDir?: string;
      fileNamePrefix?: string;
      pollIntervalMs?: number;
      quietWindowMs?: number;
      dispatchVerifyTimeoutMs?: number;
      onDispatched?: (projectId: string | null, pointsCost?: number) => void;
    },
  ): Promise<Record<string, unknown>> {
    await ctx.ax.dismissOverlaysIfAny();

    const beforeInspection = await this.projects.inspectCurrentProject(ctx);
    const resolvedMediaType = params.mediaType ?? beforeInspection.settings.mediaType ?? 'image';
    const estimatedPoints = beforeInspection.estimatedPointsValue ?? 0;
    if (estimatedPoints > 0) {
      this.safety.assertPointsBudget(estimatedPoints);
    }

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
    params.onDispatched?.(beforeInspection.projectId, estimatedPoints);

    const waitForCompletion = params.waitForCompletion ?? true;
    if (!waitForCompletion) {
      return {
        projectId: beforeInspection.projectId,
        mediaType: resolvedMediaType,
        pointsCost: estimatedPoints,
        dispatched: true,
        waited: false,
        charCount: promptResult.charCount,
      };
    }

    const maxTimeoutMs = resolvedMediaType === 'video' ? 600_000 : 240_000;
    const defaultTimeoutSec = resolvedMediaType === 'video' ? 300 : 120;
    const timeoutMs = Math.max(1_000, Math.min(maxTimeoutMs, (params.timeoutSeconds ?? defaultTimeoutSec) * 1000));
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
      if (resolvedMediaType === 'video') {
        for (const vid of ctx.observer.getObservedVideosSince(startedAt)) {
          if (vid.url && !beforeUrls.has(vid.url)) {
            newAssetUrls.add(vid.url);
          }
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
      mediaType: resolvedMediaType,
      pointsCost: estimatedPoints,
      dispatched: true,
      completed: urls.length > 0,
      elapsedMs: Date.now() - startedAt,
      newAssetCount: urls.length,
      downloadedFiles,
    };
  }
}
