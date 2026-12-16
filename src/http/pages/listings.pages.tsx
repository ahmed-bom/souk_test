import type { Hono } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { isAppError } from "../../domain/errors.js";
import { parseAmount } from "../../domain/money.js";
import type { Clock } from "../../lib/clock.js";
import { createAdminDashboardService } from "../../services/admin-dashboard.service.js";
import { createCategoryService } from "../../services/category.service.js";
import {
  createListingService,
  type ListingSearchQuery,
  type ListingSort,
} from "../../services/listing.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { ErrorPage } from "../../views/layout.js";
import {
  type BrowseFilters,
  BrowsePage,
  HomePage,
  ListingDetailPage,
  SellerProfilePage,
} from "../../views/listings.js";
import { formToken, navCountsFor, walletPillFor } from "./shared.js";

export type ListingPagesDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
};

const PAGE_SIZE = 20;
const HOME_PAGE_SIZE = 8;
const SORTS: readonly ListingSort[] = ["newest", "price_asc", "price_desc"];

const DETAIL_FLASH_MESSAGES: Record<string, string> = {
  achat: "Achat immédiat confirmé",
  "offre-acceptee": "Offre acceptée",
  "contre-acceptee": "Contre-offre acceptée",
};

function detailFlashMessage(statut: string | undefined): string | null {
  return statut === undefined ? null : (DETAIL_FLASH_MESSAGES[statut] ?? null);
}

function parsePage(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return 1;
  }
  const page = Number.parseInt(raw, 10);
  return Number.isSafeInteger(page) && page >= 1 ? page : 1;
}

function parseSort(raw: string | undefined): ListingSort {
  const match = SORTS.find((sort) => sort === raw);
  return match ?? "newest";
}

function parseMinorFilter(raw: string): number | undefined {
  if (raw.trim() === "") {
    return undefined;
  }
  try {
    return parseAmount(raw);
  } catch {
    return undefined;
  }
}

function browseHref(filters: BrowseFilters, page: number): string {
  const params = new URLSearchParams();
  if (filters.q !== "") {
    params.set("q", filters.q);
  }
  if (filters.category !== "") {
    params.set("category", filters.category);
  }
  if (filters.condition !== "") {
    params.set("condition", filters.condition);
  }
  if (filters.city !== "") {
    params.set("city", filters.city);
  }
  if (filters.min !== "") {
    params.set("min", filters.min);
  }
  if (filters.max !== "") {
    params.set("max", filters.max);
  }
  params.set("sort", filters.sort);
  params.set("page", String(page));
  return `/annonces?${params.toString()}`;
}

export function registerListingPages(app: Hono, deps: ListingPagesDeps): void {
  const { config, client, clock } = deps;
  const listings = createListingService({ client, clock, config });
  const categories = createCategoryService(client);
  const wallet = createWalletService(client, clock);
  const notifications = createNotificationService({ client, clock });

  app.get("/", (c) => {
    const currentUser = c.get("user");
    const stats = createAdminDashboardService(client).getStats();
    const categoryTiles = client.sqlite
      .prepare(
        `SELECT c.slug AS slug, c.name_fr AS name_fr, COUNT(l.id) AS n,
           (SELECT li.path FROM listings l2
            JOIN listing_images li ON li.listing_id = l2.id
            WHERE l2.category_id = c.id AND l2.status = 'ACTIVE'
            ORDER BY l2.created_at DESC, li.sort_order ASC LIMIT 1) AS img
         FROM categories c
         LEFT JOIN listings l ON l.category_id = c.id AND l.status = 'ACTIVE'
         GROUP BY c.id
         ORDER BY c.sort_order ASC`,
      )
      .all() as { slug: string; name_fr: string; n: number; img: string | null }[];
    return c.html(
      <HomePage
        user={currentUser}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, currentUser?.id)}
        navCounts={navCountsFor(notifications, currentUser?.id)}
        listings={listings.search({ sort: "newest", page: 1, limit: HOME_PAGE_SIZE })}
        stats={{
          activeListings: stats.active_listings,
          sellers: stats.sellers,
          orders: stats.orders,
        }}
        categoryTiles={categoryTiles.map((row) => ({
          slug: row.slug,
          name: row.name_fr,
          count: row.n,
          imageUrl:
            row.img === null
              ? null
              : `/media/listings/${row.img.slice(row.img.lastIndexOf("/") + 1)}`,
        }))}
        currentPath={c.req.path}
      />,
    );
  });

  app.get("/annonces", (c) => {
    const filters: BrowseFilters = {
      q: c.req.query("q") ?? "",
      category: c.req.query("category") ?? "",
      condition: c.req.query("condition") ?? "",
      city: c.req.query("city") ?? "",
      min: c.req.query("min") ?? "",
      max: c.req.query("max") ?? "",
      sort: parseSort(c.req.query("sort")),
    };
    const page = parsePage(c.req.query("page"));
    const query: ListingSearchQuery = {
      sort: filters.sort as ListingSort,
      page,
      limit: PAGE_SIZE,
    };
    const q = filters.q.trim();
    if (q !== "") {
      query.q = q;
    }
    const category = filters.category.trim();
    if (category !== "") {
      query.category = category;
    }
    const condition = filters.condition.trim();
    if (condition !== "") {
      query.condition = condition;
    }
    const city = filters.city.trim();
    if (city !== "") {
      query.city = city;
    }
    const min = parseMinorFilter(filters.min);
    if (min !== undefined) {
      query.min = min;
    }
    const max = parseMinorFilter(filters.max);
    if (max !== undefined) {
      query.max = max;
    }

    const result = listings.search(query);
    const totalPages = Math.max(1, Math.ceil(result.total / result.limit));

    return c.html(
      <BrowsePage
        user={c.get("user")}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        categories={categories.list()}
        filters={filters}
        listings={result}
        previousHref={page > 1 ? browseHref(filters, page - 1) : null}
        nextHref={page < totalPages ? browseHref(filters, page + 1) : null}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });

  app.get("/annonces/:id", (c) => {
    try {
      const listing = listings.getPublic(c.req.param("id"));
      return c.html(
        <ListingDetailPage
          user={c.get("user")}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          listing={listing}
          flashMessage={detailFlashMessage(c.req.query("statut"))}
          csrfToken={formToken(c)}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />,
      );
    } catch (error) {
      if (isAppError(error) && error.code === "NOT_FOUND") {
        return c.html(
          <ErrorPage
            title="Annonce introuvable"
            message="Cette annonce n'existe pas ou n'est plus disponible."
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
          404,
        );
      }
      throw error;
    }
  });

  app.get("/vendeurs/:id", (c) => {
    const sellerId = c.req.param("id");
    try {
      const page = parsePage(c.req.query("page"));
      const profile = listings.getSellerProfile(sellerId, page, 12);
      const totalPages = Math.max(1, Math.ceil(profile.total / profile.limit));
      return c.html(
        <SellerProfilePage
          user={c.get("user")}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          profile={profile}
          previousHref={page > 1 ? `/vendeurs/${sellerId}?page=${page - 1}` : null}
          nextHref={page < totalPages ? `/vendeurs/${sellerId}?page=${page + 1}` : null}
          csrfToken={formToken(c)}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />,
      );
    } catch (error) {
      if (isAppError(error) && error.code === "NOT_FOUND") {
        return c.html(
          <ErrorPage
            title="Vendeur introuvable"
            message="Ce vendeur n'existe pas."
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
          404,
        );
      }
      throw error;
    }
  });
}
