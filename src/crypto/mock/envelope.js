import { base64url, canonicalBytes, fromBase64url, requiredStrings } from '../encoding.js'
import { importEncryptionKey, unwrapDek, wrapDek } from '../primitives/rsa-oaep.js'
import { hashRecord, sha256 } from '../primitives/sha256.js'

export const suiteId = 'AES-256-GCM+RSA-OAEP-3072-SHA256+ECDSA-P256-SHA256/v1'

function label(scope, recipientEncryptionKeyId) {
  const { folderId, versionId, cryptoRevisionId, keySessionId } = scope
  return sha256(canonicalBytes({
    purpose: 'dek-envelope/v1', folderId, versionId, cryptoRevisionId, keySessionId, recipientEncryptionKeyId
  }))
}

export async function createEnvelopes(dek, scope, recipients) {
  if (!Array.isArray(recipients) || !recipients.length) throw new Error('Recipients required')
  const memberships = new Set()
  const envelopes = []
  const recipientCommitments = []
  for (const recipient of [...recipients].sort((a, b) =>
    a.membershipId < b.membershipId ? -1 : Number(a.membershipId > b.membershipId)
  )) {
    requiredStrings(recipient, ['membershipId', 'recipientEncryptionKeyId', 'publicKey'])
    const { membershipId, recipientEncryptionKeyId, publicKey } = recipient
    if (memberships.has(membershipId)) throw new Error('Duplicate recipient')
    memberships.add(membershipId)
    const key = await importEncryptionKey('spki', fromBase64url(publicKey))
    const wrapped = await wrapDek(dek, key, await label(scope, recipientEncryptionKeyId))
    const envelope = {
      cryptoRevisionId: scope.cryptoRevisionId, membershipId, recipientEncryptionKeyId,
      suiteId, wrappedDek: base64url(wrapped)
    }
    envelopes.push(envelope)
    recipientCommitments.push({ membershipId, recipientEncryptionKeyId, envelopeHash: await hashRecord(envelope) })
  }
  return { envelopes, recipientCommitments }
}

async function verifyEnvelope(scope, envelope, recipient, commitment) {
  const { membershipId, recipientEncryptionKeyId } = recipient
  requiredStrings(recipient, ['membershipId', 'recipientEncryptionKeyId'])
  if (envelope.membershipId !== membershipId || envelope.recipientEncryptionKeyId !== recipientEncryptionKeyId ||
      envelope.cryptoRevisionId !== scope.cryptoRevisionId || envelope.suiteId !== suiteId) {
    throw new Error('Envelope does not match recipient or revision')
  }
  if (!commitment || commitment.recipientEncryptionKeyId !== recipientEncryptionKeyId ||
      commitment.envelopeHash !== await hashRecord(envelope)) {
    throw new Error('Envelope commitment mismatch')
  }
  const wrapped = fromBase64url(envelope.wrappedDek)
  if (wrapped.length !== 384) throw new Error('Invalid wrapped DEK length')
  return wrapped
}

// The mock uses membership IDs in its signed commitments. The MySQL wire format
// uses user IDs instead. Both must cover the issued snapshot exactly once.
export async function verifyEnvelopeSet(scope, envelopes, recipients) {
  const commitments = scope.recipientCommitments
  if (scope.suiteId !== suiteId || !recipients.length || !Array.isArray(envelopes) ||
      !Array.isArray(commitments) || envelopes.length !== recipients.length || commitments.length !== recipients.length) {
    throw new Error('Incomplete envelope set')
  }
  const expected = new Map(recipients.map(r => [r.membershipId, r]))
  const signed = new Map(commitments.map(c => [c.membershipId, c]))
  if (expected.size !== recipients.length || signed.size !== recipients.length ||
      new Set(recipients.map(r => r.recipientEncryptionKeyId)).size !== recipients.length) {
    throw new Error('Duplicate recipient or key')
  }
  for (const envelope of envelopes) {
    const id = envelope.membershipId
    const recipient = expected.get(id)
    if (!expected.delete(id) || Object.keys(envelope).length !== 5) throw new Error('Unexpected envelope')
    await verifyEnvelope(scope, envelope, recipient, signed.get(id))
  }
}

export async function unwrapOwnEnvelope(scope, envelope, recipient) {
  const { membershipId, recipientEncryptionKeyId, privateKey } = recipient
  const commitments = scope.recipientCommitments.filter(item => item.membershipId === membershipId)
  const wrapped = await verifyEnvelope(scope, envelope, recipient, commitments.length === 1 ? commitments[0] : null)
  return unwrapDek(wrapped, privateKey, await label(scope, recipientEncryptionKeyId))
}
