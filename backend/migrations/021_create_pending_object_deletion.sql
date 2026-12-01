-- Durable outbox of ciphertext object keys queued for deletion when a single
-- document is deleted or an unpublished upload cannot be discarded immediately.
-- Inserted inside the deletion transaction before commit and removed only after
-- objectStorage.delete(storage_object_key) succeeds.
-- Per-item exponential backoff (attempt_count + next_retry_at) prevents
-- head-of-line blocking when specific objects fail persistently.
CREATE TABLE Pending_Object_Deletion (
    storage_object_key VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    folder_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    document_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
    next_retry_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (storage_object_key),
    KEY ix_pending_object_deletion_retry (next_retry_at, created_at)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;
