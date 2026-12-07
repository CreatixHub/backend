import type {
  Request,
  Response,
  NextFunction,
} from 'express';

import { HttpError } from '../lib/errors';

// MANDATORY_PASSWORD_BACKEND_ENFORCEMENT

export function requirePasswordChange(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const user = req.user;

  // Authentication must have completed first.
  if (!user) {
    next(new HttpError(401, 'Unauthorized'));
    return;
  }

  // Normal accounts continue through existing permissions.
  if (user.mustChangePassword === false) {
    next();
    return;
  }

  // Fail closed if the password policy is unavailable.
  if (user.mustChangePassword !== true) {
    res.setHeader('Cache-Control', 'no-store');

    next(new HttpError(
      503,
      'Account password policy is unavailable',
    ));

    return;
  }

  // This middleware is mounted at /api.
  // req.path is therefore relative to that mount point.
  // Match both the exact path and the HTTP method.
  const allowed =
    (
      req.method === 'GET' &&
      req.path === '/auth/me'
    ) ||
    (
      req.method === 'POST' &&
      req.path === '/auth/change-password'
    );

  if (allowed) {
    next();
    return;
  }

  res.setHeader('Cache-Control', 'no-store');

  res.status(403).json({
    code: 'PASSWORD_CHANGE_REQUIRED',
    message: 'You must change your password before accessing this resource.',
  });
}