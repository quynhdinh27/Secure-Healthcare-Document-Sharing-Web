// Call from the same transaction that creates the crypto revision.
async function storeEnvelopes(connection, revisionId, envelopes) {
  for (const envelope of envelopes) {
    await connection.execute(`
      INSERT INTO DEK_Envelope (revision_id, recipient_user_id, recipient_membership_id, recipient_key_id, wrapped_dek)
      VALUES (?, ?, ?, ?, ?)
    `, [revisionId, envelope.userId, envelope.membershipId, envelope.keyId, envelope.wrappedDek]);
  }
}

module.exports = { storeEnvelopes };
