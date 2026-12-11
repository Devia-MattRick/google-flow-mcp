/**
 * Accessibility-Tree Semantic Locator over Pure CDP
 * Resolves UI elements via Accessibility.getFullAXTree + DOM.getBoxModel
 * and performs biomimetic human clicks via Input.dispatchMouseEvent.
 */

import { SelectorNotFoundError } from '../../domain/errors/index.js';
import type { BiomimeticPacer } from '../../domain/safety/biomimetic-pacer.js';
import type { CdpClientTransport } from './raw-cdp-client.js';
import type { ControlSelector } from './selectors-loader.js';

export interface RawAXValue {
  type?: string;
  value?: unknown;
}

export interface RawAXProperty {
  name: string;
  value: RawAXValue;
}

export interface RawAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: RawAXValue;
  name?: RawAXValue;
  description?: RawAXValue;
  value?: RawAXValue;
  properties?: RawAXProperty[];
  backendDOMNodeId?: number;
}

export interface NormalizedAXNode {
  nodeId: string;
  role: string;
  name: string;
  description: string;
  value: string;
  checked: boolean | null;
  pressed: boolean | null;
  disabled: boolean;
  expanded: boolean | null;
  backendDOMNodeId?: number;
}

function propValue(node: RawAXNode, propName: string): unknown {
  return node.properties?.find((p) => p.name === propName)?.value?.value;
}

export function normalizeAXNode(raw: RawAXNode): NormalizedAXNode {
  const checkedVal = propValue(raw, 'checked');
  const pressedVal = propValue(raw, 'pressed');
  const expandedVal = propValue(raw, 'expanded');
  const disabledVal = propValue(raw, 'disabled');

  return {
    nodeId: raw.nodeId,
    role: String(raw.role?.value ?? '').toLowerCase(),
    name: String(raw.name?.value ?? '').trim(),
    description: String(raw.description?.value ?? '').trim(),
    value: String(raw.value?.value ?? '').trim(),
    checked: checkedVal === undefined ? null : checkedVal === true || checkedVal === 'true',
    pressed: pressedVal === undefined ? null : pressedVal === true || pressedVal === 'true',
    disabled: disabledVal === true || disabledVal === 'true',
    expanded: expandedVal === undefined ? null : expandedVal === true || expandedVal === 'true',
    backendDOMNodeId: raw.backendDOMNodeId,
  };
}

export function matchesControlSelector(node: NormalizedAXNode, selector: ControlSelector): boolean {
  if (node.role !== selector.role.toLowerCase()) return false;

  const hasExact = Array.isArray(selector.names) && selector.names.length > 0;
  const hasPrefix = Array.isArray(selector.namePrefixes) && selector.namePrefixes.length > 0;

  if (!hasExact && !hasPrefix) return true;

  const nameLower = node.name.toLowerCase();
  const descLower = node.description.toLowerCase();

  if (hasExact) {
    for (const candidate of selector.names!) {
      const c = candidate.toLowerCase();
      if (nameLower === c || descLower === c) return true;
    }
  }

  if (hasPrefix) {
    for (const prefix of selector.namePrefixes!) {
      const p = prefix.toLowerCase();
      if (nameLower.startsWith(p) || descLower.startsWith(p)) return true;
    }
  }

  return false;
}

export class AxLocator {
  constructor(
    private readonly cdp: CdpClientTransport,
    private readonly pacer: BiomimeticPacer,
  ) {}

  public async getAXNodes(): Promise<NormalizedAXNode[]> {
    await this.cdp.send('Accessibility.enable');
    const res = await this.cdp.send<{ nodes?: RawAXNode[] }>('Accessibility.getFullAXTree');
    return (res.nodes ?? []).filter((n) => !n.ignored).map(normalizeAXNode);
  }

  public async findOne(selector: ControlSelector): Promise<NormalizedAXNode | null> {
    const nodes = await this.getAXNodes();
    return nodes.find((n) => matchesControlSelector(n, selector)) ?? null;
  }

  public async findAll(selector: ControlSelector): Promise<NormalizedAXNode[]> {
    const nodes = await this.getAXNodes();
    return nodes.filter((n) => matchesControlSelector(n, selector));
  }

  public async findByRoleAndText(role: string, textIncludes: string): Promise<NormalizedAXNode | null> {
    const needle = textIncludes.toLowerCase().trim();
    const nodes = await this.getAXNodes();
    return (
      nodes.find(
        (n) =>
          n.role === role.toLowerCase() &&
          (n.name.toLowerCase().includes(needle) || n.description.toLowerCase().includes(needle)),
      ) ?? null
    );
  }

  public async findByAnyRoleAndNames(roles: string[], fragments: string[]): Promise<NormalizedAXNode | null> {
    const roleSet = new Set(roles.map((r) => r.toLowerCase()));
    const needles = fragments.map((f) => f.toLowerCase().trim()).filter(Boolean);
    if (needles.length === 0) return null;
    const nodes = await this.getAXNodes();
    return (
      nodes.find((n) => {
        if (!roleSet.has(n.role)) return false;
        const nameLower = n.name.toLowerCase();
        const descLower = n.description.toLowerCase();
        return needles.some((needle) => nameLower.includes(needle) || descLower.includes(needle));
      }) ?? null
    );
  }

  /**
   * Dismisses open popovers/menus/dialogs via Escape ONLY if one is actually open in the AX tree.
   */
  public async dismissOverlaysIfAny(): Promise<boolean> {
    const nodes = await this.getAXNodes();
    const hasOpenOverlay = nodes.some(
      (n) => n.role === 'menu' || n.role === 'dialog' || n.expanded === true,
    );
    if (!hasOpenOverlay) return false;

    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await this.pacer.pauseBetweenActions(200, 450);
    return true;
  }

  public async waitFor(
    selector: ControlSelector,
    timeoutMs = 8000,
    pollMs = 250,
  ): Promise<NormalizedAXNode> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.findOne(selector);
      if (found) return found;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new SelectorNotFoundError(
      `Control not found within ${timeoutMs}ms (role=${selector.role}, names=${JSON.stringify(selector.names ?? selector.namePrefixes ?? [])})`,
    );
  }

  public async getBoundingRect(backendDOMNodeId: number): Promise<{ x: number; y: number; width: number; height: number }> {
    await this.cdp.send('DOM.enable');
    try {
      await this.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendDOMNodeId });
    } catch {
      // Non-fatal if already in view
    }

    const res = await this.cdp.send<{ model?: { content?: number[] } }>('DOM.getBoxModel', {
      backendNodeId: backendDOMNodeId,
    });
    const quad = res.model?.content;
    if (!quad || quad.length < 8) {
      throw new SelectorNotFoundError(`Element backendNodeId=${backendDOMNodeId} has no visible box model`);
    }

    const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
    const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);

    return {
      x: minX,
      y: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    };
  }

  public async clickNode(node: NormalizedAXNode): Promise<{ x: number; y: number }> {
    if (!node.backendDOMNodeId) {
      throw new SelectorNotFoundError(`Node '${node.name}' (${node.role}) has no backendDOMNodeId`);
    }

    const rect = await this.getBoundingRect(node.backendDOMNodeId);
    const point = this.pacer.jitterPointInBox(rect);
    const pressMs = this.pacer.samplePressDurationMs();

    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: point.x,
      y: point.y,
    });

    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });

    if (pressMs > 0) {
      await new Promise((r) => setTimeout(r, pressMs));
    }

    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button: 'left',
      clickCount: 1,
    });

    return point;
  }

  public async clickControl(selector: ControlSelector, timeoutMs = 8000): Promise<{ node: NormalizedAXNode; point: { x: number; y: number } }> {
    const node = await this.waitFor(selector, timeoutMs);
    const point = await this.clickNode(node);
    return { node, point };
  }
}
