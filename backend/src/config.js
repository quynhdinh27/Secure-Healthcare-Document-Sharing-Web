const path = require('node:path');

const backendDir = path.resolve(__dirname, '..');

function loadDotEnv(file = path.join(backendDir, '.env')) {
  try {
    process.loadEnvFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function readInteger(env, name, fallback, min, max) {
  const raw = env[name] ?? String(fallback);
  if (!/^[0-9]{1,10}$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return Number(raw);
}

function readBoolean(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be 'true' or 'false'`);
}

function readStorage(env) {
  const driver = env.STORAGE_DRIVER || 'local';
  if (driver === 'local') {
    return { driver, dir: path.resolve(backendDir, env.STORAGE_DIR || 'data/objects') };
  }
  if (driver !== 's3') throw new Error('STORAGE_DRIVER must be one of: local, s3');
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(env.S3_BUCKET ?? '')) {
    throw new Error('S3_BUCKET is required when STORAGE_DRIVER=s3');
  }
  if (!/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(env.AWS_REGION ?? '')) {
    throw new Error('AWS_REGION is required when STORAGE_DRIVER=s3');
  }
  return { driver, bucket: env.S3_BUCKET, region: env.AWS_REGION };
}

function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const authMode = env.AUTH_MODE || 'session';
  if (authMode !== 'session' && authMode !== 'dev') {
    throw new Error('AUTH_MODE must be one of: session, dev');
  }
  if (authMode === 'dev' && nodeEnv === 'production') {
    throw new Error('AUTH_MODE=dev is not allowed when NODE_ENV=production');
  }
  if (!env.DB_PASSWORD) {
    throw new Error('DB_PASSWORD is required');
  }
  return Object.freeze({
    nodeEnv,
    port: readInteger(env, 'PORT', 3000, 1, 65535),
    authMode,
    signingCaPath: env.KMDM_CA_CERT_PATH ? path.resolve(backendDir, env.KMDM_CA_CERT_PATH) : null,
    sessionTtlMs: readInteger(env, 'SESSION_TTL_MS', 8 * 60 * 60 * 1000, 60_000, 7 * 24 * 60 * 60 * 1000),
    reauthTtlMs: readInteger(env, 'REAUTH_TTL_MS', 5 * 60 * 1000, 1_000, 60 * 60 * 1000),
    cookieSecure: readBoolean(env, 'COOKIE_SECURE', true),
    db: Object.freeze({
      ...(env.DB_SOCKET ? { socketPath: env.DB_SOCKET } : {}),
      host: env.DB_HOST || '127.0.0.1',
      port: readInteger(env, 'DB_PORT', 3306, 1, 65535),
      user: env.DB_USER || 'medshare',
      password: env.DB_PASSWORD,
      database: env.DB_NAME || 'medshare',
    }),
    storage: Object.freeze(readStorage(env)),
    maxUploadBytes: readInteger(env, 'MAX_UPLOAD_MB', 25, 1, 1024) * 1024 * 1024,
    uploadContextTtlSeconds: readInteger(env, 'UPLOAD_CONTEXT_TTL_SECONDS', 600, 60, 3600),
  });
}

module.exports = { backendDir, loadConfig, loadDotEnv };
