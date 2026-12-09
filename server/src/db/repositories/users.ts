import type { Db } from '../index';
import type { Role, UserIdentity } from '../../types';

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  role: Role;
  disabled: number;
  totp_secret: string | null;
  totp_enabled: number;
  mfa_backup_codes: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicUser extends UserIdentity {
  disabled: boolean;
  totpEnabled: boolean;
  createdAt: string;
}

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    disabled: row.disabled === 1,
    totpEnabled: row.totp_enabled === 1,
    createdAt: row.created_at,
  };
}

export class UserRepository {
  constructor(private readonly db: Db) {}

  findById(id: string): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  }

  findByEmail(email: string): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email) as
      | UserRow
      | undefined;
  }

  list(): PublicUser[] {
    const rows = this.db
      .prepare('SELECT * FROM users ORDER BY name ASC, email ASC')
      .all() as UserRow[];
    return rows.map(toPublicUser);
  }

  create(input: {
    id: string;
    email: string;
    name: string;
    passwordHash: string;
    role: Role;
    now: string;
  }): UserRow {
    this.db
      .prepare(
        'INSERT INTO users (id, email, name, password_hash, role, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      )
      .run(input.id, input.email, input.name, input.passwordHash, input.role, input.now, input.now);
    return this.findById(input.id)!;
  }

  updatePassword(id: string, passwordHash: string, now: string): void {
    this.db
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(passwordHash, now, id);
  }

  updateTotp(id: string, encryptedSecret: string | null, enabled: boolean, now: string): void {
    this.db
      .prepare('UPDATE users SET totp_secret = ?, totp_enabled = ?, updated_at = ? WHERE id = ?')
      .run(encryptedSecret, enabled ? 1 : 0, now, id);
  }

  updateBackupCodes(id: string, codesJson: string | null, now: string): void {
    this.db
      .prepare('UPDATE users SET mfa_backup_codes = ?, updated_at = ? WHERE id = ?')
      .run(codesJson, now, id);
  }

  setDisabled(id: string, disabled: boolean, now: string): void {
    this.db
      .prepare('UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?')
      .run(disabled ? 1 : 0, now, id);
  }

  countAdmins(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled = 0")
      .get() as { count: number };
    return row.count;
  }
}
