import jwt from 'jsonwebtoken';

export function authenticate(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing authorization header' });
  }

  const token = header.slice(7);

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    try {
      req.guest = jwt.verify(token, process.env.JWT_GUEST_SECRET);
      next();
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
  }
}

export function optionalAuth(req, res, next) {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice(7);
    try {
      req.user = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      try {
        req.guest = jwt.verify(token, process.env.JWT_GUEST_SECRET);
      } catch {
        // A token was PRESENTED but could not be verified (typically an
        // expired access token). Continuing silently as anonymous makes the
        // space routes answer "404 Space not found" for spaces the user
        // owns — which the client's 401-refresh logic can never recover
        // from (it only refreshes on 401). Flag it so access handlers can
        // answer 401 instead and let the client self-heal.
        req.authFailed = true;
      }
    }
  }
  next();
}
