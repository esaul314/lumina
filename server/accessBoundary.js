// The loopback listener trusts local processes and, optionally, an authenticated
// HTTPS reverse proxy. Forwarded headers never grant access or select an origin.
function remoteOrigin(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid LUMINA_REMOTE_ORIGIN'); }
  if (url.protocol !== 'https:' || url.username || url.password || value !== url.origin) {
    throw new Error('LUMINA_REMOTE_ORIGIN must be an HTTPS origin');
  }
  return url.origin;
}

function createAccessBoundary({ getPort, remote = null }) {
  const configuredRemote = remoteOrigin(remote);
  const allows = (req) => {
    const host = req.headers.host;
    const localOrigins = [`http://localhost:${getPort()}`, `http://127.0.0.1:${getPort()}`];
    const origins = configuredRemote ? [...localOrigins, configuredRemote] : localOrigins;
    const target = origins.find(origin => new URL(origin).host === host);
    if (!target) return false;
    const origin = req.headers.origin;
    if (origin && origin !== target) return false;
    const site = req.headers['sec-fetch-site'];
    const pathname = req.url?.split('?')[0].toLowerCase().replace(/\/+$/, '');
    const callback = req.method === 'GET' && pathname === '/api/auth/google/callback';
    if (site && site !== 'same-origin' && site !== 'none' && !callback) return false;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin !== target) return false;
    // These legacy GETs have side effects and cannot be invoked by metadata-free
    // cross-site navigations. The real OAuth callback has its own one-use state.
    if ((pathname === '/api/photos' && req.url?.includes('?') || pathname === '/api/auth/google/sandbox-callback') && site !== 'same-origin') return false;
    return true;
  };
  const middleware = (req, res, next) => {
    if (!allows(req)) { res.statusCode = 403; return res.end('Forbidden'); }
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return next();
  };
  return { allows, middleware };
}

module.exports = { createAccessBoundary };
