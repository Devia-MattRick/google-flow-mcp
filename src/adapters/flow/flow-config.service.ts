import type { FlowGenerationConfig } from '../../domain/models/index.js';
import { SelectorNotFoundError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import type { FlowSessionContext } from './flow-session.runner.js';

export class FlowConfigService {
  constructor(private readonly pacer: BiomimeticPacer) {}

  private async isSettingsPopoverOpen(ctx: FlowSessionContext): Promise<boolean> {
    const c = ctx.selectors.controls;
    const probeSelectors = [
      c.aspectRatioButton,
      c.mediaTypeImageRadio,
      c.resolution1KRadio,
      c.countX1Radio,
    ].filter((s): s is NonNullable<typeof s> => Boolean(s));

    for (const sel of probeSelectors) {
      const found = await ctx.ax.findOne(sel);
      if (found) return true;
    }
    return false;
  }

  public async applyConfiguration(
    ctx: FlowSessionContext,
    config: FlowGenerationConfig,
  ): Promise<Record<string, unknown>> {
    const c = ctx.selectors.controls;
    const applied: Record<string, unknown> = {};

    const needsPopover =
      config.mediaType !== undefined ||
      config.aspectRatio !== undefined ||
      config.model !== undefined ||
      config.resolution !== undefined ||
      config.reasoning !== undefined ||
      config.count !== undefined;

    const toggleAgentMode = async (desired: boolean) => {
      const agentSel = c.agentModeButton;
      if (!agentSel) throw new SelectorNotFoundError('Missing agentModeButton in selectors.json');
      const agentNode = await ctx.ax.waitFor(agentSel, 5000);
      const currentlyActive = agentNode.pressed === true;
      if (currentlyActive !== desired) {
        await ctx.ax.clickNode(agentNode);
        await this.pacer.pauseBetweenActions(600, 1200);
      }
      const afterNode = await ctx.ax.waitFor(agentSel, 5000);
      applied.agentMode = afterNode.pressed ?? desired;
    };

    // If disabling Agent Mode, do it BEFORE opening settings popover (Flow hides settings trigger while Agent Mode is ON)
    if (config.agentMode === false) {
      await toggleAgentMode(false);
    }

    if (needsPopover) {
      const triggerSel = c.settingsTriggerButton;
      if (!triggerSel) throw new SelectorNotFoundError('Missing settingsTriggerButton in selectors.json');

      const alreadyOpen = await this.isSettingsPopoverOpen(ctx);
      if (!alreadyOpen) {
        await ctx.ax.clickControl(triggerSel, 6000);
        await this.pacer.pauseBetweenActions(600, 1400);
      }

      try {
        if (config.mediaType) {
          const sel = config.mediaType === 'image' ? c.mediaTypeImageRadio : c.mediaTypeVideoRadio;
          if (!sel) throw new SelectorNotFoundError(`Missing selector for mediaType=${config.mediaType}`);
          const fallbackNames =
            sel.names ?? (config.mediaType === 'image' ? ['Imagen', 'Imágenes', 'Image', 'Images'] : ['Vídeo', 'Vídeos', 'Video', 'Videos']);
          let node = await ctx.ax.findOne(sel);
          if (!node) {
            node = await ctx.ax.findByAnyRoleAndNames(['radio', 'tab', 'button', 'menuitemradio'], fallbackNames);
          }
          if (!node) {
            node = await ctx.ax.waitFor(sel, 4000);
          }
          if (!node.checked && !node.pressed) {
            await ctx.ax.clickNode(node);
            await this.pacer.pauseBetweenActions(600, 1400);
          }
          applied.mediaType = config.mediaType;
        }

        if (config.aspectRatio) {
          const btnSel = c.aspectRatioButton;
          if (!btnSel) throw new SelectorNotFoundError('Missing aspectRatioButton in selectors.json');
          const btn = await ctx.ax.waitFor(btnSel, 5000);
          if (!btn.name.includes(config.aspectRatio)) {
            await ctx.ax.clickNode(btn);
            await this.pacer.pauseBetweenActions(500, 1200);
            const option =
              (await ctx.ax.findByRoleAndText('menuitem', config.aspectRatio)) ??
              (await ctx.ax.findByRoleAndText('menuitemradio', config.aspectRatio)) ??
              (await ctx.ax.findByRoleAndText('option', config.aspectRatio));
            if (!option) {
              throw new SelectorNotFoundError(`Aspect ratio option '${config.aspectRatio}' not found in menu`);
            }
            await ctx.ax.clickNode(option);
            await this.pacer.pauseBetweenActions(600, 1400);
          }
          applied.aspectRatio = config.aspectRatio;
        }

        if (config.model) {
          const modelSel = c.modelSelectorButton;
          if (!modelSel) throw new SelectorNotFoundError('Missing modelSelectorButton in selectors.json');
          await ctx.ax.clickControl(modelSel, 5000);
          await this.pacer.pauseBetweenActions(500, 1200);
          const modelDeadline = Date.now() + 2500;
          let option = null;
          while (Date.now() < modelDeadline) {
            option =
              (await ctx.ax.findByRoleAndText('menuitem', config.model)) ??
              (await ctx.ax.findByRoleAndText('menuitemradio', config.model)) ??
              (await ctx.ax.findByRoleAndText('option', config.model));
            if (option) break;
            await new Promise((r) => setTimeout(r, 150));
          }
          if (!option) {
            throw new SelectorNotFoundError(`Model option '${config.model}' not found in menu`);
          }
          await ctx.ax.clickNode(option);
          await this.pacer.pauseBetweenActions(600, 1400);
          applied.model = config.model;
        }

        if (config.resolution) {
          const sel = config.resolution === '4K' ? c.resolution4KRadio : c.resolution1KRadio;
          if (!sel) throw new SelectorNotFoundError(`Missing selector for resolution=${config.resolution}`);
          const node = await ctx.ax.waitFor(sel, 5000);
          if (!node.checked) {
            await ctx.ax.clickNode(node);
            await this.pacer.pauseBetweenActions(600, 1400);
          }
          applied.resolution = config.resolution;
        }

        if (config.reasoning) {
          const map = {
            low: c.reasoningLowRadio,
            medium: c.reasoningMediumRadio,
            high: c.reasoningHighRadio,
          };
          const sel = map[config.reasoning];
          if (!sel) throw new SelectorNotFoundError(`Missing selector for reasoning=${config.reasoning}`);
          const node = await ctx.ax.waitFor(sel, 5000);
          if (!node.checked) {
            await ctx.ax.clickNode(node);
            await this.pacer.pauseBetweenActions(600, 1400);
          }
          applied.reasoning = config.reasoning;
        }

        if (config.count) {
          const map = {
            1: c.countX1Radio,
            2: c.countX2Radio,
            3: c.countX3Radio,
            4: c.countX4Radio,
          };
          const sel = map[config.count];
          if (!sel) throw new SelectorNotFoundError(`Missing selector for count=${config.count}`);
          const node = await ctx.ax.waitFor(sel, 5000);
          if (!node.checked) {
            await ctx.ax.clickNode(node);
            await this.pacer.pauseBetweenActions(600, 1400);
          }
          applied.count = config.count;
        }
      } finally {
        // Close settings popover cleanly ONLY if it is still open (never re-open a closed popover)
        try {
          if (await this.isSettingsPopoverOpen(ctx)) {
            await ctx.ax.clickControl(triggerSel, 4000);
            await this.pacer.pauseBetweenActions(400, 900);
          }
        } catch {
          // Popover may already be closed
        }
      }
    }

    // If enabling Agent Mode, do it AFTER applying popover settings
    if (config.agentMode === true) {
      await toggleAgentMode(true);
    }

    return {
      applied,
      verifiedAt: new Date().toISOString(),
    };
  }
}
