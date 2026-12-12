import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../../config/env.js';
import { isPassphraseConfigured } from '../../config/env.js';
import {
  ActionUnauthorizedError,
  CircuitOpenError,
  DuplicatePromptError,
  QuotaExceededError,
} from '../errors/index.js';
import type {
  CircuitBreakerState,
  MutationAuthArgs,
  MutationPreviewResponse,
  PointsBudgetSnapshot,
  QuotaSnapshot,
  VideoQuotaSnapshot,
} from '../models/index.js';
import { MRTREngine } from './mrtr-engine.js';
import { BiomimeticPacer } from './biomimetic-pacer.js';
import type { SqliteSafetyStore } from '../../adapters/storage/sqlite-safety-store.js';

export function normalizePrompt(prompt: string): string {
  return prompt
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes Sørensen-Dice bigram similarity in [0, 1].
 */
export function sorensenDiceSimilarity(a: string, b: string): number {
  const normA = normalizePrompt(a);
  const normB = normalizePrompt(b);
  if (!normA && !normB) return 1;
  if (normA.length < 2 || normB.length < 2) {
    return normA === normB ? 1 : 0;
  }

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < normA.length - 1; i++) {
    const bg = normA.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }

  let intersection = 0;
  for (let i = 0; i < normB.length - 1; i++) {
    const bg = normB.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      bigramsA.set(bg, count - 1);
      intersection++;
    }
  }

  return (2 * intersection) / (normA.length - 1 + (normB.length - 1));
}

/**
 * Extracts an explicit slide/scene marker (e.g. "slide 01", "diapositiva 2", "01 / 06")
 * so multi-slide carousels sharing style boilerplate are not falsely blocked as spam loops.
 */
export function extractSlideMarker(prompt: string): string | null {
  const norm = normalizePrompt(prompt);
  const slideMatch = norm.match(/\b(?:slide|diapositiva|escena|scene|frame)\s*#?\s*0*(\d{1,2})\b/i);
  if (slideMatch?.[1]) {
    return `slide:${Number.parseInt(slideMatch[1], 10)}`;
  }
  const pageMatch = norm.match(/\b0*(\d{1,2})\s*\/\s*0*(\d{1,2})\b/);
  if (pageMatch?.[1] && pageMatch?.[2]) {
    return `page:${Number.parseInt(pageMatch[1], 10)}/${Number.parseInt(pageMatch[2], 10)}`;
  }
  return null;
}

export function resolveDedupThreshold(promptA: string, promptB: string): number {
  const markerA = extractSlideMarker(promptA);
  const markerB = extractSlideMarker(promptB);
  if (markerA && markerB && markerA !== markerB) {
    return 0.96;
  }
  return 0.85;
}

export interface MutationExecutionHelpers {
  markGenerationDispatched: (projectId?: string | null, pointsCost?: number) => void;
}

export interface MutationGateOptions {
  toolName: string;
  actionSummary: string;
  args: Record<string, unknown> & MutationAuthArgs;
  isGeneration?: boolean;
  mediaType?: 'image' | 'video';
  estimatedPoints?: number;
  isUpscale?: boolean;
  upscaleMeta?: { assetIndex?: number | null; resolution?: string };
  promptForDedup?: string;
  allowWhenCircuitOpen?: boolean;
  traceparent?: string | null;
  dryRunResult: () => Record<string, unknown>;
  executeLive: (helpers: MutationExecutionHelpers) => Promise<Record<string, unknown>>;
}

export class SafetyEngine {
  private readonly mrtr = new MRTREngine();
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: AppConfig,
    private readonly store: SqliteSafetyStore,
    public readonly pacer: BiomimeticPacer = new BiomimeticPacer(config.isTestEnv),
  ) {}

  public getQuotaSnapshot(nowMs = Date.now()): QuotaSnapshot {
    const hourAgo = nowMs - 60 * 60 * 1000;
    const dayAgo = nowMs - 24 * 60 * 60 * 1000;
    const hourlyUsed = this.store.countGenerationsSince(hourAgo);
    const dailyUsed = this.store.countGenerationsSince(dayAgo);

    return {
      hourlyUsed,
      hourlyLimit: this.config.hourlyGenerationLimit,
      hourlyRemaining: Math.max(0, this.config.hourlyGenerationLimit - hourlyUsed),
      dailyUsed,
      dailyLimit: this.config.dailyGenerationLimit,
      dailyRemaining: Math.max(0, this.config.dailyGenerationLimit - dailyUsed),
      lastGenerationAt: this.store.getLastGenerationAt(),
    };
  }

  public getCircuitBreakerState(): CircuitBreakerState {
    return this.store.getCircuitBreakerState();
  }

  public tripCircuitBreaker(reason: string, signal: string): CircuitBreakerState {
    const state = this.store.openCircuitBreaker(reason, signal);
    this.store.appendAudit('circuit_breaker', 'live', 'blocked', { reason, signal });
    return state;
  }

  public resetCircuitBreaker(): CircuitBreakerState {
    const state = this.store.resetCircuitBreaker();
    this.store.appendAudit('flow_circuit_reset', 'live', 'ok', { reset: true });
    return state;
  }

  public getUpscaleQuotaSnapshot(nowMs = Date.now()): {
    hourlyUsed: number;
    hourlyLimit: number;
    hourlyRemaining: number;
    lastUpscaleAt: number | null;
  } {
    const hourAgo = nowMs - 60 * 60 * 1000;
    const hourlyUsed = this.store.countUpscalesSince(hourAgo);
    const hourlyLimit = this.config.hourlyUpscaleLimit ?? 10;
    return {
      hourlyUsed,
      hourlyLimit,
      hourlyRemaining: Math.max(0, hourlyLimit - hourlyUsed),
      lastUpscaleAt: this.store.getLastUpscaleAt(),
    };
  }

  public getVideoQuotaSnapshot(nowMs = Date.now()): VideoQuotaSnapshot {
    const hourAgo = nowMs - 60 * 60 * 1000;
    const dayAgo = nowMs - 24 * 60 * 60 * 1000;
    const hourlyUsed = this.store.countGenerationsByMediaSince('video', hourAgo);
    const dailyUsed = this.store.countGenerationsByMediaSince('video', dayAgo);
    const hourlyLimit = this.config.hourlyVideoLimit ?? 4;
    const dailyLimit = this.config.dailyVideoLimit ?? 12;

    return {
      hourlyUsed,
      hourlyLimit,
      hourlyRemaining: Math.max(0, hourlyLimit - hourlyUsed),
      dailyUsed,
      dailyLimit,
      dailyRemaining: Math.max(0, dailyLimit - dailyUsed),
      lastVideoAt: this.store.getLastGenerationByMediaAt('video'),
    };
  }

  public getPointsBudgetSnapshot(nowMs = Date.now()): PointsBudgetSnapshot {
    const dayAgo = nowMs - 24 * 60 * 60 * 1000;
    const dailySpent = this.store.sumPointsSpentSince(dayAgo);
    const dailyLimit = this.config.dailyPointsLimit ?? 250;
    const maxPointsPerAction = this.config.maxPointsPerAction ?? 60;
    return {
      dailySpent,
      dailyLimit,
      dailyRemaining: Math.max(0, dailyLimit - dailySpent),
      maxPointsPerAction,
    };
  }

  public assertPointsBudget(estimatedPoints: number, nowMs = Date.now()): void {
    if (!Number.isFinite(estimatedPoints) || estimatedPoints <= 0) return;
    const budget = this.getPointsBudgetSnapshot(nowMs);
    if (budget.maxPointsPerAction > 0 && estimatedPoints > budget.maxPointsPerAction) {
      throw new QuotaExceededError(
        `Action estimated cost (${estimatedPoints} points) exceeds FLOW_MAX_POINTS_PER_ACTION (${budget.maxPointsPerAction}).`,
        { pointsBudget: budget, estimatedPoints },
      );
    }
    if (budget.dailyLimit > 0 && budget.dailySpent + estimatedPoints > budget.dailyLimit) {
      throw new QuotaExceededError(
        `Daily Google One points budget would be exceeded (${budget.dailySpent} + ${estimatedPoints} > ${budget.dailyLimit}).`,
        { pointsBudget: budget, estimatedPoints },
      );
    }
  }

  public getSafetyStatus(): Record<string, unknown> {
    return {
      liveMutationsEnabled: this.config.liveMutationsEnabled,
      passphraseConfigured: isPassphraseConfigured(this.config.actionConfirmationPassphrase),
      allowAgentAutoGenerate: this.config.allowAgentAutoGenerate ?? false,
      quota: this.getQuotaSnapshot(),
      videoQuota: this.getVideoQuotaSnapshot(),
      pointsBudget: this.getPointsBudgetSnapshot(),
      upscaleQuota: this.getUpscaleQuotaSnapshot(),
      circuitBreaker: this.getCircuitBreakerState(),
      auditChain: this.store.verifyAuditChain(),
      cooldownRangeMs: {
        min: this.config.minCooldownMs,
        max: this.config.maxCooldownMs,
      },
      videoCooldownRangeMs: {
        min: this.config.minVideoCooldownMs ?? 25_000,
        max: this.config.maxVideoCooldownMs ?? 60_000,
      },
      upscaleCooldownRangeMs: {
        min: this.config.minUpscaleCooldownMs ?? 18_000,
        max: this.config.maxUpscaleCooldownMs ?? 38_000,
      },
      recentAudit: this.store.getRecentAudit(10),
    };
  }

  private verifyPassphrase(provided: string | undefined): void {
    const expected = this.config.actionConfirmationPassphrase;
    if (!isPassphraseConfigured(expected)) {
      throw new ActionUnauthorizedError(
        'FLOW_ACTION_CONFIRMATION_PASSPHRASE is not configured or still uses the default placeholder in .env.',
      );
    }
    if (!provided || typeof provided !== 'string') {
      throw new ActionUnauthorizedError(
        'Missing confirmationPassphrase. You must ask the user for the secret confirmation passphrase before executing mutations.',
      );
    }
    const providedBuf = Buffer.from(provided, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      throw new ActionUnauthorizedError('Invalid confirmationPassphrase.');
    }
  }

  private assertQuotaAndDedup(
    promptForDedup?: string,
    mediaType: 'image' | 'video' = 'image',
    estimatedPoints = 0,
    nowMs = Date.now(),
  ): void {
    const quota = this.getQuotaSnapshot(nowMs);
    if (quota.hourlyRemaining <= 0) {
      throw new QuotaExceededError(
        `Hourly generation quota reached (${quota.hourlyUsed}/${quota.hourlyLimit}). Wait before generating again.`,
        { quota },
      );
    }
    if (quota.dailyRemaining <= 0) {
      throw new QuotaExceededError(
        `Daily generation quota reached (${quota.dailyUsed}/${quota.dailyLimit}). Wait until tomorrow.`,
        { quota },
      );
    }

    if (mediaType === 'video') {
      const videoQuota = this.getVideoQuotaSnapshot(nowMs);
      if (videoQuota.hourlyRemaining <= 0) {
        throw new QuotaExceededError(
          `Hourly video generation quota reached (${videoQuota.hourlyUsed}/${videoQuota.hourlyLimit}).`,
          { videoQuota },
        );
      }
      if (videoQuota.dailyRemaining <= 0) {
        throw new QuotaExceededError(
          `Daily video generation quota reached (${videoQuota.dailyUsed}/${videoQuota.dailyLimit}).`,
          { videoQuota },
        );
      }
    }

    if (estimatedPoints > 0) {
      this.assertPointsBudget(estimatedPoints, nowMs);
    }

    if (promptForDedup) {
      const fifteenMinAgo = nowMs - 15 * 60 * 1000;
      const recent = this.store.getRecentPrompts(fifteenMinAgo);
      for (const item of recent) {
        const similarity = sorensenDiceSimilarity(promptForDedup, item.promptNorm);
        const threshold = resolveDedupThreshold(promptForDedup, item.promptNorm);
        if (similarity >= threshold) {
          throw new DuplicatePromptError(
            `Prompt blocked by anti-spam deduplication (${Math.round(similarity * 100)}% similar to a prompt sent in the last 15 minutes; threshold ${Math.round(threshold * 100)}%).`,
            { similarity, threshold },
          );
        }
      }
    }
  }

  private assertUpscaleQuota(nowMs = Date.now()): void {
    const upscaleQuota = this.getUpscaleQuotaSnapshot(nowMs);
    if (upscaleQuota.hourlyRemaining <= 0) {
      throw new QuotaExceededError(
        `Hourly upscale quota reached (${upscaleQuota.hourlyUsed}/${upscaleQuota.hourlyLimit}). Space out 2K/4K downloads individually to avoid reCAPTCHA blocks.`,
        { upscaleQuota },
      );
    }
  }

  /**
   * Serializes mutating operations so at most 1 mutation runs at a time.
   */
  private enqueueSequential<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private checkEligibility(
    isGeneration?: boolean,
    promptForDedup?: string,
    isUpscale?: boolean,
    mediaType: 'image' | 'video' = 'image',
    estimatedPoints = 0,
    nowMs = Date.now(),
  ): {
    allowed: boolean;
    warnings: string[];
  } {
    const warnings: string[] = [];
    if (!isPassphraseConfigured(this.config.actionConfirmationPassphrase)) {
      warnings.push('FLOW_ACTION_CONFIRMATION_PASSPHRASE is not configured in .env.');
    }
    if (isGeneration) {
      const quota = this.getQuotaSnapshot(nowMs);
      if (quota.hourlyRemaining <= 0) {
        warnings.push(`Hourly generation quota reached (${quota.hourlyUsed}/${quota.hourlyLimit}).`);
      }
      if (quota.dailyRemaining <= 0) {
        warnings.push(`Daily generation quota reached (${quota.dailyUsed}/${quota.dailyLimit}).`);
      }
      if (mediaType === 'video') {
        const videoQuota = this.getVideoQuotaSnapshot(nowMs);
        if (videoQuota.hourlyRemaining <= 0) {
          warnings.push(`Hourly video quota reached (${videoQuota.hourlyUsed}/${videoQuota.hourlyLimit}).`);
        }
        if (videoQuota.dailyRemaining <= 0) {
          warnings.push(`Daily video quota reached (${videoQuota.dailyUsed}/${videoQuota.dailyLimit}).`);
        }
      }
      if (estimatedPoints > 0) {
        const budget = this.getPointsBudgetSnapshot(nowMs);
        if (budget.maxPointsPerAction > 0 && estimatedPoints > budget.maxPointsPerAction) {
          warnings.push(`Estimated cost (${estimatedPoints} pts) exceeds FLOW_MAX_POINTS_PER_ACTION (${budget.maxPointsPerAction}).`);
        }
        if (budget.dailyLimit > 0 && budget.dailySpent + estimatedPoints > budget.dailyLimit) {
          warnings.push(`Daily points budget would be exceeded (${budget.dailySpent} + ${estimatedPoints} > ${budget.dailyLimit}).`);
        }
      }
      if (promptForDedup) {
        const fifteenMinAgo = nowMs - 15 * 60 * 1000;
        const recent = this.store.getRecentPrompts(fifteenMinAgo);
        for (const item of recent) {
          const similarity = sorensenDiceSimilarity(promptForDedup, item.promptNorm);
          const threshold = resolveDedupThreshold(promptForDedup, item.promptNorm);
          if (similarity >= threshold) {
            warnings.push(
              `Prompt would be blocked by anti-spam deduplication (${Math.round(similarity * 100)}% similar to a recent prompt; threshold ${Math.round(threshold * 100)}%).`,
            );
            break;
          }
        }
      }
    }
    if (isUpscale) {
      const upscaleQuota = this.getUpscaleQuotaSnapshot(nowMs);
      if (upscaleQuota.hourlyRemaining <= 0) {
        warnings.push(`Hourly upscale quota reached (${upscaleQuota.hourlyUsed}/${upscaleQuota.hourlyLimit}).`);
      }
    }
    return { allowed: warnings.length === 0, warnings };
  }

  public async runMutation(options: MutationGateOptions): Promise<Record<string, unknown>> {
    const {
      toolName,
      actionSummary,
      args,
      isGeneration,
      mediaType = 'image',
      estimatedPoints = 0,
      isUpscale,
      upscaleMeta,
      promptForDedup,
      allowWhenCircuitOpen,
      traceparent,
    } = options;
    const ahash = this.mrtr.calculateArgsHash(args);

    // 1. Circuit breaker check
    const circuit = this.store.getCircuitBreakerState();
    if (circuit.isOpen && !allowWhenCircuitOpen) {
      this.store.appendAudit(
        toolName,
        args.confirm === true ? 'live' : 'preview',
        'blocked',
        { reason: circuit.reason },
        Date.now(),
        { ahash, traceparent },
      );
      throw new CircuitOpenError(
        `Circuit Breaker is OPEN: ${circuit.reason ?? 'Safety signal detected'}. Resolve the issue manually in Chrome and call flow_circuit_reset.`,
        { circuit },
      );
    }

    // Strip control fields for clean display
    const cleanParams: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (k !== 'confirm' && k !== 'confirmationPassphrase' && k !== 'mrtrState' && v !== undefined) {
        cleanParams[k] = v;
      }
    }

    // 2. Preview phase (confirm !== true)
    if (args.confirm !== true) {
      const mrtrState = this.mrtr.createRequestState(toolName, args, this.config.mrtrHmacSecret);
      const eligibility = this.checkEligibility(isGeneration, promptForDedup, isUpscale, mediaType, estimatedPoints);
      this.store.appendAudit(
        toolName,
        'preview',
        'ok',
        { parameters: cleanParams, eligibility },
        Date.now(),
        { ahash, traceparent },
      );

      const preview: MutationPreviewResponse = {
        mode: 'PREVIEW',
        toolName,
        actionSummary,
        parameters: cleanParams,
        mrtrState,
        expiresInSeconds: 300,
        liveMutationsEnabled: this.config.liveMutationsEnabled,
        quota: this.getQuotaSnapshot(),
        circuitBreaker: circuit,
        eligibility,
        instructions:
          'Present this preview to the user. To execute, request the confirmationPassphrase and call this tool again with confirm: true, the exact same parameters, mrtrState, and confirmationPassphrase.',
      };
      return preview as unknown as Record<string, unknown>;
    }

    // 3. Execution phase: strictly serialized
    return this.enqueueSequential(async () => {
      // Re-check circuit inside lock
      const liveCircuit = this.store.getCircuitBreakerState();
      if (liveCircuit.isOpen && !allowWhenCircuitOpen) {
        throw new CircuitOpenError(
          `Circuit Breaker is OPEN: ${liveCircuit.reason ?? 'Safety signal detected'}.`,
          { circuit: liveCircuit },
        );
      }

      // Verify passphrase (audit-log failures without recording the secret)
      try {
        this.verifyPassphrase(args.confirmationPassphrase);
      } catch (err) {
        this.store.appendAudit(
          toolName,
          'live',
          'blocked',
          { reason: err instanceof Error ? err.message : 'Passphrase verification failed' },
          Date.now(),
          { ahash, traceparent },
        );
        throw err;
      }

      // Check quotas & dedup BEFORE consuming the single-use MRTR nonce
      if (isGeneration) {
        this.assertQuotaAndDedup(promptForDedup, mediaType, estimatedPoints);
      }
      if (isUpscale) {
        this.assertUpscaleQuota();
      }

      // Periodically purge nonces older than 24h to prevent unbounded SQLite growth
      this.store.purgeExpiredNonces(Date.now() - 24 * 60 * 60 * 1000);

      // Verify MRTR token with dedicated HMAC secret & consume nonce atomically
      const mrtrCheck = this.mrtr.verifyRequestState(
        args.mrtrState ?? '',
        toolName,
        args,
        this.config.mrtrHmacSecret,
        (nonce) => this.store.consumeNonce(nonce),
      );
      if (!mrtrCheck.valid) {
        this.store.appendAudit(
          toolName,
          'live',
          'blocked',
          { reason: mrtrCheck.reason },
          Date.now(),
          { ahash, traceparent },
        );
        throw new ActionUnauthorizedError(mrtrCheck.reason ?? 'Invalid MRTR token');
      }

      // 4. Master Kill-Switch check
      if (!this.config.liveMutationsEnabled) {
        const simulated = options.dryRunResult();
        this.store.appendAudit(
          toolName,
          'dry_run',
          'ok',
          { parameters: cleanParams },
          Date.now(),
          { ahash, traceparent },
        );
        return {
          mode: 'DRY_RUN_SIMULATED',
          killSwitchActive: true,
          message:
            'FLOW_LIVE_MUTATIONS_ENABLED is "false". Action was authorized and validated but simulated safely without touching Google Flow.',
          result: simulated,
        };
      }

      // 5. Biomimetic cooldown before live generation or server-side upscale
      if (isGeneration) {
        if (mediaType === 'video') {
          await this.pacer.waitCooldownIfNeeded(
            this.store.getLastGenerationByMediaAt('video') ?? this.store.getLastGenerationAt(),
            this.config.minVideoCooldownMs ?? 25_000,
            this.config.maxVideoCooldownMs ?? 60_000,
          );
        } else {
          await this.pacer.waitCooldownIfNeeded(
            this.store.getLastGenerationAt(),
            this.config.minCooldownMs,
            this.config.maxCooldownMs,
          );
        }
      }
      if (isUpscale) {
        await this.pacer.waitCooldownIfNeeded(
          this.store.getLastUpscaleAt(),
          this.config.minUpscaleCooldownMs ?? 18_000,
          this.config.maxUpscaleCooldownMs ?? 38_000,
        );
      }

      let generationRecordId: string | null = null;
      const markGenerationDispatched = (projectId: string | null = null, pointsCost = estimatedPoints): void => {
        if (!isGeneration || !promptForDedup || generationRecordId) return;
        const norm = normalizePrompt(promptForDedup);
        const hash = createHash('sha256').update(norm, 'utf8').digest('hex');
        generationRecordId = this.store.recordGeneration({
          projectId,
          promptHash: hash,
          promptNorm: norm,
          configJson: JSON.stringify(cleanParams),
          mediaType,
          pointsCost,
          status: 'dispatched',
        });
      };

      try {
        const result = await options.executeLive({ markGenerationDispatched });

        if (isGeneration && promptForDedup) {
          const resolvedProjectId = typeof result.projectId === 'string' ? result.projectId : null;
          const resolvedPoints = typeof result.pointsCost === 'number' ? result.pointsCost : estimatedPoints;
          if (generationRecordId) {
            const finalStatus = result.waited === false ? 'dispatched' : 'completed';
            this.store.updateGenerationStatus(generationRecordId, finalStatus, resolvedProjectId);
          } else {
            const norm = normalizePrompt(promptForDedup);
            const hash = createHash('sha256').update(norm, 'utf8').digest('hex');
            generationRecordId = this.store.recordGeneration({
              projectId: resolvedProjectId,
              promptHash: hash,
              promptNorm: norm,
              configJson: JSON.stringify(cleanParams),
              mediaType,
              pointsCost: resolvedPoints,
              status: result.waited === false ? 'dispatched' : 'completed',
            });
          }
        }

        if (isUpscale) {
          this.store.recordUpscale({
            assetIndex: upscaleMeta?.assetIndex ?? null,
            resolution: upscaleMeta?.resolution ?? '2K',
          });
        }

        const enrichedResult = generationRecordId ? { generationId: generationRecordId, ...result } : result;
        this.store.appendAudit(
          toolName,
          'live',
          'ok',
          { parameters: cleanParams, ...(generationRecordId ? { generationId: generationRecordId } : {}) },
          Date.now(),
          { ahash, traceparent },
        );
        return {
          mode: 'LIVE_EXECUTED',
          result: enrichedResult,
          quota: this.getQuotaSnapshot(),
        };
      } catch (err) {
        if (generationRecordId) {
          this.store.updateGenerationStatus(generationRecordId, 'failed');
        }
        this.store.appendAudit(
          toolName,
          'live',
          'error',
          { error: err instanceof Error ? err.message : String(err) },
          Date.now(),
          { ahash, traceparent },
        );
        throw err;
      }
    });
  }
}
