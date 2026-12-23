import { base64url, canonicalBytes, fromBase64url } from '../encoding.js'

const curve = { name: 'ECDSA', namedCurve: 'P-256' }
const signatureAlgorithm = { name: 'ECDSA', hash: 'SHA-256' }

export const generateSigningPair = () => crypto.subtle.generateKey(curve, true, ['sign', 'verify'])

export function importSigningKey(format, data, privateKey = false) {
  return crypto.subtle.importKey(format, data, curve, false, [privateKey ? 'sign' : 'verify'])
}

export async function signRecord(record, key) {
  const stableRecord = JSON.parse(new TextDecoder().decode(canonicalBytes(record)))
  const signature = await crypto.subtle.sign(signatureAlgorithm, key, canonicalBytes(stableRecord))
  return { record: stableRecord, signature: base64url(signature) }
}

export async function verifyRecord(signed, key) {
  const signature = fromBase64url(signed.signature)
  if (signature.length !== 64 ||
      !await crypto.subtle.verify(signatureAlgorithm, key, signature, canonicalBytes(signed.record))) {
    throw new Error('Invalid signature')
  }
}

export async function signCanonicalPayload(payload, privateKey) {
  const { signature } = await signRecord(payload, privateKey)
  return signature
}

export async function verifyCanonicalSignature(publicJwk, payload, signature) {
  if (publicJwk?.kty !== 'EC' || publicJwk.crv !== 'P-256' || publicJwk.d !== undefined || typeof signature !== 'string') {
    return false
  }
  try {
    const key = await crypto.subtle.importKey('jwk', publicJwk, curve, false, ['verify'])
    return await crypto.subtle.verify(
      signatureAlgorithm,
      key,
      fromBase64url(signature),
      canonicalBytes(payload),
    )
  } catch {
    return false
  }
}
