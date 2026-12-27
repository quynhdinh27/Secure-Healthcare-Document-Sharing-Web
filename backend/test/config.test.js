const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { backendDir, loadConfig } = require('../src/config');

test('config applies local development defaults', () => {
  const config = loadConfig({ DB_PASSWORD: 'secret' });
  assert.equal(config.nodeEnv, 'development');
  assert.equal(config.port, 3000);
  assert.equal(config.authMode, 'session');
  assert.equal(config.cookieSecure, true);
  assert.deepEqual({ ...config.db }, {
    host: '127.0.0.1', port: 3306, user: 'medshare', password: 'secret', database: 'medshare',
  });
  assert.deepEqual({ ...config.storage }, { driver: 'local', dir: path.join(backendDir, 'data', 'objects') });
  assert.equal(config.maxUploadBytes, 25 * 1024 * 1024);
  assert.equal(config.uploadContextTtlSeconds, 600);
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.db) && Object.isFrozen(config.storage));

  const devConfig = loadConfig({ DB_PASSWORD: 'secret', AUTH_MODE: 'dev' });
  assert.equal(devConfig.authMode, 'dev');
});

test('config rejects unsafe or invalid settings', () => {
  assert.throws(() => loadConfig({}), /DB_PASSWORD is required/);
  assert.throws(() => loadConfig({ DB_PASSWORD: 'x', NODE_ENV: 'production', AUTH_MODE: 'dev' }), /AUTH_MODE=dev is not allowed/);
  assert.throws(() => loadConfig({ DB_PASSWORD: 'x', AUTH_MODE: 'invalid' }), /AUTH_MODE must be one of: session, dev/);
  assert.throws(() => loadConfig({ DB_PASSWORD: 'x', STORAGE_DRIVER: 'ftp' }), /STORAGE_DRIVER must be one of: local, s3/);
  assert.throws(() => loadConfig({ DB_PASSWORD: 'x', MAX_UPLOAD_MB: '0' }), /MAX_UPLOAD_MB must be an integer/);
  assert.throws(() => loadConfig({ DB_PASSWORD: 'x', MAX_UPLOAD_MB: '1025' }), /MAX_UPLOAD_MB must be an integer/);
  assert.equal(loadConfig({ DB_PASSWORD: 'x', MAX_UPLOAD_MB: '256' }).maxUploadBytes, 256 * 1024 * 1024);
  assert.throws(() => loadConfig({ DB_PASSWORD: 'x', PORT: 'abc' }), /PORT must be an integer/);
  assert.throws(() => loadConfig({ DB_PASSWORD: 'x', UPLOAD_CONTEXT_TTL_SECONDS: '5' }), /UPLOAD_CONTEXT_TTL_SECONDS/);
});

test('config needs a bucket and region for S3 and holds no access keys', () => {
  const env = { DB_PASSWORD: 'x', STORAGE_DRIVER: 's3', S3_BUCKET: 'medkey-documents', AWS_REGION: 'ap-south-1' };
  const { storage } = loadConfig({ ...env, AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret' });
  assert.deepEqual({ ...storage }, { driver: 's3', bucket: 'medkey-documents', region: 'ap-south-1' });
  for (const S3_BUCKET of [undefined, '', 'Medkey', 'a/b', 's3://medkey']) {
    assert.throws(() => loadConfig({ ...env, S3_BUCKET }), /S3_BUCKET is required/);
  }
  for (const AWS_REGION of [undefined, '', 'mumbai']) {
    assert.throws(() => loadConfig({ ...env, AWS_REGION }), /AWS_REGION is required/);
  }
});
