import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';

const INSECURE_PLACEHOLDER_SECRETS = new Set([
  'secret',
  'changeme',
  'your_jwt_secret',
  'super_secret_jwt_key',
  'development_fallback_secret_key_32_chars_min',
]);

/**
 * Single authoritative JWT secret resolver shared by token signing and verification.
 * In production, fails closed if JWT_SECRET is missing, weak (<32 chars), or a known placeholder.
 */
export function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (process.env.NODE_ENV === 'production') {
    if (!secret || secret.length < 32 || INSECURE_PLACEHOLDER_SECRETS.has(secret.toLowerCase())) {
      throw new Error(
        'Fatal Security Error: JWT_SECRET environment variable must be configured in production with at least 32 characters and must not be a placeholder.'
      );
    }
    return secret;
  }
  return secret || 'development_fallback_secret_key_32_chars_min';
}

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    role: string;
  };
}

export function authenticateJWT(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Access token missing or invalid' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, resolveJwtSecret()) as any;
    req.user = decoded;
    next();
  } catch (error: any) {
    if (error?.message?.includes('Fatal Security Error')) {
      return res.status(500).json({ success: false, message: 'Authentication service misconfigured' });
    }
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user || (req.user.role !== 'ADMIN' && req.user.role !== 'SUPER_ADMIN')) {
    return res.status(403).json({ success: false, message: 'Forbidden: Admin access required' });
  }
  next();
}

export function requireSuperAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user || req.user.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ success: false, message: 'Forbidden: Super Admin authorization required' });
  }
  next();
}
