// Run as root over SSH. stdin lists the files the caller already has, one key per line.
// stdout is a tar with OBJECTS (size and key of every stored file) and the missing files.
const { execFileSync } = require('node:child_process');
const { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { GetObjectCommand, paginateListObjectsV2, S3Client } = require('../../backend/node_modules/@aws-sdk/client-s3');

(async () => {
  const { AWS_REGION: region, S3_BUCKET: Bucket } = process.env;
  const held = new Set(readFileSync(0, 'utf8').split('\n'));
  const client = new S3Client({ region });
  const dir = mkdtempSync('/var/tmp/medkey-objects.');
  try {
    let list = '';
    for await (const page of paginateListObjectsV2({ client }, { Bucket })) {
      for (const { Key, Size } of page.Contents ?? []) {
        list += `${Size} ${Key}\n`;
        if (held.has(Key)) continue;
        const { Body } = await client.send(new GetObjectCommand({ Bucket, Key }));
        const file = join(dir, 'objects', Key);
        mkdirSync(dirname(file), { recursive: true });
        await pipeline(Body, createWriteStream(file));
      }
    }
    writeFileSync(join(dir, 'OBJECTS'), list);
    execFileSync('tar', ['-cf', '-', '-C', dir, '.'], { stdio: ['ignore', 'inherit', 'inherit'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(`Could not export the stored files: ${error.name}`);
  process.exitCode = 1;
});
