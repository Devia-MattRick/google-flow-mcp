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
    aspectRatio: z.string().min(1).max(20).optional(),
    model: z.string().min(1).max(80).optional(),
    resolution: z.enum(['1K', '4K']).optional(),
    reasoning: z.enum(['low', 'medium', 'high']).optional(),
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
      .describe('Local reference image paths (.png/.jpg/.webp) to upload as Ingredients via pure CDP FileChooser.'),
    assetIndex: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Zero-based index of an existing asset in the active Google Flow project library to attach via "Añadir a la petición" / "Add to prompt".'),
    assetQuery: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('Optional substring to match an existing library asset inside the "+ Añadir ingredientes" picker modal.'),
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
    waitForCompletion: z.boolean().optional().default(true),
    timeoutSeconds: z.number().int().min(15).max(240).optional().default(120),
    downloadDir: z.string().optional(),
    fileNamePrefix: z.string().max(80).optional(),
    ...mutationAuthFields,
  })
  .strict();

export const AssetDownloadInputSchema = z
  .object({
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
      .describe('Optional substring to match a library asset by its semantic label (safer than assetIndex when new assets shift positions).'),
    resolution: z
      .enum(['original', '1K', '2K', '4K'])
      .optional()
      .default('original')
      .describe('Download resolution: "original" (instant CDP/fetch) or "1K"/"2K"/"4K" (native Flow upscale download with biomimetic cooldown).'),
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
  quota: QuotaSnapshotSchema,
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
  upscaleCooldownRangeMs: z.object({ min: z.number(), max: z.number() }).optional(),
  recentAudit: z.array(z.record(z.string(), z.unknown())),
});

export const ProjectInspectOutputSchema = z.object({
  projectId: z.string().nullable(),
  title: z.string(),
  url: z.string(),
  language: z.string(),
  agentModeActive: z.boolean().nullable(),
  generateButtonEnabled: z.boolean(),
  estimatedPointsText: z.string().nullable(),
  settings: z.object({
    mediaType: z.enum(['image', 'video']).nullable(),
    aspectRatio: z.string().nullable(),
    model: z.string().nullable(),
    resolution: z.enum(['1K', '4K']).nullable(),
    reasoning: z.enum(['low', 'medium', 'high']).nullable(),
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
      src: z.string().nullable(),
      width: z.number().nullable(),
      height: z.number().nullable(),
    }),
  ),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
  hasMore: z.boolean(),
  l1MaxRisk: z.number(),
  provenanceWrapped: z.string(),
});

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
