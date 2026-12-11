/**
 * Mutual Request Tamper Resistance (MRTR, SEP-2322) Cryptographic Engine
 *
 * Implements RFC 8785-style canonical argument hashing, compact HMAC-SHA256
 * requestState token issuance/verification, TTL enforcement, and single-use
 * nonce consumption for replay-attack prevention.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { MRTRTokenPayload } from '../models/index.js';

const EXCLUDED_ARG_KEYS = new Set(['confirm', 'confirmationPassphrase', 'mrtrState']);

export function canonicalizeValue(val: unknown): unknown {
  if (val === null || val === undefined) {
    return null;
  }
  if (Array.isArray(val)) {
    return val.map((item) => canonicalizeValue(item));
  }
  if (typeof val === 'object') {
    const sortedObj: Record<string, unknown> = {};
    const keys = Object.keys(val as Record<string, unknown>)
      .filter((k) => !EXCLUDED_ARG_KEYS.has(k))
      .sort();

    for (const k of keys) {
      const v = (val as Record<string, unknown>)[k];
      if (v !== undefined) {
        sortedObj[k] = canonicalizeValue(v);
      }
    }
    return sortedObj;
  }
  return val;
}

export class MRTREngine {
  public canonicalizeArgs(args: Record<string, unknown>): string {
    return JSON.stringify(canonicalizeValue(args));
  }

  public calculateArgsHash(args: Record<string, unknown>): string {
    return createHash('sha256').update(this.canonicalizeArgs(args), 'utf8').digest('hex');
  }

  public createRequestState(
    toolName: string,
    args: Record<string, unknown>,
    secretKey: string,
    ttlSeconds: number = 300,
  ): string {
    if (!secretKey || secretKey.length < 16) {
      throw new Error('MRTR signing secret must be at least 16 characters');
    }
    const now = Date.now();
    const payload: MRTRTokenPayload = {
      nonce: randomUUID(),
      genTime: now,
      exp: now + ttlSeconds * 1000,
      ahash: this.calculateArgsHash(args),
      toolName,
    };

    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = createHmac('sha256', secretKey).update(payloadB64).digest('base64url');
    return `${payloadB64}.${signature}`;
  }

  public verifyRequestState(
    token: string,
    toolName: string,
    currentArgs: Record<string, unknown>,
    secretKey: string,
    consumeNonce: (nonce: string) => boolean,
    ttlSeconds: number = 300,
  ): { valid: boolean; reason?: string } {
    if (!secretKey || secretKey.length < 16) {
      return { valid: false, reason: 'Invalid MRTR signing key configuration' };
    }
    if (!token || typeof token !== 'string') {
      return { valid: false, reason: 'Missing or invalid MRTR token string' };
    }

    const dotIndex = token.indexOf('.');
    if (dotIndex === -1) {
      return { valid: false, reason: 'Malformed MRTR token format' };
    }

    const payloadB64 = token.slice(0, dotIndex);
    const signature = token.slice(dotIndex + 1);

    const expectedSig = createHmac('sha256', secretKey).update(payloadB64).digest('base64url');
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');

    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      return { valid: false, reason: 'Invalid MRTR cryptographic signature' };
    }

    let payload: MRTRTokenPayload;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as MRTRTokenPayload;
    } catch {
      return { valid: false, reason: 'Malformed MRTR token payload JSON' };
    }

    if (payload.toolName !== toolName) {
      return {
        valid: false,
        reason: `MRTR token toolName mismatch: issued for '${payload.toolName}', executed for '${toolName}'`,
      };
    }

    const now = Date.now();
    const maxAgeMs = (ttlSeconds + 15) * 1000;
    const ageMs = now - payload.genTime;
    if (ageMs > maxAgeMs || (typeof payload.exp === 'number' && now > payload.exp + 15_000)) {
      return {
        valid: false,
        reason: `MRTR token expired (${Math.round(ageMs / 1000)}s > ${ttlSeconds}s)`,
      };
    }
    if (payload.genTime - now > 15_000) {
      return { valid: false, reason: 'MRTR token timestamp is in the future beyond clock skew' };
    }

    const currentAhash = this.calculateArgsHash(currentArgs);
    if (currentAhash !== payload.ahash) {
      return {
        valid: false,
        reason: 'Parameter tampering detected: executed arguments do not match preview hash (ahash mismatch)',
      };
    }

    if (!consumeNonce(payload.nonce)) {
      return {
        valid: false,
        reason: 'Replay attack detected: MRTR single-use nonce was already consumed',
      };
    }

    return { valid: true };
  }
}
