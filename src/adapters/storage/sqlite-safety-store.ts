import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  AuditChainVerificationResult,
  AuditLogEntry,
  CircuitBreakerState,
  GenerationHistoryRecord,
} from '../../domain/models/index.js';

export interface AuditMetaInput {
  ahash?: string | null;
  traceparent?: string | null;
  l1RiskScore?: number | null;
}

const GENESIS_HASH = 'GENESIS';

function computeAuditRecordHash(input: {
  seq: number;
  createdAt: number;
  prevHash: string;
  toolName: string;
  mode: string;
  outcome: string;
  ahash: string | null;
  detailsJson: string;
}): string {
  const canonical = [
    String(input.seq),
    String(input.createdAt),
    input.prevHash,
    input.toolName,
    input.mode,
    input.outcome,
    input.ahash ?? '',
    input.detailsJson,
  ].join('|');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface GenerationRecordInput {
  projectId: string | null;
  promptHash: string;
  promptNorm: string;
  configJson: string;
  mediaType?: 'image' | 'video';
  pointsCost?: number;
  status?: 'dispatched' | 'completed' | 'failed';
}

export class SqliteSafetyStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const dir = dirname(dbPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mrtr_consumed_nonces (
        nonce TEXT PRIMARY KEY,
        consumed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS generation_history (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        prompt_hash TEXT NOT NULL,
        prompt_norm TEXT NOT NULL,
        config_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'completed',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_generation_history_created_at
        ON generation_history(created_at);

      CREATE TABLE IF NOT EXISTS circuit_breaker_state (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        is_open INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        opened_at INTEGER,
        last_signal TEXT
      );

      INSERT OR IGNORE INTO circuit_breaker_state (id, is_open, reason, opened_at, last_signal)
      VALUES (1, 0, NULL, NULL, NULL);

      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        seq INTEGER,
        tool_name TEXT NOT NULL,
        mode TEXT NOT NULL,
        outcome TEXT NOT NULL,
        details_json TEXT NOT NULL,
        ahash TEXT,
        traceparent TEXT,
        l1_risk_score INTEGER,
        prev_hash TEXT,
        record_hash TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_log_created_at
        ON audit_log(created_at);

      CREATE TABLE IF NOT EXISTS upscale_history (
        id TEXT PRIMARY KEY,
        asset_index INTEGER,
        resolution TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_upscale_history_created_at
        ON upscale_history(created_at);
    `);

    // Idempotent migration for existing SQLite databases created before `status`, `media_type`, `points_cost` existed
    const columns = this.db.prepare('PRAGMA table_info(generation_history)').all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'status')) {
      this.db.exec(`ALTER TABLE generation_history ADD COLUMN status TEXT NOT NULL DEFAULT 'completed';`);
    }
    if (!columns.some((c) => c.name === 'media_type')) {
      this.db.exec(`ALTER TABLE generation_history ADD COLUMN media_type TEXT NOT NULL DEFAULT 'image';`);
    }
    if (!columns.some((c) => c.name === 'points_cost')) {
      this.db.exec(`ALTER TABLE generation_history ADD COLUMN points_cost INTEGER NOT NULL DEFAULT 0;`);
    }

    // Idempotent migration for audit_log Hash Chain columns
    const auditCols = new Set(
      (this.db.prepare('PRAGMA table_info(audit_log)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!auditCols.has('seq')) this.db.exec('ALTER TABLE audit_log ADD COLUMN seq INTEGER;');
    if (!auditCols.has('ahash')) this.db.exec('ALTER TABLE audit_log ADD COLUMN ahash TEXT;');
    if (!auditCols.has('traceparent')) this.db.exec('ALTER TABLE audit_log ADD COLUMN traceparent TEXT;');
    if (!auditCols.has('l1_risk_score')) this.db.exec('ALTER TABLE audit_log ADD COLUMN l1_risk_score INTEGER;');
    if (!auditCols.has('prev_hash')) this.db.exec('ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;');
    if (!auditCols.has('record_hash')) this.db.exec('ALTER TABLE audit_log ADD COLUMN record_hash TEXT;');

    this.db.exec('CREATE INDEX IF NOT EXISTS idx_audit_log_seq ON audit_log(seq);');
    this.backfillLegacyAuditChain();
  }

  private backfillLegacyAuditChain(): void {
    const unchained = this.db
      .prepare(
        'SELECT id, tool_name, mode, outcome, details_json, ahash, created_at FROM audit_log WHERE record_hash IS NULL ORDER BY created_at ASC, rowid ASC',
      )
      .all() as Array<{
      id: string;
      tool_name: string;
      mode: string;
      outcome: string;
      details_json: string;
      ahash: string | null;
      created_at: number;
    }>;

    if (unchained.length === 0) return;

    const last = this.db
      .prepare('SELECT seq, record_hash FROM audit_log WHERE record_hash IS NOT NULL ORDER BY seq DESC LIMIT 1')
      .get() as { seq: number; record_hash: string } | undefined;

    let seq = last?.seq ?? 0;
    let prevHash = last?.record_hash ?? GENESIS_HASH;
    const updateStmt = this.db.prepare('UPDATE audit_log SET seq = ?, prev_hash = ?, record_hash = ? WHERE id = ?');

    for (const row of unchained) {
      seq += 1;
      const recordHash = computeAuditRecordHash({
        seq,
        createdAt: row.created_at,
        prevHash,
        toolName: row.tool_name,
        mode: row.mode,
        outcome: row.outcome,
        ahash: row.ahash,
        detailsJson: row.details_json,
      });
      updateStmt.run(seq, prevHash, recordHash, row.id);
      prevHash = recordHash;
    }
  }

  /**
   * Atomically consumes a single-use MRTR nonce. Returns false if already consumed (replay).
   */
  public consumeNonce(nonce: string, nowMs = Date.now()): boolean {
    try {
      const stmt = this.db.prepare(
        'INSERT INTO mrtr_consumed_nonces (nonce, consumed_at) VALUES (?, ?)',
      );
      stmt.run(nonce, nowMs);
      return true;
    } catch {
      return false;
    }
  }

  public purgeExpiredNonces(olderThanMs: number): number {
    const stmt = this.db.prepare('DELETE FROM mrtr_consumed_nonces WHERE consumed_at < ?');
    const result = stmt.run(olderThanMs);
    return Number(result.changes ?? 0);
  }

  public recordGeneration(input: GenerationRecordInput, nowMs = Date.now()): string {
    const id = randomUUID();
    const status = input.status ?? 'completed';
    const mediaType = input.mediaType ?? 'image';
    const pointsCost = Math.max(0, Math.round(input.pointsCost ?? 0));
    const stmt = this.db.prepare(`
      INSERT INTO generation_history (id, project_id, prompt_hash, prompt_norm, config_json, media_type, points_cost, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(id, input.projectId, input.promptHash, input.promptNorm, input.configJson, mediaType, pointsCost, status, nowMs);
    return id;
  }

  public updateGenerationStatus(
    id: string,
    status: 'dispatched' | 'completed' | 'failed',
    projectId?: string | null,
  ): void {
    if (projectId !== undefined) {
      this.db
        .prepare('UPDATE generation_history SET status = ?, project_id = COALESCE(?, project_id) WHERE id = ?')
        .run(status, projectId, id);
    } else {
      this.db.prepare('UPDATE generation_history SET status = ? WHERE id = ?').run(status, id);
    }
  }

  public countGenerationsSince(sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM generation_history WHERE created_at >= ?')
      .get(sinceMs) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public getLastGenerationAt(): number | null {
    const row = this.db
      .prepare('SELECT MAX(created_at) as last_at FROM generation_history')
      .get() as { last_at: number | null } | undefined;
    return row?.last_at ?? null;
  }

  public countGenerationsByMediaSince(mediaType: 'image' | 'video', sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM generation_history WHERE media_type = ? AND created_at >= ?')
      .get(mediaType, sinceMs) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public getLastGenerationByMediaAt(mediaType: 'image' | 'video'): number | null {
    const row = this.db
      .prepare('SELECT MAX(created_at) as last_at FROM generation_history WHERE media_type = ?')
      .get(mediaType) as { last_at: number | null } | undefined;
    return row?.last_at ?? null;
  }

  public sumPointsSpentSince(sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(points_cost), 0) as total FROM generation_history WHERE created_at >= ?')
      .get(sinceMs) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  public recordUpscale(
    input: { assetIndex?: number | null; resolution: string },
    nowMs = Date.now(),
  ): string {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO upscale_history (id, asset_index, resolution, created_at) VALUES (?, ?, ?, ?)')
      .run(id, input.assetIndex ?? null, input.resolution, nowMs);
    return id;
  }

  public countUpscalesSince(sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as cnt FROM upscale_history WHERE created_at >= ?')
      .get(sinceMs) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public getLastUpscaleAt(): number | null {
    const row = this.db
      .prepare('SELECT MAX(created_at) as last_at FROM upscale_history')
      .get() as { last_at: number | null } | undefined;
    return row?.last_at ?? null;
  }

  public getRecentPrompts(sinceMs: number): Array<{ promptNorm: string; createdAt: number }> {
    const rows = this.db
      .prepare('SELECT prompt_norm, created_at FROM generation_history WHERE created_at >= ? ORDER BY created_at DESC LIMIT 30')
      .all(sinceMs) as Array<{ prompt_norm: string; created_at: number }>;
    return rows.map((r) => ({ promptNorm: r.prompt_norm, createdAt: r.created_at }));
  }

  public getCircuitBreakerState(): CircuitBreakerState {
    const row = this.db
      .prepare('SELECT is_open, reason, opened_at, last_signal FROM circuit_breaker_state WHERE id = 1')
      .get() as
      | { is_open: number; reason: string | null; opened_at: number | null; last_signal: string | null }
      | undefined;
    return {
      isOpen: Boolean(row?.is_open),
      reason: row?.reason ?? null,
      openedAt: row?.opened_at ?? null,
      lastSignal: row?.last_signal ?? null,
    };
  }

  public openCircuitBreaker(reason: string, signal: string, nowMs = Date.now()): CircuitBreakerState {
    this.db
      .prepare(
        'UPDATE circuit_breaker_state SET is_open = 1, reason = ?, opened_at = ?, last_signal = ? WHERE id = 1',
      )
      .run(reason, nowMs, signal);
    return this.getCircuitBreakerState();
  }

  public resetCircuitBreaker(): CircuitBreakerState {
    this.db
      .prepare(
        'UPDATE circuit_breaker_state SET is_open = 0, reason = NULL, opened_at = NULL, last_signal = NULL WHERE id = 1',
      )
      .run();
    return this.getCircuitBreakerState();
  }

  public getGenerationById(id: string): GenerationHistoryRecord | null {
    const row = this.db
      .prepare('SELECT id, project_id, prompt_hash, status, created_at FROM generation_history WHERE id = ?')
      .get(id) as
      | { id: string; project_id: string | null; prompt_hash: string; status: GenerationHistoryRecord['status']; created_at: number }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      promptHash: row.prompt_hash,
      status: row.status,
      createdAt: row.created_at,
    };
  }

  public getRecentGenerations(limit = 10): GenerationHistoryRecord[] {
    const rows = this.db
      .prepare('SELECT id, project_id, prompt_hash, status, created_at FROM generation_history ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string;
      project_id: string | null;
      prompt_hash: string;
      status: GenerationHistoryRecord['status'];
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      promptHash: r.prompt_hash,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  public appendAudit(
    toolName: string,
    mode: AuditLogEntry['mode'],
    outcome: AuditLogEntry['outcome'],
    details: Record<string, unknown>,
    nowMs = Date.now(),
    meta?: AuditMetaInput,
  ): void {
    const detailsJson = JSON.stringify(details);
    const ahash = meta?.ahash ?? null;
    const traceparent = meta?.traceparent ?? null;
    const l1RiskScore = meta?.l1RiskScore ?? null;

    const last = this.db
      .prepare('SELECT seq, record_hash FROM audit_log WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1')
      .get() as { seq: number; record_hash: string } | undefined;

    const seq = (last?.seq ?? 0) + 1;
    const prevHash = last?.record_hash ?? GENESIS_HASH;
    const recordHash = computeAuditRecordHash({
      seq,
      createdAt: nowMs,
      prevHash,
      toolName,
      mode,
      outcome,
      ahash,
      detailsJson,
    });

    this.db
      .prepare(
        `INSERT INTO audit_log (id, seq, tool_name, mode, outcome, details_json, ahash, traceparent, l1_risk_score, prev_hash, record_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        seq,
        toolName,
        mode,
        outcome,
        detailsJson,
        ahash,
        traceparent,
        l1RiskScore,
        prevHash,
        recordHash,
        nowMs,
      );
  }

  public verifyAuditChain(): AuditChainVerificationResult {
    const rows = this.db
      .prepare(
        `SELECT seq, tool_name, mode, outcome, details_json, ahash, prev_hash, record_hash, created_at
         FROM audit_log ORDER BY seq ASC, rowid ASC`,
      )
      .all() as Array<{
      seq: number | null;
      tool_name: string;
      mode: string;
      outcome: string;
      details_json: string;
      ahash: string | null;
      prev_hash: string | null;
      record_hash: string | null;
      created_at: number;
    }>;

    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 1;

    for (const row of rows) {
      if (row.seq !== expectedSeq) {
        return {
          valid: false,
          checkedCount: expectedSeq - 1,
          brokenAtSeq: row.seq ?? expectedSeq,
          reason: `Sequence gap or mismatch: expected seq ${expectedSeq}, found ${row.seq}`,
        };
      }
      if (row.prev_hash !== expectedPrev) {
        return {
          valid: false,
          checkedCount: expectedSeq - 1,
          brokenAtSeq: row.seq,
          reason: `Broken prev_hash link at seq ${row.seq}`,
        };
      }
      const recomputed = computeAuditRecordHash({
        seq: row.seq,
        createdAt: row.created_at,
        prevHash: row.prev_hash,
        toolName: row.tool_name,
        mode: row.mode,
        outcome: row.outcome,
        ahash: row.ahash,
        detailsJson: row.details_json,
      });
      if (row.record_hash !== recomputed) {
        return {
          valid: false,
          checkedCount: expectedSeq - 1,
          brokenAtSeq: row.seq,
          reason: `Record hash tampered at seq ${row.seq}`,
        };
      }
      expectedPrev = row.record_hash;
      expectedSeq += 1;
    }

    return {
      valid: true,
      checkedCount: rows.length,
      brokenAtSeq: null,
      reason: null,
    };
  }

  public getRecentAudit(limit = 20): AuditLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, seq, tool_name, mode, outcome, details_json, ahash, traceparent, l1_risk_score, prev_hash, record_hash, created_at
         FROM audit_log ORDER BY seq DESC, created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      seq: number;
      tool_name: string;
      mode: AuditLogEntry['mode'];
      outcome: AuditLogEntry['outcome'];
      details_json: string;
      ahash: string | null;
      traceparent: string | null;
      l1_risk_score: number | null;
      prev_hash: string;
      record_hash: string;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      toolName: r.tool_name,
      mode: r.mode,
      outcome: r.outcome,
      details: JSON.parse(r.details_json) as Record<string, unknown>,
      ahash: r.ahash ?? null,
      traceparent: r.traceparent ?? null,
      l1RiskScore: r.l1_risk_score ?? null,
      prevHash: r.prev_hash,
      recordHash: r.record_hash,
      createdAt: r.created_at,
    }));
  }

  /**
   * Exposed strictly for forensic tamper-detection testing in air-gapped suites.
   */
  public getRawDatabaseForTest(): DatabaseSync {
    if (process.env.NODE_ENV !== 'test') {
      throw new Error('Raw database handle is only available in NODE_ENV=test');
    }
    return this.db;
  }

  public close(): void {
    this.db.close();
  }
}
