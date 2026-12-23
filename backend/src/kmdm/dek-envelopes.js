// The caller joins the ACTIVE membership (m) and the requested revision (r).
// Binding the envelope to both user and membership prevents a re-added member
// from using envelopes from a previous membership.
function envelopeJoin(join, statuses) {
  return `
    ${join} JOIN DEK_Envelope AS e ON e.revision_id = r.revision_id
      AND e.recipient_user_id = m.user_id AND e.recipient_membership_id = m.membership_id
    ${join} JOIN User_Key AS k ON k.key_id = e.recipient_key_id
      AND k.user_id = m.user_id AND k.purpose = 'ENCRYPTION' AND k.status IN ${statuses}`;
}

// Only a current rotation can use an old compromised key to migrate a source.
// LEFT joins let callers distinguish missing envelopes from missing revisions.
const sourceKeyStatuses = "('ACTIVE', 'RETIRED', 'COMPROMISED')";
const callerEnvelopeJoins = Object.freeze({
  document: envelopeJoin('LEFT', "('ACTIVE', 'RETIRED')"),
  sourceCheck: envelopeJoin('LEFT', sourceKeyStatuses),
  rotationSource: envelopeJoin('INNER', sourceKeyStatuses),
  rotationResult: envelopeJoin('INNER', "('ACTIVE')"),
});

// Always persist the normalized envelopes from verifyDocumentUpload in the
// same transaction as the revision. Membership IDs come from KMDM, not the client.
async function storeVerifiedEnvelopes(connection, revisionId, verified) {
  for (const { userId, membershipId, keyId, wrappedDek } of verified.envelopes) {
    await connection.execute(`
      INSERT INTO DEK_Envelope (revision_id, recipient_user_id, recipient_membership_id, recipient_key_id, wrapped_dek)
      VALUES (?, ?, ?, ?, ?)
    `, [revisionId, userId, membershipId, keyId, wrappedDek]);
  }
}

async function deleteDocumentEnvelopes(connection, documentId) {
  await connection.execute(`
    DELETE e FROM DEK_Envelope AS e
    INNER JOIN Crypto_Revision AS r ON r.revision_id = e.revision_id
    INNER JOIN Document_Version AS v ON v.version_id = r.version_id
    WHERE v.document_id = ?
  `, [documentId]);
}

function publicSigner({ userId, keyId, publicKeyJwk }) {
  return { userId, keyId, publicKeyJwk };
}

// Return only public evidence and the authenticated caller's wrapped DEK.
async function readRevisionEvidence(executor, keyDirectory, row) {
  const signer = await keyDirectory.getSigningKeyById(executor, row.signerKeyId);
  const { manifest, signature } = typeof row.signedManifest === 'string'
    ? JSON.parse(row.signedManifest) : row.signedManifest;
  const evidence = {
    folderId: row.folderId, documentId: row.documentId, versionId: row.versionId, revisionId: row.revisionId,
    manifest, signature, signer: publicSigner(signer),
    envelope: { keyId: row.recipientKeyId, wrappedDek: Buffer.from(row.wrappedDek).toString('base64url') },
  };
  if (row.authorKeyId) {
    const author = row.authorKeyId === row.signerKeyId ? signer : await keyDirectory.getSigningKeyById(executor, row.authorKeyId);
    if (author) evidence.author = publicSigner(author);
  }
  return evidence;
}

module.exports = { callerEnvelopeJoins, storeVerifiedEnvelopes, deleteDocumentEnvelopes, readRevisionEvidence };
