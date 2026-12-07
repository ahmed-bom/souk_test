import { randomUUID } from "node:crypto";
import { and, asc, eq, ne } from "drizzle-orm";
import { type DbClient, withTransaction } from "../db/client.js";
import { categories, listings } from "../db/schema.js";
import { appError } from "../domain/errors.js";

export type Category = {
  id: string;
  slug: string;
  name_fr: string;
  sort_order: number;
};

export type CreateCategoryInput = {
  name_fr: string;
  slug: string;
  sort_order?: number;
};

export type UpdateCategoryInput = {
  name_fr?: string;
  slug?: string;
  sort_order?: number;
};

export type CategoryService = {
  list(): Category[];
  create(input: CreateCategoryInput): Category;
  update(id: string, input: UpdateCategoryInput): Category;
  remove(id: string): void;
};

function toCategory(row: typeof categories.$inferSelect): Category {
  return {
    id: row.id,
    slug: row.slug,
    name_fr: row.nameFr,
    sort_order: row.sortOrder,
  };
}

export function createCategoryService(client: DbClient): CategoryService {
  return {
    list() {
      return client.db
        .select()
        .from(categories)
        .orderBy(asc(categories.sortOrder), asc(categories.slug))
        .all()
        .map(toCategory);
    },

    create(input) {
      const row = client.db
        .insert(categories)
        .values({
          id: randomUUID(),
          slug: input.slug,
          nameFr: input.name_fr,
          sortOrder: input.sort_order ?? 0,
        })
        .onConflictDoNothing()
        .returning()
        .get();

      if (row === undefined) {
        throw appError("CONFLICT");
      }
      return toCategory(row);
    },

    update(id, input) {
      return withTransaction(client, (db) => {
        const existing = db.select().from(categories).where(eq(categories.id, id)).get();
        if (existing === undefined) {
          throw appError("NOT_FOUND");
        }

        const changes: { nameFr?: string; slug?: string; sortOrder?: number } = {};
        if (input.name_fr !== undefined) {
          changes.nameFr = input.name_fr;
        }
        if (input.slug !== undefined) {
          const duplicate = db
            .select({ id: categories.id })
            .from(categories)
            .where(and(eq(categories.slug, input.slug), ne(categories.id, id)))
            .get();
          if (duplicate !== undefined) {
            throw appError("CONFLICT");
          }
          changes.slug = input.slug;
        }
        if (input.sort_order !== undefined) {
          changes.sortOrder = input.sort_order;
        }

        db.update(categories).set(changes).where(eq(categories.id, id)).run();
        return toCategory({ ...existing, ...changes });
      });
    },

    remove(id) {
      withTransaction(client, (db) => {
        const existing = db
          .select({ id: categories.id })
          .from(categories)
          .where(eq(categories.id, id))
          .get();
        if (existing === undefined) {
          throw appError("NOT_FOUND");
        }

        const referenced = db
          .select({ id: listings.id })
          .from(listings)
          .where(eq(listings.categoryId, id))
          .limit(1)
          .get();
        if (referenced !== undefined) {
          throw appError("CONFLICT");
        }

        db.delete(categories).where(eq(categories.id, id)).run();
      });
    },
  };
}
