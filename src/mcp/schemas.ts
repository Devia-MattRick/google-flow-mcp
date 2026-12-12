import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';

export const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const MUTATING_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const IDEMPOTENT_MUTATING_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const mutationAuthFields = {
  confirm: z
    .boolean()
    .optional()
    .default(false)
    .describe('Must be false for Preview (default), or true ONLY after explicit user authorization.'),
  mrtrState: z
    .string()
    .optional()
    .describe('Cryptographic MRTR token returned by the preview call (required when confirm=true).'),
  confirmationPassphrase: z
    .string()
    .optional()
    .describe('Secret passphrase provided directly by the user (required when confirm=true).'),
};

// =========================================================================
// STRICT INPUT SCHEMAS (additionalProperties: false)
// =========================================================================

export const EmptyStrictInputSchema = z.object({}).strict();

export const LibraryListInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional().default(20),
    offset: z.number().int().min(0).optional().default(0),
    includeUrls: z.boolean().optional().default(true),
    section: z.enum(['all', 'characters', 'scenes', 'library', 'tools', 'trash']).optional(),
    mediaTypeFilter: z.enum(['all', 'image', 'video', 'collection', 'scene', 'character']).optional(),
    searchQuery: z.string().min(1).max(120).optional(),
    favoritesOnly: z.boolean().optional(),
    sortBy: z.enum(['newest', 'oldest']).optional(),
    scrollPages: z.number().int().min(0).max(5).optional(),
  })
  .strict();

export const ProjectSelectOrCreateInputSchema = z
  .object({
    mode: z.enum(['select', 'create']),
    projectId: z.string().min(1).max(128).optional(),
    projectName: z.string().min(1).max(120).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const ProjectRenameInputSchema = z
  .object({
    newTitle: z.string().min(1).max(120),
    ...mutationAuthFields,
  })
  .strict();

export const ConfigureInputSchema = z
  .object({
    mediaType: z.enum(['image', 'video']).optional(),
    videoMode: z.enum(['frames', 'ingredients']).optional(),
    aspectRatio: z.string().min(1).max(20).optional(),
    model: z.string().min(1).max(80).optional(),
    resolution: z.enum(['360p', '720p', '1080p', '1K', '2K', '4K']).optional(),
    reasoning: z.enum(['low', 'medium', 'high']).optional(),
    durationSeconds: z.number().int().min(3).max(15).optional(),
    count: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
    agentMode: z.boolean().optional(),
    ...mutationAuthFields,
  })
  .strict();

export const IngredientAttachInputSchema = z
  .object({
    filePaths: z
      .array(z.string().min(1))
      .min(1)
      .max(4)
      .optional()
      .describe('Local reference media paths (.png/.jpg/.webp/.mp4/.mov/.webm/.mp3/.wav/.m4a) to upload via pure CDP FileChooser.'),
    assetIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of an existing asset in the active Google Flow project library to attach.'),
    assetQuery: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Optional substring to match an existing library asset inside the "+ Añadir ingredientes" picker modal.'),
    tab: z
      .enum(['all', 'images', 'videos', 'voices', 'characters', 'avatars', 'uploads'])
      .optional()
      .describe('Ingredient picker tab inside "+ Añadir ingredientes" modal.'),
    sourceProjectName: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Optional source project name for cross-project ingredient selection.'),
    searchQuery: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Search text to type into the modal "Buscar recursos" input.'),
    frameSlot: z.enum(['ingredient', 'start_frame', 'end_frame']).optional(),
    clearExisting: z.boolean().optional(),
    acceptRightsDialog: z
      .boolean()
      .optional()
      .default(true)
      .describe('Automatically accept Google Flow image rights confirmation dialog if shown (default: true).'),
    ...mutationAuthFields,
  })
  .strict();

export const GenerateInputSchema = z
  .object({
    prompt: z.string().min(3).max(8000),
    mediaType: z.enum(['image', 'video']).optional(),
    estimatedPoints: z.number().int().min(0).max(500).optional(),
    waitForCompletion: z.boolean().optional().default(true),
    timeoutSeconds: z.number().int().min(15).max(600).optional().default(120),
    downloadDir: z.string().optional(),
    fileNamePrefix: z.string().max(80).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const AssetDownloadInputSchema = z
  .object({
    scope: z.enum(['asset', 'project']).optional().default('asset'),
    assetIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of the asset in the active Google Flow project library.'),
    assetQuery: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Optional substring to match a library asset by its semantic label.'),
    resolution: z
      .enum(['original', '360p', '720p', '1080p', '1K', '2K', '4K'])
      .optional()
      .default('original')
      .describe('Download resolution: "original" (instant CDP/fetch) or server-side upscale/format.'),
    downloadDir: z.string().optional(),
    fileNamePrefix: z.string().max(80).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const CircuitResetInputSchema = z
  .object({
    reason: z.string().min(3).max(200),
    ...mutationAuthFields,
  })
  .strict();

// =========================================================================
// NEW v2.0 COHESIVE DOMAIN TOOL INPUT SCHEMAS (8)
// =========================================================================

export const AgentManageInputSchema = z
  .object({
    action: z.enum([
      'inspect_settings',
      'configure_settings',
      'memory_add',
      'memory_delete',
      'chat_send',
      'chat_respond_plan',
    ]),
    confirmBeforeGenerate: z.enum(['always', 'never']).optional(),
    defaultImageModel: z.string().min(1).max(80).optional(),
    defaultVideoModel: z.string().min(1).max(80).optional(),
    memoryText: z.string().min(1).max(1000).optional(),
    memoryIndex: z.number().int().min(0).optional(),
    message: z.string().min(1).max(4000).optional(),
    waitSeconds: z.number().int().min(1).max(45).optional(),
    planDecision: z.enum(['approve', 'reject']).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const CharacterManageInputSchema = z
  .object({
    action: z.enum(['list', 'create', 'delete_to_trash']),
    name: z.string().min(1).max(120).optional(),
    description: z.string().min(1).max(2000).optional(),
    referenceImagePaths: z.array(z.string().min(1)).max(4).optional(),
    characterIndex: z.number().int().min(0).optional(),
    characterQuery: z.string().min(1).max(120).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const CustomToolManageInputSchema = z
  .object({
    action: z.enum(['list_my_tools', 'create_tool', 'run_tool']),
    name: z.string().min(1).max(120).optional(),
    description: z.string().min(1).max(1000).optional(),
    promptTemplate: z.string().min(1).max(4000).optional(),
    toolIndex: z.number().int().min(0).optional(),
    toolQuery: z.string().min(1).max(120).optional(),
    inputText: z.string().min(1).max(4000).optional(),
    estimatedPoints: z.number().int().min(0).max(500).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const ViewConfigureInputSchema = z
  .object({
    viewMode: z.enum(['grid', 'batch']).optional(),
    gridSize: z.enum(['S', 'M', 'L']).optional(),
    hoverSound: z.boolean().optional(),
    silentVideos: z.boolean().optional(),
    showTileDetails: z.boolean().optional(),
    clearPromptOnSubmit: z.boolean().optional(),
    objectDetection: z.boolean().optional(),
    ...mutationAuthFields,
  })
  .strict();

export const AssetManageInputSchema = z
  .object({
    action: z.enum([
      'favorite',
      'unfavorite',
      'reuse_prompt',
      'add_to_collection',
      'remove_from_collection',
      'rename',
      'move_to_trash',
      'list_trash',
      'restore_from_trash',
      'restore_all_trash',
    ]),
    assetIndex: z.number().int().min(0).optional(),
    assetQuery: z.string().min(1).max(120).optional(),
    collectionName: z.string().min(1).max(120).optional(),
    newName: z.string().min(1).max(120).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const CollectionManageInputSchema = z
  .object({
    action: z.enum(['list', 'create']),
    name: z.string().min(1).max(120).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const ImageEditInputSchema = z
  .object({
    action: z.enum(['inspect_editor', 'edit_prompt', 'edit_object', 'crop_reframe', 'save_variant']),
    assetIndex: z.number().int().min(0).optional(),
    instruction: z.string().min(1).max(2000).optional(),
    objectLabel: z.string().min(1).max(120).optional(),
    aspectRatio: z.string().min(1).max(20).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const SceneManageInputSchema = z
  .object({
    action: z.enum(['list', 'create', 'open', 'add_clip', 'extend_clip', 'set_frames', 'reorder_clips', 'export_scene']),
    sceneName: z.string().min(1).max(120).optional(),
    sceneIndex: z.number().int().min(0).optional(),
    prompt: z.string().min(1).max(4000).optional(),
    clipIndex: z.number().int().min(0).optional(),
    estimatedPoints: z.number().int().min(0).max(500).optional(),
    ...mutationAuthFields,
  })
  .strict();

// =========================================================================
// OUTPUT SCHEMAS (MCP 2026-07-28 return-shape compliance)
// =========================================================================

const QuotaSnapshotSchema = z.object({
  hourlyUsed: z.number(),
  hourlyLimit: z.number(),
  hourlyRemaining: z.number(),
  dailyUsed: z.number(),
  dailyLimit: z.number(),
  dailyRemaining: z.number(),
  lastGenerationAt: z.number().nullable(),
});

const CircuitBreakerSchema = z.object({
  isOpen: z.boolean(),
  reason: z.string().nullable(),
  openedAt: z.number().nullable(),
  lastSignal: z.string().nullable(),
});

const AuditChainSchema = z.object({
  valid: z.boolean(),
  checkedCount: z.number(),
  brokenAtSeq: z.number().nullable(),
  reason: z.string().nullable(),
});

export const HealthCheckOutputSchema = z.object({
  cdpReachable: z.boolean(),
  cdpUrl: z.string(),
  totalOpenPages: z.number().optional(),
  flowTabFound: z.boolean().optional(),
  flowTabTitle: z.string().nullable().optional(),
  flowTabTitleProvenance: z.string().nullable().optional(),
  l1RiskScore: z.number().optional(),
  flowTabUrl: z.string().nullable().optional(),
  authRedirectDetected: z.boolean().optional(),
  error: z.string().optional(),
  circuitBreaker: CircuitBreakerSchema,
  quota: QuotaSnapshotSchema,
  liveMutationsEnabled: z.boolean(),
});

export const SafetyStatusOutputSchema = z.object({
  liveMutationsEnabled: z.boolean(),
  passphraseConfigured: z.boolean(),
  allowAgentAutoGenerate: z.boolean().optional(),
  quota: QuotaSnapshotSchema,
  videoQuota: z
    .object({
      hourlyUsed: z.number(),
      hourlyLimit: z.number(),
      hourlyRemaining: z.number(),
      dailyUsed: z.number(),
      dailyLimit: z.number(),
      dailyRemaining: z.number(),
      lastVideoAt: z.number().nullable(),
    })
    .optional(),
  pointsBudget: z
    .object({
      dailySpent: z.number(),
      dailyLimit: z.number(),
      dailyRemaining: z.number(),
      maxPointsPerAction: z.number(),
    })
    .optional(),
  upscaleQuota: z
    .object({
      hourlyUsed: z.number(),
      hourlyLimit: z.number(),
      hourlyRemaining: z.number(),
      lastUpscaleAt: z.number().nullable(),
    })
    .optional(),
  circuitBreaker: CircuitBreakerSchema,
  auditChain: AuditChainSchema,
  cooldownRangeMs: z.object({ min: z.number(), max: z.number() }),
  videoCooldownRangeMs: z.object({ min: z.number(), max: z.number() }).optional(),
  upscaleCooldownRangeMs: z.object({ min: z.number(), max: z.number() }).optional(),
  recentAudit: z.array(z.record(z.string(), z.unknown())),
});

export const ProjectInspectOutputSchema = z.object({
  projectId: z.string().nullable(),
  title: z.string(),
  url: z.string(),
  language: z.string(),
  activeSection: z.enum(['all', 'characters', 'scenes', 'library', 'tools', 'trash']).optional(),
  agentModeActive: z.boolean().nullable(),
  generateButtonEnabled: z.boolean(),
  estimatedPointsText: z.string().nullable(),
  estimatedPointsValue: z.number().nullable().optional(),
  attachedIngredientsCount: z.number().optional(),
  activeFiltersCount: z.number().optional(),
  promptTextPreview: z.string().nullable().optional(),
  settings: z.object({
    mediaType: z.enum(['image', 'video']).nullable(),
    videoMode: z.enum(['frames', 'ingredients']).nullable().optional(),
    aspectRatio: z.string().nullable(),
    model: z.string().nullable(),
    resolution: z.enum(['360p', '720p', '1080p', '1K', '2K', '4K']).nullable(),
    reasoning: z.enum(['low', 'medium', 'high']).nullable(),
    durationSeconds: z.number().nullable().optional(),
    count: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).nullable(),
  }),
  l1RiskScore: z.number().optional(),
  provenanceWrapped: z.string().optional(),
});

export const ProjectListOutputSchema = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      url: z.string(),
    }),
  ),
  l1MaxRisk: z.number(),
  provenanceWrapped: z.string(),
});

export const LibraryListOutputSchema = z.object({
  assets: z.array(
    z.object({
      index: z.number(),
      label: z.string(),
      mediaType: z.enum(['image', 'video', 'collection', 'scene', 'character']).optional(),
      src: z.string().nullable(),
      posterSrc: z.string().nullable().optional(),
      width: z.number().nullable(),
      height: z.number().nullable(),
      durationText: z.string().nullable().optional(),
      resolutionBadge: z.string().nullable().optional(),
      isFavorite: z.boolean().optional(),
    }),
  ),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
  hasMore: z.boolean(),
  l1MaxRisk: z.number(),
  provenanceWrapped: z.string(),
});

export const FlexibleDomainOutputSchema = z.looseObject({});

export const MutationGateOutputSchema = z.object({
  mode: z.enum(['PREVIEW', 'DRY_RUN_SIMULATED', 'LIVE_EXECUTED']),
  toolName: z.string().optional(),
  actionSummary: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  mrtrState: z.string().optional(),
  expiresInSeconds: z.number().optional(),
  liveMutationsEnabled: z.boolean().optional(),
  killSwitchActive: z.boolean().optional(),
  message: z.string().optional(),
  instructions: z.string().optional(),
  eligibility: z
    .object({
      allowed: z.boolean(),
      warnings: z.array(z.string()),
    })
    .optional(),
  quota: QuotaSnapshotSchema.optional(),
  circuitBreaker: CircuitBreakerSchema.optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

// =========================================================================
// CANONICAL TOOL MANIFEST & ANTI-RUG-PULL DIGEST
// =========================================================================

export const TOOL_CATALOG_NAMES = [
  'flow_health_check',
  'flow_safety_status',
  'flow_project_inspect',
  'flow_project_list',
  'flow_library_list',
  'flow_project_select_or_create',
  'flow_project_rename',
  'flow_configure',
  'flow_ingredient_attach',
  'flow_generate',
  'flow_asset_download',
  'flow_circuit_reset',
  'flow_agent_manage',
  'flow_character_manage',
  'flow_custom_tool_manage',
  'flow_view_configure',
  'flow_asset_manage',
  'flow_collection_manage',
  'flow_image_edit',
  'flow_scene_manage',
] as const;

export function computeToolCatalogDigest(): {
  toolCount: number;
  tools: readonly string[];
  sha256: string;
} {
  const canonical = [...TOOL_CATALOG_NAMES].sort().join('|');
  const sha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return {
    toolCount: TOOL_CATALOG_NAMES.length,
    tools: TOOL_CATALOG_NAMES,
    sha256,
  };
}
