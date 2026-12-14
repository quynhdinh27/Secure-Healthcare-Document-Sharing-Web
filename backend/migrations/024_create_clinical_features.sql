-- Clinical workstation feature expansion: User notifications and clinical document notes.
-- Matches existing schema types: BIGINT UNSIGNED for User.user_id,
-- CHAR(36) CHARACTER SET ascii COLLATE ascii_bin for UUID primary/foreign keys.

ALTER TABLE Audit_Log
    MODIFY COLUMN device_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL;

ALTER TABLE Document
    ADD UNIQUE KEY uq_document_id_folder (document_id, folder_id);

CREATE TABLE User_Notification (
    notification_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    recipient_user_id BIGINT UNSIGNED NOT NULL,
    actor_user_id BIGINT UNSIGNED NULL,
    event_type VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    detail VARCHAR(500) NULL,
    folder_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    document_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    is_read TINYINT(1) NOT NULL DEFAULT 0,
    read_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY ix_notif_recipient_read_created (recipient_user_id, is_read, created_at),
    KEY ix_notif_recipient_created (recipient_user_id, created_at),
    KEY ix_notif_recipient_folder_read (recipient_user_id, folder_id, is_read, created_at),
    CONSTRAINT fk_notif_recipient FOREIGN KEY (recipient_user_id) REFERENCES `User` (user_id) ON DELETE CASCADE,
    CONSTRAINT fk_notif_actor FOREIGN KEY (actor_user_id) REFERENCES `User` (user_id) ON DELETE SET NULL
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

CREATE TABLE Document_Note (
    note_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    document_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    folder_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    author_user_id BIGINT UNSIGNED NOT NULL,
    body TEXT NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY ix_doc_note_doc_created (document_id, created_at),
    KEY ix_doc_note_doc_folder (document_id, folder_id),
    CONSTRAINT fk_doc_note_doc_folder FOREIGN KEY (document_id, folder_id) REFERENCES Document (document_id, folder_id) ON DELETE CASCADE,
    CONSTRAINT fk_doc_note_author FOREIGN KEY (author_user_id) REFERENCES `User` (user_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;
