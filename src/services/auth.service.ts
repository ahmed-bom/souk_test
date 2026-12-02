import { eq } from "drizzle-orm";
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

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: "USER" | "ADMIN";
  status: "ACTIVE" | "SUSPENDED";
  kycStatus: "NOT_SUBMITTED" | "PENDING" | "APPROVED" | "REJECTED";
  emailVerified: boolean;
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

export type AuthService = {
  register(input: RegisterInput): AuthSession;
  login(input: LoginInput): AuthSession;
  logout(token: string): void;
  loadSession(token: string): LoadedSession | null;
  getMe(userId: string): AuthUser | null;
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

function toAuthUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role as AuthUser["role"],
    status: row.status as AuthUser["status"],
    kycStatus: row.kycStatus as AuthUser["kycStatus"],
    emailVerified: row.emailVerifiedAt !== null,
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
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
  const name = input.name.trim();
  if (name.length < 2 || name.length > 80) {
    throw appError("VALIDATION_ERROR", undefined, "Le nom doit contenir entre 2 et 80 caractères.");
  }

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
