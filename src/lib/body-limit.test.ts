import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_MEDIA_BODY_LIMIT_BYTES,
  getMediaUploadBodyLimitBytes,
  getRequestBodyLimitBytes,
  registerBodyLimitErrorHandler,
} from './body-limit';
import { creatorOperationsRoutes } from '../routes/creator-operations';
import { ErrorCodes } from '../utils/errors';

describe('Request body size limits (issue #317)', () => {
  const originalBodyLimit = process.env.REQUEST_BODY_LIMIT_BYTES;
  const originalMediaLimit = process.env.MEDIA_UPLOAD_BODY_LIMIT_BYTES;

  afterEach(() => {
    if (originalBodyLimit === undefined) {
      delete process.env.REQUEST_BODY_LIMIT_BYTES;
    } else {
      process.env.REQUEST_BODY_LIMIT_BYTES = originalBodyLimit;
    }
    if (originalMediaLimit === undefined) {
      delete process.env.MEDIA_UPLOAD_BODY_LIMIT_BYTES;
    } else {
      process.env.MEDIA_UPLOAD_BODY_LIMIT_BYTES = originalMediaLimit;
    }
  });

  it('defaults to 1MB for general requests and 100MB for media uploads', () => {
    delete process.env.REQUEST_BODY_LIMIT_BYTES;
    delete process.env.MEDIA_UPLOAD_BODY_LIMIT_BYTES;

    expect(DEFAULT_BODY_LIMIT_BYTES).toBe(1_048_576);
    expect(DEFAULT_MEDIA_BODY_LIMIT_BYTES).toBe(104_857_600);
    expect(getRequestBodyLimitBytes()).toBe(1_048_576);
    expect(getMediaUploadBodyLimitBytes()).toBe(104_857_600);
  });

  it('allows configuring body limits via environment variables', () => {
    process.env.REQUEST_BODY_LIMIT_BYTES = '2048';
    process.env.MEDIA_UPLOAD_BODY_LIMIT_BYTES = '52428800';

    expect(getRequestBodyLimitBytes()).toBe(2048);
    expect(getMediaUploadBodyLimitBytes()).toBe(52_428_800);
  });

  it('returns 413 with a clear message and logs oversized requests', async () => {
    process.env.REQUEST_BODY_LIMIT_BYTES = '1024';
    const warn = vi.fn();

    const app = Fastify({ bodyLimit: getRequestBodyLimitBytes() });
    registerBodyLimitErrorHandler(app, { warn });
    app.post('/api/v1/echo', async (request) => ({ ok: true, size: JSON.stringify(request.body).length }));

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { bio: 'short bio' },
    });
    expect(okRes.statusCode).toBe(200);

    const oversizedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/echo',
      payload: { bio: 'x'.repeat(2048) },
    });
    expect(oversizedRes.statusCode).toBe(413);
    const body = oversizedRes.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe(ErrorCodes.PAYLOAD_TOO_LARGE);
    expect(body.error.message).toBe('Request body exceeds the maximum allowed size');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'request_body_too_large',
        method: 'POST',
        url: '/api/v1/echo',
      }),
      'Rejected request exceeding body size limit'
    );

    await app.close();
  });

  it('allows media upload endpoints to override the default body limit', async () => {
    process.env.REQUEST_BODY_LIMIT_BYTES = '1024';
    process.env.MEDIA_UPLOAD_BODY_LIMIT_BYTES = '10485760'; // 10MB

    const prisma: any = {
      user: {
        findUnique: async () => ({ id: 'user-1', role: 'creator' }),
      },
      tipMedia: {
        create: async ({ data }: any) => ({ ...data, createdAt: new Date() }),
        findUnique: async () => null,
        update: async ({ data }: any) => data,
      },
    };

    const app = Fastify({ bodyLimit: getRequestBodyLimitBytes() });
    registerBodyLimitErrorHandler(app, { warn: vi.fn() });
    app.post('/api/v1/creators/bio', async () => ({ ok: true }));
    await app.register(creatorOperationsRoutes(prisma));

    // General route rejects >1KB payload with 413
    const bioRes = await app.inject({
      method: 'POST',
      url: '/api/v1/creators/bio',
      payload: { bio: 'a'.repeat(2048) },
    });
    expect(bioRes.statusCode).toBe(413);

    // Media upload route accepts >1KB payload because of route-level bodyLimit override
    const mediaRes = await app.inject({
      method: 'POST',
      url: '/api/v1/media/upload',
      headers: { 'x-user-id': 'user-1' },
      payload: {
        fileName: 'clip.png',
        mimeType: 'image/png',
        sizeBytes: 1500,
        // Extra metadata pushes JSON body past 1024 bytes while staying under 10MB
        note: 'z'.repeat(1500),
      },
    });
    expect(mediaRes.statusCode).toBe(201);

    await app.close();
  });
});
