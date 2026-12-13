const fs = require('node:fs/promises');
const { loadConfig, loadDotEnv } = require('../src/config');
const { createPool } = require('../src/main');
const { createSigningCertificateAuthority, createMysqlSigningCertificates } = require('../src/kmdm');

async function main([action, userId, keyId, file, ...extra]) {
  const supported = ['export', 'provision', 'invalidate'];
  if (!supported.includes(action) || !/^[1-9][0-9]{0,19}$/.test(userId)
      || BigInt(userId) > 18446744073709551615n
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(keyId)
      || (action === 'invalidate' ? file !== undefined : !file) || extra.length) {
    throw new Error('Usage: signing-certificates.cjs export|provision|invalidate <user-id> <key-id> [pem-file]');
  }
  loadDotEnv();
  const config = loadConfig();
  const authority = action === 'provision' && config.signingCaPath
    ? createSigningCertificateAuthority(await fs.readFile(config.signingCaPath))
    : null;
  const pool = createPool(config.db);
  try {
    const certificates = createMysqlSigningCertificates(pool, authority);
    if (action === 'export') {
      const publicKey = await certificates.exportPublicKey(userId, keyId);
      await fs.writeFile(file, publicKey, { flag: 'wx' });
      console.log(`Exported the public signing key for CN=medshare-user-${userId}`);
    } else {
      const result = action === 'provision'
        ? await certificates.provision(userId, keyId, await fs.readFile(file))
        : await certificates.invalidate(userId, keyId);
      console.log(JSON.stringify({ userId, keyId, ...result }));
    }
  } finally {
    await pool.end();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
