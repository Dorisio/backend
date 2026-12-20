import { describe, expect, it } from 'vitest';
import { cleanupBlacklistedTokens } from './blacklisted-token-cleanup';

function table(rows: Array<{ id: string; expiresAt: Date }>) {
  return {
    rows,
    findMany: async ({ where, take }: any) =>
      rows.filter((row) => row.expiresAt < where.expiresAt.lt).slice(0, take).map(({ id }) => ({ id })),
    deleteMany: async ({ where }: any) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (where.id.in.includes(rows[i].id)) rows.splice(i, 1);
      }
      return { count: before - rows.length };
    },
  };
}

describe('cleanupBlacklistedTokens', () => {
  it('removes only expired access and refresh blacklist entries', async () => {
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);
    const blacklistedToken = table([
      { id: 'a1', expiresAt: past },
      { id: 'a2', expiresAt: future },
    ]);
    const blacklistedRefreshToken = table([
      { id: 'r1', expiresAt: past },
      { id: 'r2', expiresAt: past },
      { id: 'r3', expiresAt: future },
    ]);

    const stats = await cleanupBlacklistedTokens({ blacklistedToken, blacklistedRefreshToken } as any);

    expect(stats).toEqual({ blacklistedTokensDeleted: 1, blacklistedRefreshTokensDeleted: 2, errors: [] });
    expect(blacklistedToken.rows.map((row) => row.id)).toEqual(['a2']);
    expect(blacklistedRefreshToken.rows.map((row) => row.id)).toEqual(['r3']);
  });
});
