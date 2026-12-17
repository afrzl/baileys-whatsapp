// Export all middleware
export * from './auth.js';
export * from './errorHandler.js';

import { Request, Response, NextFunction } from 'express';

/**
 * Request Logging Middleware
 * Logs incoming requests for debugging
 */
export const requestLogger = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${req.method} ${req.url} - IP: ${req.ip}`);
  next();
};
