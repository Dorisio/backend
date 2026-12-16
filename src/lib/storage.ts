/**
 * Storage abstraction layer for document cleanup.
 * Supports both S3 and local filesystem backends.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { ErrnoException } from 'node:util';
import { logger } from '../utils/logger';

export interface StorageAdapter {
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
      if ((error as ErrnoException).code === 'ENOENT') {
        logger.warn(`File not found during cleanup: ${storageKey}`);
      } else {
        throw error;
      }
    }
  }
}

class _S3StorageAdapter implements StorageAdapter {
  // S3 adapter placeholder - implement when S3 client is available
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
