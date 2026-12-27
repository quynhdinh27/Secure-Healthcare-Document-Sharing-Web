// Copy ciphertext from a local objects folder to the configured S3 bucket.
// Without --apply it only compares, so it also checks a bucket after the move.
// Every object must match the hash and size MySQL holds. Nothing local is removed.
const { loadConfig, loadDotEnv } = require('../src/config');
const { sha256Hex } = require('../src/kmdm/verify-document-manifest');
const { createObjectStorage } = require('../src/storage');

async function read(storage, key) {
  return storage.get(key).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function copyObjects(connection, { from, to, apply = false }) {
  // A revision without envelopes was retired after key rotation. Its object may already be gone.
  const [rows] = await connection.execute(`
    SELECT r.storage_object_key AS objectKey, r.ciphertext_sha256 AS digest, r.ciphertext_size AS size,
           EXISTS (SELECT 1 FROM DEK_Envelope AS e WHERE e.revision_id = r.revision_id) AS readable
    FROM Crypto_Revision AS r ORDER BY r.storage_object_key
  `);
  const counts = { revisions: rows.length, inBucket: 0, copied: 0, toCopy: 0, retired: 0, failed: 0 };
  for (const { objectKey, digest, size, readable } of rows) {
    const matches = (bytes) => bytes?.length === Number(size) && sha256Hex(bytes) === digest;
    if (matches(await read(to, objectKey))) {
      counts.inBucket += 1;
      continue;
    }
    const bytes = await read(from, objectKey);
    if (!bytes && !Number(readable)) {
      counts.retired += 1;
    } else if (!matches(bytes)) {
      counts.failed += 1;
      console.error(`Missing or changed: ${objectKey}`);
    } else if (!apply) {
      counts.toCopy += 1;
    } else {
      await to.put(objectKey, bytes);
      if (!matches(await read(to, objectKey))) throw new Error(`Copy does not match: ${objectKey}`);
      counts.copied += 1;
    }
  }
  return counts;
}

async function main() {
  const [dir, ...flags] = process.argv.slice(2);
  if (!dir || dir.startsWith('-') || flags.length > 1 || (flags.length && flags[0] !== '--apply')) {
    throw new Error('Usage: node scripts/copy-objects-to-s3.cjs <local-objects-dir> [--apply]');
  }
  loadDotEnv();
  const { db, storage } = loadConfig();
  if (storage.driver !== 's3') throw new Error('Set STORAGE_DRIVER=s3, S3_BUCKET and AWS_REGION first');
  const connection = await require('mysql2/promise').createConnection(db);
  try {
    const counts = await copyObjects(connection, {
      from: createObjectStorage({ driver: 'local', dir }), to: createObjectStorage(storage), apply: flags.length === 1,
    });
    console.log(counts);
    if (counts.failed) process.exitCode = 1;
  } finally {
    await connection.end();
  }
}

if (require.main === module) main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { copyObjects };
