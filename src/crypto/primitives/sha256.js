import { base64url, canonicalBytes } from '../encoding.js'

export const sha256 = data => crypto.subtle.digest('SHA-256', data)
export const hashBytes = async data => base64url(await sha256(data))
export const hashRecord = record => hashBytes(canonicalBytes(record))

export async function sha256Hex(data) {
  const digest = new Uint8Array(await sha256(data))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}
