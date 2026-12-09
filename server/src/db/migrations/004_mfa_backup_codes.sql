-- One-time MFA backup code hashes (SHA-256 of normalized code), JSON array.
ALTER TABLE users ADD COLUMN mfa_backup_codes TEXT;
