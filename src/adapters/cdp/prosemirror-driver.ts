/**
 * Pure CDP ProseMirror Driver
 * Focuses div.ProseMirror[contenteditable="true"], clears existing text via Input.dispatchKeyEvent,
 * injects prompt via Input.insertText, and verifies that the Generate button transitions to enabled.
 */

import { SelectorNotFoundError, CdpSessionError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import type { CdpClientTransport } from './raw-cdp-client.js';
import type { AxLocator } from './ax-locator.js';
import type { FlowSelectorsConfig } from './selectors-loader.js';

export class ProseMirrorDriver {
  constructor(
    private readonly cdp: CdpClientTransport,
    private readonly ax: AxLocator,
    private readonly pacer: BiomimeticPacer,
  ) {}

  public async setPromptText(
    selectors: FlowSelectorsConfig,
    prompt: string,
  ): Promise<{ generateButtonEnabled: boolean; charCount: number }> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      throw new CdpSessionError('Prompt text cannot be empty');
    }

    const promptSel = selectors.controls.promptTextbox;
    if (!promptSel) {
      throw new SelectorNotFoundError('Missing promptTextbox in selectors.json');
    }

    const textboxNode = await this.ax.waitFor(promptSel, 8000);
    await this.ax.clickNode(textboxNode);
    await this.pacer.pauseBetweenActions(250, 600);

    if (textboxNode.backendDOMNodeId) {
      try {
        await this.cdp.send('DOM.focus', { backendNodeId: textboxNode.backendDOMNodeId });
      } catch {
        // Already focused via click
      }
    }

    // Clear previous content cleanly via Ctrl+A (with explicit Chromium selectAll command) + Backspace
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: 2,
      commands: ['selectAll'],
    });
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: 2,
    });
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
    });
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
    });

    await this.pacer.pauseBetweenActions(150, 400);

    // Insert prompt via native CDP Input.insertText so ProseMirror updates its internal transaction state
    await this.cdp.send('Input.insertText', { text: cleanPrompt });
    await this.pacer.pauseBetweenActions(350, 750);

    // Verify Generate button is enabled
    const genSel = selectors.controls.generateButton;
    if (!genSel) {
      return { generateButtonEnabled: true, charCount: cleanPrompt.length };
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const btn = await this.ax.findOne(genSel);
      if (btn && !btn.disabled) {
        return { generateButtonEnabled: true, charCount: cleanPrompt.length };
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    return { generateButtonEnabled: false, charCount: cleanPrompt.length };
  }
}
