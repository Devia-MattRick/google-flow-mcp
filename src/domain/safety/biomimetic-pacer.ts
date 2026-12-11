/**
 * Biomimetic Pacer — Box-Muller Gaussian delays, coordinate micro-jitter,
 * and human-like press durations to avoid robotic timing signatures.
 */

export interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export class BiomimeticPacer {
  private readonly fastMode: boolean;

  constructor(fastMode = process.env.NODE_ENV === 'test') {
    this.fastMode = fastMode;
  }

  /**
   * Samples a Gaussian value bounded within [min, max] using Box-Muller transform.
   */
  public sampleGaussian(min: number, max: number): number {
    if (max <= min) return min;
    const u1 = Math.max(1e-7, Math.random());
    const u2 = Math.random();
    const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
    const mean = (min + max) / 2;
    const stdDev = (max - min) / 6;
    const value = mean + z0 * stdDev;
    return Math.round(Math.min(max, Math.max(min, value)));
  }

  /**
   * Computes a human-like click point inside the central 50% of the element bounding box.
   */
  public jitterPointInBox(rect: BoxRect): { x: number; y: number } {
    const safeW = Math.max(2, rect.width);
    const safeH = Math.max(2, rect.height);
    const minX = rect.x + safeW * 0.25;
    const maxX = rect.x + safeW * 0.75;
    const minY = rect.y + safeH * 0.25;
    const maxY = rect.y + safeH * 0.75;
    return {
      x: this.sampleGaussian(minX, maxX),
      y: this.sampleGaussian(minY, maxY),
    };
  }

  public samplePressDurationMs(): number {
    return this.fastMode ? 0 : this.sampleGaussian(45, 135);
  }

  public async pauseBetweenActions(minMs = 1200, maxMs = 3500): Promise<number> {
    if (this.fastMode) return 0;
    const delay = this.sampleGaussian(minMs, maxMs);
    await new Promise((r) => setTimeout(r, delay));
    return delay;
  }

  public async waitCooldownIfNeeded(
    lastGenerationAt: number | null,
    minCooldownMs: number,
    maxCooldownMs: number,
  ): Promise<number> {
    if (this.fastMode || !lastGenerationAt) return 0;
    const targetCooldown = this.sampleGaussian(minCooldownMs, maxCooldownMs);
    const elapsed = Date.now() - lastGenerationAt;
    const remaining = targetCooldown - elapsed;
    if (remaining <= 0) return 0;
    await new Promise((r) => setTimeout(r, remaining));
    return remaining;
  }
}
