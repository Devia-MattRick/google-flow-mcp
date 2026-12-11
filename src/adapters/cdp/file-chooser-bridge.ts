/**
 * Pure CDP File Chooser Bridge for uploading reference images (Ingredients)
 * Uses Page.setInterceptFileChooserDialog + DOM.setFileInputFiles.
 */

import { closeSync, existsSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { InvalidPathError, CdpSessionError } from '../../domain/errors/index.js';
import type { CdpClientTransport } from './raw-cdp-client.js';

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_INGREDIENT_BYTES = 25 * 1024 * 1024; // 25 MB

function hasValidImageMagicBytes(filePath: string, ext: string): boolean {
  const fd = openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(12);
    const bytesRead = readSync(fd, header, 0, 12, 0);
    if (bytesRead < 4) return false;
    if (ext === '.png') {
      return header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47;
    }
    if (ext === '.jpg' || ext === '.jpeg') {
      return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    }
    if (ext === '.webp') {
      return (
        bytesRead >= 12 &&
        header.subarray(0, 4).toString('ascii') === 'RIFF' &&
        header.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

export function validateIngredientPaths(filePaths: string[]): string[] {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new InvalidPathError('At least one ingredient file path is required.');
  }

  return filePaths.map((raw) => {
    if (!raw || raw.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
      throw new InvalidPathError(`Path traversal or null byte is not allowed in ingredient path: ${raw}`);
    }
    const abs = resolve(raw);
    if (!existsSync(abs)) {
      throw new InvalidPathError(`Ingredient file does not exist: ${abs}`);
    }
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      throw new InvalidPathError(`Symbolic links are strictly forbidden for ingredient files: ${abs}`);
    }
    const st = statSync(abs);
    if (!st.isFile()) {
      throw new InvalidPathError(`Ingredient path is not a file: ${abs}`);
    }
    if (st.size > MAX_INGREDIENT_BYTES) {
      throw new InvalidPathError(`Ingredient file exceeds 25MB limit: ${abs}`);
    }
    const ext = extname(abs).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      throw new InvalidPathError(`Unsupported ingredient extension '${ext}'. Allowed: .png, .jpg, .jpeg, .webp`);
    }
    if (!hasValidImageMagicBytes(abs, ext)) {
      throw new InvalidPathError(`Ingredient file magic bytes do not match declared extension '${ext}': ${abs}`);
    }
    return abs;
  });
}

export class FileChooserBridge {
  constructor(private readonly cdp: CdpClientTransport) {}

  public async uploadViaTrigger(
    triggerAction: () => Promise<void>,
    filePaths: string[],
    timeoutMs = 10_000,
  ): Promise<string[]> {
    const validated = validateIngredientPaths(filePaths);

    await this.cdp.send('Page.enable');
    await this.cdp.send('DOM.enable');
    await this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });

    let unsub: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const chooserPromise = new Promise<{ backendNodeId: number }>((resolveChooser, rejectChooser) => {
        timer = setTimeout(() => {
          rejectChooser(new CdpSessionError(`File chooser dialog did not open within ${timeoutMs}ms`));
        }, timeoutMs);

        unsub = this.cdp.on('Page.fileChooserOpened', (params) => {
          if (timer) clearTimeout(timer);
          const backendNodeId = Number(params.backendNodeId ?? 0);
          if (!backendNodeId) {
            rejectChooser(new CdpSessionError('File chooser event missing backendNodeId'));
            return;
          }
          resolveChooser({ backendNodeId });
        });
      });

      // Prevent Node.js fatal unhandledRejection if chooserPromise rejects while triggerAction() is still running
      chooserPromise.catch(() => {});

      await triggerAction();
      const { backendNodeId } = await chooserPromise;

      await this.cdp.send('DOM.setFileInputFiles', {
        backendNodeId,
        files: validated,
      });

      return validated;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (typeof unsub === 'function') {
        unsub();
      }
      try {
        await this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: false });
      } catch {
        // Non-fatal cleanup
      }
    }
  }
}
