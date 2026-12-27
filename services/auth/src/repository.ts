import { AppError, type UserRole } from '@stocksafe/common';
import type { Pool } from 'pg';

export interface UserRecord {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly role: UserRole;
  readonly createdAt: Date;
}

export interface PublicUser {
  readonly id: string;
  readonly email: string;
  readonly role: UserRole;
  readonly createdAt: string;
}

export interface CreateUserParams {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly role: UserRole;
}

export interface UserRepository {
  createUser(params: CreateUserParams): Promise<UserRecord>;
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt.toISOString(),
  };
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  created_at: Date;
}

function mapRow(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role,
    createdAt: row.created_at,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === '23505';
}

export class PostgresUserRepository implements UserRepository {
  public constructor(private readonly pool: Pool) {}

  public async createUser(params: CreateUserParams): Promise<UserRecord> {
    try {
      const result = await this.pool.query<UserRow>(
        `INSERT INTO auth.users (id, email, password_hash, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, password_hash, role, created_at`,
        [params.id, params.email, params.passwordHash, params.role],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error('Insert into auth.users returned no row');
      }
      return mapRow(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError(
          409,
          'EMAIL_ALREADY_EXISTS',
          'An account with this email already exists',
        );
      }
      throw err;
    }
  }

  public async findByEmail(email: string): Promise<UserRecord | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT id, email, password_hash, role, created_at
       FROM auth.users
       WHERE email = $1`,
      [email],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  public async findById(id: string): Promise<UserRecord | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT id, email, password_hash, role, created_at
       FROM auth.users
       WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }
}
