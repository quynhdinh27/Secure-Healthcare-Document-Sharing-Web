// Single-origin local release: Express serves the compiled React app and the real API.
const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { loadConfig } = require('./config');
const { buildApp, createPool } = require('./main');
const { createObjectStorage } = require('./storage');
const { createDeploymentReadiness } = require('./deployment-readiness');

const host = '127.0.0.1';
const port = 4180;
const origin = `http://${host}:${port}`;

function createReleaseApp({ api, dist, checkReady }) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    // Canonicalize browser bookmarks so IndexedDB and cookies always use one origin.
    if (req.get('host') === `localhost:${port}` && ['GET', 'HEAD'].includes(req.method)) {
      return res.redirect(308, origin + req.originalUrl);
    }
    if (req.get('host') !== `${host}:${port}`) return res.sendStatus(421);
    if (req.get('origin') && req.get('origin') !== origin) return res.sendStatus(403);
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': [
        "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'", "img-src 'self' blob: data:",
        "frame-src 'self' blob:", "object-src 'self' blob:", "worker-src 'self' blob:",
        "frame-ancestors 'self'", "base-uri 'none'", "form-action 'self'",
      ].join('; '),
    });
    if (/^\/(api|health)(\/|$)/i.test(req.path)) res.set('Cache-Control', 'no-store');
    next();
  });

  app.get('/health/ready', async (_req, res) => {
    try {
      await checkReady();
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ code: 'SERVICE_UNAVAILABLE' });
    }
  });
  // Keep the original request URL for the existing versioned Express routers.
  app.use((req, res, next) => {
    if (!/^\/(api|health)(\/|$)/i.test(req.path)) return next();
    return api(req, res, (err) => {
      if (err) return next(err);
      return res.status(404).json({ code: 'NOT_FOUND' });
    });
  });

  app.use('/assets', express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y', index: false }));
  app.use(express.static(dist, { index: false, redirect: false, maxAge: 0 }));
  app.use((req, res) => {
    if (['GET', 'HEAD'].includes(req.method) && req.accepts('html') && !path.extname(req.path)
        && !/^\/(assets|images|fonts|demo)(\/|$)/.test(req.path)) {
      res.set('Cache-Control', 'no-cache');
      return res.sendFile('index.html', { root: dist });
    }
    res.sendStatus(404);
  });
  return app;
}

async function main() {
  const config = loadConfig();
  if (process.env.MEDKEY_LOCAL_RELEASE !== '1' || config.authMode !== 'session' || config.nodeEnv !== 'production' || !config.cookieSecure
      || config.db.database !== 'medkey_local' || config.db.host !== host || config.db.port !== 33306) {
    throw new Error('Expected the isolated MedKey local release configuration');
  }
  const dist = path.resolve(__dirname, '../../dist');
  await fs.access(path.join(dist, 'index.html'));
  const pool = createPool(config.db);
  const objectStorage = createObjectStorage(config.storage);
  const checkReady = createDeploymentReadiness({ pool, objectStorage });
  await checkReady();
  const api = buildApp({ config, pool, objectStorage });
  const server = createReleaseApp({ api, dist, checkReady }).listen(port, host);
  await once(server, 'listening');
  console.log(`MedKey ready on ${origin}`);

  function shutdown() {
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('MedKey startup failed', error.code || error.message);
    process.exit(1);
  });
}

module.exports = { createReleaseApp };
