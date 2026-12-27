const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { copyObjects } = require('../scripts/copy-objects-to-s3.cjs');

function memoryStorage(entries = {}) {
  const objects = new Map(Object.entries(entries).map(([key, text]) => [key, Buffer.from(text)]));
  return {
    objects,
    async get(key) {
      if (!objects.has(key)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return objects.get(key);
    },
    async put(key, data) { objects.set(key, data); },
  };
}

const row = (objectKey, text, readable = 1) => ({
  objectKey, readable, size: text.length, digest: createHash('sha256').update(text).digest('hex'),
});
const connection = (...rows) => ({ execute: async () => [rows] });

test('copies only after --apply, verifies each object and can be repeated', async (t) => {
  t.mock.method(console, 'error', () => {});
  const db = connection(row('a', 'one'), row('b', 'two'), row('gone', 'old', 0));
  const from = memoryStorage({ a: 'one', b: 'two' });
  const to = memoryStorage({ b: 'two' });
  const expected = { revisions: 3, inBucket: 1, copied: 0, toCopy: 1, retired: 1, failed: 0 };
  assert.deepEqual(await copyObjects(db, { from, to }), expected);
  assert.equal(to.objects.size, 1);
  assert.deepEqual(await copyObjects(db, { from, to, apply: true }), { ...expected, toCopy: 0, copied: 1 });
  assert.deepEqual(await copyObjects(db, { from: memoryStorage(), to }), { ...expected, toCopy: 0, inBucket: 2 });
  assert.equal(from.objects.size, 2);
});

test('reports missing or changed ciphertext and never uploads it', async (t) => {
  t.mock.method(console, 'error', () => {});
  const to = memoryStorage();
  const counts = await copyObjects(connection(row('a', 'one'), row('b', 'two')), {
    from: memoryStorage({ a: 'tampered' }), to, apply: true,
  });
  assert.equal(counts.failed, 2);
  assert.equal(to.objects.size, 0);
});

test('stops when S3 does not return what was stored', async () => {
  const to = { ...memoryStorage(), async put() {} };
  await assert.rejects(copyObjects(connection(row('a', 'one')), {
    from: memoryStorage({ a: 'one' }), to, apply: true,
  }), /Copy does not match: a/);
});
