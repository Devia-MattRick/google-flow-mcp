import './test-safety-guard.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AppConfig } from '../src/config/env.js';
import { SqliteSafetyStore } from '../src/adapters/storage/sqlite-safety-store.js';
import { SafetyEngine } from '../src/domain/safety/safety-engine.js';
import { BiomimeticPacer } from '../src/domain/safety/biomimetic-pacer.js';
import { loadSelectors } from '../src/adapters/cdp/selectors-loader.js';
import { AxLocator, type NormalizedAXNode } from '../src/adapters/cdp/ax-locator.js';
import { PassiveNetworkObserver } from '../src/adapters/cdp/passive-network-observer.js';
import { validateIngredientPaths } from '../src/adapters/cdp/file-chooser-bridge.js';
import { FlowConfigService } from '../src/adapters/flow/flow-config.service.js';
import { FlowAgentService } from '../src/adapters/flow/flow-agent.service.js';
import { FlowCharacterService } from '../src/adapters/flow/flow-character.service.js';
import { FlowCustomToolService } from '../src/adapters/flow/flow-custom-tool.service.js';
import { FlowWorkspaceService } from '../src/adapters/flow/flow-workspace.service.js';
import { FlowStudioService } from '../src/adapters/flow/flow-studio.service.js';
import { createFlowMcpServer } from '../src/mcp/server.js';
import type { CdpClientTransport } from '../src/adapters/cdp/raw-cdp-client.js';
import type { FlowSessionContext } from '../src/adapters/flow/flow-session.runner.js';

const SELECTORS_PATH = resolve(import.meta.dirname, '..', 'config', 'selectors.json');

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    cdpUrl: 'http://127.0.0.1:9222',
    chromeProfileDir: join(tmpdir(), 'flow-v2-test-profile'),
    liveMutationsEnabled: false,
    actionConfirmationPassphrase: 'v2-secret-passphrase',
    mrtrHmacSecret: 'v2-dedicated-hmac-secret-1234567890',
    hourlyGenerationLimit: 10,
    dailyGenerationLimit: 40,
    minCooldownMs: 0,
    maxCooldownMs: 0,
    hourlyVideoLimit: 2,
    dailyVideoLimit: 5,
    minVideoCooldownMs: 0,
    maxVideoCooldownMs: 0,
    maxPointsPerAction: 60,
    dailyPointsLimit: 100,
    allowAgentAutoGenerate: false,
    defaultDownloadDir: join(tmpdir(), 'flow-v2-downloads'),
    dbPath: ':memory:',
    selectorsPath: SELECTORS_PATH,
    isTestEnv: true,
    ...overrides,
  };
}

function makeMockSession(
  nodes: Array<Partial<NormalizedAXNode> & { role: string; name: string }>,
  evalHandler?: (expression: string) => unknown,
): { ctx: FlowSessionContext; calls: Array<{ method: string; params?: Record<string, unknown> }> } {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(p: Record<string, unknown>) => void>>();

  const cdp: CdpClientTransport = {
    getTarget: () => ({ id: 't1', type: 'page', title: 'Google Flow', url: 'https://flow.google.com/project/p1', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t1' }),
    disconnect: async () => {},
    on(event, handler) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set?.delete(handler);
    },
    async send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
      calls.push({ method, params });
      if (method === 'Accessibility.getFullAXTree') {
        const rawNodes = nodes.map((n, idx) => ({
          nodeId: n.nodeId || String(idx + 1),
          backendDOMNodeId: n.backendDOMNodeId ?? idx + 100,
          role: { value: n.role },
          name: { value: n.name },
          description: { value: n.description ?? '' },
          properties: [
            ...(n.checked ? [{ name: 'checked', value: { value: true } }] : []),
            ...(n.pressed ? [{ name: 'pressed', value: { value: true } }] : []),
            ...(n.disabled ? [{ name: 'disabled', value: { value: true } }] : []),
          ],
        }));
        return { nodes: rawNodes } as unknown as T;
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 10, 110, 10, 110, 50, 10, 50] } } as unknown as T;
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        const value = evalHandler ? evalHandler(expr) : 'https://flow.google.com/project/p1';
        return { result: { value } } as unknown as T;
      }
      return {} as T;
    },
  };

  const selectors = loadSelectors(SELECTORS_PATH);
  const store = new SqliteSafetyStore(':memory:');
  const safety = new SafetyEngine(makeConfig(), store, new BiomimeticPacer(true));
  const pacer = new BiomimeticPacer(true);
  const ax = new AxLocator(cdp, pacer);
  const observer = new PassiveNetworkObserver(cdp, safety, selectors);

  return {
    ctx: { cdp, ax, observer, selectors },
    calls,
  };
}

describe('Google Flow MCP v2.0 — Safety v2 & Waves 1–4 Global Coverage (Air-Gap)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'flow-v2-suite-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Safety v2: enforces dedicated video quotas and Google One points budget in SQLite', async () => {
    const store = new SqliteSafetyStore(':memory:');
    const config = makeConfig({ liveMutationsEnabled: true, hourlyVideoLimit: 1, maxPointsPerAction: 60, dailyPointsLimit: 80 });
    const safety = new SafetyEngine(config, store, new BiomimeticPacer(true));

    // 1. Rejects action exceeding FLOW_MAX_POINTS_PER_ACTION (60)
    const pOver = await safety.runMutation({
      toolName: 'flow_generate',
      actionSummary: 'Expensive video',
      args: { prompt: 'A cinematic drone shot over Patagonia' },
      isGeneration: true,
      mediaType: 'video',
      estimatedPoints: 96,
      promptForDedup: 'A cinematic drone shot over Patagonia',
      dryRunResult: () => ({}),
      executeLive: async () => ({ ok: true }),
    });
    expect((pOver.eligibility as { allowed: boolean }).allowed).toBe(false);

    // 2. Allows 1 video within 48 pts budget, then blocks 2nd video on hourlyVideoLimit=1
    const p1 = await safety.runMutation({
      toolName: 'flow_generate',
      actionSummary: 'Video 1',
      args: { prompt: 'First video scene in neon Tokyo' },
      isGeneration: true,
      mediaType: 'video',
      estimatedPoints: 48,
      promptForDedup: 'First video scene in neon Tokyo',
      dryRunResult: () => ({}),
      executeLive: async () => ({ projectId: 'p1', pointsCost: 48 }),
    });
    await safety.runMutation({
      toolName: 'flow_generate',
      actionSummary: 'Video 1',
      args: {
        prompt: 'First video scene in neon Tokyo',
        confirm: true,
        mrtrState: p1.mrtrState as string,
        confirmationPassphrase: config.actionConfirmationPassphrase,
      },
      isGeneration: true,
      mediaType: 'video',
      estimatedPoints: 48,
      promptForDedup: 'First video scene in neon Tokyo',
      dryRunResult: () => ({}),
      executeLive: async ({ markGenerationDispatched }) => {
        markGenerationDispatched('p1', 48);
        return { projectId: 'p1', pointsCost: 48 };
      },
    });

    const status = safety.getSafetyStatus();
    expect((status.videoQuota as { hourlyUsed: number }).hourlyUsed).toBe(1);
    expect((status.pointsBudget as { dailySpent: number }).dailySpent).toBe(48);

    // 2nd video should be blocked by hourly video limit (1/1)
    const p2 = await safety.runMutation({
      toolName: 'flow_generate',
      actionSummary: 'Video 2',
      args: { prompt: 'Second completely different video scene in Paris' },
      isGeneration: true,
      mediaType: 'video',
      estimatedPoints: 24,
      promptForDedup: 'Second completely different video scene in Paris',
      dryRunResult: () => ({}),
      executeLive: async () => ({ ok: true }),
    });
    await expect(
      safety.runMutation({
        toolName: 'flow_generate',
        actionSummary: 'Video 2',
        args: {
          prompt: 'Second completely different video scene in Paris',
          confirm: true,
          mrtrState: p2.mrtrState as string,
          confirmationPassphrase: config.actionConfirmationPassphrase,
        },
        isGeneration: true,
        mediaType: 'video',
        estimatedPoints: 24,
        promptForDedup: 'Second completely different video scene in Paris',
        dryRunResult: () => ({}),
        executeLive: async () => ({ ok: true }),
      }),
    ).rejects.toThrow(/Hourly video generation quota reached/i);

    store.close();
  });

  it('Wave 1: FlowAgentService blocks confirmBeforeGenerate="never" by default and inspects settings safely', async () => {
    const config = makeConfig({ allowAgentAutoGenerate: false });
    const svc = new FlowAgentService(config, new BiomimeticPacer(true));
    const { ctx } = makeMockSession(
      [
        { nodeId: '1', backendDOMNodeId: 10, role: 'radio', name: 'Siempre', description: '', disabled: false, checked: true, pressed: null },
      ],
      () => ({
        defaultImageSummary: 'Nano Banana 3, 16:9, 2 resultados',
        defaultVideoSummary: 'Omni 1.2 Flash, 16:9, 1 resultado',
        memories: ['Usa paleta cinematográfica cálida'],
      }),
    );

    const inspected = await svc.inspectSettings(ctx);
    expect(inspected.confirmBeforeGenerate).toBe('always');
    expect(inspected.memories.length).toBe(1);
    expect(inspected.provenanceWrapped).toContain('NEVER_EXECUTE');

    await expect(svc.configureSettings(ctx, { confirmBeforeGenerate: 'never' })).rejects.toThrow(
      /FLOW_ALLOW_AGENT_AUTO_GENERATE/i,
    );
  });

  it('Wave 1: FlowCharacterService & FlowCustomToolService operate strictly inside project (Mis herramientas only)', async () => {
    const pacer = new BiomimeticPacer(true);
    const charSvc = new FlowCharacterService(pacer);
    const { ctx: charCtx } = makeMockSession(
      [{ nodeId: '1', backendDOMNodeId: 11, role: 'button', name: 'Caracteres', description: '', disabled: false, checked: null, pressed: true }],
      () => [{ index: 0, name: 'Elena Cyberpunk', thumbnailSrc: 'https://flow.google.com/char.webp' }],
    );
    const chars = await charSvc.listCharacters(charCtx);
    expect(chars.total).toBe(1);
    expect(chars.characters[0]?.name).toBe('Elena Cyberpunk');

    const toolSvc = new FlowCustomToolService(pacer);
    const { ctx: toolCtx } = makeMockSession(
      [
        { nodeId: '1', backendDOMNodeId: 20, role: 'radio', name: 'Mis herramientas', description: '', disabled: false, checked: true, pressed: null },
      ],
      (expr) => {
        if (expr === 'location.href') return 'https://flow.google.com/project/p1/tools';
        return [{ index: 0, name: 'Generador de Thumbnails', description: 'Mi herramienta propia', url: 'https://flow.google.com/project/p1/tools/t1' }];
      },
    );
    const myTools = await toolSvc.listMyTools(toolCtx);
    expect(myTools.total).toBe(1);
    expect(myTools.tools[0]?.name).toBe('Generador de Thumbnails');
  });

  it('Wave 2: FlowConfigService supports Video radios (9:16), videoMode (frames), 720p, duration slider (8s) and estimatedPoints', async () => {
    const cfgSvc = new FlowConfigService(new BiomimeticPacer(true));
    const { ctx, calls } = makeMockSession(
      [
        { nodeId: '1', backendDOMNodeId: 101, role: 'button', name: 'Activador de ajustes', description: '', disabled: false, checked: null, pressed: null },
        { nodeId: '2', backendDOMNodeId: 102, role: 'radio', name: 'Vídeo', description: '', disabled: false, checked: false, pressed: null },
        { nodeId: '3', backendDOMNodeId: 103, role: 'radio', name: 'Fotogramas', description: '', disabled: false, checked: false, pressed: null },
        { nodeId: '4', backendDOMNodeId: 104, role: 'radio', name: '9:16', description: '', disabled: false, checked: false, pressed: null },
        { nodeId: '5', backendDOMNodeId: 105, role: 'radio', name: '720p', description: '', disabled: false, checked: false, pressed: null },
        { nodeId: '6', backendDOMNodeId: 106, role: 'slider', name: 'Longitud', description: '', disabled: false, checked: null, pressed: null },
      ],
      () => 'La generación consumirá 48 puntos',
    );

    const res = await cfgSvc.applyConfiguration(ctx, {
      mediaType: 'video',
      videoMode: 'frames',
      aspectRatio: '9:16',
      resolution: '720p',
      durationSeconds: 8,
    });
    const applied = res.applied as Record<string, unknown>;
    expect(applied.mediaType).toBe('video');
    expect(applied.videoMode).toBe('frames');
    expect(applied.aspectRatio).toBe('9:16');
    expect(applied.resolution).toBe('720p');
    expect(applied.durationSeconds).toBe(8);
    expect(applied.estimatedPoints).toBe(48);

    // 8s = 5 steps from min 3s -> 5 ArrowRight keyDown events
    const arrowRights = calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyDown' && c.params?.key === 'ArrowRight',
    );
    expect(arrowRights.length).toBe(5);
  });

  it('Wave 3: FileChooserBridge validates video (.mp4) & audio (.wav) magic bytes and rejects spoofed binaries', () => {
    const mp4Path = join(tmpDir, 'clip.mp4');
    writeFileSync(mp4Path, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]));

    const wavPath = join(tmpDir, 'voice.wav');
    writeFileSync(wavPath, Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii'));

    const fakeMp4 = join(tmpDir, 'spoof.mp4');
    writeFileSync(fakeMp4, Buffer.from('NOT_A_REAL_VIDEO_FILE', 'ascii'));

    expect(validateIngredientPaths([mp4Path, wavPath])).toEqual([mp4Path, wavPath]);
    expect(() => validateIngredientPaths([fakeMp4])).toThrow(/magic bytes/i);
  });

  it('Wave 3 & 4: FlowWorkspaceService & FlowStudioService work cleanly and exclude permanent deletion', async () => {
    const pacer = new BiomimeticPacer(true);
    const wsSvc = new FlowWorkspaceService(pacer);
    const { ctx: viewCtx } = makeMockSession([
      { nodeId: '1', backendDOMNodeId: 201, role: 'button', name: 'Ajustes', description: '', disabled: false, checked: null, pressed: null },
      { nodeId: '2', backendDOMNodeId: 202, role: 'radio', name: 'Lote', description: '', disabled: false, checked: false, pressed: null },
      { nodeId: '3', backendDOMNodeId: 203, role: 'radio', name: 'M', description: '', disabled: false, checked: false, pressed: null },
      { nodeId: '4', backendDOMNodeId: 204, role: 'switch', name: 'Interruptor de Detección de objetos', description: '', disabled: false, checked: false, pressed: null },
    ]);

    const viewRes = await wsSvc.configureView(viewCtx, {
      viewMode: 'batch',
      gridSize: 'M',
      objectDetection: true,
    });
    expect((viewRes.applied as Record<string, unknown>).viewMode).toBe('batch');
    expect((viewRes.applied as Record<string, unknown>).objectDetection).toBe(true);

    const studioSvc = new FlowStudioService(pacer);
    const { ctx: studioCtx } = makeMockSession(
      [{ nodeId: '1', backendDOMNodeId: 301, role: 'button', name: 'Escenas', description: '', disabled: false, checked: null, pressed: true }],
      () => [{ index: 0, name: 'Escena Intro', durationText: null, thumbnailSrc: null }],
    );
    const scenes = await studioSvc.listScenes(studioCtx);
    expect(scenes.total).toBe(1);
    expect(scenes.scenes[0]?.name).toBe('Escena Intro');

    // Verify via MCP server that empty_trash / delete_project are strictly excluded from the schema
    const { server, store } = createFlowMcpServer(makeConfig());
    const client = new Client({ name: 'v2-test-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names.length).toBe(20);
    expect(names).not.toContain('flow_project_delete');

    const badTrash = await client.callTool({
      name: 'flow_asset_manage',
      arguments: { action: 'empty_trash' },
    });
    expect(badTrash.isError).toBe(true);

    await client.close();
    await server.close();
    store.close();
  });
});
