export type MediaType = 'image' | 'video';
export type VideoSubMode = 'frames' | 'ingredients';
export type ResolutionTier = '360p' | '720p' | '1080p' | '1K' | '2K' | '4K';
export type ReasoningLevel = 'low' | 'medium' | 'high';
export type GenerationCount = 1 | 2 | 3 | 4;
export type ProjectSection = 'all' | 'characters' | 'scenes' | 'library' | 'tools' | 'trash';
export type LibraryCardType = 'image' | 'video' | 'collection' | 'scene' | 'character';

export interface FlowGenerationConfig {
  mediaType?: MediaType;
  videoMode?: VideoSubMode;
  aspectRatio?: string;
  model?: string;
  resolution?: ResolutionTier;
  reasoning?: ReasoningLevel;
  durationSeconds?: number;
  count?: GenerationCount;
  agentMode?: boolean;
}

export interface FlowProjectSummary {
  id: string;
  title: string;
  url: string;
}

export interface FlowProjectInspection {
  projectId: string | null;
  title: string;
  url: string;
  language: string;
  activeSection?: ProjectSection;
  agentModeActive: boolean | null;
  generateButtonEnabled: boolean;
  estimatedPointsText: string | null;
  estimatedPointsValue?: number | null;
  attachedIngredientsCount?: number;
  activeFiltersCount?: number;
  promptTextPreview?: string | null;
  settings: {
    mediaType: MediaType | null;
    videoMode?: VideoSubMode | null;
    aspectRatio: string | null;
    model: string | null;
    resolution: ResolutionTier | null;
    reasoning: ReasoningLevel | null;
    durationSeconds?: number | null;
    count: GenerationCount | null;
  };
  provenanceWrapped?: string;
  l1RiskScore?: number;
}

export interface FlowLibraryAsset {
  index: number;
  label: string;
  mediaType?: LibraryCardType;
  src: string | null;
  posterSrc?: string | null;
  width: number | null;
  height: number | null;
  durationText?: string | null;
  resolutionBadge?: string | null;
  isFavorite?: boolean;
}

export interface VideoQuotaSnapshot {
  hourlyUsed: number;
  hourlyLimit: number;
  hourlyRemaining: number;
  dailyUsed: number;
  dailyLimit: number;
  dailyRemaining: number;
  lastVideoAt: number | null;
}

export interface PointsBudgetSnapshot {
  dailySpent: number;
  dailyLimit: number;
  dailyRemaining: number;
  maxPointsPerAction: number;
}

export interface FlowAgentMemoryItem {
  index: number;
  text: string;
}

export interface FlowAgentSettings {
  confirmBeforeGenerate: 'always' | 'never' | null;
  defaultImageSummary: string | null;
  defaultVideoSummary: string | null;
  memories: FlowAgentMemoryItem[];
  l1MaxRisk: number;
  provenanceWrapped: string;
}

export interface FlowCharacterSummary {
  index: number;
  name: string;
  thumbnailSrc: string | null;
}

export interface FlowCustomToolSummary {
  index: number;
  name: string;
  description: string | null;
  url: string | null;
}

export interface FlowViewSettings {
  viewMode?: 'grid' | 'batch';
  gridSize?: 'S' | 'M' | 'L';
  hoverSound?: boolean;
  silentVideos?: boolean;
  showTileDetails?: boolean;
  clearPromptOnSubmit?: boolean;
  objectDetection?: boolean;
}

export interface FlowCollectionSummary {
  index: number;
  name: string;
  itemCountText: string | null;
}

export interface FlowSceneSummary {
  index: number;
  name: string;
  durationText: string | null;
  thumbnailSrc: string | null;
}

export interface MRTRTokenPayload {
  nonce: string;
  genTime: number;
  exp: number;
  ahash: string;
  toolName: string;
}

export interface CircuitBreakerState {
  isOpen: boolean;
  reason: string | null;
  openedAt: number | null;
  lastSignal: string | null;
}

export interface QuotaSnapshot {
  hourlyUsed: number;
  hourlyLimit: number;
  hourlyRemaining: number;
  dailyUsed: number;
  dailyLimit: number;
  dailyRemaining: number;
  lastGenerationAt: number | null;
}

export interface AuditLogEntry {
  id: string;
  seq: number;
  toolName: string;
  mode: 'read' | 'preview' | 'dry_run' | 'live';
  outcome: 'ok' | 'blocked' | 'error';
  details: Record<string, unknown>;
  ahash: string | null;
  traceparent: string | null;
  l1RiskScore: number | null;
  prevHash: string;
  recordHash: string;
  createdAt: number;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtSeq: number | null;
  reason: string | null;
}

export interface L1RiskAssessment {
  score: number;
  mode: 'none' | 'indirect' | 'direct' | 'hybrid';
  flagged: boolean;
  matchedSignals: string[];
}

export interface GenerationHistoryRecord {
  id: string;
  projectId: string | null;
  promptHash: string;
  status: 'dispatched' | 'completed' | 'failed';
  createdAt: number;
}

export interface MutationAuthArgs {
  confirm?: boolean;
  mrtrState?: string;
  confirmationPassphrase?: string;
}

export interface MutationPreviewResponse {
  mode: 'PREVIEW';
  toolName: string;
  actionSummary: string;
  parameters: Record<string, unknown>;
  mrtrState: string;
  expiresInSeconds: number;
  liveMutationsEnabled: boolean;
  quota: QuotaSnapshot;
  circuitBreaker: CircuitBreakerState;
  eligibility: {
    allowed: boolean;
    warnings: string[];
  };
  instructions: string;
}
