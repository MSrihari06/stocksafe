import { randomUUID } from 'node:crypto';
import { AppError, signAccessToken, type JwtConfig } from '@stocksafe/common';
import { hashPassword, verifyPassword } from './password.js';
import { toPublicUser, type PublicUser, type UserRepository } from './repository.js';
import type { LoginInput, RegisterInput } from './validation.js';

export interface AuthResult {
  readonly user: PublicUser;
  readonly accessToken: string;
  readonly expiresIn: JwtConfig['expiresIn'];
}

export interface AuthServiceOptions {
  readonly repository: UserRepository;
  readonly jwtConfig: JwtConfig;
  readonly bcryptRounds: number;
}

export class AuthService {
  private readonly repository: UserRepository;
  private readonly jwtConfig: JwtConfig;
  private readonly bcryptRounds: number;
  private dummyHashPromise: Promise<string> | null = null;

  public constructor(options: AuthServiceOptions) {
    this.repository = options.repository;
    this.jwtConfig = options.jwtConfig;
    this.bcryptRounds = options.bcryptRounds;
  }

  private getDummyHash(): Promise<string> {
    if (!this.dummyHashPromise) {
      this.dummyHashPromise = hashPassword(
        'not-a-real-user-password-timing-guard',
        this.bcryptRounds,
      );
    }
    return this.dummyHashPromise;
  }

  public async register(input: RegisterInput): Promise<AuthResult> {
    const existing = await this.repository.findByEmail(input.email);
    if (existing) {
      throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }

    const passwordHash = await hashPassword(input.password, this.bcryptRounds);
    // Public signup MUST always assign the lowest-privilege role.
    const user = await this.repository.createUser({
      id: randomUUID(),
      email: input.email,
      passwordHash,
      role: 'customer',
    });

    const accessToken = signAccessToken({ userId: user.id, role: user.role }, this.jwtConfig);
    return {
      user: toPublicUser(user),
      accessToken,
      expiresIn: this.jwtConfig.expiresIn,
    };
  }

  public async login(input: LoginInput): Promise<AuthResult> {
    const user = await this.repository.findByEmail(input.email);
    if (!user) {
      // Equalize timing to avoid leaking whether an email address is registered.
      await verifyPassword(input.password, await this.getDummyHash());
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const matches = await verifyPassword(input.password, user.passwordHash);
    if (!matches) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const accessToken = signAccessToken({ userId: user.id, role: user.role }, this.jwtConfig);
    return {
      user: toPublicUser(user),
      accessToken,
      expiresIn: this.jwtConfig.expiresIn,
    };
  }

  public async getMe(userId: string): Promise<PublicUser> {
    const user = await this.repository.findById(userId);
    if (!user) {
      throw new AppError(401, 'INVALID_TOKEN', 'User account no longer exists');
    }
    return toPublicUser(user);
  }
}
