const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDeploymentReadiness } = require('../src/deployment-readiness');
const { createLocalObjectStorage } = require('../src/storage/local-object-storage');

const initial = '000_create_user.sql';
const clinical = '024_create_clinical_features.sql';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'medkey-readiness-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const storageDir = path.join(root, 'objects');
  const migrationsDir = path.join(root, 'migrations');
  await fs.mkdir(storageDir);
  await fs.mkdir(migrationsDir);
  for (const name of [initial, clinical, 'README.md']) {
    await fs.writeFile(path.join(migrationsDir, name), '');
  }
  const applied = new Set([initial, clinical]);
  const pool = {
    async query(sql) {
      assert.equal(sql, 'SELECT filename FROM schema_migrations');
      return [Array.from(applied, (filename) => ({ filename }))];
    },
  };
  const check = createDeploymentReadiness({
    pool, objectStorage: createLocalObjectStorage({ rootDir: storageDir }), migrationsDir,
  });
  return { storageDir, migrationsDir, pool, applied, check };
}

test('concurrent checks clean up their own probes and preserve existing storage', async (t) => {
  const { storageDir, check } = await fixture(t);
  const existing = path.join(storageDir, 'existing');
  await fs.writeFile(existing, 'untouched');
  await Promise.all([check(), check(), check()]);
  assert.deepEqual(await fs.readdir(storageDir), ['existing']);
  assert.equal(await fs.readFile(existing, 'utf8'), 'untouched');
});

test('checks every required filename and observes migration changes without restarting', async (t) => {
  const { applied, check } = await fixture(t);
  applied.add('025_future.sql');
  applied.delete(clinical);
  await assert.rejects(check(), /024_create_clinical_features\.sql/);
  applied.add(clinical);
  await check();
  applied.delete(initial);
  await assert.rejects(check(), /000_create_user\.sql/);
});

test('missing migration files cannot produce a healthy release', async (t) => {
  const { migrationsDir, check } = await fixture(t);
  for (const name of [initial, clinical]) await fs.unlink(path.join(migrationsDir, name));
  await assert.rejects(check(), /No deployment migrations/);
});

test('database errors propagate without attempting a migration', async (t) => {
  const { pool, check } = await fixture(t);
  pool.query = async () => { throw new Error('database unavailable'); };
  await assert.rejects(check(), /database unavailable/);
});

test('missing or unusable storage fails without creating a fallback directory', async (t) => {
  const { storageDir, check } = await fixture(t);
  await fs.rmdir(storageDir);
  await assert.rejects(check(), { code: 'ENOENT' });
  await fs.writeFile(storageDir, 'not a directory');
  await assert.rejects(check(), { code: 'ENOTDIR' });
  assert.equal(await fs.readFile(storageDir, 'utf8'), 'not a directory');
});

test('a failed write still removes the partially created probe', async (t) => {
  const { storageDir, check } = await fixture(t);
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    return {
      async writeFile() { throw Object.assign(new Error('volume full'), { code: 'ENOSPC' }); },
      close: () => handle.close(),
    };
  });
  await assert.rejects(check(), { code: 'ENOSPC' });
  assert.deepEqual(await fs.readdir(storageDir), []);
});
