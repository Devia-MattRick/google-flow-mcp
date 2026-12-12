import { randomBytes } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadConfig, type AppConfig } from '../config/env.js';
import { SqliteSafetyStore } from '../adapters/storage/sqlite-safety-store.js';
import { SafetyEngine } from '../domain/safety/safety-engine.js';
import { FlowSessionRunner } from '../adapters/flow/flow-session.runner.js';
import { FlowProjectService } from '../adapters/flow/flow-project.service.js';
import { FlowConfigService } from '../adapters/flow/flow-config.service.js';
import { FlowGenerationService } from '../adapters/flow/flow-generation.service.js';
import { FlowLibraryService, resolveSafeDownloadDir } from '../adapters/flow/flow-library.service.js';
import { FlowAgentService } from '../adapters/flow/flow-agent.service.js';
import { FlowCharacterService } from '../adapters/flow/flow-character.service.js';
import { FlowCustomToolService } from '../adapters/flow/flow-custom-tool.service.js';
import { FlowWorkspaceService } from '../adapters/flow/flow-workspace.service.js';
import { FlowStudioService } from '../adapters/flow/flow-studio.service.js';
import { validateIngredientPaths } from '../adapters/cdp/file-chooser-bridge.js';
import { ActionUnauthorizedError, FlowError } from '../domain/errors/index.js';
import { globalProfileLease } from '../adapters/cdp/profile-lease.js';
import {
  AgentManageInputSchema,
  AssetDownloadInputSchema,
  AssetManageInputSchema,
  CharacterManageInputSchema,
  CircuitResetInputSchema,
  CollectionManageInputSchema,
  ConfigureInputSchema,
  CustomToolManageInputSchema,
  EmptyStrictInputSchema,
  FlexibleDomainOutputSchema,
  GenerateInputSchema,
  HealthCheckOutputSchema,
  IDEMPOTENT_MUTATING_ANNOTATIONS,
  ImageEditInputSchema,
  IngredientAttachInputSchema,
  LibraryListInputSchema,
  LibraryListOutputSchema,
  MUTATING_ANNOTATIONS,
  MutationGateOutputSchema,
  ProjectInspectOutputSchema,
  ProjectListOutputSchema,
  ProjectRenameInputSchema,
  ProjectSelectOrCreateInputSchema,
  READ_ONLY_ANNOTATIONS,
  SafetyStatusOutputSchema,
  SceneManageInputSchema,
  ViewConfigureInputSchema,
  computeToolCatalogDigest,
} from './schemas.js';

export interface FlowMcpServerDeps {
  sessionRunner?: FlowSessionRunner;
}

function extractTraceparent(extra: unknown): string | null {
  if (!extra || typeof extra !== 'object') return null;
  const meta = (extra as { _meta?: Record<string, unknown> })._meta;
  if (!meta || typeof meta !== 'object') return null;
  return typeof meta.traceparent === 'string' && meta.traceparent.length <= 256 ? meta.traceparent : null;
}

function okResponse(payload: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function errResponse(
  err: unknown,
  store: SqliteSafetyStore,
  toolName: string,
  traceparent: string | null = null,
) {
  if (err instanceof FlowError) {
    const payload = {
      error: true,
      code: err.code,
      message: err.message,
      details: err.details ?? null,
    };
    return {
      isError: true,
      content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    };
  }

  // Zero Information Leakage: never expose raw internal errors, paths, or stack traces to MCP client
  const incidentId = `inc_${randomBytes(4).toString('hex')}`;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const rawStack = err instanceof Error ? err.stack : undefined;
  try {
    store.appendAudit(
      toolName,
      'read',
      'error',
      { incidentId, internalError: rawMessage.slice(0, 500) },
      Date.now(),
      { traceparent },
    );
  } catch {
    // Ignore secondary audit failure
  }
  if (process.env.NODE_ENV !== 'test') {
    console.error(`[google-flow-mcp] Internal error (${incidentId}) in ${toolName}:`, rawStack ?? rawMessage);
  }

  const safePayload = {
    error: true,
    code: 'INTERNAL_ERROR',
    incidentId,
    message: `Internal operational error. Inspect server audit log with incidentId '${incidentId}'.`,
  };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(safePayload) }],
  };
}

export function createFlowMcpServer(config: AppConfig = loadConfig(), deps: FlowMcpServerDeps = {}) {
  const store = new SqliteSafetyStore(config.dbPath);
  const safety = new SafetyEngine(config, store);
  const runner = deps.sessionRunner ?? new FlowSessionRunner(config, safety);
  const projects = new FlowProjectService();
  const configs = new FlowConfigService(safety.pacer);
  const generation = new FlowGenerationService(config, safety);
  const library = new FlowLibraryService(safety.pacer, () => safety.getCircuitBreakerState());
  const agentService = new FlowAgentService(config, safety.pacer);
  const characterService = new FlowCharacterService(safety.pacer);
  const customToolService = new FlowCustomToolService(safety.pacer);
  const workspaceService = new FlowWorkspaceService(safety.pacer);
  const studioService = new FlowStudioService(safety.pacer);

  const server = new McpServer({
    name: 'google-flow-mcp',
    version: '2.0.0',
  });

  // =========================================================================
  // READ-ONLY TOOLS (5)
  // =========================================================================

  server.registerTool(
    'flow_health_check',
    {
      title: 'Google Flow Health Check',
      description:
        '[READ-ONLY] Verifies Chrome 9222 CDP availability, open Google Flow tab, authentication state, Circuit Breaker, and remaining quotas.',
      inputSchema: EmptyStrictInputSchema,
      outputSchema: HealthCheckOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (_args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const health = await runner.checkHealth();
        store.appendAudit(
          'flow_health_check',
          'read',
          'ok',
          { flowTabFound: health.flowTabFound ?? false },
          Date.now(),
          { traceparent, l1RiskScore: typeof health.l1RiskScore === 'number' ? health.l1RiskScore : null },
        );
        return okResponse(health);
      } catch (err) {
        return errResponse(err, store, 'flow_health_check', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_safety_status',
    {
      title: 'Safety Engine & Audit Chain Status',
      description:
        '[READ-ONLY] Returns current Kill-Switch state, Circuit Breaker state, hourly/daily SQLite quotas, Hash Chain verification, cooldown config, and recent audit log.',
      inputSchema: EmptyStrictInputSchema,
      outputSchema: SafetyStatusOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (_args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        return okResponse(safety.getSafetyStatus());
      } catch (err) {
        return errResponse(err, store, 'flow_safety_status', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_project_inspect',
    {
      title: 'Inspect Active Google Flow Project',
      description:
        '[READ-ONLY] Inspects the active Google Flow project: title, URL, projectId, Agent mode state, Generate button readiness, and visible settings.',
      inputSchema: EmptyStrictInputSchema,
      outputSchema: ProjectInspectOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (_args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const inspection = await runner.withSession((ctx) => projects.inspectCurrentProject(ctx));
        store.appendAudit(
          'flow_project_inspect',
          'read',
          'ok',
          { projectId: inspection.projectId },
          Date.now(),
          { traceparent, l1RiskScore: inspection.l1RiskScore ?? 0 },
        );
        return okResponse(inspection as unknown as Record<string, unknown>);
      } catch (err) {
        return errResponse(err, store, 'flow_project_inspect', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_project_list',
    {
      title: 'List Google Flow Projects',
      description:
        '[READ-ONLY] Lists visible Google Flow projects on the current page (sanitized with Context Provenance and L1 telemetry).',
      inputSchema: EmptyStrictInputSchema,
      outputSchema: ProjectListOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (_args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const result = await runner.withSession((ctx) => projects.listProjects(ctx));
        store.appendAudit(
          'flow_project_list',
          'read',
          'ok',
          { count: result.projects.length },
          Date.now(),
          { traceparent, l1RiskScore: result.l1MaxRisk },
        );
        return okResponse(result as unknown as Record<string, unknown>);
      } catch (err) {
        return errResponse(err, store, 'flow_project_list', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_library_list',
    {
      title: 'List Active Project Library Assets',
      description:
        '[READ-ONLY] Lists generated image assets visible in the active Google Flow project Library with optional pagination (limit, offset, includeUrls).',
      inputSchema: LibraryListInputSchema,
      outputSchema: LibraryListOutputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const result = await runner.withSession((ctx) =>
          library.listLibraryAssets(ctx, {
            limit: args.limit,
            offset: args.offset,
            includeUrls: args.includeUrls,
            section: args.section,
            mediaTypeFilter: args.mediaTypeFilter,
            searchQuery: args.searchQuery,
            favoritesOnly: args.favoritesOnly,
            sortBy: args.sortBy,
            scrollPages: args.scrollPages,
          }),
        );
        store.appendAudit(
          'flow_library_list',
          'read',
          'ok',
          { count: result.assets.length, total: result.total },
          Date.now(),
          { traceparent, l1RiskScore: result.l1MaxRisk },
        );
        return okResponse(result as unknown as Record<string, unknown>);
      } catch (err) {
        return errResponse(err, store, 'flow_library_list', traceparent);
      }
    },
  );

  // =========================================================================
  // MUTATING TOOLS (7) — Mandatory Preview -> MRTR + Passphrase + Kill-Switch
  // =========================================================================

  server.registerTool(
    'flow_project_select_or_create',
    {
      title: 'Select or Create Google Flow Project',
      description:
        '[MUTATING - HITL REQUIRED] Selects an existing Google Flow project by projectId/projectName or creates a new project.',
      inputSchema: ProjectSelectOrCreateInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const res = await safety.runMutation({
          toolName: 'flow_project_select_or_create',
          actionSummary: `${args.mode === 'create' ? 'Create new' : 'Select'} Google Flow project (${args.projectName ?? args.projectId ?? 'default'})`,
          args,
          traceparent,
          dryRunResult: () => ({
            simulated: true,
            mode: args.mode,
            projectId: args.projectId ?? `simulated_${Date.now()}`,
            projectName: args.projectName ?? 'Simulated Project',
          }),
          executeLive: async () =>
            (await runner.withSession((ctx) =>
              projects.selectOrCreateProject(ctx, {
                mode: args.mode,
                projectId: args.projectId,
                projectName: args.projectName,
              }),
            )) as unknown as Record<string, unknown>,
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_project_select_or_create', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_project_rename',
    {
      title: 'Rename Active Google Flow Project',
      description: '[MUTATING - HITL REQUIRED] Renames the active Google Flow project.',
      inputSchema: ProjectRenameInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: IDEMPOTENT_MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const res = await safety.runMutation({
          toolName: 'flow_project_rename',
          actionSummary: `Rename active Google Flow project to "${args.newTitle}"`,
          args,
          traceparent,
          dryRunResult: () => ({ simulated: true, newTitle: args.newTitle }),
          executeLive: async () =>
            (await runner.withSession((ctx) =>
              projects.renameCurrentProject(ctx, args.newTitle),
            )) as unknown as Record<string, unknown>,
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_project_rename', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_configure',
    {
      title: 'Configure Google Flow Generation Settings',
      description:
        '[MUTATING - HITL REQUIRED] Configures Google Flow generation parameters (image/video, aspect ratio, model, 1K/4K, reasoning low/medium/high, x1-x4) and Flow Agent mode toggle.',
      inputSchema: ConfigureInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: IDEMPOTENT_MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const cleanConfig = {
          ...(args.mediaType !== undefined ? { mediaType: args.mediaType } : {}),
          ...(args.videoMode !== undefined ? { videoMode: args.videoMode } : {}),
          ...(args.aspectRatio !== undefined ? { aspectRatio: args.aspectRatio } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
          ...(args.reasoning !== undefined ? { reasoning: args.reasoning } : {}),
          ...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
          ...(args.count !== undefined ? { count: args.count } : {}),
          ...(args.agentMode !== undefined ? { agentMode: args.agentMode } : {}),
        };
        const res = await safety.runMutation({
          toolName: 'flow_configure',
          actionSummary: 'Update Google Flow generation settings and/or Flow Agent mode',
          args,
          traceparent,
          dryRunResult: () => ({ simulated: true, applied: cleanConfig }),
          executeLive: () => runner.withSession((ctx) => configs.applyConfiguration(ctx, cleanConfig)),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_configure', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_ingredient_attach',
    {
      title: 'Attach Reference Image Ingredients',
      description:
        '[MUTATING - HITL REQUIRED] Attaches one or more local reference images (.png/.jpg/.webp) via pure CDP FileChooser OR an existing active-project library asset (by assetIndex or assetQuery) via "Añadir a la petición" / "+ Añadir ingredientes".',
      inputSchema: IngredientAttachInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const hasFiles = Array.isArray(args.filePaths) && args.filePaths.length > 0;
        const hasAsset =
          args.assetIndex !== undefined ||
          Boolean(args.assetQuery?.trim()) ||
          Boolean(args.tab) ||
          Boolean(args.sourceProjectName?.trim()) ||
          Boolean(args.searchQuery?.trim()) ||
          args.clearExisting === true;
        if (!hasFiles && !hasAsset) {
          throw new FlowError(
            'INVALID_INPUT',
            'Provide at least one of: filePaths, assetIndex, assetQuery, tab, sourceProjectName, searchQuery, or clearExisting.',
          );
        }
        const validatedPaths = hasFiles ? validateIngredientPaths(args.filePaths!) : undefined;
        const summaryParts: string[] = [];
        if (args.clearExisting) summaryParts.push('clear existing ingredients');
        if (args.assetIndex !== undefined) summaryParts.push(`library asset #${args.assetIndex}`);
        if (args.assetQuery) summaryParts.push(`library asset matching "${args.assetQuery}"`);
        if (args.tab) summaryParts.push(`tab=${args.tab}`);
        if (args.sourceProjectName) summaryParts.push(`project="${args.sourceProjectName}"`);
        if (validatedPaths) summaryParts.push(`${validatedPaths.length} local file(s)`);

        const res = await safety.runMutation({
          toolName: 'flow_ingredient_attach',
          actionSummary: `Attach ${summaryParts.join(' + ')} to active Google Flow prompt`,
          args,
          traceparent,
          dryRunResult: () => ({
            simulated: true,
            attachedFiles: validatedPaths ?? [],
            tab: args.tab ?? null,
            sourceProjectName: args.sourceProjectName ?? null,
            ...(hasAsset
              ? {
                  attachedLibraryAsset: {
                    method: args.assetQuery || args.tab ? 'ingredient_modal_add_to_prompt' : 'card_menu_add_to_prompt',
                    assetIndex: args.assetIndex,
                    assetQuery: args.assetQuery,
                  },
                }
              : {}),
          }),
          executeLive: async () =>
            (await runner.withSession((ctx) =>
              generation.attachIngredients(ctx, {
                filePaths: validatedPaths,
                assetIndex: args.assetIndex,
                assetQuery: args.assetQuery,
                tab: args.tab,
                sourceProjectName: args.sourceProjectName,
                searchQuery: args.searchQuery,
                frameSlot: args.frameSlot,
                clearExisting: args.clearExisting,
                acceptRightsDialog: args.acceptRightsDialog,
              }),
            )) as unknown as Record<string, unknown>,
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_ingredient_attach', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_generate',
    {
      title: 'Generate Image in Google Flow',
      description:
        '[MUTATING - HITL REQUIRED] Injects prompt into ProseMirror, triggers image generation under strict sequential quota/cooldown guardrails, waits for completion, and downloads outputs.',
      inputSchema: GenerateInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const res = await safety.runMutation({
          toolName: 'flow_generate',
          actionSummary: `Generate ${args.mediaType ?? 'image'} in Google Flow (${args.prompt.slice(0, 80)}${args.prompt.length > 80 ? '...' : ''})`,
          args,
          isGeneration: true,
          mediaType: args.mediaType ?? 'image',
          estimatedPoints: args.estimatedPoints ?? 0,
          promptForDedup: args.prompt,
          traceparent,
          dryRunResult: () => ({
            simulated: true,
            mediaType: args.mediaType ?? 'image',
            estimatedPoints: args.estimatedPoints ?? 0,
            promptChars: args.prompt.length,
            downloadDir: args.downloadDir ?? config.defaultDownloadDir,
          }),
          executeLive: ({ markGenerationDispatched }) =>
            runner.withSession((ctx) =>
              generation.generateImage(ctx, {
                prompt: args.prompt,
                mediaType: args.mediaType,
                waitForCompletion: args.waitForCompletion,
                timeoutSeconds: args.timeoutSeconds,
                downloadDir: args.downloadDir,
                fileNamePrefix: args.fileNamePrefix,
                onDispatched: (projectId, pts) => markGenerationDispatched(projectId, pts),
              }),
            ),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_generate', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_asset_download',
    {
      title: 'Download Google Flow Library Asset',
      description:
        '[MUTATING - HITL REQUIRED] Downloads a specific asset from the active Google Flow Library (original preview or server-side 1K/2K/4K upscale via native CDP download with 2PC staging).',
      inputSchema: AssetDownloadInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: IDEMPOTENT_MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const isProjectScope = args.scope === 'project';
        if (!isProjectScope && args.assetIndex === undefined && !args.assetQuery?.trim()) {
          throw new FlowError(
            'INVALID_INPUT',
            'Provide either scope="project", assetIndex (0-based library index), or assetQuery (substring of asset label) to download.',
          );
        }
        // Validate downloadDir early (even before preview/execution) to reject traversal/symlinks fail-closed
        const safeDir = resolveSafeDownloadDir(args.downloadDir, config.defaultDownloadDir);
        const isUpscale = !isProjectScope && Boolean(args.resolution && args.resolution !== 'original');
        const targetLabel = isProjectScope
          ? 'entire active project archive'
          : args.assetQuery
            ? `matching "${args.assetQuery}"`
            : `#${args.assetIndex}`;
        const res = await safety.runMutation({
          toolName: 'flow_asset_download',
          actionSummary: isProjectScope
            ? `Download full project archive to ${safeDir}`
            : `Download library asset ${targetLabel} (${args.resolution}) to ${safeDir}`,
          args,
          isUpscale,
          upscaleMeta: { assetIndex: args.assetIndex ?? null, resolution: args.resolution },
          traceparent,
          dryRunResult: () => ({
            simulated: true,
            scope: args.scope,
            assetIndex: args.assetIndex ?? null,
            assetQuery: args.assetQuery ?? null,
            resolution: args.resolution,
            downloadDir: safeDir,
          }),
          executeLive: () =>
            runner.withSession(async (ctx) => {
              if (isProjectScope) {
                return library.downloadProjectArchive(ctx, safeDir, args.fileNamePrefix ?? 'flow_project');
              }
              const resolved = await library.resolveAssetIndex(ctx, {
                assetIndex: args.assetIndex,
                assetQuery: args.assetQuery,
              });
              const prefix = args.fileNamePrefix ?? `flow_asset_${resolved.assetIndex}`;
              if (isUpscale && args.resolution && args.resolution !== 'original') {
                return library.downloadAssetWithUpscale(ctx, resolved.assetIndex, args.resolution, safeDir, prefix);
              }
              if (!resolved.src) {
                throw new FlowError('ASSET_NOT_FOUND', `Library asset #${resolved.assetIndex} has no src URL`);
              }
              return library.downloadAssetByUrl(ctx, resolved.src, safeDir, prefix);
            }),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_asset_download', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_circuit_reset',
    {
      title: 'Reset Safety Circuit Breaker',
      description:
        '[MUTATING - HITL REQUIRED] Manually resets the Circuit Breaker ONLY after the user has resolved the underlying rate limit, session redirect, or CAPTCHA in Chrome.',
      inputSchema: CircuitResetInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: IDEMPOTENT_MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const res = await safety.runMutation({
          toolName: 'flow_circuit_reset',
          actionSummary: `Reset Circuit Breaker (operator note: "${args.reason}")`,
          args,
          allowWhenCircuitOpen: true,
          traceparent,
          dryRunResult: () => ({ simulated: true, circuitReset: true }),
          executeLive: async () => ({
            circuitBreaker: safety.resetCircuitBreaker(),
          }),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_circuit_reset', traceparent);
      }
    },
  );

  // =========================================================================
  // v2.0 COHESIVE DOMAIN TOOLS (8) — Agent, Characters, Custom Tools, View,
  // Assets/Safe-Trash, Collections, Image Edit, Scenes
  // =========================================================================

  server.registerTool(
    'flow_agent_manage',
    {
      title: 'Manage Google Flow Agent (Settings, Memory & Chat)',
      description:
        '[READ/MUTATE HITL] Manages the Google Flow Agent inside the active project: inspect_settings (read-only), configure_settings (protects confirmBeforeGenerate="always"), memory_add, memory_delete, chat_send, and chat_respond_plan.',
      inputSchema: AgentManageInputSchema,
      outputSchema: FlexibleDomainOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        if (args.action === 'inspect_settings') {
          const result = await runner.withSession((ctx) => agentService.inspectSettings(ctx));
          store.appendAudit('flow_agent_manage', 'read', 'ok', { action: args.action }, Date.now(), {
            traceparent,
            l1RiskScore: result.l1MaxRisk,
          });
          return okResponse(result as unknown as Record<string, unknown>);
        }

        if (args.action === 'configure_settings' && args.confirmBeforeGenerate === 'never' && !config.allowAgentAutoGenerate) {
          throw new ActionUnauthorizedError(
            'Setting confirmBeforeGenerate="never" is blocked by safety policy. Set FLOW_ALLOW_AGENT_AUTO_GENERATE="true" in .env to explicitly override.',
          );
        }

        const res = await safety.runMutation({
          toolName: 'flow_agent_manage',
          actionSummary: `Flow Agent action "${args.action}"`,
          args,
          traceparent,
          dryRunResult: () => ({ simulated: true, action: args.action }),
          executeLive: () =>
            runner.withSession(async (ctx) => {
              if (args.action === 'configure_settings') {
                return agentService.configureSettings(ctx, {
                  confirmBeforeGenerate: args.confirmBeforeGenerate,
                  defaultImageModel: args.defaultImageModel,
                  defaultVideoModel: args.defaultVideoModel,
                });
              }
              if (args.action === 'memory_add') {
                return agentService.addMemory(ctx, args.memoryText ?? '');
              }
              if (args.action === 'memory_delete') {
                return agentService.deleteMemory(ctx, args.memoryIndex ?? 0);
              }
              if (args.action === 'chat_send') {
                return agentService.sendChatMessage(ctx, args.message ?? '', args.waitSeconds);
              }
              return agentService.respondToPlan(ctx, args.planDecision ?? 'reject');
            }),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_agent_manage', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_character_manage',
    {
      title: 'Manage Project Characters (Caracteres)',
      description:
        '[READ/MUTATE HITL] Lists, creates ("Crear personaje"), or moves characters to trash inside the active Google Flow project.',
      inputSchema: CharacterManageInputSchema,
      outputSchema: FlexibleDomainOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        if (args.action === 'list') {
          const result = await runner.withSession((ctx) => characterService.listCharacters(ctx));
          store.appendAudit('flow_character_manage', 'read', 'ok', { count: result.total }, Date.now(), {
            traceparent,
            l1RiskScore: result.l1MaxRisk,
          });
          return okResponse(result as unknown as Record<string, unknown>);
        }

        const validatedRefs =
          args.referenceImagePaths && args.referenceImagePaths.length > 0
            ? validateIngredientPaths(args.referenceImagePaths)
            : undefined;

        const res = await safety.runMutation({
          toolName: 'flow_character_manage',
          actionSummary: `Character action "${args.action}" (${args.name ?? args.characterQuery ?? `#${args.characterIndex ?? 0}`})`,
          args,
          traceparent,
          dryRunResult: () => ({ simulated: true, action: args.action, name: args.name ?? null }),
          executeLive: () =>
            runner.withSession(async (ctx) => {
              if (args.action === 'create') {
                return characterService.createCharacter(ctx, {
                  name: args.name ?? '',
                  description: args.description,
                  referenceImagePaths: validatedRefs,
                });
              }
              return characterService.deleteCharacterToTrash(ctx, {
                characterIndex: args.characterIndex,
                characterQuery: args.characterQuery,
              });
            }),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_character_manage', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_custom_tool_manage',
    {
      title: 'Manage Custom Tools ("Mis herramientas")',
      description:
        '[READ/MUTATE HITL] Lists, creates ("Crear nuevo"), and runs custom tools strictly inside the active project\'s "Mis herramientas" section (excluding Community & Templates).',
      inputSchema: CustomToolManageInputSchema,
      outputSchema: FlexibleDomainOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        if (args.action === 'list_my_tools') {
          const result = await runner.withSession((ctx) => customToolService.listMyTools(ctx));
          store.appendAudit('flow_custom_tool_manage', 'read', 'ok', { count: result.total }, Date.now(), {
            traceparent,
            l1RiskScore: result.l1MaxRisk,
          });
          return okResponse(result as unknown as Record<string, unknown>);
        }

        const isRun = args.action === 'run_tool';
        const res = await safety.runMutation({
          toolName: 'flow_custom_tool_manage',
          actionSummary: `Custom tool action "${args.action}" (${args.name ?? args.toolQuery ?? `#${args.toolIndex ?? 0}`})`,
          args,
          isGeneration: isRun,
          estimatedPoints: args.estimatedPoints ?? 0,
          promptForDedup: isRun ? args.inputText : undefined,
          traceparent,
          dryRunResult: () => ({ simulated: true, action: args.action, name: args.name ?? args.toolQuery ?? null }),
          executeLive: () =>
            runner.withSession(async (ctx) => {
              if (args.action === 'create_tool') {
                return customToolService.createTool(ctx, {
                  name: args.name ?? '',
                  description: args.description,
                  promptTemplate: args.promptTemplate ?? '',
                });
              }
              return customToolService.runTool(ctx, {
                toolIndex: args.toolIndex,
                toolQuery: args.toolQuery,
                inputText: args.inputText,
              });
            }),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_custom_tool_manage', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_view_configure',
    {
      title: 'Configure Project View Settings',
      description:
        '[MUTATING - HITL REQUIRED] Configures Google Flow project view settings (Cuadrícula/Lote, S/M/L, hoverSound, silentVideos, showTileDetails, clearPromptOnSubmit, objectDetection).',
      inputSchema: ViewConfigureInputSchema,
      outputSchema: MutationGateOutputSchema,
      annotations: IDEMPOTENT_MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        const res = await safety.runMutation({
          toolName: 'flow_view_configure',
          actionSummary: 'Update Google Flow project view settings',
          args,
          traceparent,
          dryRunResult: () => ({ simulated: true, viewSettings: args }),
          executeLive: () =>
            runner.withSession((ctx) =>
              workspaceService.configureView(ctx, {
                viewMode: args.viewMode,
                gridSize: args.gridSize,
                hoverSound: args.hoverSound,
                silentVideos: args.silentVideos,
                showTileDetails: args.showTileDetails,
                clearPromptOnSubmit: args.clearPromptOnSubmit,
                objectDetection: args.objectDetection,
              }),
            ),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_view_configure', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_asset_manage',
    {
      title: 'Manage Project Assets & Safe Trash',
      description:
        '[READ/MUTATE HITL] Manages project assets (favorite, unfavorite, reuse_prompt, add/remove collection, rename, move_to_trash) and safe Trash operations (list_trash, restore_from_trash, restore_all_trash). Permanent deletion is strictly excluded.',
      inputSchema: AssetManageInputSchema,
      outputSchema: FlexibleDomainOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        if (args.action === 'list_trash') {
          const result = await runner.withSession((ctx) =>
            workspaceService.manageAsset(ctx, { action: 'list_trash' }),
          );
          store.appendAudit('flow_asset_manage', 'read', 'ok', { action: 'list_trash' }, Date.now(), { traceparent });
          return okResponse(result);
        }

        const res = await safety.runMutation({
          toolName: 'flow_asset_manage',
          actionSummary: `Asset action "${args.action}" on asset #${args.assetIndex ?? 0}`,
          args,
          traceparent,
          dryRunResult: () => ({ simulated: true, action: args.action, assetIndex: args.assetIndex ?? 0 }),
          executeLive: () =>
            runner.withSession((ctx) =>
              workspaceService.manageAsset(ctx, {
                action: args.action,
                assetIndex: args.assetIndex,
                assetQuery: args.assetQuery,
                collectionName: args.collectionName,
                newName: args.newName,
              }),
            ),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_asset_manage', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_collection_manage',
    {
      title: 'Manage Project Library Collections',
      description:
        '[READ/MUTATE HITL] Lists or creates ("Nueva colección") collections inside the active Google Flow project Library.',
      inputSchema: CollectionManageInputSchema,
      outputSchema: FlexibleDomainOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        if (args.action === 'list') {
          const result = await runner.withSession((ctx) => workspaceService.listCollections(ctx));
          store.appendAudit('flow_collection_manage', 'read', 'ok', { count: result.total }, Date.now(), {
            traceparent,
            l1RiskScore: result.l1MaxRisk,
          });
          return okResponse(result as unknown as Record<string, unknown>);
        }

        const res = await safety.runMutation({
          toolName: 'flow_collection_manage',
          actionSummary: `Create collection "${args.name ?? ''}" in active project`,
          args,
          traceparent,
          dryRunResult: () => ({ simulated: true, action: 'create', name: args.name ?? null }),
          executeLive: () => runner.withSession((ctx) => workspaceService.createCollection(ctx, args.name ?? '')),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_collection_manage', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_image_edit',
    {
      title: 'Edit Image Asset in Google Flow Studio',
      description:
        '[READ/MUTATE HITL] Inspects image editor tools/detected objects or executes prompt-based editing, object-targeted editing, crop/reframe, and variant saving inside the active project.',
      inputSchema: ImageEditInputSchema,
      outputSchema: FlexibleDomainOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        if (args.action === 'inspect_editor') {
          const result = await runner.withSession((ctx) =>
            studioService.editImage(ctx, { action: 'inspect_editor' }),
          );
          store.appendAudit('flow_image_edit', 'read', 'ok', { action: 'inspect_editor' }, Date.now(), { traceparent });
          return okResponse(result);
        }

        const isGenEdit = args.action === 'edit_prompt' || args.action === 'edit_object';
        const res = await safety.runMutation({
          toolName: 'flow_image_edit',
          actionSummary: `Image edit action "${args.action}" on asset #${args.assetIndex ?? 0}`,
          args,
          isGeneration: isGenEdit,
          promptForDedup: isGenEdit ? args.instruction : undefined,
          traceparent,
          dryRunResult: () => ({ simulated: true, action: args.action, assetIndex: args.assetIndex ?? 0 }),
          executeLive: () =>
            runner.withSession((ctx) =>
              studioService.editImage(ctx, {
                action: args.action,
                assetIndex: args.assetIndex,
                instruction: args.instruction,
                objectLabel: args.objectLabel,
                aspectRatio: args.aspectRatio,
              }),
            ),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_image_edit', traceparent);
      }
    },
  );

  server.registerTool(
    'flow_scene_manage',
    {
      title: 'Manage Video Scenes ("Escenas")',
      description:
        '[READ/MUTATE HITL] Lists, creates ("Nueva escena"), opens, adds/extends clips, selects Frames mode, and exports video scenes inside the active project under video quota & points guardrails.',
      inputSchema: SceneManageInputSchema,
      outputSchema: FlexibleDomainOutputSchema,
      annotations: MUTATING_ANNOTATIONS,
    },
    async (args, extra) => {
      const traceparent = extractTraceparent(extra);
      try {
        if (args.action === 'list') {
          const result = await runner.withSession((ctx) => studioService.listScenes(ctx));
          store.appendAudit('flow_scene_manage', 'read', 'ok', { count: result.total }, Date.now(), {
            traceparent,
            l1RiskScore: result.l1MaxRisk,
          });
          return okResponse(result as unknown as Record<string, unknown>);
        }

        const isVideoGen = args.action === 'add_clip' || args.action === 'extend_clip';
        const res = await safety.runMutation({
          toolName: 'flow_scene_manage',
          actionSummary: `Scene action "${args.action}" (${args.sceneName ?? `#${args.sceneIndex ?? 0}`})`,
          args,
          isGeneration: isVideoGen,
          mediaType: isVideoGen ? 'video' : 'image',
          estimatedPoints: args.estimatedPoints ?? 0,
          promptForDedup: isVideoGen ? args.prompt : undefined,
          traceparent,
          dryRunResult: () => ({ simulated: true, action: args.action, sceneName: args.sceneName ?? null }),
          executeLive: () =>
            runner.withSession((ctx) =>
              studioService.manageScene(ctx, {
                action: args.action as 'create' | 'open' | 'add_clip' | 'extend_clip' | 'set_frames' | 'reorder_clips' | 'export_scene',
                sceneName: args.sceneName,
                sceneIndex: args.sceneIndex,
                prompt: args.prompt,
                clipIndex: args.clipIndex,
              }),
            ),
        });
        return okResponse(res);
      } catch (err) {
        return errResponse(err, store, 'flow_scene_manage', traceparent);
      }
    },
  );

  // =========================================================================
  // MCP RESOURCES (3) — Passive Read-Only State & Forensic Integrity
  // =========================================================================

  server.registerResource(
    'safety_status',
    'flow://safety/status',
    {
      title: 'Google Flow Safety Status',
      description: 'Read-only snapshot of Kill-Switch, Circuit Breaker, quotas, and recent generations.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify({
            ...safety.getSafetyStatus(),
            recentGenerations: store.getRecentGenerations(10),
          }),
        },
      ],
    }),
  );

  server.registerResource(
    'audit_chain_status',
    'flow://audit/chain-status',
    {
      title: 'Audit Hash Chain Integrity',
      description: 'Cryptographic SHA-256 verification status of the append-only SQLite audit_log.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(store.verifyAuditChain()),
        },
      ],
    }),
  );

  server.registerResource(
    'catalog_digest',
    'flow://catalog/digest',
    {
      title: 'MCP Tool Catalog Digest',
      description: 'Deterministic SHA-256 digest of registered MCP tools for anti-Rug-Pull & schema drift detection.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(computeToolCatalogDigest()),
        },
      ],
    }),
  );

  // =========================================================================
  // MCP PROMPTS (2) — Curated Safe Operational Workflows
  // =========================================================================

  server.registerPrompt(
    'flow_safe_generation_workflow',
    {
      title: 'Safe Google Flow Generation Workflow',
      description: 'Guides an operator through Read-Only inspection, Preview, MRTR human confirmation, and safe generation.',
      argsSchema: {
        objective: z.string().min(3).max(500).describe('Creative goal for the image generation'),
      },
    },
    ({ objective }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Execute a safe Google Flow workflow for objective: "${objective}".`,
              '1. Call flow_health_check and flow_project_inspect (READ-ONLY) to verify Chrome 9222, quotas, and active settings.',
              '2. If settings changes are needed, call flow_configure with confirm: false (PREVIEW) first.',
              '3. Call flow_generate with confirm: false (PREVIEW) to obtain mrtrState and check eligibility.',
              '4. Present the exact preview to the user and WAIT for explicit authorization + confirmationPassphrase before calling confirm: true.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'flow_incident_triage',
    {
      title: 'Google Flow Circuit Breaker & Incident Triage',
      description: 'Structured diagnostic checklist when the Circuit Breaker opens or CDP fails.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              'Triage a Google Flow MCP safety incident:',
              '1. Read flow_safety_status and resource flow://audit/chain-status to confirm Hash Chain integrity and inspect the Circuit Breaker signal.',
              '2. Call flow_health_check to check Chrome 9222 reachability and auth redirects.',
              '3. NEVER attempt to bypass CAPTCHA or rate limits. Instruct the user to resolve the issue manually in Chrome.',
              '4. Only after user confirmation, call flow_circuit_reset with confirm: false (PREVIEW), then confirm: true with user passphrase.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  return { server, store, safety, runner };
}

async function main() {
  const { server, store } = createFlowMcpServer();
  const transport = new StdioServerTransport();

  const cleanup = () => {
    globalProfileLease.releaseAll();
    try {
      store.close();
    } catch {
      // Ignore on exit
    }
  };

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  await server.connect(transport);
}

const isDirectRun =
  process.argv[1] && (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));
if (isDirectRun) {
  main().catch((err) => {
    console.error('[google-flow-mcp] Fatal startup error:', err);
    process.exit(1);
  });
}
