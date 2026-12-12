import type { AppConfig } from '../../config/env.js';
import type { FlowAgentMemoryItem, FlowAgentSettings } from '../../domain/models/index.js';
import { ActionUnauthorizedError, FlowError, SelectorNotFoundError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';
import type { FlowSessionContext } from './flow-session.runner.js';
import { ProseMirrorDriver } from '../cdp/prosemirror-driver.js';

export class FlowAgentService {
  constructor(
    private readonly config: AppConfig,
    private readonly pacer: BiomimeticPacer,
  ) {}

  private async ensureAgentPanelOpen(ctx: FlowSessionContext): Promise<void> {
    const agentSel = ctx.selectors.controls.agentModeButton;
    if (!agentSel) throw new SelectorNotFoundError('Missing agentModeButton in selectors.json');
    const agentNode = await ctx.ax.waitFor(agentSel, 5000);
    if (agentNode.pressed !== true) {
      await ctx.ax.clickNode(agentNode);
      await this.pacer.pauseBetweenActions(600, 1200);
    }
  }

  private async openAgentSettingsIfClosed(ctx: FlowSessionContext): Promise<boolean> {
    const c = ctx.selectors.controls;
    const alwaysSel = c.agentConfirmAlwaysRadio;
    if (alwaysSel && (await ctx.ax.findOne(alwaysSel))) {
      return false;
    }
    const settingsBtn =
      (c.agentSettingsButton ? await ctx.ax.findOne(c.agentSettingsButton) : null) ??
      (await ctx.ax.findByAnyRoleAndNames(['button'], [
        'Configuración del agente',
        'Ajustes del agente',
        'Agent settings',
        'Configure agent',
      ]));
    if (!settingsBtn) {
      return false;
    }
    await ctx.ax.clickNode(settingsBtn);
    await this.pacer.pauseBetweenActions(500, 1000);
    return true;
  }

  public async inspectSettings(ctx: FlowSessionContext): Promise<FlowAgentSettings> {
    const c = ctx.selectors.controls;
    const alwaysNode = c.agentConfirmAlwaysRadio ? await ctx.ax.findOne(c.agentConfirmAlwaysRadio) : null;
    const neverNode = c.agentConfirmNeverRadio ? await ctx.ax.findOne(c.agentConfirmNeverRadio) : null;

    const confirmBeforeGenerate: 'always' | 'never' | null =
      alwaysNode?.checked ? 'always' : neverNode?.checked ? 'never' : null;

    const evalRes = await ctx.cdp.send<{
      result?: {
        value?: {
          defaultImageSummary: string | null;
          defaultVideoSummary: string | null;
          memories: string[];
        };
      };
    }>('Runtime.evaluate', {
      expression: `(() => {
        const textOf = (el) => (el?.textContent || '').replace(/\\s+/g, ' ').trim();
        const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
        const imgBtn = buttons.find(b => /valores predeterminados de imagen|image defaults/i.test(textOf(b)));
        const vidBtn = buttons.find(b => /valores predeterminados de v[ií]deo|video defaults/i.test(textOf(b)));
        const memItems = Array.from(document.querySelectorAll('[data-testid*="memory"], [aria-label*="memoria" i], [aria-label*="memory" i]'))
          .map(el => textOf(el))
          .filter(t => t.length > 0 && !/añadir nueva|add new/i.test(t));
        return {
          defaultImageSummary: imgBtn ? textOf(imgBtn).slice(0, 160) : null,
          defaultVideoSummary: vidBtn ? textOf(vidBtn).slice(0, 160) : null,
          memories: Array.from(new Set(memItems)).slice(0, 50),
        };
      })()`,
      returnByValue: true,
    });

    const raw = evalRes.result?.value ?? {
      defaultImageSummary: null,
      defaultVideoSummary: null,
      memories: [],
    };

    let l1MaxRisk = 0;
    const check = (val: string | null): string | null => {
      if (!val) return null;
      const r = evaluateL1Risk(val);
      if (r.score > l1MaxRisk) l1MaxRisk = r.score;
      return sanitizeUntrustedText(val);
    };

    const defaultImageSummary = check(raw.defaultImageSummary);
    const defaultVideoSummary = check(raw.defaultVideoSummary);
    const memories: FlowAgentMemoryItem[] = raw.memories.map((m, index) => ({
      index,
      text: check(m) ?? '',
    }));

    const summary = [
      `confirm=${confirmBeforeGenerate ?? 'unknown'}`,
      defaultImageSummary ?? '',
      defaultVideoSummary ?? '',
      ...memories.map((m) => m.text),
    ]
      .filter(Boolean)
      .join(' | ');

    return {
      confirmBeforeGenerate,
      defaultImageSummary,
      defaultVideoSummary,
      memories,
      l1MaxRisk,
      provenanceWrapped: wrapContextProvenance('flow_agent_manage:inspect_settings', summary),
    };
  }

  public async configureSettings(
    ctx: FlowSessionContext,
    opts: {
      confirmBeforeGenerate?: 'always' | 'never';
      defaultImageModel?: string;
      defaultVideoModel?: string;
    },
  ): Promise<Record<string, unknown>> {
    if (opts.confirmBeforeGenerate === 'never' && !this.config.allowAgentAutoGenerate) {
      throw new ActionUnauthorizedError(
        'Setting Flow Agent confirmBeforeGenerate="never" is blocked by safety policy. Set FLOW_ALLOW_AGENT_AUTO_GENERATE="true" in .env to explicitly override.',
      );
    }

    await this.ensureAgentPanelOpen(ctx);
    await this.openAgentSettingsIfClosed(ctx);

    const c = ctx.selectors.controls;
    const applied: Record<string, unknown> = {};

    if (opts.confirmBeforeGenerate) {
      const sel =
        opts.confirmBeforeGenerate === 'always' ? c.agentConfirmAlwaysRadio : c.agentConfirmNeverRadio;
      if (!sel) throw new SelectorNotFoundError(`Missing selector for confirmBeforeGenerate=${opts.confirmBeforeGenerate}`);
      const node = await ctx.ax.waitFor(sel, 5000);
      if (!node.checked) {
        await ctx.ax.clickNode(node);
        await this.pacer.pauseBetweenActions(500, 1000);
      }
      applied.confirmBeforeGenerate = opts.confirmBeforeGenerate;
    }

    if (opts.defaultImageModel) {
      const imgDefaultsBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
        'Valores predeterminados de imagen',
        'Image defaults',
      ]);
      if (!imgDefaultsBtn) {
        throw new SelectorNotFoundError('Could not locate "Valores predeterminados de imagen" / "Image defaults"');
      }
      await ctx.ax.clickNode(imgDefaultsBtn);
      await this.pacer.pauseBetweenActions(500, 1000);
      const option =
        (await ctx.ax.findByRoleAndText('menuitem', opts.defaultImageModel)) ??
        (await ctx.ax.findByRoleAndText('option', opts.defaultImageModel)) ??
        (await ctx.ax.findByRoleAndText('radio', opts.defaultImageModel));
      if (!option) {
        throw new SelectorNotFoundError(`Default image model '${opts.defaultImageModel}' not found`);
      }
      await ctx.ax.clickNode(option);
      await this.pacer.pauseBetweenActions(500, 1000);
      applied.defaultImageModel = opts.defaultImageModel;
    }

    if (opts.defaultVideoModel) {
      const vidDefaultsBtn = await ctx.ax.findByAnyRoleAndNames(['button'], [
        'Valores predeterminados de vídeo',
        'Valores predeterminados de video',
        'Video defaults',
      ]);
      if (!vidDefaultsBtn) {
        throw new SelectorNotFoundError('Could not locate "Valores predeterminados de vídeo" / "Video defaults"');
      }
      await ctx.ax.clickNode(vidDefaultsBtn);
      await this.pacer.pauseBetweenActions(500, 1000);
      const option =
        (await ctx.ax.findByRoleAndText('menuitem', opts.defaultVideoModel)) ??
        (await ctx.ax.findByRoleAndText('option', opts.defaultVideoModel)) ??
        (await ctx.ax.findByRoleAndText('radio', opts.defaultVideoModel));
      if (!option) {
        throw new SelectorNotFoundError(`Default video model '${opts.defaultVideoModel}' not found`);
      }
      await ctx.ax.clickNode(option);
      await this.pacer.pauseBetweenActions(500, 1000);
      applied.defaultVideoModel = opts.defaultVideoModel;
    }

    return {
      applied,
      verifiedAt: new Date().toISOString(),
    };
  }

  public async addMemory(ctx: FlowSessionContext, memoryText: string): Promise<Record<string, unknown>> {
    const clean = memoryText.trim();
    if (!clean) {
      throw new FlowError('INVALID_INPUT', 'memoryText must be non-empty');
    }

    await this.ensureAgentPanelOpen(ctx);
    await this.openAgentSettingsIfClosed(ctx);

    const addBtnSel = ctx.selectors.controls.agentMemoryAddButton;
    const addBtn =
      (addBtnSel ? await ctx.ax.findOne(addBtnSel) : null) ??
      (await ctx.ax.findByAnyRoleAndNames(['button'], ['Añadir nueva', 'Add new', 'Añadir memoria', 'Add memory']));
    if (!addBtn) {
      throw new SelectorNotFoundError('Could not locate "+ Añadir nueva" / "Add new" memory button');
    }
    await ctx.ax.clickNode(addBtn);
    await this.pacer.pauseBetweenActions(400, 900);

    const textbox =
      (await ctx.ax.findByAnyRoleAndNames(['textbox'], ['Memoria', 'Memory', 'Regla', 'Rule', 'Añadir', 'Add'])) ??
      (await ctx.ax.getAXNodes()).find((n) => n.role === 'textbox' && !n.disabled);
    if (!textbox) {
      throw new SelectorNotFoundError('Could not locate memory input textbox');
    }
    await ctx.ax.clickNode(textbox);
    await ctx.cdp.send('Input.insertText', { text: clean });
    await this.pacer.pauseBetweenActions(300, 700);

    const saveBtn = await ctx.ax.findByAnyRoleAndNames(['button'], ['Guardar', 'Save', 'Añadir', 'Add', 'Confirmar']);
    if (saveBtn) {
      await ctx.ax.clickNode(saveBtn);
    } else {
      await ctx.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await ctx.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    await this.pacer.pauseBetweenActions(500, 1000);

    return {
      added: true,
      charCount: clean.length,
      addedAt: new Date().toISOString(),
    };
  }

  public async deleteMemory(ctx: FlowSessionContext, memoryIndex: number): Promise<Record<string, unknown>> {
    await this.ensureAgentPanelOpen(ctx);
    await this.openAgentSettingsIfClosed(ctx);

    const deleteBtns = (await ctx.ax.getAXNodes()).filter(
      (n) => n.role === 'button' && /eliminar|borrar|delete|remove/i.test(n.name),
    );
    const target = deleteBtns[memoryIndex];
    if (!target) {
      throw new SelectorNotFoundError(`Memory delete button at index #${memoryIndex} not found (found ${deleteBtns.length})`);
    }
    await ctx.ax.clickNode(target);
    await this.pacer.pauseBetweenActions(500, 1000);

    return {
      deleted: true,
      memoryIndex,
      deletedAt: new Date().toISOString(),
    };
  }

  public async sendChatMessage(
    ctx: FlowSessionContext,
    message: string,
    waitSeconds = 12,
  ): Promise<Record<string, unknown>> {
    await this.ensureAgentPanelOpen(ctx);
    const driver = new ProseMirrorDriver(ctx.cdp, ctx.ax, this.pacer);
    const setRes = await driver.setPromptText(ctx.selectors, message);

    const sendSel = ctx.selectors.controls.generateButton;
    if (!sendSel) throw new SelectorNotFoundError('Missing generateButton in selectors.json');
    await this.pacer.pauseBetweenActions(400, 900);
    await ctx.ax.clickControl(sendSel, 5000);

    const waitMs = this.config.isTestEnv ? 50 : Math.min(45_000, Math.max(1000, waitSeconds * 1000));
    await new Promise((r) => setTimeout(r, waitMs));

    const replyRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', {
      expression: `(() => {
        const msgs = Array.from(document.querySelectorAll('[role="log"], [data-message-author], article, .agent-message'));
        const last = msgs[msgs.length - 1];
        return (last?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 2500);
      })()`,
      returnByValue: true,
    });

    const rawReply = replyRes.result?.value ?? '';
    const risk = evaluateL1Risk(rawReply);
    const cleanReply = sanitizeUntrustedText(rawReply);

    return {
      sent: true,
      charCount: setRes.charCount,
      replyText: cleanReply,
      l1RiskScore: risk.score,
      provenanceWrapped: wrapContextProvenance('flow_agent_manage:chat_send', cleanReply),
    };
  }

  public async respondToPlan(
    ctx: FlowSessionContext,
    decision: 'approve' | 'reject',
  ): Promise<Record<string, unknown>> {
    await this.ensureAgentPanelOpen(ctx);
    const names =
      decision === 'approve'
        ? ['Aprobar', 'Confirmar', 'Generar', 'Approve', 'Confirm', 'Generate']
        : ['Rechazar', 'Cancelar', 'Reject', 'Cancel'];
    const btn = await ctx.ax.findByAnyRoleAndNames(['button'], names);
    if (!btn) {
      throw new SelectorNotFoundError(`Could not find agent plan "${decision}" button`);
    }
    await ctx.ax.clickNode(btn);
    await this.pacer.pauseBetweenActions(600, 1200);

    return {
      decision,
      respondedAt: new Date().toISOString(),
    };
  }
}
