/**
 * Storage abstraction layer for document cleanup.
 * Supports both S3 and local filesystem backends.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../utils/logger';

export interface StorageAdapter {
  put?(storageKey: string, content: string): Promise<void>;
  delete(storageKey: string): Promise<void>;
}

class LocalStorageAdapter implements StorageAdapter {
  private basePath: string;

  constructor(basePath: string = './storage') {
    this.basePath = basePath;
  }

  async delete(storageKey: string): Promise<void> {
    try {
      const filePath = path.join(this.basePath, storageKey);
      await fs.unlink(filePath);
      logger.debug(`Deleted local file: ${storageKey}`);
    } catch (error) {
      const err = error as { code?: string };
      if (err.code === 'ENOENT') {
        logger.warn(`File not found during cleanup: ${storageKey}`);
      } else {
        throw error;
      }
    }
  }

  async put(storageKey: string, content: string): Promise<void> {
    const filePath = path.join(this.basePath, storageKey);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf8');
  }
}

class _S3StorageAdapter implements StorageAdapter {
  // S3 adapter placeholder - implement when S3 client is available
  async put(_storageKey: string, _content: string): Promise<void> {
    logger.info(`[S3 Placeholder] Would archive: ${_storageKey}`);
  }
  async delete(_storageKey: string): Promise<void> {
    logger.info(`[S3 Placeholder] Would delete: ${_storageKey}`);
  }
}

let storageAdapter: StorageAdapter | null = null;

/**
 * Get the configured storage adapter.
 * Falls back to local storage if not configured.
 */
export function getStorageAdapter(): StorageAdapter {
  if (!storageAdapter) {
    // Default to local storage for now
    storageAdapter = new LocalStorageAdapter();
  }
  return storageAdapter;
}

/**
 * Set the storage adapter (useful for testing or S3 configuration).
 */
export function setStorageAdapter(adapter: StorageAdapter): void {
  storageAdapter = adapter;
}
