-- Per-operation retry scheduling for Folder_Deletion_Operation so persistently
-- failing folder cleanups back off and never head-of-line block healthy folders.
ALTER TABLE Folder_Deletion_Operation
    ADD COLUMN attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
    ADD COLUMN next_retry_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD KEY ix_folder_deletion_retry (status, next_retry_at, created_at);
