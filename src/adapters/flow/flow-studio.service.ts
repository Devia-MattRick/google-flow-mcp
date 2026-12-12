import type { FlowSceneSummary } from '../../domain/models/index.js';
import { FlowError, SelectorNotFoundError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';
import type { FlowSessionContext } from './flow-session.runner.js';

export class FlowStudioService {
  constructor(private readonly pacer: BiomimeticPacer) {}

  public async editImage(
    ctx: FlowSessionContext,
    opts: {
      action: 'inspect_editor' | 'edit_prompt' | 'edit_object' | 'crop_reframe' | 'save_variant';
      assetIndex?: number;
      instruction?: string;
      objectLabel?: string;
      aspectRatio?: string;
    },
  ): Promise<Record<string, unknown>> {
    if (opts.action === 'inspect_editor') {
      const evalRes = await ctx.cdp.send<{
        result?: { value?: { tools: string[]; detectedObjects: string[] } };
      }>('Runtime.evaluate', {
        expression: `(() => {
          const btns = Array.from(document.querySelectorAll('main button[aria-label], [role="toolbar"] button'))
            .map(b => (b.getAttribute('aria-label') || b.textContent || '').replace(/\\s+/g, ' ').trim())
            .filter(Boolean);
          const objs = Array.from(document.querySelectorAll('[data-detected-object], [aria-label*="objeto" i], [aria-label*="object" i]'))
            .map(el => (el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim())
            .filter(Boolean);
          return {
            tools: Array.from(new Set(btns)).slice(0, 30),
            detectedObjects: Array.from(new Set(objs)).slice(0, 30),
          };
        })()`,
        returnByValue: true,
      });

      const raw = evalRes.result?.value ?? { tools: [], detectedObjects: [] };
      const tools = raw.tools.map((t) => sanitizeUntrustedText(t));
      const detectedObjects = raw.detectedObjects.map((o) => sanitizeUntrustedText(o));
      return {
        tools,
        detectedObjects,
        provenanceWrapped: wrapContextProvenance('flow_image_edit:inspect_editor', [...tools, ...detectedObjects].join(' | ')),
      };
    }

    // Open target image card if assetIndex was specified
    if (opts.assetIndex !== undefined) {
      await ctx.cdp.send('Runtime.evaluate', {
        expression: `((idx) => {
          const imgs = Array.from(document.querySelectorAll('main img')).filter(i => (i.naturalWidth || 0) >= 256 || (i.width || 0) >= 120);
          if (imgs[idx]) imgs[idx].click();
        })(${opts.assetIndex})`,
      });
      await this.pacer.pauseBetweenActions(600, 1200);
    }

    if (opts.action === 'edit_object') {
      if (!opts.objectLabel?.trim() || !opts.instruction?.trim()) {
        throw new FlowError('INVALID_INPUT', 'objectLabel and instruction are required for edit_object');
      }
      const objBtn =
        (await ctx.ax.findByRoleAndText('button', opts.objectLabel.trim())) ??
        (await ctx.ax.findByRoleAndText('option', opts.objectLabel.trim()));
      if (!objBtn) {
        throw new SelectorNotFoundError(`Detected object '${opts.objectLabel}' not found in image editor`);
      }
      await ctx.ax.clickNode(objBtn);
      await this.pacer.pauseBetweenActions(400, 800);
    }

    if (opts.action === 'edit_prompt' || opts.action === 'edit_object') {
      if (!opts.instruction?.trim()) {
        throw new FlowError('INVALID_INPUT', 'instruction is required for image editing');
      }
      const editBtn = await ctx.ax.findByAnyRoleAndNames(['button'], ['Editar', 'Edit', 'Editar imagen', 'Edit image']);
      if (editBtn) {
        await ctx.ax.clickNode(editBtn);
        await this.pacer.pauseBetweenActions(450, 900);
      }
      const inputBox = (await ctx.ax.getAXNodes()).find((n) => n.role === 'textbox' && !n.disabled);
      if (!inputBox) {
        throw new SelectorNotFoundError('Could not locate image edit instruction textbox');
      }
      await ctx.ax.clickNode(inputBox);
      await ctx.cdp.send('Input.insertText', { text: opts.instruction.trim() });
      await this.pacer.pauseBetweenActions(400, 800);

      const applyBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
        'Iniciar generación',
        'Aplicar',
        'Generar',
        'Apply',
        'Generate',
      ]);
      if (!applyBtn) throw new SelectorNotFoundError('Could not locate apply/generate button in image editor');
      await ctx.ax.clickNode(applyBtn);
      await this.pacer.pauseBetweenActions(600, 1200);

      return {
        dispatched: true,
        action: opts.action,
        objectLabel: opts.objectLabel ?? null,
        dispatchedAt: new Date().toISOString(),
      };
    }

    if (opts.action === 'crop_reframe') {
      const cropBtn = await ctx.ax.findByAnyRoleAndNames(['button'], ['Recortar', 'Reencuadrar', 'Crop', 'Reframe']);
      if (!cropBtn) throw new SelectorNotFoundError('"Recortar" / "Crop" button not found in image editor');
      await ctx.ax.clickNode(cropBtn);
      await this.pacer.pauseBetweenActions(400, 800);
      if (opts.aspectRatio) {
        const ratioBtn =
          (await ctx.ax.findByRoleAndText('radio', opts.aspectRatio)) ??
          (await ctx.ax.findByRoleAndText('button', opts.aspectRatio));
        if (ratioBtn) {
          await ctx.ax.clickNode(ratioBtn);
          await this.pacer.pauseBetweenActions(350, 750);
        }
      }
      const confirmBtn = await ctx.ax.findByAnyRoleAndNames(['button'], ['Aplicar', 'Guardar', 'Apply', 'Save']);
      if (confirmBtn) await ctx.ax.clickNode(confirmBtn);
      return { cropped: true, aspectRatio: opts.aspectRatio ?? null };
    }

    // save_variant
    const saveBtn = await ctx.ax.findByAnyRoleAndNames(['button'], ['Guardar', 'Guardar copia', 'Save', 'Save copy']);
    if (!saveBtn) throw new SelectorNotFoundError('"Guardar" / "Save" button not found in image editor');
    await ctx.ax.clickNode(saveBtn);
    await this.pacer.pauseBetweenActions(500, 1000);
    return { saved: true, savedAt: new Date().toISOString() };
  }

  public async listScenes(ctx: FlowSessionContext): Promise<{
    scenes: FlowSceneSummary[];
    total: number;
    l1MaxRisk: number;
    provenanceWrapped: string;
  }> {
    const scenesBtnSel = ctx.selectors.controls.scenesNavButton;
    if (scenesBtnSel) {
      const btn = await ctx.ax.findOne(scenesBtnSel);
      if (btn && !btn.pressed) {
        await ctx.ax.clickNode(btn);
        await this.pacer.pauseBetweenActions(400, 800);
      }
    }

    const evalRes = await ctx.cdp.send<{ result?: { value?: FlowSceneSummary[] } }>('Runtime.evaluate', {
      expression: `(() => {
        const cards = Array.from(document.querySelectorAll('main [data-scene-id], main article, main a[href*="/scene/"]'));
        return cards.map((el, index) => {
          const title = (el.querySelector('h3, h4, [role="heading"]')?.textContent || el.getAttribute('aria-label') || 'scene_' + index).replace(/\\s+/g, ' ').trim();
          const img = el.querySelector('img');
          return {
            index,
            name: title.slice(0, 120),
            durationText: null,
            thumbnailSrc: img ? (img.currentSrc || img.src || null) : null,
          };
        });
      })()`,
      returnByValue: true,
    });

    let l1MaxRisk = 0;
    const scenes = (evalRes.result?.value ?? []).map((sc) => {
      const risk = evaluateL1Risk(sc.name);
      if (risk.score > l1MaxRisk) l1MaxRisk = risk.score;
      return {
        index: sc.index,
        name: sanitizeUntrustedText(sc.name),
        durationText: sc.durationText,
        thumbnailSrc: sc.thumbnailSrc,
      };
    });

    return {
      scenes,
      total: scenes.length,
      l1MaxRisk,
      provenanceWrapped: wrapContextProvenance('flow_scene_manage:list', scenes.map((s) => `#${s.index}:${s.name}`).join(' | ')),
    };
  }

  public async manageScene(
    ctx: FlowSessionContext,
    opts: {
      action: 'create' | 'open' | 'add_clip' | 'extend_clip' | 'set_frames' | 'reorder_clips' | 'export_scene';
      sceneName?: string;
      sceneIndex?: number;
      prompt?: string;
      clipIndex?: number;
    },
  ): Promise<Record<string, unknown>> {
    const c = ctx.selectors.controls;

    if (opts.action === 'create') {
      const addMediaSel = c.addMediaMenuButton;
      if (!addMediaSel) throw new SelectorNotFoundError('Missing addMediaMenuButton in selectors.json');
      await ctx.ax.dismissOverlaysIfAny();
      await ctx.ax.clickControl(addMediaSel, 5000);
      await this.pacer.pauseBetweenActions(400, 800);

      const newSceneItem =
        (c.newSceneMenuItem ? await ctx.ax.findOne(c.newSceneMenuItem) : null) ??
        (await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], ['Nueva escena', 'New scene']));
      if (!newSceneItem) throw new SelectorNotFoundError('"Nueva escena" / "New scene" menu item not found');
      await ctx.ax.clickNode(newSceneItem);
      await this.pacer.pauseBetweenActions(700, 1300);

      return { created: true, sceneName: opts.sceneName ?? null, createdAt: new Date().toISOString() };
    }

    if (opts.action === 'open') {
      const listed = await this.listScenes(ctx);
      const target = opts.sceneName
        ? listed.scenes.find((s) => s.name.toLowerCase().includes(opts.sceneName!.toLowerCase()))
        : listed.scenes[opts.sceneIndex ?? 0];
      if (!target) throw new FlowError('ASSET_NOT_FOUND', 'Target scene not found');
      const link =
        (await ctx.ax.findByRoleAndText('link', target.name)) ??
        (await ctx.ax.findByRoleAndText('button', target.name));
      if (!link) throw new SelectorNotFoundError(`Could not open scene '${target.name}'`);
      await ctx.ax.clickNode(link);
      await this.pacer.pauseBetweenActions(600, 1200);
      return { opened: true, sceneName: target.name };
    }

    if (opts.action === 'add_clip' || opts.action === 'extend_clip') {
      const addVideoBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
        'Añadir vídeo',
        'Add video',
        'Añadir clip',
        'Add clip',
      ]);
      if (!addVideoBtn) throw new SelectorNotFoundError(`Scene button "Añadir vídeo" / "Add video" not found`);
      await ctx.ax.clickNode(addVideoBtn);
      await this.pacer.pauseBetweenActions(450, 900);

      // When timeline already has >= 1 clip, clicking "Añadir vídeo" opens a menu with "Añadir vídeo" and "Ampliar"
      if (opts.action === 'extend_clip') {
        const extendItem = await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], [
          'Ampliar',
          'Extender',
          'Extend',
          'Extend clip',
        ]);
        if (extendItem) {
          await ctx.ax.clickNode(extendItem);
          await this.pacer.pauseBetweenActions(500, 1000);
        }
        if (opts.prompt?.trim()) {
          const box = (await ctx.ax.getAXNodes()).find((n) => n.role === 'textbox' && !n.disabled);
          if (box) {
            await ctx.ax.clickNode(box);
            await ctx.cdp.send('Input.insertText', { text: opts.prompt.trim() });
            await this.pacer.pauseBetweenActions(350, 750);
          }
          const genBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
            'Iniciar generación',
            'Start generation',
            'Generar',
            'Generate',
          ]);
          if (genBtn && !genBtn.disabled) {
            await ctx.ax.clickNode(genBtn);
            await this.pacer.pauseBetweenActions(600, 1200);
          }
        }
        return { dispatched: true, action: opts.action, clipIndex: opts.clipIndex ?? null };
      }

      // add_clip: if menu appeared, click menuitem "Añadir vídeo" to open "Seleccionar archivo multimedia" dialog
      const addVideoMenuItem = await ctx.ax.findByAnyRoleAndNames(['menuitem'], ['Añadir vídeo', 'Add video']);
      if (addVideoMenuItem) {
        await ctx.ax.clickNode(addVideoMenuItem);
        await this.pacer.pauseBetweenActions(500, 1000);
      }

      // Select target clip inside "Seleccionar archivo multimedia" dialog if open
      const options = (await ctx.ax.getAXNodes()).filter((n) => n.role === 'option' && n.name.length > 0);
      if (options.length > 0) {
        const chosen = opts.sceneName
          ? options.find((o) => o.name.toLowerCase().includes(opts.sceneName!.toLowerCase())) ?? options[0]!
          : options[opts.clipIndex ?? 0] ?? options[0]!;
        await ctx.ax.clickNode(chosen);
        await this.pacer.pauseBetweenActions(350, 700);
        const confirmAddBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
          'Añadir archivo multimedia',
          'Add media',
          'Añadir',
          'Add',
        ]);
        if (confirmAddBtn) {
          await ctx.ax.clickNode(confirmAddBtn);
          await this.pacer.pauseBetweenActions(600, 1200);
        }
      }

      return { dispatched: true, action: opts.action, clipIndex: opts.clipIndex ?? null };
    }

    if (opts.action === 'set_frames') {
      const framesRadio =
        (c.videoModeFramesRadio ? await ctx.ax.findOne(c.videoModeFramesRadio) : null) ??
        (await ctx.ax.findByAnyRoleAndNames(['radio', 'button'], ['Fotogramas', 'Frames']));
      if (!framesRadio) throw new SelectorNotFoundError('"Fotogramas" / "Frames" control not found');
      await ctx.ax.clickNode(framesRadio);
      await this.pacer.pauseBetweenActions(400, 800);
      return { framesModeSelected: true };
    }

    if (opts.action === 'export_scene') {
      const exportBtn = await ctx.ax.findByAnyRoleAndNames(['button', 'menuitem'], [
        'Descargar escena',
        'Download scene',
        'Exportar',
        'Descargar',
        'Export',
        'Download',
      ]);
      if (!exportBtn) throw new SelectorNotFoundError('"Descargar escena" / "Export" scene button not found');
      await ctx.ax.clickNode(exportBtn);
      await this.pacer.pauseBetweenActions(600, 1200);
      return { exportTriggered: true, triggeredAt: new Date().toISOString() };
    }

    return { action: opts.action, completed: true };
  }
}
