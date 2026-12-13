ALTER TABLE User_Key
    ADD COLUMN certificate_pem TEXT NULL,
    ADD COLUMN certificate_issuer VARCHAR(255) NULL,
    ADD COLUMN certificate_serial VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD COLUMN certificate_fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    ADD COLUMN certificate_status ENUM('ACTIVE', 'INVALIDATED') NULL,
    ADD CONSTRAINT uq_user_key_certificate_fingerprint UNIQUE (certificate_fingerprint),
    ADD CONSTRAINT ck_user_key_certificate_fields CHECK (
        (certificate_status IS NULL AND certificate_pem IS NULL AND certificate_issuer IS NULL
            AND certificate_serial IS NULL AND certificate_fingerprint IS NULL)
        OR
        (purpose = 'SIGNING' AND certificate_status IS NOT NULL AND certificate_pem IS NOT NULL
            AND certificate_issuer IS NOT NULL AND certificate_serial IS NOT NULL AND certificate_fingerprint IS NOT NULL)
    );
