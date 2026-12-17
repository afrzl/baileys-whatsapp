import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '@/types/index.js';

function getValidApiKeys(): string[] {
  const raw = process.env.API_KEYS;
  if (!raw) return [];
  return raw
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
}

function isApiKeyValid(providedKey: string, validKeys: string[]): boolean {
  const providedBuf = Buffer.from(providedKey, 'utf8');
  return validKeys.some((validKey) => {
    const validBuf = Buffer.from(validKey, 'utf8');
    if (providedBuf.length !== validBuf.length) return false;
    return crypto.timingSafeEqual(providedBuf, validBuf);
  });
}

function extractApiKey(req: Request): string | undefined {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return undefined;
}

/**
 * API Key Authentication Middleware
 * Validates API key from headers before allowing access to protected routes
 */
export const authenticateApiKey = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const validApiKeys = getValidApiKeys();

  if (validApiKeys.length === 0) {
    res.status(503).json({
      success: false,
      message: 'Server authentication is not configured (API_KEYS missing)'
    });
    return;
  }

  const apiKey = extractApiKey(req);

  if (!apiKey) {
    res.status(401).json({
      success: false,
      message: 'API key is required'
    });
    return;
  }

  if (!isApiKeyValid(apiKey, validApiKeys)) {
    res.status(401).json({
      success: false,
      message: 'Invalid API key'
    });
    return;
  }

  (req as AuthenticatedRequest).apiKey = apiKey;
  next();
};

/**
 * Optional API Key Authentication Middleware
 * Validates API key if present but doesn't require it
 */
export const optionalAuth = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const validApiKeys = getValidApiKeys();
  const apiKey = extractApiKey(req);

  if (apiKey && validApiKeys.length > 0 && isApiKeyValid(apiKey, validApiKeys)) {
    (req as AuthenticatedRequest).apiKey = apiKey;
  }

  next();
};
