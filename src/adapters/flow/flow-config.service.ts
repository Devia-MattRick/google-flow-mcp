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
      config.videoMode !== undefined ||
      config.aspectRatio !== undefined ||
      config.model !== undefined ||
      config.resolution !== undefined ||
      config.reasoning !== undefined ||
      config.durationSeconds !== undefined ||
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

        if (config.videoMode) {
          const sel =
            config.videoMode === 'frames' ? c.videoModeFramesRadio : c.videoModeIngredientsRadio;
          const fallbackNames =
            config.videoMode === 'frames' ? ['Fotogramas', 'Frames'] : ['Ingredientes', 'Ingredients'];
          const node =
            (sel ? await ctx.ax.findOne(sel) : null) ??
            (await ctx.ax.findByAnyRoleAndNames(['radio', 'tab', 'button'], fallbackNames));
          if (!node) {
            throw new SelectorNotFoundError(`Video mode option '${config.videoMode}' not found in settings popover`);
          }
          if (!node.checked && !node.pressed) {
            await ctx.ax.clickNode(node);
            await this.pacer.pauseBetweenActions(500, 1200);
          }
          applied.videoMode = config.videoMode;
        }

        if (config.aspectRatio) {
          // Video mode uses direct 16:9 / 9:16 radios; Image mode uses an aspect ratio dropdown button
          const directRadio =
            config.aspectRatio === '16:9' && c.aspect16x9Radio
              ? await ctx.ax.findOne(c.aspect16x9Radio)
              : config.aspectRatio === '9:16' && c.aspect9x16Radio
                ? await ctx.ax.findOne(c.aspect9x16Radio)
                : await ctx.ax.findByRoleAndText('radio', config.aspectRatio);

          if (directRadio) {
            if (!directRadio.checked) {
              await ctx.ax.clickNode(directRadio);
              await this.pacer.pauseBetweenActions(500, 1100);
            }
            applied.aspectRatio = config.aspectRatio;
          } else {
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
          const resMap = {
            '360p': c.resolution360pRadio,
            '720p': c.resolution720pRadio,
            '1080p': c.resolution1080pRadio,
            '1K': c.resolution1KRadio,
            '2K': c.resolution2KRadio,
            '4K': c.resolution4KRadio,
          };
          const sel = resMap[config.resolution];
          const node =
            (sel ? await ctx.ax.findOne(sel) : null) ??
            (await ctx.ax.findByRoleAndText('radio', config.resolution));
          if (!node) {
            throw new SelectorNotFoundError(`Resolution option '${config.resolution}' not found in settings popover`);
          }
          if (!node.checked) {
            await ctx.ax.clickNode(node);
            await this.pacer.pauseBetweenActions(600, 1400);
          }
          applied.resolution = config.resolution;
        }

        if (config.durationSeconds !== undefined) {
          const clampedSec = Math.max(3, Math.min(15, Math.round(config.durationSeconds)));
          const targetStep = clampedSec - 3; // Slider range 0..12 maps to 3s..15s
          const sliderSel = c.durationSlider;
          const slider =
            (sliderSel ? await ctx.ax.findOne(sliderSel) : null) ??
            (await ctx.ax.findByRoleAndText('slider', 'Longitud')) ??
            (await ctx.ax.findByRoleAndText('slider', 'Duration'));
          if (!slider) {
            throw new SelectorNotFoundError('Video duration slider ("Longitud") not found in settings popover');
          }
          await ctx.ax.clickNode(slider);
          await ctx.cdp.send('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Home',
            code: 'Home',
            windowsVirtualKeyCode: 36,
          });
          await ctx.cdp.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Home',
            code: 'Home',
            windowsVirtualKeyCode: 36,
          });
          for (let step = 0; step < targetStep; step++) {
            await ctx.cdp.send('Input.dispatchKeyEvent', {
              type: 'keyDown',
              key: 'ArrowRight',
              code: 'ArrowRight',
              windowsVirtualKeyCode: 39,
            });
            await ctx.cdp.send('Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: 'ArrowRight',
              code: 'ArrowRight',
              windowsVirtualKeyCode: 39,
            });
          }
          await this.pacer.pauseBetweenActions(400, 900);
          applied.durationSeconds = clampedSec;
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

        // Capture estimated points cost before closing the popover
        try {
          const ptsRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', {
            expression: `(document.body?.innerText || '').slice(0, 4000)`,
            returnByValue: true,
          });
          const match = (ptsRes.result?.value ?? '').match(/(?:consumirá|will use|uses)\s+(\d+)\s+(?:puntos|credits|points)/i);
          if (match?.[1]) {
            applied.estimatedPoints = Number.parseInt(match[1], 10);
          }
        } catch {
          // Non-fatal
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
