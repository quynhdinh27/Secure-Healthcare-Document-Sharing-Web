const { createPublicKey, verify } = require('node:crypto');
const canonicalize = require('canonicalize');

function verifySignature(publicJwk, payload, signature) {
  if (publicJwk?.kty !== 'EC' || publicJwk.crv !== 'P-256' || publicJwk.d !== undefined
      || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    return false;
  }
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature) return false;

  try {
    const key = createPublicKey({ key: publicJwk, format: 'jwk' });
    return verify('sha256', Buffer.from(canonicalize(payload), 'utf8'), {
      key, dsaEncoding: 'ieee-p1363',
    }, bytes);
  } catch {
    return false;
  }
}

module.exports = { verifySignature };
