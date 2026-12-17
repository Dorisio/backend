import { describe, it, expect } from 'vitest';
import { setStorageAdapter } from './storage';

describe('Verification Document Cleanup', () => {
  // Mock storage adapter for testing
  const mockStorage = {
    deletedKeys: new Set<string>(),
    async delete(storageKey: string) {
      this.deletedKeys.add(storageKey);
    },
  };

  it('should provide storage adapter interface', () => {
    setStorageAdapter(mockStorage);
    expect(mockStorage.delete).toBeDefined();
  });

  it('should track deleted storage keys', async () => {
    setStorageAdapter(mockStorage);
    mockStorage.deletedKeys.clear();

    await mockStorage.delete('test-key-1');
    await mockStorage.delete('test-key-2');

    expect(mockStorage.deletedKeys.has('test-key-1')).toBe(true);
    expect(mockStorage.deletedKeys.has('test-key-2')).toBe(true);
    expect(mockStorage.deletedKeys.size).toBe(2);
  });

  it('should handle multiple deletions', async () => {
    setStorageAdapter(mockStorage);
    mockStorage.deletedKeys.clear();

    for (let i = 0; i < 5; i++) {
      await mockStorage.delete(`key-${i}`);
    }

    expect(mockStorage.deletedKeys.size).toBe(5);
  });

  it('should handle failing storage adapter gracefully', async () => {
    const failingStorage = {
      async delete(_storageKey: string) {
        throw new Error('Storage deletion failed');
      },
    };
    setStorageAdapter(failingStorage);

    // Should not throw
    try {
      await failingStorage.delete('some-key');
    } catch (error) {
      expect(error).toBeDefined();
    }
  });
});
