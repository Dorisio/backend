import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { formatError } from '../types/response';
import { ErrorCodes } from './errors';
import { UserRole, isAdmin } from './roles';
import { setAuditActor } from '../lib/audit-log';

/**
 * The authenticated caller of a request.
 *
 * The API has no authentication plugin yet. Until one exists, the caller's id
 * is taken from `request.user.id` when an auth layer has set it, otherwise from
 * the `x-user-id` header, which must be set by a trusted gateway and never
 * accepted directly from the public internet. The role is always loaded from
 * the database, never from the request, so a caller cannot claim admin rights.
 */
export interface Actor {
  id: string;
  role: string;
}

export const ACTOR_HEADER = 'x-user-id';

type ActorPrisma = Pick<PrismaClient, 'user'>;

function requestedUserId(request: FastifyRequest): string | undefined {
  const fromAuth = (request as FastifyRequest & { user?: { id?: unknown } }).user?.id;
  if (typeof fromAuth === 'string' && fromAuth.length > 0) return fromAuth;
  const header = request.headers[ACTOR_HEADER];
  if (typeof header === 'string' && header.trim().length > 0) return header.trim();
  return undefined;
}

/** Attribute existing routes consistently without treating body IDs as authenticated actors. */
export function auditActorHook(prisma: ActorPrisma) {
  return async (request: FastifyRequest) => {
    const id = requestedUserId(request);
    if (!id) return;
    const user = await prisma.user.findUnique({ where: { id }, select: { id: true } });
    if (user) setAuditActor(user.id);
  };
}

/** Resolves the caller, or sends 401 and returns `null`. */
export async function resolveActor(
  prisma: ActorPrisma,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<Actor | null> {
  const userId = requestedUserId(request);
  if (!userId) {
    reply.status(401).send(formatError('Authentication is required', ErrorCodes.UNAUTHORIZED));
    return null;
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true },
  });
  if (!user) {
    reply.status(401).send(formatError('Authentication is required', ErrorCodes.UNAUTHORIZED));
    return null;
  }
  setAuditActor(user.id);
  return { id: user.id, role: user.role };
}

/** Resolves the caller and requires the admin role; sends 401/403 and returns `null` otherwise. */
export async function requireAdmin(
  prisma: ActorPrisma,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<Actor | null> {
  const actor = await resolveActor(prisma, request, reply);
  if (!actor) return null;
  if (!isAdmin(actor.role)) {
    reply
      .status(403)
      .send(formatError(`This action requires the ${UserRole.ADMIN} role`, ErrorCodes.FORBIDDEN));
    return null;
  }
  return actor;
}
