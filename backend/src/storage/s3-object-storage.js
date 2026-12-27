const { createHash } = require('node:crypto');
const {
  DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client,
} = require('@aws-sdk/client-s3');
const { assertObjectKey } = require('./object-key');

// Private S3 bucket for ciphertext. Browsers never reach it: the API checks
// permissions first, then reads or writes the object itself.
// Credentials come from the EC2 role, so there is no access key to configure.
function createS3ObjectStorage({
  bucket,
  region,
  client = new S3Client({ region, requestHandler: { connectionTimeout: 3_000, requestTimeout: 30_000 } }),
}) {
  return {
    async put(key, data) {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: assertObjectKey(key),
        Body: data,
        ContentType: 'application/octet-stream',
        // S3 rejects the upload if the bytes differ, then keeps this hash with the object.
        ChecksumSHA256: createHash('sha256').update(data).digest('base64'),
      }));
    },
    async get(key) {
      try {
        const { Body } = await client.send(new GetObjectCommand({
          Bucket: bucket, Key: assertObjectKey(key), ChecksumMode: 'ENABLED',
        }));
        const bytes = await Body.transformToByteArray();
        // Wraps the same memory. Buffer.from(bytes) would copy the whole file.
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      } catch (error) {
        // Callers handle a missing object the same way for every driver.
        if (error.name === 'NoSuchKey') {
          throw Object.assign(new Error('Object not found', { cause: error }), { code: 'ENOENT' });
        }
        throw error;
      }
    },
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: assertObjectKey(key) }));
    },
    async probe() {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
    },
  };
}

module.exports = { createS3ObjectStorage };
