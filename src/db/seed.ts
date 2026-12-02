import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { loadConfig } from "../config.js";
import { closeDatabase, type DbClient, openDatabase, withTransaction } from "./client.js";
import { categories } from "./schema.js";

const CATEGORIES = [
  { id: "cat_electronique", slug: "electronique", nameFr: "Électronique", sortOrder: 10 },
  { id: "cat_mode", slug: "mode", nameFr: "Mode", sortOrder: 20 },
  { id: "cat_maison", slug: "maison", nameFr: "Maison", sortOrder: 30 },
  { id: "cat_sport", slug: "sport", nameFr: "Sport", sortOrder: 40 },
  { id: "cat_beaute", slug: "beaute", nameFr: "Beauté", sortOrder: 50 },
  { id: "cat_collection", slug: "collection", nameFr: "Collection", sortOrder: 60 },
  { id: "cat_auto", slug: "auto", nameFr: "Auto", sortOrder: 70 },
  { id: "cat_autres", slug: "autres", nameFr: "Autres", sortOrder: 80 },
] as const;

export function seedDatabase(client: DbClient): void {
  withTransaction(client, (db) => {
    db.insert(categories)
      .values(CATEGORIES.map((category) => ({ ...category })))
      .onConflictDoUpdate({
        target: categories.id,
        set: {
          slug: sql`excluded.slug`,
          nameFr: sql`excluded.name_fr`,
          sortOrder: sql`excluded.sort_order`,
        },
      })
      .run();
  });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(entry).href === import.meta.url;
}

if (isMainModule()) {
  // The seed CLI only needs the database location. Restricting the env avoids
  // unrelated app settings (for example a test runner's BASE_URL) blocking it.
  const config = loadConfig({ DATABASE_PATH: process.env.DATABASE_PATH });
  const client = openDatabase(config.databasePath);
  try {
    seedDatabase(client);
    console.log(`Database seeded at ${config.databasePath}`);
  } finally {
    closeDatabase(client);
  }
}
