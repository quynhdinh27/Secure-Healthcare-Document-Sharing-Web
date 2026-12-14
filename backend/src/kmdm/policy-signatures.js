const canonicalize = require('canonicalize');
const { verifySignature } = require('./signature');

function createFolderPolicyVerifiers(
  { lookupActiveSigningKey, canReceiveFolderKeys, findCertifiedSigningKey },
  { requireSigningCertificate = false, signingCertificateAuthority } = {},
) {
  return {
    async verifyInitialFolderPolicy({ connection, folder, ownerId, signedPolicy, policyVersion }) {
      const publicKey = await lookupActiveSigningKey(connection, ownerId);
      const payload = {
        purpose: 'INITIAL_FOLDER_POLICY',
        folder,
        ownerId: String(ownerId),
        policyVersion,
        members: [{ userId: String(ownerId), role: 'OWNER' }],
      };
      return canonicalize(signedPolicy?.payload) === canonicalize(payload)
        && verifySignature(publicKey, payload, signedPolicy?.signature)
        && await canReceiveFolderKeys(connection, ownerId) === true;
    },

    async verifyFolderPolicy({ connection, ownerId, context, ownerSignature, signingKeyId }) {
      if (context.ownerId !== String(ownerId)) return false;
      let publicKey;
      if (requireSigningCertificate) {
        if (!signingCertificateAuthority || typeof findCertifiedSigningKey !== 'function') {
          return { code: 'SIGNING_CA_UNAVAILABLE' };
        }
        if (!signingKeyId) return { code: 'SIGNING_CERTIFICATE_REQUIRED' };
        const key = await findCertifiedSigningKey(connection, ownerId, signingKeyId);
        if (!key) return false;
        if (!key.certificatePem) return { code: 'SIGNING_CERTIFICATE_REQUIRED' };
        if (key.certificateStatus !== 'ACTIVE' || !signingCertificateAuthority.validate(key.certificatePem, key)) {
          return { code: 'SIGNING_CERTIFICATE_INVALID' };
        }
        publicKey = key.publicKeyJwk;
      } else {
        publicKey = await lookupActiveSigningKey(connection, ownerId);
      }
      const payload = { purpose: 'FOLDER_MEMBERSHIP_CHANGE', context, ...(signingKeyId ? { signingKeyId } : {}) };
      if (!verifySignature(publicKey, payload, ownerSignature)) {
        return false;
      }
      if (context.action === 'ADD_MEMBER' && await canReceiveFolderKeys(connection, context.target.userId) !== true) {
        return { code: 'MEMBER_KEYS_UNAVAILABLE' };
      }
      return true;
    },
  };
}

module.exports = { createFolderPolicyVerifiers };
