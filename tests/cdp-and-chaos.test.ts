import './test-safety-guard.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/config/env.js';
import { SqliteSafetyStore } from '../src/adapters/storage/sqlite-safety-store.js';
import { SafetyEngine } from '../src/domain/safety/safety-engine.js';
import { RawCdpClient, type CdpClientTransport, type CdpTargetInfo } from '../src/adapters/cdp/raw-cdp-client.js';
import { AxLocator, type RawAXNode } from '../src/adapters/cdp/ax-locator.js';
import { PassiveNetworkObserver } from '../src/adapters/cdp/passive-network-observer.js';
import { ProseMirrorDriver } from '../src/adapters/cdp/prosemirror-driver.js';
import { loadSelectors } from '../src/adapters/cdp/selectors-loader.js';
import { BiomimeticPacer } from '../src/domain/safety/biomimetic-pacer.js';
import { FlowLibraryService } from '../src/adapters/flow/flow-library.service.js';
import { FlowGenerationService } from '../src/adapters/flow/flow-generation.service.js';
import { FlowConfigService } from '../src/adapters/flow/flow-config.service.js';
import { FlowProjectService } from '../src/adapters/flow/flow-project.service.js';
import { FileChooserBridge } from '../src/adapters/cdp/file-chooser-bridge.js';
import type { FlowSessionContext } from '../src/adapters/flow/flow-session.runner.js';

class MockCdpTransport implements CdpClientTransport {
  public readonly sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  public axNodes: RawAXNode[] = [];
  public networkBodies = new Map<string, { body: string; base64Encoded: boolean }>();
  public visibleDomText = '';
  public promptText = '';
  public clearPromptOnGenerateClick = true;
  public libraryAssets: Array<{ index: number; label: string; src: string | null; width: number | null; height: number | null }> = [];

  public async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.sent.push({ method, params });
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: this.axNodes } as T;
    }
    if (method === 'DOM.getBoxModel') {
      return { model: { content: [100, 100, 220, 100, 220, 140, 100, 140] } } as T;
    }
    if (method === 'Network.getResponseBody') {
      const reqId = String(params.requestId ?? '');
      const found = this.networkBodies.get(reqId);
      if (!found) throw new Error('No body cached');
      return found as T;
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression ?? '');
      if (expr.includes('document.querySelectorAll(\'main img\')')) {
        return { result: { value: this.libraryAssets } } as T;
      }
      if (expr.includes('location.href')) {
        return {
          result: {
            value: {
              url: this.getTarget().url,
              title: this.getTarget().title,
              lang: 'es',
              bodyText: '',
            },
          },
        } as T;
      }
      if (expr.includes('.ProseMirror')) {
        return { result: { value: this.promptText } } as T;
      }
      if (expr.includes('document.body?.innerText')) {
        return { result: { value: this.visibleDomText } } as T;
      }
    }
    if (method === 'Input.insertText') {
      this.promptText = String(params.text ?? '');
      // Simulate ProseMirror enabling the Generate button once text is inserted
      const genBtn = this.axNodes.find((n) => n.name?.value === 'Iniciar generación');
      if (genBtn) {
        genBtn.properties = [{ name: 'disabled', value: { value: false } }];
      }
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && this.promptText && this.clearPromptOnGenerateClick) {
      // Simulate Flow submitting the prompt when Generate is clicked
      this.promptText = '';
    }
    return {} as T;
  }

  public on(event: string, listener: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => set?.delete(listener);
  }

  public emit(event: string, params: Record<string, unknown>): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(params);
    }
  }

  public getTarget(): CdpTargetInfo {
    return {
      id: 'mock-1',
      type: 'page',
      title: 'Google Flow - Test',
      url: 'https://flow.google.com/project/446dab0d-292b-42a2-8be5-364f7421970f',
    };
  }

  public async disconnect(): Promise<void> {}
}

describe('RawCdpClient Detach-Only Policy', () => {
  it('forbids Browser.close and Target.closeTarget unconditionally', async () => {
    const client = new RawCdpClient('http://127.0.0.1:9222', '.');
    await expect(client.send('Browser.close')).rejects.toThrow('strictly forbidden by Detach-Only');
    await expect(client.send('Target.closeTarget', { targetId: '1' })).rejects.toThrow(
      'strictly forbidden by Detach-Only',
    );
  });
});

describe('AxLocator, ProseMirrorDriver & Circuit Breaker Chaos', () => {
  const selectors = loadSelectors(join(process.cwd(), 'config', 'selectors.json'));
  let store: SqliteSafetyStore;
  let safety: SafetyEngine;
  let mockCdp: MockCdpTransport;

  beforeEach(() => {
    store = new SqliteSafetyStore(':memory:');
    const cfg: AppConfig = {
      cdpUrl: 'http://127.0.0.1:9222',
      chromeProfileDir: '.',
      liveMutationsEnabled: false,
      actionConfirmationPassphrase: 'TEST_SECRET_PASS',
      mrtrHmacSecret: 'DEDICATED_HMAC_SIGNING_SECRET_CDP_TEST_KEY',
      hourlyGenerationLimit: 10,
      dailyGenerationLimit: 40,
      minCooldownMs: 0,
      maxCooldownMs: 0,
      defaultDownloadDir: '.',
      dbPath: ':memory:',
      selectorsPath: join(process.cwd(), 'config', 'selectors.json'),
      isTestEnv: true,
    };
    safety = new SafetyEngine(cfg, store, new BiomimeticPacer(true));
    mockCdp = new MockCdpTransport();
    mockCdp.axNodes = [
      {
        nodeId: '1',
        role: { value: 'textbox' },
        name: { value: '¿Qué quieres crear?' },
        backendDOMNodeId: 101,
      },
      {
        nodeId: '2',
        role: { value: 'button' },
        name: { value: 'Iniciar generación' },
        properties: [{ name: 'disabled', value: { value: true } }],
        backendDOMNodeId: 102,
      },
      {
        nodeId: '3',
        role: { value: 'radio' },
        name: { value: '4K' },
        properties: [{ name: 'checked', value: { value: true } }],
        backendDOMNodeId: 103,
      },
    ];
  });

  afterEach(() => {
    store.close();
  });

  it('resolves controls from selectors.json and injects text into ProseMirror', async () => {
    const ax = new AxLocator(mockCdp, safety.pacer);
    const res4K = await ax.findOne(selectors.controls.resolution4KRadio!);
    expect(res4K?.checked).toBe(true);

    const driver = new ProseMirrorDriver(mockCdp, ax, safety.pacer);
    const result = await driver.setPromptText(selectors, 'Frosted glass neon 4K hero card');
    expect(result.generateButtonEnabled).toBe(true);
    expect(mockCdp.sent.some((s) => s.method === 'Input.insertText')).toBe(true);
    expect(
      mockCdp.sent.some(
        (s) =>
          s.method === 'Input.dispatchKeyEvent' &&
          Array.isArray(s.params.commands) &&
          s.params.commands.includes('selectAll'),
      ),
    ).toBe(true);
  });

  it('trips Circuit Breaker immediately on HTTP 429, auth redirect, and CAPTCHA DOM text', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();

    // 1. Simulate HTTP 429 from Google Flow
    mockCdp.emit('Network.responseReceived', {
      response: {
        url: 'https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute',
        status: 429,
        mimeType: 'application/json',
      },
    });
    expect(safety.getCircuitBreakerState().isOpen).toBe(true);
    expect(safety.getCircuitBreakerState().lastSignal).toBe('HTTP_429');

    // Reset and test auth redirect
    safety.resetCircuitBreaker();
    mockCdp.emit('Page.frameNavigated', {
      frame: { url: 'https://accounts.google.com/v3/signin/identifier' },
    });
    expect(safety.getCircuitBreakerState().isOpen).toBe(true);
    expect(safety.getCircuitBreakerState().lastSignal).toBe('FRAME_AUTH_REDIRECT');

    // Reset and test DOM rate-limit/CAPTCHA phrase
    safety.resetCircuitBreaker();
    const blocked = observer.inspectDomTextForBlockSignals('Has alcanzado el límite de generaciones. Inténtalo más tarde.');
    expect(blocked).toBe(true);
    expect(safety.getCircuitBreakerState().isOpen).toBe(true);

    // Reset and test HTTP 429 from secondary Google Labs API origin (aisandbox-pa.googleapis.com)
    safety.resetCircuitBreaker();
    mockCdp.emit('Network.responseReceived', {
      requestId: 'req-429-api',
      response: {
        url: 'https://aisandbox-pa.googleapis.com/v1/projects:generate',
        status: 429,
        mimeType: 'application/json',
      },
    });
    expect(safety.getCircuitBreakerState().isOpen).toBe(true);
    expect(safety.getCircuitBreakerState().lastSignal).toBe('HTTP_429');

    observer.stop();
  });

  it('downloads observed images via Tier-1 CDP Network.getResponseBody without CORS fetch', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();

    const imgUrl = 'https://lh3.googleusercontent.com/flow/sample-4k.png';
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mockCdp.networkBodies.set('req-img-1', {
      body: pngBytes.toString('base64'),
      base64Encoded: true,
    });

    mockCdp.emit('Network.responseReceived', {
      requestId: 'req-img-1',
      response: {
        url: imgUrl,
        status: 200,
        mimeType: 'image/png',
      },
    });

    const outDir = mkdtempSync(join(tmpdir(), 'flow-dl-test-'));
    try {
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const lib = new FlowLibraryService();
      const res = await lib.downloadAssetByUrl(ctx, imgUrl, outDir, 'test_4k');
      expect(res.method).toBe('cdp_network_body');
      expect(res.bytes).toBe(pngBytes.length);
      expect(readFileSync(res.filePath).equals(pngBytes)).toBe(true);
    } finally {
      observer.stop();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('aborts generateImage polling immediately when CAPTCHA or rate-limit text appears in DOM', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();

    const cfg: AppConfig = {
      cdpUrl: 'http://127.0.0.1:9222',
      chromeProfileDir: '.',
      liveMutationsEnabled: true,
      actionConfirmationPassphrase: 'TEST_SECRET_PASS',
      mrtrHmacSecret: 'DEDICATED_HMAC_SIGNING_SECRET_CDP_TEST_KEY',
      hourlyGenerationLimit: 10,
      dailyGenerationLimit: 40,
      minCooldownMs: 0,
      maxCooldownMs: 0,
      defaultDownloadDir: '.',
      dbPath: ':memory:',
      selectorsPath: join(process.cwd(), 'config', 'selectors.json'),
      isTestEnv: true,
    };

    const ctx: FlowSessionContext = {
      cdp: mockCdp,
      ax: new AxLocator(mockCdp, safety.pacer),
      observer,
      selectors,
    };

    let dispatchedCalled = false;
    mockCdp.visibleDomText = 'Verify you are human to continue generating images.';
    const genService = new FlowGenerationService(cfg, safety);

    await expect(
      genService.generateImage(ctx, {
        prompt: 'Futuristic obsidian studio scene',
        waitForCompletion: true,
        timeoutSeconds: 5,
        pollIntervalMs: 20,
        quietWindowMs: 40,
        onDispatched: () => {
          dispatchedCalled = true;
        },
      }),
    ).rejects.toThrow('Flow UI safety signal');

    expect(dispatchedCalled).toBe(true);
    expect(safety.getCircuitBreakerState().isOpen).toBe(true);
    observer.stop();
  });

  it('downloads 2K upscaled asset via Browser.setDownloadBehavior and native menu', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    const outDir = mkdtempSync(join(tmpdir(), 'flow-2k-test-'));

    try {
      // Extend mock AX tree with Descargar and 2K menu items
      mockCdp.axNodes.push(
        { nodeId: '20', role: { value: 'menuitem' }, name: { value: 'Descargar' }, backendDOMNodeId: 201 },
        { nodeId: '21', role: { value: 'menuitem' }, name: { value: '2K' }, backendDOMNodeId: 202 },
      );

      const origSend = mockCdp.send.bind(mockCdp);
      let activeDownloadPath = outDir;
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'Browser.setDownloadBehavior' && typeof params.downloadPath === 'string') {
          activeDownloadPath = params.downloadPath;
        }
        if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('más opciones')) {
          return { result: { value: { found: true, x: 50, y: 50, width: 24, height: 24 } } } as T;
        }
        const res = await origSend<T>(method, params);
        // Simulate Chrome completing the 2K file download right after clicking "2K"
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
          const clicks = mockCdp.sent.filter((s) => s.method === 'Input.dispatchMouseEvent' && s.params.type === 'mouseReleased').length;
          if (clicks >= 3) {
            const fakeFile = 'flow_upscaled_2k.png';
            writeFileSync(join(activeDownloadPath, fakeFile), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
            mockCdp.emit('Browser.downloadWillBegin', { suggestedFilename: fakeFile });
            mockCdp.emit('Browser.downloadProgress', { state: 'completed' });
          }
        }
        return res;
      };

      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const lib = new FlowLibraryService();
      const res = await lib.downloadAssetWithUpscale(ctx, 0, '2K', outDir, 'cert_asset', 5000);
      expect(res.method).toBe('cdp_native_upscale');
      expect(res.resolution).toBe('2K');
      expect(res.bytes).toBeGreaterThan(0);
      expect(mockCdp.sent.some((s) => s.method === 'Browser.setDownloadBehavior' && s.params.behavior === 'allow')).toBe(true);
      expect(mockCdp.sent.some((s) => s.method === 'Browser.setDownloadBehavior' && s.params.behavior === 'default')).toBe(true);
    } finally {
      observer.stop();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('disables agentMode BEFORE opening settings popover when both are passed to flow_configure', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      // Start with Agent Mode active and settings trigger hidden until Agent Mode is disabled
      let agentActive = true;
      mockCdp.axNodes = [
        {
          nodeId: 'ag',
          role: { value: 'button' },
          name: { value: 'Agente de Flow' },
          properties: [{ name: 'pressed', value: { value: true } }],
          backendDOMNodeId: 301,
        },
      ];
      const origSend = mockCdp.send.bind(mockCdp);
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const res = await origSend<T>(method, params);
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && agentActive) {
          agentActive = false;
          mockCdp.axNodes = [
            {
              nodeId: 'ag',
              role: { value: 'button' },
              name: { value: 'Agente de Flow' },
              properties: [{ name: 'pressed', value: { value: false } }],
              backendDOMNodeId: 301,
            },
            { nodeId: 'st', role: { value: 'button' }, name: { value: 'Activador de ajustes' }, backendDOMNodeId: 302 },
            { nodeId: 'r1', role: { value: 'radio' }, name: { value: '1K' }, properties: [{ name: 'checked', value: { value: false } }], backendDOMNodeId: 303 },
          ];
        }
        return res;
      };

      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const cfgService = new FlowConfigService(safety.pacer);
      const res = await cfgService.applyConfiguration(ctx, { agentMode: false, resolution: '1K' });
      expect((res.applied as Record<string, unknown>).agentMode).toBe(false);
      expect((res.applied as Record<string, unknown>).resolution).toBe('1K');
    } finally {
      observer.stop();
    }
  });

  it('FileChooserBridge rejects cleanly without unhandledRejection when triggerAction throws or times out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flow-fc-test-'));
    const pngFile = join(dir, 'sample.png');
    writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    try {
      const bridge = new FileChooserBridge(mockCdp);
      await expect(
        bridge.uploadViaTrigger(async () => {
          throw new Error('Simulated trigger failure');
        }, [pngFile], 50),
      ).rejects.toThrow('Simulated trigger failure');

      await expect(
        bridge.uploadViaTrigger(async () => {}, [pngFile], 50),
      ).rejects.toThrow('File chooser dialog did not open');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails fast without burning quota when Generate click is swallowed and dismisses open overlays', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      // Include an open menu overlay to verify dismissOverlaysIfAny sends Escape
      mockCdp.axNodes.push({ nodeId: 'ov', role: { value: 'menu' }, name: { value: 'Open menu' }, backendDOMNodeId: 401 });
      mockCdp.clearPromptOnGenerateClick = false;

      const cfg: AppConfig = {
        cdpUrl: 'http://127.0.0.1:9222',
        chromeProfileDir: '.',
        liveMutationsEnabled: true,
        actionConfirmationPassphrase: 'TEST_SECRET_PASS',
        mrtrHmacSecret: 'DEDICATED_HMAC_SIGNING_SECRET_CDP_TEST_KEY',
        hourlyGenerationLimit: 10,
        dailyGenerationLimit: 40,
        minCooldownMs: 0,
        maxCooldownMs: 0,
        defaultDownloadDir: '.',
        dbPath: ':memory:',
        selectorsPath: join(process.cwd(), 'config', 'selectors.json'),
        isTestEnv: true,
      };
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      let dispatchedCalled = false;
      const genService = new FlowGenerationService(cfg, safety);

      await expect(
        genService.generateImage(ctx, {
          prompt: 'Swallowed click test prompt',
          waitForCompletion: true,
          dispatchVerifyTimeoutMs: 60,
          onDispatched: () => {
            dispatchedCalled = true;
          },
        }),
      ).rejects.toThrow('did not trigger a Flow generation request');

      expect(dispatchedCalled).toBe(false);
      expect(mockCdp.sent.some((s) => s.method === 'Input.dispatchKeyEvent' && s.params.key === 'Escape')).toBe(true);
    } finally {
      observer.stop();
    }
  });

  it('attaches existing library asset by assetIndex via card menu "Añadir a la petición"', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      mockCdp.axNodes.push({
        nodeId: 'add-prompt-item',
        role: { value: 'menuitem' },
        name: { value: 'Añadir a la petición' },
        backendDOMNodeId: 501,
      });

      const origSend = mockCdp.send.bind(mockCdp);
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('más opciones')) {
          return { result: { value: { found: true, x: 60, y: 60, width: 24, height: 24 } } } as T;
        }
        return origSend<T>(method, params);
      };

      const cfg: AppConfig = {
        cdpUrl: 'http://127.0.0.1:9222',
        chromeProfileDir: '.',
        liveMutationsEnabled: true,
        actionConfirmationPassphrase: 'TEST_SECRET_PASS',
        mrtrHmacSecret: 'DEDICATED_HMAC_SIGNING_SECRET_CDP_TEST_KEY',
        hourlyGenerationLimit: 10,
        dailyGenerationLimit: 40,
        minCooldownMs: 0,
        maxCooldownMs: 0,
        defaultDownloadDir: '.',
        dbPath: ':memory:',
        selectorsPath: join(process.cwd(), 'config', 'selectors.json'),
        isTestEnv: true,
      };
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const genService = new FlowGenerationService(cfg, safety);
      const res = await genService.attachIngredients(ctx, { assetIndex: 0 });
      expect(res.attachedFiles).toEqual([]);
      expect(res.attachedLibraryAsset?.method).toBe('card_menu_add_to_prompt');
      expect(res.attachedLibraryAsset?.assetIndex).toBe(0);
    } finally {
      observer.stop();
    }
  });

  it('attaches existing library asset by assetQuery via "+ Añadir ingredientes" modal', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      mockCdp.axNodes.push(
        {
          nodeId: 'add-ing-btn',
          role: { value: 'button' },
          name: { value: 'Añadir ingredientes a ventana para peticiones' },
          backendDOMNodeId: 601,
        },
        {
          nodeId: 'asset-opt-1',
          role: { value: 'option' },
          name: { value: 'Dark presentation background canvas Imagen' },
          backendDOMNodeId: 602,
        },
        {
          nodeId: 'modal-add-btn',
          role: { value: 'button' },
          name: { value: 'Añadir a petición' },
          backendDOMNodeId: 603,
        },
      );

      const cfg: AppConfig = {
        cdpUrl: 'http://127.0.0.1:9222',
        chromeProfileDir: '.',
        liveMutationsEnabled: true,
        actionConfirmationPassphrase: 'TEST_SECRET_PASS',
        mrtrHmacSecret: 'DEDICATED_HMAC_SIGNING_SECRET_CDP_TEST_KEY',
        hourlyGenerationLimit: 10,
        dailyGenerationLimit: 40,
        minCooldownMs: 0,
        maxCooldownMs: 0,
        defaultDownloadDir: '.',
        dbPath: ':memory:',
        selectorsPath: join(process.cwd(), 'config', 'selectors.json'),
        isTestEnv: true,
      };
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const genService = new FlowGenerationService(cfg, safety);
      const res = await genService.attachIngredients(ctx, { assetQuery: 'Dark presentation' });
      expect(res.attachedLibraryAsset?.method).toBe('ingredient_modal_add_to_prompt');
      expect(res.attachedLibraryAsset?.selectedLabel).toContain('Dark presentation');
    } finally {
      observer.stop();
    }
  });

  it('trips Circuit Breaker passively when HTTP 200 batchexecute body contains PUBLIC_ERROR_UNUSUAL_ACTIVITY', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      const rpcReqId = 'req-rpc-unusual-1';
      mockCdp.networkBodies.set(rpcReqId, {
        body: `)]}'\n[["wrb.fr","SPrCad",null,null,null,[7,null,[["type.googleapis.com/google.rpc.ErrorInfo",["PUBLIC_ERROR_UNUSUAL_ACTIVITY"]]]],"generic"]]`,
        base64Encoded: false,
      });

      mockCdp.emit('Network.responseReceived', {
        requestId: rpcReqId,
        response: {
          url: 'https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=SPrCad',
          status: 200,
          mimeType: 'application/json',
        },
      });
      mockCdp.emit('Network.loadingFinished', { requestId: rpcReqId });

      // Wait briefly for async Network.getResponseBody microtask
      await new Promise((r) => setTimeout(r, 30));

      const cb = safety.getCircuitBreakerState();
      expect(cb.isOpen).toBe(true);
      expect(cb.lastSignal).toBe('RPC_ERROR:PUBLIC_ERROR_UNUSUAL_ACTIVITY');
    } finally {
      observer.stop();
    }
  });

  it('aborts downloadAssetWithUpscale immediately when Circuit Breaker opens during polling', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    const outDir = mkdtempSync(join(tmpdir(), 'flow-2k-abort-'));
    try {
      mockCdp.axNodes.push(
        { nodeId: '20', role: { value: 'menuitem' }, name: { value: 'Descargar' }, backendDOMNodeId: 201 },
        { nodeId: '21', role: { value: 'menuitem' }, name: { value: '2K' }, backendDOMNodeId: 202 },
      );
      const origSend = mockCdp.send.bind(mockCdp);
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('más opciones')) {
          return { result: { value: { found: true, x: 50, y: 50, width: 24, height: 24 } } } as T;
        }
        return origSend<T>(method, params);
      };

      const lib = new FlowLibraryService(safety.pacer, () => safety.getCircuitBreakerState());
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };

      // Trip circuit breaker right after clicking 2K
      setTimeout(() => {
        safety.tripCircuitBreaker('Unusual activity detected', 'RPC_ERROR:PUBLIC_ERROR_UNUSUAL_ACTIVITY');
      }, 30);

      const startedAt = Date.now();
      await expect(lib.downloadAssetWithUpscale(ctx, 0, '2K', outDir, 'abort_test', 10_000)).rejects.toThrow(
        'Circuit Breaker opened',
      );
      expect(Date.now() - startedAt).toBeLessThan(3000);
    } finally {
      observer.stop();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('resolves library asset index dynamically via assetQuery', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      const origSend = mockCdp.send.bind(mockCdp);
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('document.querySelectorAll(\'main img\')')) {
          return {
            result: {
              value: [
                { index: 0, label: 'Executive CTA Slide 06', src: 'https://flow.google.com/img0.png', width: 512, height: 512 },
                { index: 1, label: 'Dark presentation background canvas', src: 'https://flow.google.com/img1.png', width: 512, height: 512 },
              ],
            },
          } as T;
        }
        return origSend<T>(method, params);
      };

      const lib = new FlowLibraryService(safety.pacer);
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const resolved = await lib.resolveAssetIndex(ctx, { assetQuery: 'Dark presentation' });
      expect(resolved.assetIndex).toBe(1);
      expect(resolved.src).toBe('https://flow.google.com/img1.png');
    } finally {
      observer.stop();
    }
  });

  it('keeps FlowConfigService popover idempotent when settings popover is already open', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      let triggerClicks = 0;
      // Popover controls are already mounted in AX tree
      mockCdp.axNodes.push(
        { nodeId: 'cfg-trig', role: { value: 'button' }, name: { value: 'Activador de ajustes' }, backendDOMNodeId: 700 },
        { nodeId: 'cfg-ar', role: { value: 'button' }, name: { value: 'Relación de aspecto: 4:5' }, backendDOMNodeId: 701 },
        { nodeId: 'cfg-4k', role: { value: 'radio' }, name: { value: '4K' }, backendDOMNodeId: 702 },
        { nodeId: 'cfg-high', role: { value: 'radio' }, name: { value: 'Alto' }, backendDOMNodeId: 703 },
        { nodeId: 'cfg-x2', role: { value: 'radio' }, name: { value: 'x2' }, backendDOMNodeId: 704 },
      );

      const origSend = mockCdp.send.bind(mockCdp);
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'DOM.getBoxModel' && params.backendNodeId === 700) {
          triggerClicks += 1;
        }
        return origSend<T>(method, params);
      };

      const cfgService = new FlowConfigService(safety.pacer);
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const res = await cfgService.applyConfiguration(ctx, {
        resolution: '4K',
        reasoning: 'high',
        count: 2,
      });

      expect((res.applied as Record<string, unknown>).resolution).toBe('4K');
      expect((res.applied as Record<string, unknown>).reasoning).toBe('high');
      expect((res.applied as Record<string, unknown>).count).toBe(2);
      // Should only click trigger ONCE (to close in finally), NOT twice (skipped opening because already open)
      expect(triggerClicks).toBe(1);
    } finally {
      observer.stop();
    }
  });

  it('extracts sanitized settings.model in FlowProjectService.inspectCurrentProject', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    try {
      mockCdp.axNodes.push({
        nodeId: 'model-btn',
        role: { value: 'button' },
        name: { value: 'Seleccionar familia de modelos' },
        backendDOMNodeId: 801,
      });

      const origSend = mockCdp.send.bind(mockCdp);
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'DOM.resolveNode' && params.backendNodeId === 801) {
          return { object: { objectId: 'obj-model-btn' } } as T;
        }
        if (method === 'Runtime.callFunctionOn' && params.objectId === 'obj-model-btn') {
          return { result: { value: 'Nano Banana 3' } } as T;
        }
        return origSend<T>(method, params);
      };

      const projectService = new FlowProjectService();
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const inspection = await projectService.inspectCurrentProject(ctx);
      expect(inspection.settings.model).toBe('Nano Banana 3');
    } finally {
      observer.stop();
    }
  });

  it('polls for deferred 2K resolution submenu option in downloadAssetWithUpscale', async () => {
    const observer = new PassiveNetworkObserver(mockCdp, safety, selectors);
    await observer.start();
    const outDir = mkdtempSync(join(tmpdir(), 'flow-2k-poll-'));
    try {
      mockCdp.axNodes.push({
        nodeId: '20',
        role: { value: 'menuitem' },
        name: { value: 'Descargar' },
        backendDOMNodeId: 201,
      });

      let activeDownloadPath = outDir;
      let clickedDescargar = false;
      const origSend = mockCdp.send.bind(mockCdp);
      mockCdp.send = async <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        if (method === 'Browser.setDownloadBehavior' && typeof params.downloadPath === 'string') {
          activeDownloadPath = params.downloadPath;
        }
        if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('más opciones')) {
          return { result: { value: { found: true, x: 50, y: 50, width: 24, height: 24 } } } as T;
        }
        if (method === 'DOM.getBoxModel' && params.backendNodeId === 201 && !clickedDescargar) {
          clickedDescargar = true;
          // Mount 2K menuitem asynchronously after 180ms to verify polling
          setTimeout(() => {
            mockCdp.axNodes.push({
              nodeId: '21',
              role: { value: 'menuitem' },
              name: { value: '2K' },
              backendDOMNodeId: 202,
            });
          }, 180);
        }
        if (method === 'DOM.getBoxModel' && params.backendNodeId === 202) {
          setTimeout(() => {
            writeFileSync(join(activeDownloadPath, 'sample_2k.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
            mockCdp.emit('Browser.downloadWillBegin', { suggestedFilename: 'sample_2k.jpg' });
            mockCdp.emit('Browser.downloadProgress', { state: 'completed' });
          }, 40);
        }
        return origSend<T>(method, params);
      };

      const lib = new FlowLibraryService(safety.pacer, () => safety.getCircuitBreakerState());
      const ctx: FlowSessionContext = {
        cdp: mockCdp,
        ax: new AxLocator(mockCdp, safety.pacer),
        observer,
        selectors,
      };
      const res = await lib.downloadAssetWithUpscale(ctx, 0, '2K', outDir, 'poll_test', 5000);
      expect(res.resolution).toBe('2K');
      expect(res.bytes).toBe(4);
    } finally {
      observer.stop();
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
