function createObjectStorage({ driver, dir, bucket, region }) {
  // Load the AWS SDK only when S3 is in use.
  if (driver === 's3') return require('./s3-object-storage').createS3ObjectStorage({ bucket, region });
  return require('./local-object-storage').createLocalObjectStorage({ rootDir: dir });
}

module.exports = { createObjectStorage };
