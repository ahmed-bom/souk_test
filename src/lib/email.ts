import { randomUUID } from "node:crypto";
import type { DbClient } from "../db/client.js";
import { emailOutbox } from "../db/schema.js";

export type EmailMessage = {
  to: string;
  subject: string;
  body: string;
  tokenLink?: string | null;
};

export type Email = {
  send(message: EmailMessage): string;
};

export function createEmail(client: DbClient): Email {
  return {
    send(message) {
      const id = randomUUID();
      client.db
        .insert(emailOutbox)
        .values({
          id,
          toEmail: message.to,
          subject: message.subject,
          body: message.body,
          tokenLink: message.tokenLink ?? null,
        })
        .run();
      return id;
    },
  };
}
