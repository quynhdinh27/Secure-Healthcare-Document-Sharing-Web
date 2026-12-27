// Copy one backup archive to the private backups bucket with the EC2 role.
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { basename } = require('node:path');
const { PutObjectCommand, S3Client } = require('../../backend/node_modules/@aws-sdk/client-s3');

const { AWS_REGION: region, BACKUP_BUCKET: Bucket } = process.env;
const file = process.argv[2];
const Body = readFileSync(file);
new S3Client({ region }).send(new PutObjectCommand({
  Bucket, Key: basename(file), Body, ContentType: 'application/x-tar',
  ChecksumSHA256: createHash('sha256').update(Body).digest('base64'),
})).then(
  () => console.log(`Uploaded ${basename(file)} to S3`),
  (error) => {
    console.error(`Could not upload the backup to S3: ${error.name}`);
    process.exitCode = 1;
  },
);
