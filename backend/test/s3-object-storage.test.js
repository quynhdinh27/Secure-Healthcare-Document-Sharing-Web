const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { createS3ObjectStorage } = require('../src/storage/s3-object-storage');

const bucket = 'medkey-documents';

function fakeS3() {
  const objects = new Map();
  const calls = [];
  const client = {
    async send({ constructor: { name }, input }) {
      calls.push({ name, input });
      if (name === 'PutObjectCommand') objects.set(input.Key, input.Body);
      if (name === 'DeleteObjectCommand') objects.delete(input.Key);
      if (name !== 'GetObjectCommand') return {};
      if (!objects.has(input.Key)) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      return { Body: { transformToByteArray: async () => new Uint8Array(objects.get(input.Key)) } };
    },
  };
  return { calls, client, storage: createS3ObjectStorage({ bucket, client }) };
}

test('S3 storage sends ciphertext with its SHA-256 and returns the same bytes', async () => {
  const { calls, storage } = fakeS3();
  const key = `${randomUUID()}/${randomUUID()}`;
  const data = Buffer.from('ciphertext');
  await storage.put(key, data);
  assert.deepEqual(calls[0].input, {
    Bucket: bucket, Key: key, Body: data, ContentType: 'application/octet-stream',
    ChecksumSHA256: createHash('sha256').update(data).digest('base64'),
  });
  const stored = await storage.get(key);
  assert.ok(Buffer.isBuffer(stored));
  assert.deepEqual(stored, data);
  assert.deepEqual(calls[1].input, { Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' });
});

test('S3 storage reports missing objects like local storage and deletes repeatedly', async () => {
  const { storage } = fakeS3();
  const key = `${randomUUID()}/${randomUUID()}`;
  await storage.put(key, Buffer.from('x'));
  await storage.delete(key);
  await assert.rejects(storage.get(key), { code: 'ENOENT' });
  await storage.delete(key);
});

test('S3 storage never hides access or network failures as a missing object', async () => {
  const denied = Object.assign(new Error('denied'), { name: 'AccessDenied' });
  const storage = createS3ObjectStorage({ bucket, client: { send: async () => { throw denied; } } });
  const key = `${randomUUID()}/${randomUUID()}`;
  for (const run of [() => storage.get(key), () => storage.put(key, Buffer.from('x')), () => storage.delete(key), () => storage.probe()]) {
    await assert.rejects(run(), denied);
  }
});

test('S3 storage checks the bucket and refuses keys outside the object key format', async () => {
  const { calls, storage } = fakeS3();
  await storage.probe();
  assert.deepEqual(calls, [{ name: 'HeadBucketCommand', input: { Bucket: bucket } }]);
  for (const key of ['../x', 'a/b', randomUUID(), 42]) {
    await assert.rejects(storage.put(key, Buffer.from('x')), { code: 'INVALID_OBJECT_KEY' });
    await assert.rejects(storage.get(key), { code: 'INVALID_OBJECT_KEY' });
    await assert.rejects(storage.delete(key), { code: 'INVALID_OBJECT_KEY' });
  }
  assert.equal(calls.length, 1);
});
