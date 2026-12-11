export type MediaType = 'image' | 'video';
export type ResolutionTier = '1K' | '4K';
export type ReasoningLevel = 'low' | 'medium' | 'high';
export type GenerationCount = 1 | 2 | 3 | 4;

export interface FlowGenerationConfig {
  mediaType?: MediaType;
  aspectRatio?: string;
  model?: string;
  resolution?: ResolutionTier;
  reasoning?: ReasoningLevel;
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
  agentModeActive: boolean | null;
  generateButtonEnabled: boolean;
  estimatedPointsText: string | null;
  settings: {
    mediaType: MediaType | null;
    aspectRatio: string | null;
    model: string | null;
    resolution: ResolutionTier | null;
    reasoning: ReasoningLevel | null;
    count: GenerationCount | null;
  };
  provenanceWrapped?: string;
  l1RiskScore?: number;
}

export interface FlowLibraryAsset {
  index: number;
  label: string;
  src: string | null;
  width: number | null;
  height: number | null;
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
