import type { FlowCharacterSummary } from '../../domain/models/index.js';
import { FlowError, SelectorNotFoundError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';
import { FileChooserBridge } from '../cdp/file-chooser-bridge.js';
import type { FlowSessionContext } from './flow-session.runner.js';

export class FlowCharacterService {
  constructor(private readonly pacer: BiomimeticPacer) {}

  public async listCharacters(ctx: FlowSessionContext): Promise<{
    characters: FlowCharacterSummary[];
    total: number;
    l1MaxRisk: number;
    provenanceWrapped: string;
  }> {
    const navSel = ctx.selectors.controls.charactersNavButton;
    if (navSel) {
      const navBtn = await ctx.ax.findOne(navSel);
      if (navBtn && !navBtn.pressed) {
        await ctx.ax.clickNode(navBtn);
        await this.pacer.pauseBetweenActions(400, 800);
      }
    }

    const evalRes = await ctx.cdp.send<{ result?: { value?: FlowCharacterSummary[] } }>('Runtime.evaluate', {
      expression: `(() => {
        const cards = Array.from(document.querySelectorAll('main [role="listitem"], main article, main [data-character-id], main img'));
        const seen = new Set();
        const items = [];
        for (const el of cards) {
          const isImg = el.tagName === 'IMG';
          const container = isImg ? el.parentElement : el;
          if (!container || seen.has(container)) continue;
          const img = isImg ? el : container.querySelector('img');
          const labelBtn = container.querySelector('button[aria-label], [role="heading"], h3, h4');
          const rawName = (labelBtn?.getAttribute('aria-label') || labelBtn?.textContent || img?.alt || '').replace(/\\s+/g, ' ').trim();
          if (!rawName || /^(más opciones|more options|favorito|favorite)$/i.test(rawName)) continue;
          seen.add(container);
          items.push({
            index: items.length,
            name: rawName.slice(0, 120),
            thumbnailSrc: img ? (img.currentSrc || img.src || null) : null,
          });
        }
        return items;
      })()`,
      returnByValue: true,
    });

    let l1MaxRisk = 0;
    const characters = (evalRes.result?.value ?? []).map((ch) => {
      const risk = evaluateL1Risk(ch.name);
      if (risk.score > l1MaxRisk) l1MaxRisk = risk.score;
      return {
        index: ch.index,
        name: sanitizeUntrustedText(ch.name),
        thumbnailSrc: ch.thumbnailSrc,
      };
    });

    return {
      characters,
      total: characters.length,
      l1MaxRisk,
      provenanceWrapped: wrapContextProvenance(
        'flow_character_manage:list',
        characters.map((c) => `#${c.index}:${c.name}`).join(' | '),
      ),
    };
  }

  public async createCharacter(
    ctx: FlowSessionContext,
    opts: {
      name: string;
      description?: string;
      referenceImagePaths?: string[];
    },
  ): Promise<Record<string, unknown>> {
    const cleanName = opts.name.trim();
    if (!cleanName) {
      throw new FlowError('INVALID_INPUT', 'Character name cannot be empty');
    }

    const addMediaSel = ctx.selectors.controls.addMediaMenuButton;
    if (!addMediaSel) throw new SelectorNotFoundError('Missing addMediaMenuButton in selectors.json');
    await ctx.ax.dismissOverlaysIfAny();
    await ctx.ax.clickControl(addMediaSel, 5000);
    await this.pacer.pauseBetweenActions(400, 900);

    const createCharSel = ctx.selectors.controls.createCharacterMenuItem;
    const createItem =
      (createCharSel ? await ctx.ax.findOne(createCharSel) : null) ??
      (await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], ['Crear personaje', 'Create character']));
    if (!createItem) {
      throw new SelectorNotFoundError('Could not locate "Crear personaje" / "Create character" menu item');
    }
    await ctx.ax.clickNode(createItem);
    await this.pacer.pauseBetweenActions(600, 1200);

    // Fill name input
    const nameInput =
      (await ctx.ax.findByAnyRoleAndNames(['textbox'], ['Nombre', 'Name', 'Nombre del personaje', 'Character name'])) ??
      (await ctx.ax.getAXNodes()).find((n) => n.role === 'textbox' && !n.disabled);
    if (nameInput) {
      await ctx.ax.clickNode(nameInput);
      await ctx.cdp.send('Input.insertText', { text: cleanName });
      await this.pacer.pauseBetweenActions(300, 700);
    }

    if (opts.description?.trim()) {
      const descInput = await ctx.ax.findByAnyRoleAndNames(['textbox'], [
        'Descripción',
        'Description',
        'Detalles',
        'Details',
      ]);
      if (descInput) {
        await ctx.ax.clickNode(descInput);
        await ctx.cdp.send('Input.insertText', { text: opts.description.trim() });
        await this.pacer.pauseBetweenActions(300, 700);
      }
    }

    let uploadedReferences: string[] = [];
    if (opts.referenceImagePaths && opts.referenceImagePaths.length > 0) {
      const bridge = new FileChooserBridge(ctx.cdp);
      uploadedReferences = await bridge.uploadViaTrigger(async () => {
        const uploadBtn = await ctx.ax.findByAnyRoleAndNames(['button', 'menuitem'], [
          'Subir',
          'Upload',
          'Añadir imagen',
          'Add image',
        ]);
        if (uploadBtn) {
          await ctx.ax.clickNode(uploadBtn);
        }
      }, opts.referenceImagePaths, 8000);
      await this.pacer.pauseBetweenActions(700, 1300);
    }

    const submitBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
      'Crear',
      'Guardar',
      'Create',
      'Save',
      'Generar personaje',
      'Generate character',
    ]);
    if (!submitBtn) {
      throw new SelectorNotFoundError('Could not locate character creation submit button');
    }
    await ctx.ax.clickNode(submitBtn);
    await this.pacer.pauseBetweenActions(700, 1300);

    return {
      created: true,
      name: cleanName,
      uploadedReferences,
      createdAt: new Date().toISOString(),
    };
  }

  public async deleteCharacterToTrash(
    ctx: FlowSessionContext,
    selector: { characterIndex?: number; characterQuery?: string },
  ): Promise<Record<string, unknown>> {
    const listed = await this.listCharacters(ctx);
    const target = selector.characterQuery
      ? listed.characters.find((c) => c.name.toLowerCase().includes(selector.characterQuery!.toLowerCase()))
      : selector.characterIndex !== undefined
        ? listed.characters[selector.characterIndex]
        : undefined;

    if (!target) {
      throw new FlowError('ASSET_NOT_FOUND', 'Target character not found in project');
    }

    const moreBtns = (await ctx.ax.getAXNodes()).filter(
      (n) => n.role === 'button' && /más opciones|more options/i.test(n.name),
    );
    const cardBtn = moreBtns[target.index];
    if (!cardBtn) {
      throw new SelectorNotFoundError(`Could not locate options button for character "${target.name}"`);
    }
    await ctx.ax.clickNode(cardBtn);
    await this.pacer.pauseBetweenActions(400, 800);

    const trashItem = await ctx.ax.findByAnyRoleAndNames(['menuitem', 'button'], [
      'Mover a la papelera',
      'Eliminar',
      'Move to trash',
      'Delete',
    ]);
    if (!trashItem) {
      throw new SelectorNotFoundError('Could not locate "Mover a la papelera" / "Move to trash" menu item');
    }
    await ctx.ax.clickNode(trashItem);
    await this.pacer.pauseBetweenActions(500, 1000);

    return {
      movedToTrash: true,
      characterName: target.name,
      characterIndex: target.index,
    };
  }
}
