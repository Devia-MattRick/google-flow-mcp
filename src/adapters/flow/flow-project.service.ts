import type { FlowProjectInspection, FlowProjectSummary } from '../../domain/models/index.js';
import { evaluateL1Risk, sanitizeUntrustedText, wrapContextProvenance } from '../../domain/safety/sanitizer.js';
import { SelectorNotFoundError } from '../../domain/errors/index.js';
import type { FlowSessionContext } from './flow-session.runner.js';
import { matchesControlSelector } from '../cdp/ax-locator.js';

function extractProjectIdFromUrl(url: string): string | null {
  const match = url.match(/\/project\/([a-zA-Z0-9_-]+)/);
  return match?.[1] ?? null;
}

export class FlowProjectService {
  public async inspectCurrentProject(ctx: FlowSessionContext): Promise<FlowProjectInspection> {
    const evalRes = await ctx.cdp.send<{
      result?: {
        value?: {
          url: string;
          title: string;
          lang: string;
          bodyText: string;
          promptPreview: string;
          attachedIngredientsCount: number;
        };
      };
    }>(
      'Runtime.evaluate',
      {
        expression: `(() => ({
          url: location.href,
          title: document.title,
          lang: document.documentElement.lang || 'es',
          bodyText: (document.body?.innerText || '').slice(0, 4000),
          promptPreview: (document.querySelector('.ProseMirror')?.innerText || '').trim().slice(0, 200),
          attachedIngredientsCount: document.querySelectorAll('button[aria-label*="Ingrediente" i], button[aria-label*="Ingredient" i]').length
        }))()`,
        returnByValue: true,
      },
    );

    const pageInfo = evalRes.result?.value ?? {
      url: ctx.cdp.getTarget().url,
      title: ctx.cdp.getTarget().title,
      lang: 'es',
      bodyText: '',
      promptPreview: '',
      attachedIngredientsCount: 0,
    };
    ctx.observer.inspectDomTextForBlockSignals(pageInfo.bodyText);

    const nodes = await ctx.ax.getAXNodes();
    const c = ctx.selectors.controls;

    const headingNode = c.projectTitleHeading ? nodes.find((n) => matchesControlSelector(n, c.projectTitleHeading!)) : undefined;
    const agentNode = c.agentModeButton ? nodes.find((n) => matchesControlSelector(n, c.agentModeButton!)) : undefined;
    const generateNode = c.generateButton ? nodes.find((n) => matchesControlSelector(n, c.generateButton!)) : undefined;

    // Read settings snapshot if popover is currently open (strictly non-mutating)
    const imageRadio = c.mediaTypeImageRadio ? nodes.find((n) => matchesControlSelector(n, c.mediaTypeImageRadio!)) : undefined;
    const videoRadio = c.mediaTypeVideoRadio ? nodes.find((n) => matchesControlSelector(n, c.mediaTypeVideoRadio!)) : undefined;
    const framesRadio = c.videoModeFramesRadio ? nodes.find((n) => matchesControlSelector(n, c.videoModeFramesRadio!)) : undefined;
    const ingredientsRadio = c.videoModeIngredientsRadio ? nodes.find((n) => matchesControlSelector(n, c.videoModeIngredientsRadio!)) : undefined;
    const aspectBtn = c.aspectRatioButton ? nodes.find((n) => matchesControlSelector(n, c.aspectRatioButton!)) : undefined;
    const aspect16x9 = c.aspect16x9Radio ? nodes.find((n) => matchesControlSelector(n, c.aspect16x9Radio!)) : undefined;
    const aspect9x16 = c.aspect9x16Radio ? nodes.find((n) => matchesControlSelector(n, c.aspect9x16Radio!)) : undefined;
    const modelBtn = c.modelSelectorButton ? nodes.find((n) => matchesControlSelector(n, c.modelSelectorButton!)) : undefined;
    const res360 = c.resolution360pRadio ? nodes.find((n) => matchesControlSelector(n, c.resolution360pRadio!)) : undefined;
    const res720 = c.resolution720pRadio ? nodes.find((n) => matchesControlSelector(n, c.resolution720pRadio!)) : undefined;
    const res1080 = c.resolution1080pRadio ? nodes.find((n) => matchesControlSelector(n, c.resolution1080pRadio!)) : undefined;
    const res1K = c.resolution1KRadio ? nodes.find((n) => matchesControlSelector(n, c.resolution1KRadio!)) : undefined;
    const res2K = c.resolution2KRadio ? nodes.find((n) => matchesControlSelector(n, c.resolution2KRadio!)) : undefined;
    const res4K = c.resolution4KRadio ? nodes.find((n) => matchesControlSelector(n, c.resolution4KRadio!)) : undefined;
    const reasonLow = c.reasoningLowRadio ? nodes.find((n) => matchesControlSelector(n, c.reasoningLowRadio!)) : undefined;
    const reasonMed = c.reasoningMediumRadio ? nodes.find((n) => matchesControlSelector(n, c.reasoningMediumRadio!)) : undefined;
    const reasonHigh = c.reasoningHighRadio ? nodes.find((n) => matchesControlSelector(n, c.reasoningHighRadio!)) : undefined;
    const x1 = c.countX1Radio ? nodes.find((n) => matchesControlSelector(n, c.countX1Radio!)) : undefined;
    const x2 = c.countX2Radio ? nodes.find((n) => matchesControlSelector(n, c.countX2Radio!)) : undefined;
    const x3 = c.countX3Radio ? nodes.find((n) => matchesControlSelector(n, c.countX3Radio!)) : undefined;
    const x4 = c.countX4Radio ? nodes.find((n) => matchesControlSelector(n, c.countX4Radio!)) : undefined;

    let rawModel: string | null = null;
    if (modelBtn?.backendDOMNodeId) {
      try {
        const resolved = await ctx.cdp.send<{ object?: { objectId?: string } }>('DOM.resolveNode', {
          backendNodeId: modelBtn.backendDOMNodeId,
        });
        if (resolved.object?.objectId) {
          const textRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.callFunctionOn', {
            objectId: resolved.object.objectId,
            functionDeclaration: `function() {
              const clone = this.cloneNode(true);
              clone.querySelectorAll('[aria-hidden="true"], .material-symbols-outlined, .google-symbols, svg, i').forEach(el => el.remove());
              return (clone.textContent || '').replace(/\\s+/g, ' ').trim();
            }`,
            returnByValue: true,
          });
          const candidate = (textRes.result?.value ?? '').trim();
          if (candidate) rawModel = candidate.slice(0, 80);
        }
      } catch {
        // Non-fatal: fallback to null if DOM node detached
      }
    }

    const pointsMatch = pageInfo.bodyText.match(/(?:consumirá|will use|uses)\s+(\d+)\s+(?:puntos|credits|points)/i);
    const estimatedPointsValue = pointsMatch?.[1] ? Number.parseInt(pointsMatch[1], 10) : null;

    const activeSection: FlowProjectInspection['activeSection'] = pageInfo.url.includes('/tools')
      ? 'tools'
      : pageInfo.url.includes('/trash')
        ? 'trash'
        : 'all';

    const rawTitle = headingNode?.name || pageInfo.title;
    const rawPoints = pointsMatch ? pointsMatch[0] : '';
    const l1RiskScore = Math.max(
      evaluateL1Risk(rawTitle).score,
      evaluateL1Risk(rawPoints).score,
      evaluateL1Risk(rawModel ?? '').score,
      evaluateL1Risk(pageInfo.promptPreview ?? '').score,
    );
    const cleanTitle = sanitizeUntrustedText(rawTitle);
    const cleanPoints = pointsMatch ? sanitizeUntrustedText(rawPoints) : null;
    const cleanModel = rawModel ? sanitizeUntrustedText(rawModel) : null;
    const cleanPromptPreview = pageInfo.promptPreview ? sanitizeUntrustedText(pageInfo.promptPreview) : null;

    const detectedAspect = aspect16x9?.checked
      ? '16:9'
      : aspect9x16?.checked
        ? '9:16'
        : aspectBtn
          ? sanitizeUntrustedText(aspectBtn.name)
          : null;

    const detectedResolution = res4K?.checked
      ? '4K'
      : res2K?.checked
        ? '2K'
        : res1K?.checked
          ? '1K'
          : res1080?.checked
            ? '1080p'
            : res720?.checked
              ? '720p'
              : res360?.checked
                ? '360p'
                : null;

    const inspection: FlowProjectInspection = {
      projectId: extractProjectIdFromUrl(pageInfo.url),
      title: cleanTitle,
      url: pageInfo.url,
      language: pageInfo.lang,
      activeSection,
      agentModeActive: agentNode ? agentNode.pressed : null,
      generateButtonEnabled: generateNode ? !generateNode.disabled : false,
      estimatedPointsText: cleanPoints,
      estimatedPointsValue,
      attachedIngredientsCount: pageInfo.attachedIngredientsCount ?? 0,
      promptTextPreview: cleanPromptPreview,
      settings: {
        mediaType: imageRadio?.checked ? 'image' : videoRadio?.checked ? 'video' : null,
        videoMode: framesRadio?.checked ? 'frames' : ingredientsRadio?.checked ? 'ingredients' : null,
        aspectRatio: detectedAspect,
        model: cleanModel,
        resolution: detectedResolution,
        reasoning: reasonHigh?.checked ? 'high' : reasonMed?.checked ? 'medium' : reasonLow?.checked ? 'low' : null,
        count: x4?.checked ? 4 : x3?.checked ? 3 : x2?.checked ? 2 : x1?.checked ? 1 : null,
      },
      l1RiskScore,
    };
    inspection.provenanceWrapped = wrapContextProvenance(
      'flow_project_inspect',
      `${inspection.title}${inspection.estimatedPointsText ? ` | ${inspection.estimatedPointsText}` : ''}`,
    );
    return inspection;
  }

  public async listProjects(ctx: FlowSessionContext): Promise<{
    projects: FlowProjectSummary[];
    l1MaxRisk: number;
    provenanceWrapped: string;
  }> {
    const evalRes = await ctx.cdp.send<{ result?: { value?: FlowProjectSummary[] } }>('Runtime.evaluate', {
      expression: `(() => {
        const currentMatch = location.href.match(/\\/project\\/([a-zA-Z0-9_-]+)/);
        const currentProjectId = currentMatch ? currentMatch[1] : null;
        const cleanDocTitle = (document.title || '').replace(/^Google Flow\\s*-\\s*/i, '').trim();
        const headingText = (document.querySelector('h1, h2, [role="heading"]')?.textContent || '').trim();
        const anchors = Array.from(document.querySelectorAll('a[href*="/project/"]'));
        const seen = new Set();
        const items = [];
        for (const a of anchors) {
          const href = a.href || '';
          const m = href.match(/\\/project\\/([a-zA-Z0-9_-]+)/);
          if (!m || seen.has(m[1])) continue;
          seen.add(m[1]);
          const clone = a.cloneNode(true);
          clone.querySelectorAll('[aria-hidden="true"], .material-symbols-outlined, .google-symbols, svg, i').forEach(el => el.remove());
          let rawTitle = (clone.textContent || a.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          const isSidebarNav = /^(biblioteca|library|herramientas|tools|papelera|trash)/i.test(rawTitle);
          if ((isSidebarNav || !rawTitle) && currentProjectId && m[1] === currentProjectId) {
            rawTitle = headingText || cleanDocTitle || m[1];
          }
          items.push({
            id: m[1],
            title: (rawTitle || m[1]).slice(0, 120),
            url: href.split('?')[0]
          });
        }
        return items;
      })()`,
      returnByValue: true,
    });

    let l1MaxRisk = 0;
    const projects = (evalRes.result?.value ?? []).map((p) => {
      const risk = evaluateL1Risk(p.title ?? '');
      if (risk.score > l1MaxRisk) l1MaxRisk = risk.score;
      return {
        id: p.id,
        title: sanitizeUntrustedText(p.title),
        url: p.url,
      };
    });

    const compactTitles = projects.map((p) => `${p.id}:${p.title}`).join(' | ');
    return {
      projects,
      l1MaxRisk,
      provenanceWrapped: wrapContextProvenance('flow_project_list', compactTitles),
    };
  }

  public async selectOrCreateProject(
    ctx: FlowSessionContext,
    params: { mode: 'select' | 'create'; projectId?: string; projectName?: string },
  ): Promise<FlowProjectInspection> {
    if (params.mode === 'select' && params.projectId) {
      const safeId = params.projectId.replace(/[^a-zA-Z0-9_-]/g, '');
      const targetUrl = `${ctx.selectors.origin}/project/${safeId}`;
      await ctx.cdp.send('Page.navigate', { url: targetUrl });
      await new Promise((r) => setTimeout(r, 2000));
      return this.inspectCurrentProject(ctx);
    }

    if (params.mode === 'select' && params.projectName) {
      const link = await ctx.ax.findByRoleAndText('link', params.projectName);
      if (!link) {
        throw new SelectorNotFoundError(`Project link matching '${params.projectName}' not found on current view.`);
      }
      await ctx.ax.clickNode(link);
      await new Promise((r) => setTimeout(r, 2000));
      return this.inspectCurrentProject(ctx);
    }

    // Create new project: navigate to Home if needed and click "Nuevo proyecto"
    const beforeUrlRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', {
      expression: 'location.href',
      returnByValue: true,
    });
    const beforeProjectId = extractProjectIdFromUrl(beforeUrlRes.result?.value ?? '');

    const newBtnSel = ctx.selectors.controls.newProjectButton;
    if (!newBtnSel) {
      throw new SelectorNotFoundError('Missing newProjectButton in selectors.json');
    }

    let newBtn = await ctx.ax.findOne(newBtnSel);
    if (!newBtn && ctx.selectors.controls.homeButton) {
      await ctx.ax.clickControl(ctx.selectors.controls.homeButton);
      await new Promise((r) => setTimeout(r, 1800));
      newBtn = await ctx.ax.waitFor(newBtnSel, 8000);
    }

    if (!newBtn) {
      throw new SelectorNotFoundError('Could not locate New Project button on Google Flow');
    }

    await ctx.ax.clickNode(newBtn);

    // Deterministically wait for navigation to the newly created /project/<id> (up to 12s)
    const navDeadline = Date.now() + 12_000;
    while (Date.now() < navDeadline) {
      await new Promise((r) => setTimeout(r, 350));
      const urlRes = await ctx.cdp.send<{ result?: { value?: string } }>('Runtime.evaluate', {
        expression: 'location.href',
        returnByValue: true,
      });
      const currentId = extractProjectIdFromUrl(urlRes.result?.value ?? '');
      if (currentId && currentId !== beforeProjectId) {
        break;
      }
    }

    if (params.projectName) {
      // Allow Angular inline title editor to finish hydrating after /project/<id> navigation
      await new Promise((r) => setTimeout(r, 600));
      await this.renameCurrentProject(ctx, params.projectName);
    }

    return this.inspectCurrentProject(ctx);
  }

  public async renameCurrentProject(ctx: FlowSessionContext, newTitle: string): Promise<FlowProjectInspection> {
    const titleInputSel = ctx.selectors.controls.projectTitleInput;
    if (!titleInputSel) {
      throw new SelectorNotFoundError('Missing projectTitleInput in selectors.json');
    }

    const desired = newTitle.trim();
    const attemptRename = async (): Promise<FlowProjectInspection> => {
      const inputNode = await ctx.ax.waitFor(titleInputSel, 10_000);
      await ctx.ax.clickNode(inputNode);
      if (inputNode.backendDOMNodeId) {
        try {
          await ctx.cdp.send('DOM.focus', { backendNodeId: inputNode.backendDOMNodeId });
        } catch {
          // Non-fatal: clickNode already attempted focus
        }
      }

      // Select all and replace using Input domain with explicit Chromium editing commands (Windows/macOS safe)
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers: 2,
        commands: ['selectAll'],
      });
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers: 2,
      });
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
      await ctx.cdp.send('Input.insertText', { text: desired });
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      });
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      });
      // Blur via Tab to trigger Angular onBlur persistence if Enter alone didn't commit
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
      });
      await ctx.cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
      });

      await new Promise((r) => setTimeout(r, 800));
      return this.inspectCurrentProject(ctx);
    };

    let inspection = await attemptRename();
    if (desired && !inspection.title.toLowerCase().includes(desired.toLowerCase())) {
      await new Promise((r) => setTimeout(r, 500));
      inspection = await attemptRename();
    }
    return inspection;
  }
}
