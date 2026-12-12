import { and, eq, ne } from "drizzle-orm";
import { Schema } from "effect";
import type { Config } from "../config.js";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import { sessions, users } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import { am } from "../domain/money.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createLedgerService } from "./ledger.service.js";

const DAY_MS = 86_400_000;
const WELCOME_BONUS_AM = am(1_000);
const GENERIC_LOGIN_MESSAGE = "E-mail ou mot de passe incorrect.";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_LETTER = /\p{L}/u;
const PASSWORD_DIGIT = /\d/;

type UserRow = typeof users.$inferSelect;

const ADDRESS_FULL_NAME_MIN = 2;
const ADDRESS_FULL_NAME_MAX = 120;
const ADDRESS_PHONE_MIN = 8;
const ADDRESS_PHONE_MAX = 20;
const ADDRESS_LINE1_MIN = 3;
const ADDRESS_LINE1_MAX = 200;
const ADDRESS_LINE2_MAX = 120;
const ADDRESS_CITY_MIN = 2;
const ADDRESS_CITY_MAX = 100;
const ADDRESS_POSTAL_CODE_MIN = 3;
const ADDRESS_POSTAL_CODE_MAX = 20;

export const AddressSchema = Schema.Struct({
  full_name: Schema.Trim.pipe(
    Schema.check(
      Schema.isMinLength(ADDRESS_FULL_NAME_MIN),
      Schema.isMaxLength(ADDRESS_FULL_NAME_MAX),
    ),
  ),
  phone: Schema.Trim.pipe(
    Schema.check(
      Schema.isMinLength(ADDRESS_PHONE_MIN),
      Schema.isMaxLength(ADDRESS_PHONE_MAX),
      Schema.isPattern(/^\+?[0-9][0-9\s-]*$/),
    ),
  ),
  line1: Schema.Trim.pipe(
    Schema.check(Schema.isMinLength(ADDRESS_LINE1_MIN), Schema.isMaxLength(ADDRESS_LINE1_MAX)),
  ),
  line2: Schema.optionalKey(
    Schema.NullOr(Schema.Trim.pipe(Schema.check(Schema.isMaxLength(ADDRESS_LINE2_MAX)))),
  ),
  city: Schema.Trim.pipe(
    Schema.check(Schema.isMinLength(ADDRESS_CITY_MIN), Schema.isMaxLength(ADDRESS_CITY_MAX)),
  ),
  postal_code: Schema.Trim.pipe(
    Schema.check(
      Schema.isMinLength(ADDRESS_POSTAL_CODE_MIN),
      Schema.isMaxLength(ADDRESS_POSTAL_CODE_MAX),
      Schema.isPattern(/^[0-9A-Za-z -]+$/),
    ),
  ),
  country: Schema.Literal("MA"),
});

export type Address = typeof AddressSchema.Type;

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: "USER" | "ADMIN";
  status: "ACTIVE" | "SUSPENDED";
  kycStatus: "NOT_SUBMITTED" | "PENDING" | "APPROVED" | "REJECTED";
  emailVerified: boolean;
  defaultAddress: Address | null;
};

export type AuthSession = {
  token: string;
  csrfToken: string;
  expiresAt: number;
  user: AuthUser;
};

export type LoadedSession = {
  sessionId: string;
  csrfToken: string;
  expiresAt: number;
  user: AuthUser;
};

export type RegisterInput = {
  name: string;
  email: string;
  password: string;
  ip?: string | null;
  userAgent?: string | null;
};

export type LoginInput = {
  email: string;
  password: string;
  previousSessionToken?: string | null;
  ip?: string | null;
  userAgent?: string | null;
};

export type LoginAsUserInput = {
  email: string;
  previousSessionToken?: string | null;
  ip?: string | null;
  userAgent?: string | null;
};

export type UpdateProfileInput = {
  name?: string;
  defaultAddress?: Address | null;
};

export type AuthService = {
  register(input: RegisterInput): AuthSession;
  login(input: LoginInput): AuthSession;
  loginAsUser(input: LoginAsUserInput): AuthSession;
  logout(token: string): void;
  loadSession(token: string): LoadedSession | null;
  getMe(userId: string): AuthUser | null;
  updateProfile(userId: string, input: UpdateProfileInput): AuthUser;
  changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    keepSessionId?: string,
  ): void;
  revokeAllSessions(userId: string): number;
  markEmailVerified(userId: string): { granted: boolean; user: AuthUser };
};

type CreateAuthServiceOptions = {
  client: DbClient;
  crypto: Crypto;
  clock: Clock;
  config: Config;
};

type IssuedSession = {
  token: string;
  csrfToken: string;
  expiresAt: number;
};

function parseDefaultAddress(json: string | null): Address | null {
  if (json === null) {
    return null;
  }
  try {
    return Schema.decodeUnknownSync(AddressSchema)(JSON.parse(json));
  } catch {
    return null;
  }
}

function toAuthUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role as AuthUser["role"],
    status: row.status as AuthUser["status"],
    kycStatus: row.kycStatus as AuthUser["kycStatus"],
    emailVerified: row.emailVerifiedAt !== null,
    defaultAddress: parseDefaultAddress(row.defaultAddressJson),
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function validateName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 80) {
    throw appError("VALIDATION_ERROR", undefined, "Le nom doit contenir entre 2 et 80 caractères.");
  }
  return trimmed;
}

export function validatePassword(password: string): void {
  if (password.length < 8 || password.length > 200) {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      "Le mot de passe doit contenir entre 8 et 200 caractères.",
    );
  }
  if (!PASSWORD_LETTER.test(password) || !PASSWORD_DIGIT.test(password)) {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      "Le mot de passe doit contenir au moins une lettre et un chiffre.",
    );
  }
}

function validateRegistration(input: RegisterInput): {
  name: string;
  email: string;
  password: string;
} {
  const name = validateName(input.name);

  const email = normalizeEmail(input.email);
  if (!EMAIL_PATTERN.test(email)) {
    throw appError("VALIDATION_ERROR", undefined, "Adresse e-mail invalide.");
  }

  const password = input.password;
  validatePassword(password);

  return { name, email, password };
}

function insertSession(
  db: SoukDb,
  crypto: Crypto,
  userId: string,
  expiresAt: number,
  ip: string | null,
  userAgent: string | null,
): IssuedSession {
  const token = crypto.randomSessionToken();
  const csrfToken = crypto.randomCsrfToken();
  db.insert(sessions)
    .values({
      id: crypto.randomUuid(),
      userId,
      tokenHash: crypto.hashToken(token),
      csrfToken,
      expiresAt,
      ip,
      userAgent,
    })
    .run();

  return { token, csrfToken, expiresAt };
}

export function createAuthService({
  client,
  crypto,
  clock,
  config,
}: CreateAuthServiceOptions): AuthService {
  const sessionExpiry = (now: number): number => now + config.sessionTtlDays * DAY_MS;

  return {
    register(input) {
      const { name, email, password } = validateRegistration(input);

      const existing = client.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .get();
      if (existing !== undefined) {
        throw appError("EMAIL_TAKEN");
      }

      const passwordHash = crypto.hashPassword(password);
      const now = clock.now();
      const expiresAt = sessionExpiry(now);

      return withTransaction(client, (db) => {
        const inserted = db
          .insert(users)
          .values({
            id: crypto.randomUuid(),
            email,
            passwordHash,
            name,
            role: "USER",
            status: "ACTIVE",
            emailVerifiedAt: null,
            kycStatus: "NOT_SUBMITTED",
            welcomeBonusGrantedAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .get();
        if (inserted === undefined) {
          throw new Error("Failed to create the user");
        }

        const session = insertSession(
          db,
          crypto,
          inserted.id,
          expiresAt,
          input.ip ?? null,
          input.userAgent ?? null,
        );

        return {
          token: session.token,
          csrfToken: session.csrfToken,
          expiresAt: session.expiresAt,
          user: toAuthUser(inserted),
        };
      });
    },

    login(input) {
      const email = normalizeEmail(input.email);
      const row = client.db.select().from(users).where(eq(users.email, email)).get();

      if (row === undefined || !crypto.verifyPassword(input.password, row.passwordHash)) {
        throw appError("UNAUTHENTICATED", undefined, GENERIC_LOGIN_MESSAGE);
      }
      if (row.status !== "ACTIVE") {
        throw appError("ACCOUNT_SUSPENDED");
      }

      const now = clock.now();
      const expiresAt = sessionExpiry(now);
      const previousToken = input.previousSessionToken ?? null;

      return withTransaction(client, (db) => {
        if (previousToken !== null && previousToken !== "") {
          db.delete(sessions)
            .where(eq(sessions.tokenHash, crypto.hashToken(previousToken)))
            .run();
        }

        const session = insertSession(
          db,
          crypto,
          row.id,
          expiresAt,
          input.ip ?? null,
          input.userAgent ?? null,
        );

        return {
          token: session.token,
          csrfToken: session.csrfToken,
          expiresAt: session.expiresAt,
          user: toAuthUser(row),
        };
      });
    },

    loginAsUser(input) {
      const email = normalizeEmail(input.email);
      const row = client.db.select().from(users).where(eq(users.email, email)).get();

      if (row === undefined) {
        throw appError("NOT_FOUND");
      }
      if (row.status !== "ACTIVE") {
        throw appError("ACCOUNT_SUSPENDED");
      }

      const now = clock.now();
      const expiresAt = sessionExpiry(now);
      const previousToken = input.previousSessionToken ?? null;

      return withTransaction(client, (db) => {
        if (previousToken !== null && previousToken !== "") {
          db.delete(sessions)
            .where(eq(sessions.tokenHash, crypto.hashToken(previousToken)))
            .run();
        }

        const session = insertSession(
          db,
          crypto,
          row.id,
          expiresAt,
          input.ip ?? null,
          input.userAgent ?? null,
        );

        return {
          token: session.token,
          csrfToken: session.csrfToken,
          expiresAt: session.expiresAt,
          user: toAuthUser(row),
        };
      });
    },

    logout(token) {
      client.db
        .delete(sessions)
        .where(eq(sessions.tokenHash, crypto.hashToken(token)))
        .run();
    },

    loadSession(token) {
      const session = client.db
        .select()
        .from(sessions)
        .where(eq(sessions.tokenHash, crypto.hashToken(token)))
        .get();
      if (session === undefined) {
        return null;
      }

      if (session.expiresAt <= clock.now()) {
        client.db.delete(sessions).where(eq(sessions.id, session.id)).run();
        return null;
      }

      const user = client.db.select().from(users).where(eq(users.id, session.userId)).get();
      if (user === undefined || user.status !== "ACTIVE") {
        client.db.delete(sessions).where(eq(sessions.id, session.id)).run();
        return null;
      }

      return {
        sessionId: session.id,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
        user: toAuthUser(user),
      };
    },

    getMe(userId) {
      const user = client.db.select().from(users).where(eq(users.id, userId)).get();
      return user === undefined ? null : toAuthUser(user);
    },

    updateProfile(userId, input) {
      const now = clock.now();
      const changes: {
        updatedAt: number;
        name?: string;
        defaultAddressJson?: string | null;
      } = { updatedAt: now };

      if (input.name !== undefined) {
        changes.name = validateName(input.name);
      }
      if (input.defaultAddress !== undefined) {
        changes.defaultAddressJson =
          input.defaultAddress === null ? null : JSON.stringify(input.defaultAddress);
      }

      const updated = client.db
        .update(users)
        .set(changes)
        .where(eq(users.id, userId))
        .returning()
        .get();
      if (updated === undefined) {
        throw appError("NOT_FOUND");
      }
      return toAuthUser(updated);
    },

    changePassword(userId, currentPassword, newPassword, keepSessionId) {
      const user = client.db.select().from(users).where(eq(users.id, userId)).get();
      if (user === undefined) {
        throw appError("NOT_FOUND");
      }
      if (!crypto.verifyPassword(currentPassword, user.passwordHash)) {
        throw appError("UNAUTHENTICATED");
      }

      validatePassword(newPassword);
      const passwordHash = crypto.hashPassword(newPassword);
      const now = clock.now();

      withTransaction(client, (db) => {
        db.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, userId)).run();

        db.delete(sessions)
          .where(
            keepSessionId === undefined
              ? eq(sessions.userId, userId)
              : and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)),
          )
          .run();
      });
    },

    revokeAllSessions(userId) {
      return client.db.delete(sessions).where(eq(sessions.userId, userId)).run().changes;
    },

    markEmailVerified(userId) {
      return withTransaction(client, (db) => {
        const current = db.select().from(users).where(eq(users.id, userId)).get();
        if (current === undefined) {
          throw appError("NOT_FOUND");
        }

        const now = clock.now();
        const emailVerifiedAt = current.emailVerifiedAt ?? now;
        let welcomeBonusGrantedAt = current.welcomeBonusGrantedAt;
        let granted = false;

        if (welcomeBonusGrantedAt === null) {
          createLedgerService(client).post({
            type: "WELCOME_BONUS_MAD",
            referenceType: "USER",
            referenceId: userId,
            description: "Bonus de bienvenue",
            lines: [
              {
                account: {
                  ownerType: "USER",
                  ownerId: userId,
                  kind: "USER_MAD",
                  currency: "MAD",
                },
                amount: WELCOME_BONUS_AM,
              },
              {
                account: {
                  ownerType: "SYSTEM",
                  ownerId: "SYSTEM",
                  kind: "SYSTEM_MAD",
                  currency: "MAD",
                },
                amount: -WELCOME_BONUS_AM,
              },
            ],
          });
          welcomeBonusGrantedAt = now;
          granted = true;
        }

        const updated = db
          .update(users)
          .set({ emailVerifiedAt, welcomeBonusGrantedAt, updatedAt: now })
          .where(eq(users.id, userId))
          .returning()
          .get();
        if (updated === undefined) {
          throw appError("NOT_FOUND");
        }

        return { granted, user: toAuthUser(updated) };
      });
    },
  };
}
