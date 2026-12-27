// The public listener and static files belong to Nginx. Only loopback can reach this API.
const { once } = require('node:events');
const { loadConfig } = require('../../backend/src/config');
const { createDeploymentReadiness } = require('../../backend/src/deployment-readiness');
const { buildApp, createPool } = require('../../backend/src/main');
const { createObjectStorage } = require('../../backend/src/storage');

async function start() {
  const config = loadConfig();
  const origin = new URL(process.env.PUBLIC_ORIGIN);
  if (origin.protocol !== 'https:' || origin.origin !== process.env.PUBLIC_ORIGIN ||
      config.nodeEnv !== 'production' || config.authMode !== 'session' || !config.cookieSecure ||
      !config.signingCaPath || config.storage.driver !== 's3' || process.env.MEDKEY_LOCAL_RELEASE) {
    throw new Error('Expected an HTTPS origin, production session, S3 storage and signing CA');
  }
  const pool = createPool(config.db);
  const objectStorage = createObjectStorage(config.storage);
  const check = createDeploymentReadiness({pool, objectStorage});
  await check();
  const api = buildApp({config, pool, objectStorage});
  api.set('trust proxy', 'loopback');
  api.disable('x-powered-by');
  const server = require('node:http').createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    function json(status, data) {
      res.writeHead(status, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(data));
    }
    if (req.headers.host !== origin.host) return json(421, {code:'INVALID_HOST'});
    if (req.headers.origin && req.headers.origin !== origin.origin) return json(403, {code:'INVALID_ORIGIN'});
    if (req.url.split('?')[0] === '/health/ready' && req.method === 'GET') {
      try {
        await check();
        return json(200, {status:'ok'});
      } catch {
        return json(503, {code:'SERVICE_UNAVAILABLE'});
      }
    }
    api(req, res, error => {
      if (res.headersSent) return res.destroy();
      if (error) return json(500, {code:'INTERNAL_ERROR'});
      json(404, {code:'NOT_FOUND'});
    });
  });
  server.listen(config.port, '127.0.0.1');
  await once(server, 'listening');
  const stop = () => server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

start().catch(error => {
  console.error('MedKey failed to start', error.code || error.message);
  process.exit(1);
});
