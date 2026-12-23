// Bind a review failure to the exact staged item the Owner examined.
export class StagedVerificationError extends Error {
  constructor({ rotationId, generation }, itemId, message, cause) {
    super(message, { cause })
    this.rotationId = rotationId
    this.generation = Number(generation)
    this.itemId = itemId
  }
}
