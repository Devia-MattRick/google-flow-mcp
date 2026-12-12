import type { FlowCustomToolSummary } from '../../domain/models/index.js';
import { FlowError, SelectorNotFoundError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';
import type { FlowSessionContext } from './flow-session.runner.js';

export class FlowCustomToolService {
  constructor(private readonly pacer: BiomimeticPacer) {}

  /**
   * Navigates strictly to the active project's "Mis herramientas" view (/project/<id>/tools)
   * and ensures "Mis herramientas" radio is selected (NEVER Community or Templates).
   */
  private async ensureMyToolsView(ctx: FlowSessionContext): Promise<void> {
    const c = ctx.selectors.controls;
    const toolsLink =
      (c.toolsNavLink ? await ctx.ax.findOne(c.toolsNavLink) : null) ??
      (await ctx.ax.findByAnyRoleAndNames(['link', 'button'], ['Herramientas', 'Tools']));

    const urlRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', {
      expression: 'location.href',
      returnByValue: true,
    });
    const currentUrl = urlRes.result?.value ?? '';
    if (!currentUrl.includes('/tools')) {
      if (toolsLink) {
        await ctx.ax.clickNode(toolsLink);
        await this.pacer.pauseBetweenActions(600, 1200);
      } else {
        const match = currentUrl.match(/(https:\/\/flow\.google\.com\/project\/[a-zA-Z0-9_-]+)/);
        if (!match?.[1]) {
          throw new FlowError('INVALID_INPUT', 'Active tab is not inside a Google Flow project.');
        }
        await ctx.cdp.send('Page.navigate', { url: `${match[1]}/tools` });
        await this.pacer.pauseBetweenActions(900, 1500);
      }
    }

    const myToolsSel = c.myToolsRadio;
    const myToolsRadio =
      (myToolsSel ? await ctx.ax.findOne(myToolsSel) : null) ??
      (await ctx.ax.findByAnyRoleAndNames(['radio', 'tab'], ['Mis herramientas', 'My tools']));
    if (myToolsRadio && !myToolsRadio.checked) {
      await ctx.ax.clickNode(myToolsRadio);
      await this.pacer.pauseBetweenActions(400, 800);
    }
  }

  public async listMyTools(ctx: FlowSessionContext): Promise<{
    tools: FlowCustomToolSummary[];
    total: number;
    l1MaxRisk: number;
    provenanceWrapped: string;
  }> {
    await this.ensureMyToolsView(ctx);

    const evalRes = await ctx.cdp.send<{ result?: { value?: FlowCustomToolSummary[] } }>('Runtime.evaluate', {
      expression: `(() => {
        const links = Array.from(document.querySelectorAll('main a[href*="/tools/"], main [data-tool-id], main article'));
        const seen = new Set();
        const out = [];
        for (const el of links) {
          const href = el.getAttribute('href') || el.querySelector('a')?.getAttribute('href') || null;
          const titleEl = el.querySelector('h2, h3, h4, [role="heading"]') || el;
          const name = (titleEl.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!name || /^(mis creaciones|my creations|crear nuevo|create new|explorar herramientas)$/i.test(name)) continue;
          const key = href || name;
          if (seen.has(key)) continue;
          seen.add(key);
          const descEl = el.querySelector('p');
          out.push({
            index: out.length,
            name: name.slice(0, 120),
            description: descEl ? (descEl.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 240) : null,
            url: href ? new URL(href, location.origin).href : null,
          });
        }
        return out;
      })()`,
      returnByValue: true,
    });

    let l1MaxRisk = 0;
    const tools = (evalRes.result?.value ?? []).map((t) => {
      const r1 = evaluateL1Risk(t.name);
      const r2 = evaluateL1Risk(t.description ?? '');
      l1MaxRisk = Math.max(l1MaxRisk, r1.score, r2.score);
      return {
        index: t.index,
        name: sanitizeUntrustedText(t.name),
        description: t.description ? sanitizeUntrustedText(t.description) : null,
        url: t.url,
      };
    });

    return {
      tools,
      total: tools.length,
      l1MaxRisk,
      provenanceWrapped: wrapContextProvenance(
        'flow_custom_tool_manage:list_my_tools',
        tools.map((t) => `#${t.index}:${t.name}`).join(' | '),
      ),
    };
  }

  public async createTool(
    ctx: FlowSessionContext,
    opts: {
      name: string;
      description?: string;
      promptTemplate: string;
    },
  ): Promise<Record<string, unknown>> {
    const cleanName = opts.name.trim();
    const cleanTemplate = opts.promptTemplate.trim();
    if (!cleanName || !cleanTemplate) {
      throw new FlowError('INVALID_INPUT', 'Both name and promptTemplate are required to create a custom tool.');
    }

    await this.ensureMyToolsView(ctx);

    const c = ctx.selectors.controls;
    const createBtn =
      (c.createNewToolButton ? await ctx.ax.findOne(c.createNewToolButton) : null) ??
      (c.createToolButton ? await ctx.ax.findOne(c.createToolButton) : null) ??
      (await ctx.ax.findByAnyRoleAndNames(['button'], ['Crear nuevo', 'Crear herramienta', 'Create new', 'Create tool']));
    if (!createBtn) {
      throw new SelectorNotFoundError('Could not locate "Crear nuevo" / "Crear herramienta" button');
    }

    await ctx.ax.clickNode(createBtn);
    await this.pacer.pauseBetweenActions(600, 1200);

    const nameBox = await ctx.ax.findByAnyRoleAndNames(['textbox'], [
      'Nombre',
      'Título',
      'Name',
      'Title',
      'Nombre de la herramienta',
      'Tool name',
    ]);
    if (nameBox) {
      await ctx.ax.clickNode(nameBox);
      await ctx.cdp.send('Input.insertText', { text: cleanName });
      await this.pacer.pauseBetweenActions(300, 600);
    }

    if (opts.description?.trim()) {
      const descBox = await ctx.ax.findByAnyRoleAndNames(['textbox'], ['Descripción', 'Description']);
      if (descBox) {
        await ctx.ax.clickNode(descBox);
        await ctx.cdp.send('Input.insertText', { text: opts.description.trim() });
        await this.pacer.pauseBetweenActions(300, 600);
      }
    }

    const promptBox =
      (await ctx.ax.findByAnyRoleAndNames(['textbox'], [
        'Petición',
        'Instrucciones',
        'Prompt',
        'Instructions',
        '¿Qué quieres crear?',
      ])) ?? (await ctx.ax.getAXNodes()).find((n) => n.role === 'textbox' && !n.disabled);
    if (!promptBox) {
      throw new SelectorNotFoundError('Could not locate custom tool prompt/instructions textbox');
    }
    await ctx.ax.clickNode(promptBox);
    await ctx.cdp.send('Input.insertText', { text: cleanTemplate });
    await this.pacer.pauseBetweenActions(400, 800);

    const saveBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
      'Guardar',
      'Crear',
      'Publicar',
      'Save',
      'Create',
    ]);
    if (!saveBtn) {
      throw new SelectorNotFoundError('Could not locate save/create button for custom tool');
    }
    await ctx.ax.clickNode(saveBtn);
    await this.pacer.pauseBetweenActions(700, 1300);

    return {
      created: true,
      name: cleanName,
      createdAt: new Date().toISOString(),
    };
  }

  public async runTool(
    ctx: FlowSessionContext,
    opts: {
      toolIndex?: number;
      toolQuery?: string;
      inputText?: string;
    },
  ): Promise<Record<string, unknown>> {
    const listed = await this.listMyTools(ctx);
    const chosen = opts.toolQuery
      ? listed.tools.find((t) => t.name.toLowerCase().includes(opts.toolQuery!.toLowerCase()))
      : opts.toolIndex !== undefined
        ? listed.tools[opts.toolIndex]
        : undefined;

    if (!chosen) {
      throw new FlowError('ASSET_NOT_FOUND', 'Custom tool not found in "Mis herramientas"');
    }

    if (chosen.url) {
      await ctx.cdp.send('Page.navigate', { url: chosen.url });
      await this.pacer.pauseBetweenActions(800, 1400);
    } else {
      const link = await ctx.ax.findByRoleAndText('link', chosen.name);
      if (!link) throw new SelectorNotFoundError(`Could not open custom tool "${chosen.name}"`);
      await ctx.ax.clickNode(link);
      await this.pacer.pauseBetweenActions(800, 1400);
    }

    if (opts.inputText?.trim()) {
      const inputBox = (await ctx.ax.getAXNodes()).find((n) => n.role === 'textbox' && !n.disabled);
      if (inputBox) {
        await ctx.ax.clickNode(inputBox);
        await ctx.cdp.send('Input.insertText', { text: opts.inputText.trim() });
        await this.pacer.pauseBetweenActions(350, 750);
      }
    }

    const runBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
      'Iniciar generación',
      'Ejecutar',
      'Generar',
      'Run',
      'Generate',
    ]);
    if (!runBtn || runBtn.disabled) {
      throw new SelectorNotFoundError('Custom tool run/generate button not found or disabled');
    }
    await ctx.ax.clickNode(runBtn);
    await this.pacer.pauseBetweenActions(600, 1200);

    return {
      dispatched: true,
      toolName: chosen.name,
      dispatchedAt: new Date().toISOString(),
    };
  }
}
