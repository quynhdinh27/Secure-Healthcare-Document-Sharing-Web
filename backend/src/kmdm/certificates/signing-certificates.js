const { createPublicKey, X509Certificate } = require('node:crypto');
const { AsnParser } = require('@peculiar/asn1-schema');
const {
  BasicConstraints, Certificate, KeyUsage, id_ce_basicConstraints, id_ce_keyUsage,
} = require('@peculiar/asn1-x509');

function readCertificate(pem) {
  const text = String(pem).trim();
  if (text.length > 16 * 1024
      || !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----$/.test(text)) {
    throw new Error('Expected a single PEM-encoded X.509 certificate');
  }
  return new X509Certificate(text);
}

function readProfile(certificate) {
  const { tbsCertificate } = AsnParser.parse(certificate.raw, Certificate);
  const extensions = tbsCertificate.extensions ?? [];
  const byId = new Map(extensions.map((extension) => [extension.extnID, extension]));
  const constraints = byId.get(id_ce_basicConstraints);
  const usage = byId.get(id_ce_keyUsage);
  if (byId.size !== extensions.length || !constraints?.critical || !usage?.critical
      || extensions.some(({ critical, extnID }) => critical
        && extnID !== id_ce_basicConstraints && extnID !== id_ce_keyUsage)
      || certificate.keyUsage?.length) {
    throw new Error('Certificate does not match the MedShare signing profile');
  }
  return {
    constraints: AsnParser.parse(constraints.extnValue, BasicConstraints),
    usages: AsnParser.parse(usage.extnValue, KeyUsage).toJSON(),
  };
}

function isCurrent(certificate, now) {
  return now >= certificate.validFromDate && now <= certificate.validToDate;
}

function createSigningCertificateAuthority(pem, { clock = () => new Date() } = {}) {
  const ca = readCertificate(pem);
  const { constraints, usages } = readProfile(ca);
  if (!ca.ca || !constraints.cA || constraints.pathLenConstraint !== 0 || !usages.includes('keyCertSign')
      || !ca.checkIssued(ca) || !ca.verify(ca.publicKey)) {
    throw new Error('KMDM_CA_CERT_PATH must identify the MedShare root CA certificate');
  }
  return {
    validate(certificatePem, { userId, publicKeyJwk }) {
      try {
        const certificate = readCertificate(certificatePem);
        const now = clock();
        if (!isCurrent(ca, now) || !isCurrent(certificate, now)
            || certificate.ca || certificate.subject !== `CN=medshare-user-${userId}`
            || !certificate.checkIssued(ca) || !certificate.verify(ca.publicKey)
            || !/^[0-9A-F]{1,40}$/.test(certificate.serialNumber)
            || publicKeyJwk?.kty !== 'EC' || publicKeyJwk.crv !== 'P-256' || publicKeyJwk.d !== undefined) {
          return null;
        }
        const profile = readProfile(certificate);
        if (profile.constraints.cA || profile.constraints.pathLenConstraint !== undefined
            || profile.usages.length !== 1 || profile.usages[0] !== 'digitalSignature') {
          return null;
        }
        const format = { type: 'spki', format: 'der' };
        const registered = createPublicKey({ key: publicKeyJwk, format: 'jwk' });
        if (!certificate.publicKey.export(format).equals(registered.export(format))) return null;
        return {
          pem: certificate.toString(),
          issuer: certificate.issuer,
          serial: certificate.serialNumber,
          fingerprint: certificate.fingerprint256.replaceAll(':', ''),
        };
      } catch {
        return null;
      }
    },
  };
}

module.exports = { createSigningCertificateAuthority };
