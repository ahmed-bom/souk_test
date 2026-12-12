import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import { type DbClient, withTransaction } from "../db/client.js";
import { emailOutbox, emailTokens, users } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import {
  emailVerificationNotification,
  passwordResetNotification,
} from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { type AuthService, validatePassword } from "./auth.service.js";
import { notify } from "./notification.service.js";

const TOKEN_BYTES = 32;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const INVALID_TOKEN_MESSAGE =
  "Ce lien est invalide ou a expiré. Veuillez demander un nouveau lien.";

export type IssuedVerification = {
  token: string;
  tokenLink: string;
  outboxId: string;
};

export type VerifiedEmail = {
  userId: string;
  granted: boolean;
};

export type EmailTokenService = {
  issueVerification(userId: string): IssuedVerification | null;
  verifyEmail(token: string): VerifiedEmail;
  requestPasswordReset(email: string): void;
  resetPassword(token: string, newPassword: string): void;
};

type CreateEmailTokenServiceOptions = {
  client: DbClient;
  crypto: Crypto;
  clock: Clock;
  config: Config;
  auth: AuthService;
};

export function createEmailTokenService({
  client,
  crypto,
  clock,
  config,
  auth,
}: CreateEmailTokenServiceOptions): EmailTokenService {
  return {
    issueVerification(userId) {
      const user = client.db.select().from(users).where(eq(users.id, userId)).get();
      if (user === undefined) {
        throw appError("NOT_FOUND");
      }
      if (user.emailVerifiedAt !== null) {
        return null;
      }

      const token = crypto.randomToken(TOKEN_BYTES);
      const tokenLink = `${config.baseUrl}/verifier?token=${token}`;
      const now = clock.now();
      const outboxId = crypto.randomUuid();

      return withTransaction(client, (db) => {
        db.insert(emailTokens)
          .values({
            id: crypto.randomUuid(),
            userId: user.id,
            type: "EMAIL_VERIFICATION",
            tokenHash: crypto.hashToken(token),
            expiresAt: now + DAY_MS,
            usedAt: null,
          })
          .run();

        db.insert(emailOutbox)
          .values({
            id: outboxId,
            toEmail: user.email,
            subject: "Vérifiez votre adresse e-mail",
            body: `Bonjour ${user.name},\n\nMerci de confirmer votre adresse e-mail en ouvrant ce lien :\n${tokenLink}\n\nCe lien expire dans 24 heures.`,
            tokenLink,
          })
          .run();

        return { token, tokenLink, outboxId };
      });
    },

    verifyEmail(token) {
      const tokenHash = crypto.hashToken(token);

      return withTransaction(client, (db) => {
        const row = db.select().from(emailTokens).where(eq(emailTokens.tokenHash, tokenHash)).get();
        const now = clock.now();

        if (
          row === undefined ||
          row.type !== "EMAIL_VERIFICATION" ||
          row.usedAt !== null ||
          row.expiresAt <= now
        ) {
          throw appError("VALIDATION_ERROR", undefined, INVALID_TOKEN_MESSAGE);
        }

        db.update(emailTokens).set({ usedAt: now }).where(eq(emailTokens.id, row.id)).run();

        const granted = auth.markEmailVerified(row.userId).granted;
        notify(db, crypto, {
          userId: row.userId,
          link: "/connexion",
          now,
          content: emailVerificationNotification(),
        });

        return { userId: row.userId, granted };
      });
    },

    requestPasswordReset(email) {
      const normalized = email.trim().toLowerCase();
      const user = client.db.select().from(users).where(eq(users.email, normalized)).get();
      if (user === undefined) {
        return;
      }

      const token = crypto.randomToken(TOKEN_BYTES);
      const tokenLink = `${config.baseUrl}/reinitialiser?token=${token}`;
      const now = clock.now();

      withTransaction(client, (db) => {
        db.insert(emailTokens)
          .values({
            id: crypto.randomUuid(),
            userId: user.id,
            type: "PASSWORD_RESET",
            tokenHash: crypto.hashToken(token),
            expiresAt: now + HOUR_MS,
            usedAt: null,
          })
          .run();

        db.insert(emailOutbox)
          .values({
            id: crypto.randomUuid(),
            toEmail: user.email,
            subject: "Réinitialisez votre mot de passe",
            body: `Bonjour ${user.name},\n\nPour choisir un nouveau mot de passe, ouvrez ce lien :\n${tokenLink}\n\nCe lien expire dans 1 heure.`,
            tokenLink,
          })
          .run();
      });
    },

    resetPassword(token, newPassword) {
      validatePassword(newPassword);
      const tokenHash = crypto.hashToken(token);

      withTransaction(client, (db) => {
        const row = db.select().from(emailTokens).where(eq(emailTokens.tokenHash, tokenHash)).get();
        const now = clock.now();

        if (
          row === undefined ||
          row.type !== "PASSWORD_RESET" ||
          row.usedAt !== null ||
          row.expiresAt <= now
        ) {
          throw appError("VALIDATION_ERROR", undefined, INVALID_TOKEN_MESSAGE);
        }

        db.update(emailTokens).set({ usedAt: now }).where(eq(emailTokens.id, row.id)).run();
        db.update(users)
          .set({ passwordHash: crypto.hashPassword(newPassword), updatedAt: now })
          .where(eq(users.id, row.userId))
          .run();
        auth.revokeAllSessions(row.userId);
        notify(db, crypto, {
          userId: row.userId,
          link: "/connexion",
          now,
          content: passwordResetNotification(),
        });
      });
    },
  };
}
