const mysql = require('mysql2/promise');
const { readFileSync } = require('node:fs');
const { devHeaderAuth } = require('./auth/dev-header-auth');
const { loadConfig, loadDotEnv } = require('./config');
const { createMysqlKeyDirectory, createSigningCertificateAuthority } = require('./kmdm');
const { createApp } = require('./server');
const { createLocalObjectStorage } = require('./storage/local-object-storage');

function createPool(db) {
  return mysql.createPool({
    ...db,
    timezone: 'Z',
    waitForConnections: true,
    connectionLimit: 10,
  });
}

function buildApp({ config, pool }) {
  const isDevAuth = config.authMode === 'dev';
  if (!isDevAuth && config.authMode !== 'session') {
    throw new Error(`Unsupported AUTH_MODE: ${config.authMode}`);
  }
  const signingCertificateAuthority = config.signingCaPath
    ? createSigningCertificateAuthority(readFileSync(config.signingCaPath))
    : null;
  return createApp({
    requireSigningCertificate: !isDevAuth,
    signingCertificateAuthority,
    authenticate: isDevAuth ? devHeaderAuth : undefined,
    mysqlPool: pool,
    keyDirectory: createMysqlKeyDirectory(),
    objectStorage: createLocalObjectStorage({ rootDir: config.storage.dir }),
    maxUploadBytes: config.maxUploadBytes,
    uploadContextTtlSeconds: config.uploadContextTtlSeconds,
    cookieSecure: config.cookieSecure,
    sessionTtlMs: config.sessionTtlMs,
    reauthTtlMs: config.reauthTtlMs,
  });
}

async function main() {
  loadDotEnv();
  const config = loadConfig();
  const pool = createPool(config.db);
  let app;
  try {
    app = buildApp({ config, pool });
    await pool.query('SELECT 1');
  } catch (error) {
    await pool.end();
    throw error;
  }
  if (config.authMode === 'dev') {
    // Dev header auth trusts any caller, so the dev server only listens on loopback.
    app.listen(config.port, '127.0.0.1', () => {
      console.log(`Backend running at http://localhost:${config.port}`);
      console.warn('AUTH_MODE=dev: X-Dev-User-Id identifies the caller. Development use only.');
    });
    return;
  }
  app.listen(config.port, () => {
    console.log(`Backend running at http://localhost:${config.port}`);
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildApp, createPool };
