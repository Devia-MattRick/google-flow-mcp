import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function findRepoRoot(startDir: string): string {
  let current = startDir;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(current, 'package.json'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(startDir, '..', '..');
}

export const REPO_ROOT = findRepoRoot(__dirname);

export interface AppConfig {
  cdpUrl: string;
  chromeProfileDir: string;
  liveMutationsEnabled: boolean;
  actionConfirmationPassphrase: string;
  mrtrHmacSecret: string;
  hourlyGenerationLimit: number;
  dailyGenerationLimit: number;
  minCooldownMs: number;
  maxCooldownMs: number;
  minUpscaleCooldownMs?: number;
  maxUpscaleCooldownMs?: number;
  hourlyUpscaleLimit?: number;
  hourlyVideoLimit?: number;
  dailyVideoLimit?: number;
  minVideoCooldownMs?: number;
  maxVideoCooldownMs?: number;
  maxPointsPerAction?: number;
  dailyPointsLimit?: number;
  allowAgentAutoGenerate?: boolean;
  defaultDownloadDir: string;
  dbPath: string;
  selectorsPath: string;
  isTestEnv: boolean;
}

const DEFAULT_PASSPHRASE_PLACEHOLDER = 'CONFIGURA_TU_CONTRASENA_AQUI';
const EPHEMERAL_MRTR_SECRET = randomBytes(32).toString('hex');
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateCdpUrlLoopback(rawUrl: string, allowRemote = false): string {
  const normalized = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Invalid FLOW_CDP_URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol in FLOW_CDP_URL: '${parsed.protocol}'`);
  }
  if (!allowRemote && !ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `FLOW_CDP_URL host '${parsed.hostname}' blocked by Loopback-Strict anti-SSRF policy. Use 127.0.0.1/localhost or set FLOW_ALLOW_REMOTE_CDP=true.`,
    );
  }
  return normalized;
}

function loadDotEnvIfPresent(envPath: string): void {
  if (!existsSync(envPath)) return;
  const raw = readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function parseIntEnv(key: string, fallback: number, min: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

export function loadConfig(): AppConfig {
  if (process.env.NODE_ENV !== 'test') {
    loadDotEnvIfPresent(resolve(REPO_ROOT, '.env'));
  }

  const isTestEnv = process.env.NODE_ENV === 'test';
  const liveMutationsEnabled =
    !isTestEnv && String(process.env.FLOW_LIVE_MUTATIONS_ENABLED ?? 'false').toLowerCase() === 'true';

  const minCooldownMs = parseIntEnv('FLOW_MIN_COOLDOWN_MS', 10_000, 0);
  const maxCooldownMs = Math.max(minCooldownMs, parseIntEnv('FLOW_MAX_COOLDOWN_MS', 30_000, 0));
  const minUpscaleCooldownMs = parseIntEnv('FLOW_MIN_UPSCALE_COOLDOWN_MS', 18_000, 0);
  const maxUpscaleCooldownMs = Math.max(minUpscaleCooldownMs, parseIntEnv('FLOW_MAX_UPSCALE_COOLDOWN_MS', 38_000, 0));
  const hourlyUpscaleLimit = parseIntEnv('FLOW_HOURLY_UPSCALE_LIMIT', 10, 1);
  const hourlyVideoLimit = parseIntEnv('FLOW_HOURLY_VIDEO_LIMIT', 4, 1);
  const dailyVideoLimit = parseIntEnv('FLOW_DAILY_VIDEO_LIMIT', 12, 1);
  const minVideoCooldownMs = parseIntEnv('FLOW_MIN_VIDEO_COOLDOWN_MS', 25_000, 0);
  const maxVideoCooldownMs = Math.max(minVideoCooldownMs, parseIntEnv('FLOW_MAX_VIDEO_COOLDOWN_MS', 60_000, 0));
  const maxPointsPerAction = parseIntEnv('FLOW_MAX_POINTS_PER_ACTION', 60, 0);
  const dailyPointsLimit = parseIntEnv('FLOW_DAILY_POINTS_LIMIT', 250, 0);
  const allowAgentAutoGenerate =
    String(process.env.FLOW_ALLOW_AGENT_AUTO_GENERATE ?? 'false').toLowerCase() === 'true';

  const allowRemoteCdp = String(process.env.FLOW_ALLOW_REMOTE_CDP ?? 'false').toLowerCase() === 'true';
  const cdpUrl = validateCdpUrlLoopback(process.env.FLOW_CDP_URL ?? 'http://127.0.0.1:9222', allowRemoteCdp);
  const envMrtrSecret = process.env.FLOW_MRTR_HMAC_SECRET?.trim();
  const mrtrHmacSecret = envMrtrSecret && envMrtrSecret.length >= 16 ? envMrtrSecret : EPHEMERAL_MRTR_SECRET;

  return {
    cdpUrl,
    chromeProfileDir: process.env.FLOW_CHROME_PROFILE_DIR ?? join(homedir(), '.chrome-debug-profile'),
    liveMutationsEnabled,
    actionConfirmationPassphrase: process.env.FLOW_ACTION_CONFIRMATION_PASSPHRASE ?? DEFAULT_PASSPHRASE_PLACEHOLDER,
    mrtrHmacSecret,
    hourlyGenerationLimit: parseIntEnv('FLOW_HOURLY_GENERATION_LIMIT', 10, 1),
    dailyGenerationLimit: parseIntEnv('FLOW_DAILY_GENERATION_LIMIT', 40, 1),
    minCooldownMs,
    maxCooldownMs,
    minUpscaleCooldownMs,
    maxUpscaleCooldownMs,
    hourlyUpscaleLimit,
    hourlyVideoLimit,
    dailyVideoLimit,
    minVideoCooldownMs,
    maxVideoCooldownMs,
    maxPointsPerAction,
    dailyPointsLimit,
    allowAgentAutoGenerate,
    defaultDownloadDir: process.env.FLOW_DEFAULT_DOWNLOAD_DIR ?? resolve(REPO_ROOT, 'downloads'),
    dbPath: process.env.FLOW_DB_PATH ?? resolve(REPO_ROOT, 'data', 'flow-safety.sqlite'),
    selectorsPath: process.env.FLOW_SELECTORS_PATH ?? resolve(REPO_ROOT, 'config', 'selectors.json'),
    isTestEnv,
  };
}

export function isPassphraseConfigured(passphrase: string): boolean {
  return Boolean(passphrase && passphrase.trim().length >= 6 && passphrase !== DEFAULT_PASSPHRASE_PLACEHOLDER);
}
