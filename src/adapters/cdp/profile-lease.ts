/**
 * Profile Lease Cross-Process Mutex
 * 100% interoperable with socials-media-control's `.profile.lease` format
 * (`{ pid, createdAt, heartbeat }`, atomic 'wx' open + PID liveness check).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { FlowBrowserBusyError } from '../../domain/errors/index.js';

export interface LeaseMetadata {
  pid: number;
  createdAt: number;
  heartbeat: number;
}

export class ProfileLease {
  private readonly activeLeases = new Set<string>();

  private isPidAlive(pid: number): boolean {
    if (pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM';
    }
  }

  private getLeaseFilePath(profileDir: string): string {
    return path.join(profileDir, '.profile.lease');
  }

  public async acquire(profileDir: string, timeoutMs = 25_000): Promise<void> {
    const leasePath = this.getLeaseFilePath(profileDir);
    const deadline = Date.now() + timeoutMs;

    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
    }

    while (Date.now() < deadline) {
      try {
        const fd = fs.openSync(leasePath, 'wx');
        try {
          const metadata: LeaseMetadata = {
            pid: process.pid,
            createdAt: Date.now(),
            heartbeat: Date.now(),
          };
          fs.writeFileSync(fd, JSON.stringify(metadata, null, 2), 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        this.activeLeases.add(profileDir);
        return;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') throw err;

        let stale = false;
        try {
          const raw = fs.readFileSync(leasePath, 'utf8');
          const existing = JSON.parse(raw) as LeaseMetadata;
          if (existing.pid === process.pid) {
            this.activeLeases.add(profileDir);
            return;
          }
          if (!this.isPidAlive(existing.pid)) {
            stale = true;
          }
        } catch {
          stale = true;
        }

        if (stale) {
          try {
            fs.unlinkSync(leasePath);
            continue;
          } catch {
            // Reclaimed concurrently
          }
        }

        await new Promise((r) => setTimeout(r, 350));
      }
    }

    throw new FlowBrowserBusyError(
      `Chrome profile '${profileDir}' is currently leased by another MCP process. Wait and retry.`,
    );
  }

  public release(profileDir: string): void {
    const leasePath = this.getLeaseFilePath(profileDir);
    this.activeLeases.delete(profileDir);

    try {
      if (fs.existsSync(leasePath)) {
        const raw = fs.readFileSync(leasePath, 'utf8');
        const metadata = JSON.parse(raw) as LeaseMetadata;
        if (metadata.pid === process.pid) {
          fs.unlinkSync(leasePath);
        }
      }
    } catch {
      // Ignore if already removed
    }
  }

  public releaseAll(): void {
    for (const dir of Array.from(this.activeLeases)) {
      this.release(dir);
    }
  }
}

export const globalProfileLease = new ProfileLease();
