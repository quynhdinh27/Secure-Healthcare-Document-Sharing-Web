CREATE TABLE User_Device (
    device_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    client_token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    device_name VARCHAR(120) NOT NULL,
    user_agent VARCHAR(255) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    last_active_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    revoked_at DATETIME(3) NULL DEFAULT NULL,
    UNIQUE KEY uq_user_device_token (user_id, client_token_hash),
    KEY ix_user_device_active (user_id, revoked_at, last_active_at),
    CONSTRAINT fk_user_device_user FOREIGN KEY (user_id) REFERENCES `User` (user_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;

ALTER TABLE User_Session
    ADD COLUMN device_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD KEY ix_user_session_device (device_id, revoked_at),
    ADD CONSTRAINT fk_user_session_device FOREIGN KEY (device_id) REFERENCES User_Device (device_id);

ALTER TABLE User_Key
    ADD COLUMN revoked_at DATETIME(3) NULL DEFAULT NULL AFTER activated_at;

ALTER TABLE Folder_Rotation_Job
    ADD KEY ix_folder_rotation_policy (folder_id, policy_version);

ALTER TABLE Folder_Rotation_Job
    DROP INDEX uq_folder_rotation_policy,
    MODIFY COLUMN action ENUM('ADD_MEMBER', 'CHANGE_ROLE', 'REVOKE_MEMBER', 'KEY_COMPROMISE') NOT NULL,
    ADD COLUMN compromise_key_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD UNIQUE KEY uq_folder_rotation_incident (compromise_key_id, folder_id),
    ADD CONSTRAINT fk_folder_rotation_compromise_key FOREIGN KEY (compromise_key_id) REFERENCES User_Key (key_id),
    ADD COLUMN updated_at DATETIME(3) NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP(3);

ALTER TABLE Folder_Deletion_Operation
    ADD COLUMN updated_at TIMESTAMP(3) NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP(3);
