const { createPublicKey } = require('node:crypto');
const { createMysqlAuditRepository } = require('../../audit/mysql-audit-repository');
const { createMysqlKeyDirectory } = require('../registry/mysql-key-directory');

function createMysqlSigningCertificates(pool, authority) {
  const keys = createMysqlKeyDirectory();
  const audit = createMysqlAuditRepository(pool);

  async function mutate(userId, keyId, action, apply) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const key = await keys.findCertifiedSigningKey(connection, userId, keyId, { forUpdate: true });
      if (!key) throw new Error('Active signing key not found for that account');
      const result = await apply(connection, key);
      await audit.record({
        actionType: action, targetType: 'USER_KEY', targetId: keyId, result: 'SUCCESS',
        details: { userId, certificateStatus: result.certificateStatus },
      }, connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  return {
    async exportPublicKey(userId, keyId) {
      const key = await keys.findCertifiedSigningKey(pool, userId, keyId);
      if (!key) throw new Error('Active signing key not found for that account');
      return createPublicKey({ key: key.publicKeyJwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
    },

    provision(userId, keyId, pem) {
      if (!authority) throw new Error('Set KMDM_CA_CERT_PATH before provisioning');
      return mutate(userId, keyId, 'SIGNING_CERTIFICATE_PROVISIONED', async (connection, key) => {
        if (key.certificateStatus) throw new Error('This signing key already has a certificate record');
        const certificate = authority.validate(pem, key);
        if (!certificate) throw new Error('Certificate failed trust, validity, purpose, identity, or key validation');
        await connection.execute(`
          UPDATE User_Key SET certificate_pem = ?, certificate_issuer = ?, certificate_serial = ?,
            certificate_fingerprint = ?, certificate_status = 'ACTIVE' WHERE key_id = ?
        `, [certificate.pem, certificate.issuer, certificate.serial, certificate.fingerprint, keyId]);
        return { certificateStatus: 'ACTIVE', serial: certificate.serial };
      });
    },

    invalidate(userId, keyId) {
      return mutate(userId, keyId, 'SIGNING_CERTIFICATE_INVALIDATED', async (connection, key) => {
        if (key.certificateStatus !== 'ACTIVE') throw new Error('No active certificate to invalidate');
        await connection.execute("UPDATE User_Key SET certificate_status = 'INVALIDATED' WHERE key_id = ?", [keyId]);
        return { certificateStatus: 'INVALIDATED' };
      });
    },
  };
}

module.exports = { createMysqlSigningCertificates };
