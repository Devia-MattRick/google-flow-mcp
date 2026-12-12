/**
 * Pure CDP File Chooser Bridge for uploading reference images (Ingredients)
 * Uses Page.setInterceptFileChooserDialog + DOM.setFileInputFiles.
 */

import { closeSync, existsSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { InvalidPathError, CdpSessionError } from '../../domain/errors/index.js';
import type { CdpClientTransport } from './raw-cdp-client.js';

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm']);
const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a']);
const MAX_IMAGE_OR_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // 100 MB

function hasValidMediaMagicBytes(filePath: string, ext: string): boolean {
  const fd = openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesRead = readSync(fd, header, 0, 16, 0);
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
    if (ext === '.mp4' || ext === '.mov' || ext === '.m4a') {
      return bytesRead >= 8 && header.subarray(4, 8).toString('ascii') === 'ftyp';
    }
    if (ext === '.webm') {
      return header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
    }
    if (ext === '.wav') {
      return (
        bytesRead >= 12 &&
        header.subarray(0, 4).toString('ascii') === 'RIFF' &&
        header.subarray(8, 12).toString('ascii') === 'WAVE'
      );
    }
    if (ext === '.mp3') {
      const isId3 = header.subarray(0, 3).toString('ascii') === 'ID3';
      const isFrameSync = header[0] === 0xff && (header[1]! & 0xe0) === 0xe0;
      return isId3 || isFrameSync;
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
    const ext = extname(abs).toLowerCase();
    const isVideo = ALLOWED_VIDEO_EXTS.has(ext);
    const isSupported = ALLOWED_IMAGE_EXTS.has(ext) || isVideo || ALLOWED_AUDIO_EXTS.has(ext);
    if (!isSupported) {
      throw new InvalidPathError(
        `Unsupported ingredient extension '${ext}'. Allowed: .png, .jpg, .jpeg, .webp, .mp4, .mov, .webm, .mp3, .wav, .m4a`,
      );
    }
    const maxBytes = isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_OR_AUDIO_BYTES;
    if (st.size > maxBytes) {
      throw new InvalidPathError(`Ingredient file exceeds ${isVideo ? '100MB' : '25MB'} limit: ${abs}`);
    }
    if (!hasValidMediaMagicBytes(abs, ext)) {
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
      let resolveChooserFn!: (val: { backendNodeId: number }) => void;
      let rejectChooserFn!: (err: Error) => void;
      let settled = false;

      const chooserPromise = new Promise<{ backendNodeId: number }>((resolveChooser, rejectChooser) => {
        resolveChooserFn = (val) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolveChooser(val);
        };
        rejectChooserFn = (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          rejectChooser(err);
        };

        unsub = this.cdp.on('Page.fileChooserOpened', (params) => {
          const backendNodeId = Number(params.backendNodeId ?? 0);
          if (!backendNodeId) {
            rejectChooserFn(new CdpSessionError('File chooser event missing backendNodeId'));
            return;
          }
          resolveChooserFn({ backendNodeId });
        });
      });

      // Prevent Node.js fatal unhandledRejection if chooserPromise rejects while triggerAction() is still running
      chooserPromise.catch(() => {});

      await triggerAction();

      // Start the file-chooser timeout AFTER triggerAction() completes so biomimetic delays don't eat the wait budget
      if (!settled) {
        timer = setTimeout(() => {
          rejectChooserFn(new CdpSessionError(`File chooser dialog did not open within ${timeoutMs}ms`));
        }, timeoutMs);
      }

      try {
        const { backendNodeId } = await chooserPromise;
        await this.cdp.send('DOM.setFileInputFiles', {
          backendNodeId,
          files: validated,
        });
        return validated;
      } catch (chooserErr) {
        // Fallback: if Google Flow keeps an <input type="file"> mounted in DOM without triggering native chooser
        try {
          const doc = await this.cdp.send<{ root?: { nodeId?: number } }>('DOM.getDocument', { depth: 1 });
          const rootNodeId = doc.root?.nodeId;
          if (rootNodeId) {
            const qRes = await this.cdp.send<{ nodeIds?: number[] }>('DOM.querySelectorAll', {
              nodeId: rootNodeId,
              selector: 'input[type="file"]',
            });
            const nodeIds = qRes.nodeIds ?? [];
            const targetNodeId = nodeIds[nodeIds.length - 1];
            if (targetNodeId) {
              await this.cdp.send('DOM.setFileInputFiles', {
                nodeId: targetNodeId,
                files: validated,
              });
              return validated;
            }
          }
        } catch {
          // Fall through and throw original chooserErr
        }
        throw chooserErr;
      }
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
