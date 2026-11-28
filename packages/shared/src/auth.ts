import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export type UserRole =
  | 'CENTRE'
  | 'DISTRICT_OFFICER'
  | 'QUALITY_OFFICER'
  | 'STATE_OFFICER'
  | 'CANDIDATE'
  | 'ADMIN';

export interface AuthUser {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  district?: string | null;
  centreId?: string | null;
  candidateId?: string | null;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
  correlationId?: string;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const pad = 4 - (input.length % 4 || 4);
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/') + (pad < 4 ? '='.repeat(pad) : '');
  return Buffer.from(base64, 'base64').toString('utf8');
}

export function signJwt(payload: AuthUser, secret: string, expiresInSeconds = 86400): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const body = base64UrlEncode(JSON.stringify({ ...payload, exp }));
  const data = `${header}.${body}`;
  const sig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

export function verifyJwt(token: string, secret: string): AuthUser {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid token format');
  const [header, body, sig] = parts;
  const expectedSig = base64UrlEncode(crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest());

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new Error('Invalid token signature');
  }

  const decoded = JSON.parse(base64UrlDecode(body)) as AuthUser & { exp?: number };
  if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) {
    throw new Error('Token expired');
  }
  return decoded;
}

export function getJwtSecret(): string {
  return process.env.JWT_SECRET || 'dev_jwt_secret_change_in_prod_32chars_min';
}

export function correlationMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const cid = (req.headers['x-correlation-id'] as string) || crypto.randomUUID();
  req.correlationId = cid;
  res.setHeader('X-Correlation-Id', cid);
  next();
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  try {
    const token = authHeader.slice(7);
    req.user = verifyJwt(token, getJwtSecret());
    next();
  } catch (err) {
    res.status(401).json({ error: (err as Error).message || 'Invalid token' });
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!roles.includes(req.user.role) && req.user.role !== 'ADMIN') {
      res.status(403).json({
        error: `Forbidden: requires role [${roles.join(', ')}], got ${req.user.role}`,
      });
      return;
    }
    next();
  };
}
