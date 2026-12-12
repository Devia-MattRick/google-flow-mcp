import type { FlowCollectionSummary, FlowViewSettings } from '../../domain/models/index.js';
import { FlowError, SelectorNotFoundError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';
import type { FlowSessionContext } from './flow-session.runner.js';

export class FlowWorkspaceService {
  constructor(private readonly pacer: BiomimeticPacer) {}

  public async configureView(
    ctx: FlowSessionContext,
    settings: FlowViewSettings,
  ): Promise<Record<string, unknown>> {
    const c = ctx.selectors.controls;
    const triggerSel = c.viewSettingsButton;
    if (!triggerSel) throw new SelectorNotFoundError('Missing viewSettingsButton in selectors.json');

    await ctx.ax.dismissOverlaysIfAny();
    await ctx.ax.clickControl(triggerSel, 5000);
    await this.pacer.pauseBetweenActions(450, 900);

    const applied: Record<string, unknown> = {};
    try {
      if (settings.viewMode) {
        const sel = settings.viewMode === 'batch' ? c.viewModeBatchRadio : c.viewModeGridRadio;
        const node =
          (sel ? await ctx.ax.findOne(sel) : null) ??
          (await ctx.ax.findByRoleAndText('radio', settings.viewMode === 'batch' ? 'Lote' : 'Cuadrícula'));
        if (!node) throw new SelectorNotFoundError(`View mode radio '${settings.viewMode}' not found`);
        if (!node.checked) {
          await ctx.ax.clickNode(node);
          await this.pacer.pauseBetweenActions(350, 750);
        }
        applied.viewMode = settings.viewMode;
      }

      if (settings.gridSize) {
        const map = { S: c.gridSizeSRadio, M: c.gridSizeMRadio, L: c.gridSizeLRadio };
        const sel = map[settings.gridSize];
        const node = (sel ? await ctx.ax.findOne(sel) : null) ?? (await ctx.ax.findByRoleAndText('radio', settings.gridSize));
        if (!node) throw new SelectorNotFoundError(`Grid size radio '${settings.gridSize}' not found`);
        if (!node.checked) {
          await ctx.ax.clickNode(node);
          await this.pacer.pauseBetweenActions(350, 750);
        }
        applied.gridSize = settings.gridSize;
      }

      const switchPairs: Array<[keyof FlowViewSettings, string]> = [
        ['hoverSound', 'switchHoverSound'],
        ['silentVideos', 'switchSilentVideos'],
        ['showTileDetails', 'switchTileDetails'],
        ['clearPromptOnSubmit', 'switchClearPrompt'],
        ['objectDetection', 'switchObjectDetection'],
      ];

      for (const [key, selKey] of switchPairs) {
        const desired = settings[key];
        if (typeof desired !== 'boolean') continue;
        const sel = c[selKey];
        const node = sel ? await ctx.ax.findOne(sel) : null;
        if (!node) throw new SelectorNotFoundError(`View switch '${key}' (${selKey}) not found`);
        const current = node.checked === true || node.pressed === true;
        if (current !== desired) {
          await ctx.ax.clickNode(node);
          await this.pacer.pauseBetweenActions(350, 750);
        }
        applied[key] = desired;
      }
    } finally {
      await ctx.ax.dismissOverlaysIfAny();
    }

    return {
      applied,
      verifiedAt: new Date().toISOString(),
    };
  }

  public async manageAsset(
    ctx: FlowSessionContext,
    opts: {
      action:
        | 'favorite'
        | 'unfavorite'
        | 'reuse_prompt'
        | 'add_to_collection'
        | 'remove_from_collection'
        | 'rename'
        | 'move_to_trash'
        | 'list_trash'
        | 'restore_from_trash'
        | 'restore_all_trash';
      assetIndex?: number;
      assetQuery?: string;
      collectionName?: string;
      newName?: string;
    },
  ): Promise<Record<string, unknown>> {
    // Safe Trash operations (STRICTLY NO permanent delete / NO empty_trash)
    if (opts.action === 'list_trash' || opts.action === 'restore_all_trash' || opts.action === 'restore_from_trash') {
      const trashLinkSel = ctx.selectors.controls.trashNavLink;
      const trashLink =
        (trashLinkSel ? await ctx.ax.findOne(trashLinkSel) : null) ??
        (await ctx.ax.findByAnyRoleAndNames(['link', 'button'], ['Papelera', 'Trash']));
      if (trashLink) {
        await ctx.ax.clickNode(trashLink);
        await this.pacer.pauseBetweenActions(600, 1100);
      }

      if (opts.action === 'list_trash') {
        const evalRes = await ctx.cdp.send<{ result?: { value?: Array<{ index: number; label: string }> } }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const items = Array.from(document.querySelectorAll('main img, main video'));
              return items.map((el, index) => ({
                index,
                label: (el.getAttribute('alt') || el.getAttribute('aria-label') || 'trash_item_' + index).slice(0, 120)
              }));
            })()`,
            returnByValue: true,
          },
        );
        const items = (evalRes.result?.value ?? []).map((it) => ({
          index: it.index,
          label: sanitizeUntrustedText(it.label),
        }));
        return {
          items,
          total: items.length,
          provenanceWrapped: wrapContextProvenance('flow_asset_manage:list_trash', items.map((i) => i.label).join(' | ')),
        };
      }

      if (opts.action === 'restore_all_trash') {
        const restoreAllSel = ctx.selectors.controls.restoreAllTrashButton;
        const btn =
          (restoreAllSel ? await ctx.ax.findOne(restoreAllSel) : null) ??
          (await ctx.ax.findByAnyRoleAndNames(['button'], ['Restaurar todo', 'Restore all']));
        if (!btn || btn.disabled) {
          throw new SelectorNotFoundError('"Restaurar todo" / "Restore all" button not found or trash is empty');
        }
        await ctx.ax.clickNode(btn);
        await this.pacer.pauseBetweenActions(600, 1200);
        return { restoredAll: true, restoredAt: new Date().toISOString() };
      }

      // restore_from_trash
      const restoreBtn = await ctx.ax.findByAnyRoleAndNames(['button', 'menuitem'], ['Restaurar', 'Restore']);
      if (!restoreBtn) {
        throw new SelectorNotFoundError('Could not locate "Restaurar" / "Restore" control in Trash');
      }
      await ctx.ax.clickNode(restoreBtn);
      await this.pacer.pauseBetweenActions(500, 1000);
      return { restored: true, assetIndex: opts.assetIndex ?? 0 };
    }

    // Standard library asset card actions
    const idx = opts.assetIndex ?? 0;
    await ctx.ax.dismissOverlaysIfAny();

    if (opts.action === 'favorite' || opts.action === 'unfavorite') {
      const favBtns = (await ctx.ax.getAXNodes()).filter(
        (n) => n.role === 'button' && /marcar como favorito|favorite/i.test(n.name),
      );
      const target = favBtns[idx];
      if (!target) throw new SelectorNotFoundError(`Favorite button for asset #${idx} not found`);
      const desired = opts.action === 'favorite';
      if (target.pressed !== desired) {
        await ctx.ax.clickNode(target);
        await this.pacer.pauseBetweenActions(400, 800);
      }
      return { assetIndex: idx, favorite: desired };
    }

    if (opts.action === 'reuse_prompt') {
      const reuseBtns = (await ctx.ax.getAXNodes()).filter(
        (n) => n.role === 'button' && /reutilizar petición|reuse prompt/i.test(n.name),
      );
      const target = reuseBtns[idx];
      if (!target) throw new SelectorNotFoundError(`Reuse prompt button for asset #${idx} not found`);
      await ctx.ax.clickNode(target);
      await this.pacer.pauseBetweenActions(400, 800);
      return { assetIndex: idx, promptReused: true };
    }

    // Card context menu actions (add_to_collection, remove_from_collection, rename, move_to_trash)
    const moreBtns = (await ctx.ax.getAXNodes()).filter(
      (n) => n.role === 'button' && /más opciones|more options/i.test(n.name),
    );
    const cardMore = moreBtns[idx];
    if (!cardMore) throw new SelectorNotFoundError(`More options button for asset #${idx} not found`);
    await ctx.ax.clickNode(cardMore);
    await this.pacer.pauseBetweenActions(400, 800);

    if (opts.action === 'move_to_trash') {
      const item = await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], [
        'Mover a la papelera',
        'Eliminar',
        'Move to trash',
        'Delete',
      ]);
      if (!item) throw new SelectorNotFoundError('"Mover a la papelera" / "Move to trash" menu item not found');
      await ctx.ax.clickNode(item);
      await this.pacer.pauseBetweenActions(500, 1000);
      return { assetIndex: idx, movedToTrash: true };
    }

    if (opts.action === 'add_to_collection' || opts.action === 'remove_from_collection') {
      const menuNames =
        opts.action === 'add_to_collection'
          ? ['Añadir a colección', 'Add to collection', 'Añadir a la colección']
          : ['Quitar de la colección', 'Remove from collection'];
      const item = await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], menuNames);
      if (!item) throw new SelectorNotFoundError(`Menu item for ${opts.action} not found`);
      await ctx.ax.clickNode(item);
      await this.pacer.pauseBetweenActions(400, 800);
      if (opts.collectionName?.trim()) {
        const colOption =
          (await ctx.ax.findByRoleAndText('menuitem', opts.collectionName.trim())) ??
          (await ctx.ax.findByRoleAndText('option', opts.collectionName.trim()));
        if (colOption) {
          await ctx.ax.clickNode(colOption);
          await this.pacer.pauseBetweenActions(400, 800);
        }
      }
      return { assetIndex: idx, action: opts.action, collectionName: opts.collectionName ?? null };
    }

    if (opts.action === 'rename') {
      if (!opts.newName?.trim()) throw new FlowError('INVALID_INPUT', 'newName is required for rename action');
      const item = await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], ['Cambiar nombre', 'Rename']);
      if (!item) throw new SelectorNotFoundError('"Cambiar nombre" / "Rename" menu item not found');
      await ctx.ax.clickNode(item);
      await this.pacer.pauseBetweenActions(400, 800);
      await ctx.cdp.send('Input.insertText', { text: opts.newName.trim() });
      await ctx.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await ctx.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await this.pacer.pauseBetweenActions(400, 800);
      return { assetIndex: idx, renamedTo: opts.newName.trim() };
    }

    throw new FlowError('INVALID_INPUT', `Unsupported asset action: ${opts.action}`);
  }

  public async listCollections(ctx: FlowSessionContext): Promise<{
    collections: FlowCollectionSummary[];
    total: number;
    l1MaxRisk: number;
    provenanceWrapped: string;
  }> {
    const evalRes = await ctx.cdp.send<{ result?: { value?: FlowCollectionSummary[] } }>('Runtime.evaluate', {
      expression: `(() => {
        const nav = document.querySelector('nav[aria-label*="proyecto" i], nav[aria-label*="project" i]') || document;
        const links = Array.from(nav.querySelectorAll('a[href*="/collection/"], [data-collection-id]'));
        return links.map((el, index) => ({
          index,
          name: (el.textContent || el.getAttribute('aria-label') || 'collection_' + index).replace(/\\s+/g, ' ').trim().slice(0, 120),
          itemCountText: null,
        }));
      })()`,
      returnByValue: true,
    });

    let l1MaxRisk = 0;
    const collections = (evalRes.result?.value ?? []).map((col) => {
      const risk = evaluateL1Risk(col.name);
      if (risk.score > l1MaxRisk) l1MaxRisk = risk.score;
      return {
        index: col.index,
        name: sanitizeUntrustedText(col.name),
        itemCountText: col.itemCountText,
      };
    });

    return {
      collections,
      total: collections.length,
      l1MaxRisk,
      provenanceWrapped: wrapContextProvenance(
        'flow_collection_manage:list',
        collections.map((c) => `#${c.index}:${c.name}`).join(' | '),
      ),
    };
  }

  public async createCollection(ctx: FlowSessionContext, name: string): Promise<Record<string, unknown>> {
    const cleanName = name.trim();
    if (!cleanName) throw new FlowError('INVALID_INPUT', 'Collection name cannot be empty');

    const c = ctx.selectors.controls;
    await ctx.ax.dismissOverlaysIfAny();

    const sidebarCreate = c.createCollectionButton ? await ctx.ax.findOne(c.createCollectionButton) : null;
    if (sidebarCreate) {
      await ctx.ax.clickNode(sidebarCreate);
    } else {
      const addMediaSel = c.addMediaMenuButton;
      if (!addMediaSel) throw new SelectorNotFoundError('Missing addMediaMenuButton in selectors.json');
      await ctx.ax.clickControl(addMediaSel, 5000);
      await this.pacer.pauseBetweenActions(350, 750);
      const item =
        (c.newCollectionMenuItem ? await ctx.ax.findOne(c.newCollectionMenuItem) : null) ??
        (await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], ['Nueva colección', 'New collection']));
      if (!item) throw new SelectorNotFoundError('"Nueva colección" / "New collection" menu item not found');
      await ctx.ax.clickNode(item);
    }

    await this.pacer.pauseBetweenActions(500, 1000);
    const input = (await ctx.ax.getAXNodes()).find((n) => n.role === 'textbox' && !n.disabled);
    if (input) {
      await ctx.ax.clickNode(input);
      await ctx.cdp.send('Input.insertText', { text: cleanName });
      await ctx.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await ctx.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await this.pacer.pauseBetweenActions(400, 800);
    }

    return {
      created: true,
      name: cleanName,
      createdAt: new Date().toISOString(),
    };
  }
}
