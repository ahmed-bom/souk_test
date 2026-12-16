import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import { TRANSACTION_TYPES, type TransactionType } from "../../domain/ledger.js";
import type { ListingStatus } from "../../domain/listing.js";
import { ORDER_STATUS_LABELS, type OrderStatusLabel } from "../../domain/order.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import { createAdminDashboardService } from "../../services/admin-dashboard.service.js";
import { createAdminLedgerService } from "../../services/admin-ledger.service.js";
import { createAdminLogsService } from "../../services/admin-logs.service.js";
import { createAdminUsersService } from "../../services/admin-users.service.js";
import type { AuthUser } from "../../services/auth.service.js";
import { createCategoryService } from "../../services/category.service.js";
import { createDisputeService } from "../../services/dispute.service.js";
import type { KycService, KycSubmissionStatus } from "../../services/kyc.service.js";
import { createListingService } from "../../services/listing.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createOrderService } from "../../services/order.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import {
  AdminAuditPage,
  AdminCategoriesPage,
  AdminDashboardPage,
  AdminDisputesPage,
  AdminEmailsPage,
  AdminKycDetailPage,
  AdminKycQueuePage,
  AdminLedgerDetailPage,
  AdminLedgerPage,
  AdminListingsPage,
  AdminOrderDetailPage,
  AdminOrdersPage,
  AdminUserDetailPage,
  AdminUsersPage,
} from "../../views/admin.js";
import { ErrorPage } from "../../views/layout.js";
import { currentUser } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { formToken, formValue, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type AdminPagesDeps = {
  config: Config;
  kyc: KycService;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

const PAGE_SIZE = 20;

type AdminHandler = (c: Context, user: AuthUser) => Response | Promise<Response>;

function parseFilter(raw: string | undefined): KycSubmissionStatus | null {
  switch (raw) {
    case "pending":
      return "PENDING";
    case "approved":
      return "APPROVED";
    case "rejected":
      return "REJECTED";
    default:
      return null;
  }
}

function parsePage(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return 1;
  }
  const page = Number.parseInt(raw, 10);
  return Number.isSafeInteger(page) && page >= 1 ? page : 1;
}

function buildHref(
  path: string,
  params: Record<string, string>,
  page: number,
  pageParam = "page",
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== "") {
      search.set(key, value);
    }
  }
  search.set(pageParam, String(page));
  return `${path}?${search.toString()}`;
}

function pageLinks(
  path: string,
  params: Record<string, string>,
  page: number,
  total: number,
  limit: number,
  pageParam = "page",
): { previousHref: string | null; nextHref: string | null } {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    previousHref: page > 1 ? buildHref(path, params, page - 1, pageParam) : null,
    nextHref: page < totalPages ? buildHref(path, params, page + 1, pageParam) : null,
  };
}

function requireReason(raw: string, minLength: number, maxLength: number): string {
  const reason = raw.trim();
  if (reason.length < minLength) {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      minLength <= 1
        ? "Le motif est requis."
        : `Le motif est requis (${minLength} caractères minimum).`,
    );
  }
  if (reason.length > maxLength) {
    throw appError("VALIDATION_ERROR", undefined, "Le motif est trop long.");
  }
  return reason;
}

function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function categoryName(raw: string): string {
  const name = raw.trim();
  if (name.length < 2 || name.length > 80) {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      "Le nom de la catégorie est invalide (2 à 80 caractères).",
    );
  }
  return name;
}

export function registerAdminPages(app: Hono, deps: AdminPagesDeps): void {
  const { config, kyc, client, clock, crypto } = deps;
  const dashboard = createAdminDashboardService(client);
  const adminUsers = createAdminUsersService({ client, clock, crypto, config });
  const categories = createCategoryService(client);
  const listings = createListingService({ client, clock, config, crypto });
  const orders = createOrderService({ client, clock, crypto });
  const disputes = createDisputeService({ client, clock, crypto });
  const ledger = createAdminLedgerService(client);
  const logs = createAdminLogsService(client);
  const wallet = createWalletService(client, clock);
  const notifications = createNotificationService({ client, clock });

  const adminOnly = (handler: AdminHandler) => {
    return (c: Context) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }
      if (user.role !== "ADMIN") {
        return c.html(
          <ErrorPage
            title="Accès refusé"
            message="Erreur 403 — Vous n'avez pas les droits nécessaires pour accéder à cette page."
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
          403,
        );
      }
      return handler(c, user);
    };
  };

  const adminGuard: MiddlewareHandler = async (c, next) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    if (user.role !== "ADMIN") {
      return c.html(
        <ErrorPage
          title="Accès refusé"
          message="Erreur 403 — Vous n'avez pas les droits nécessaires pour accéder à cette page."
          user={user}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          csrfToken={formToken(c)}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />,
        403,
      );
    }
    await next();
  };

  function renderError(c: Context, user: AuthUser, title: string, message: string, status: number) {
    return c.html(
      <ErrorPage
        title={title}
        message={message}
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
      status as ContentfulStatusCode,
    );
  }

  function renderUserDetail(
    c: Context,
    user: AuthUser,
    targetId: string,
    options: { errorMessage: string | null; status?: ContentfulStatusCode },
  ) {
    try {
      const page = (
        <AdminUserDetailPage
          user={user}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          detail={adminUsers.getDetail(user.id, targetId)}
          csrfToken={formToken(c)}
          suspendKey={randomUUID()}
          reactivateKey={randomUUID()}
          errorMessage={options.errorMessage}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />
      );
      return options.status === undefined ? c.html(page) : c.html(page, options.status);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return renderError(
        c,
        user,
        "Utilisateur introuvable",
        "Cet utilisateur n'existe pas.",
        ERROR_HTTP_STATUS.NOT_FOUND,
      );
    }
  }

  function renderCategories(
    c: Context,
    user: AuthUser,
    options: { errorMessage: string | null; status?: ContentfulStatusCode },
  ) {
    const page = (
      <AdminCategoriesPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        categories={categories.list()}
        csrfToken={formToken(c)}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderListings(
    c: Context,
    user: AuthUser,
    options: {
      statusFilter: string;
      pageNumber: number;
      errorMessage: string | null;
      status?: ContentfulStatusCode;
    },
  ) {
    const upper = options.statusFilter.toUpperCase();
    const result = listings.listForAdmin(user.id, {
      ...(upper === "" ? {} : { status: upper as ListingStatus }),
      page: options.pageNumber,
      limit: PAGE_SIZE,
    });
    const links = pageLinks(
      "/admin/annonces",
      { status: options.statusFilter },
      options.pageNumber,
      result.total,
      PAGE_SIZE,
    );
    const page = (
      <AdminListingsPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={result.data.map((listing) => ({ listing, removeKey: randomUUID() }))}
        csrfToken={formToken(c)}
        statusFilter={options.statusFilter}
        previousHref={links.previousHref}
        nextHref={links.nextHref}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  function renderOrders(
    c: Context,
    user: AuthUser,
    options: {
      q: string;
      statusFilter: string;
      pageNumber: number;
      errorMessage: string | null;
      status?: ContentfulStatusCode;
    },
  ) {
    const viewer = { id: user.id, role: "ADMIN" as const };
    const q = options.q;
    const status = options.statusFilter;
    const result = orders.listAdmin(viewer, {
      ...(q && { q }),
      ...(status && { status: status as OrderStatusLabel }),
      page: options.pageNumber,
      limit: PAGE_SIZE,
    });
    const links = pageLinks(
      "/admin/commandes",
      { q, status },
      options.pageNumber,
      result.total,
      PAGE_SIZE,
    );
    const page = (
      <AdminOrdersPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={result.data.map((order) => ({ order, cancelKey: randomUUID() }))}
        filters={{ q, status }}
        csrfToken={formToken(c)}
        previousHref={links.previousHref}
        nextHref={links.nextHref}
        errorMessage={options.errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  }

  app.get(
    "/admin/kyc",
    adminOnly((c, user) => {
      const filter = parseFilter(c.req.query("statut"));
      return c.html(
        <AdminKycQueuePage
          user={user}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          rows={kyc.list(user.id, filter ?? undefined)}
          filter={filter}
          csrfToken={formToken(c)}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />,
      );
    }),
  );

  app.get(
    "/admin/kyc/:id",
    adminOnly((c, user) => {
      try {
        return c.html(
          <AdminKycDetailPage
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            detail={kyc.getDetail(user.id, c.req.param("id") ?? "")}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
        );
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <ErrorPage
            title="Dossier introuvable"
            message={error.message}
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    }),
  );

  app.post(
    "/admin/kyc/:id/approuver",
    adminOnly((c, user) => {
      try {
        kyc.approve(user.id, c.req.param("id") ?? "");
        return c.redirect("/admin/kyc", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <ErrorPage
            title="Approbation impossible"
            message={error.message}
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    }),
  );

  app.post(
    "/admin/kyc/:id/rejeter",
    adminOnly(async (c, user) => {
      const body = await readForm(c);
      const reason = formValue(body, "reason");
      try {
        kyc.reject(user.id, c.req.param("id") ?? "", reason);
        return c.redirect("/admin/kyc", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <ErrorPage
            title="Refus impossible"
            message={error.message}
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    }),
  );

  app.get("/admin", adminGuard, (c) => {
    const user = currentUser(c);
    const adminViewer = { id: user.id, role: "ADMIN" as const };
    return c.html(
      <AdminDashboardPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        stats={dashboard.getStats()}
        recentOrders={orders.listAdmin(adminViewer, { page: 1, limit: 5 }).data}
        pendingKyc={kyc.list(user.id, "PENDING").slice(0, 5)}
        openDisputes={disputes.list(adminViewer, { status: "open", page: 1, limit: 5 }).data}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });

  app.get("/admin/utilisateurs", adminGuard, (c) => {
    const user = currentUser(c);
    const q = (c.req.query("q") ?? "").trim();
    const statusRaw = c.req.query("status") ?? "";
    const status = statusRaw === "active" || statusRaw === "suspended" ? statusRaw : "";
    const kycRaw = c.req.query("kyc_status") ?? "";
    const kycStatus =
      kycRaw === "not_submitted" ||
      kycRaw === "pending" ||
      kycRaw === "approved" ||
      kycRaw === "rejected"
        ? kycRaw
        : "";
    const page = parsePage(c.req.query("page"));
    const result = adminUsers.list(user.id, {
      ...(q === "" ? {} : { q }),
      ...(status === "" ? {} : { status: status as "active" | "suspended" }),
      ...(kycStatus === ""
        ? {}
        : {
            kycStatus: kycStatus as "not_submitted" | "pending" | "approved" | "rejected",
          }),
      page,
      limit: PAGE_SIZE,
    });
    const links = pageLinks(
      "/admin/utilisateurs",
      { q, status, kyc_status: kycStatus },
      page,
      result.total,
      PAGE_SIZE,
    );
    return c.html(
      <AdminUsersPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={result.data}
        filters={{ q, status, kycStatus }}
        previousHref={links.previousHref}
        nextHref={links.nextHref}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });

  const userDetailFlash: Record<string, string> = {
    "motif-requis": "Le motif est requis.",
    "motif-invalide": "Le motif est invalide.",
    "suspension-impossible": "Erreur : cette suspension est impossible pour le moment.",
    "reactivation-impossible": "Erreur : cette réactivation est impossible pour le moment.",
  };

  app.get("/admin/utilisateurs/:id", adminGuard, (c) => {
    const user = currentUser(c);
    const flashKey = c.req.query("statut");
    const errorMessage = flashKey === undefined ? null : (userDetailFlash[flashKey] ?? null);
    return renderUserDetail(c, user, c.req.param("id") ?? "", { errorMessage });
  });

  app.post(
    "/admin/utilisateurs/:id/suspendre",
    adminGuard,
    idempotencyMiddleware({ client, clock, endpoint: "page.admin.user.suspend" }),
    async (c) => {
      const user = currentUser(c);
      const targetId = c.req.param("id") ?? "";
      let rawReason = "";
      try {
        const body = await readForm(c);
        rawReason = formValue(body, "reason");
        const reason = requireReason(rawReason, 1, 200);
        adminUsers.suspend(user.id, targetId, reason);
        return c.redirect(`/admin/utilisateurs/${targetId}`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        const key =
          error.code === "VALIDATION_ERROR"
            ? rawReason.trim() === ""
              ? "motif-requis"
              : "motif-invalide"
            : "suspension-impossible";
        return c.redirect(`/admin/utilisateurs/${targetId}?statut=${key}`, 303);
      }
    },
  );

  app.post(
    "/admin/utilisateurs/:id/reactiver",
    adminGuard,
    idempotencyMiddleware({ client, clock, endpoint: "page.admin.user.unsuspend" }),
    (c) => {
      const user = currentUser(c);
      const targetId = c.req.param("id") ?? "";
      try {
        adminUsers.unsuspend(user.id, targetId);
        return c.redirect(`/admin/utilisateurs/${targetId}`, 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.redirect(`/admin/utilisateurs/${targetId}?statut=reactivation-impossible`, 303);
      }
    },
  );

  app.get("/admin/categories", adminGuard, (c) => {
    return renderCategories(c, currentUser(c), { errorMessage: null });
  });

  app.post("/admin/categories", adminGuard, async (c) => {
    const user = currentUser(c);
    try {
      const body = await readForm(c);
      const name = categoryName(formValue(body, "name"));
      const slug = slugify(name);
      if (slug.length < 2 || slug.length > 64) {
        throw appError(
          "VALIDATION_ERROR",
          undefined,
          "Le nom de la catégorie est invalide (2 à 80 caractères).",
        );
      }
      categories.create({ name_fr: name, slug });
      return c.redirect("/admin/categories", 303);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      const message =
        error.code === "CONFLICT" ? "Une catégorie avec ce nom existe déjà." : error.message;
      return renderCategories(c, user, {
        errorMessage: message,
        status: ERROR_HTTP_STATUS[error.code],
      });
    }
  });

  app.post("/admin/categories/:id/renommer", adminGuard, async (c) => {
    const user = currentUser(c);
    try {
      const body = await readForm(c);
      const name = categoryName(formValue(body, "name"));
      categories.update(c.req.param("id") ?? "", { name_fr: name });
      return c.redirect("/admin/categories", 303);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      const message =
        error.code === "CONFLICT"
          ? "Une catégorie avec ce nom existe déjà."
          : error.code === "NOT_FOUND"
            ? "Cette catégorie n'existe pas."
            : error.message;
      return renderCategories(c, user, {
        errorMessage: message,
        status: ERROR_HTTP_STATUS[error.code],
      });
    }
  });

  app.post("/admin/categories/:id/supprimer", adminGuard, (c) => {
    const user = currentUser(c);
    try {
      categories.remove(c.req.param("id") ?? "");
      return c.redirect("/admin/categories", 303);
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      const message =
        error.code === "CONFLICT"
          ? "Cette catégorie est utilisée par des annonces et ne peut pas être supprimée."
          : error.code === "NOT_FOUND"
            ? "Cette catégorie n'existe pas."
            : error.message;
      return renderCategories(c, user, {
        errorMessage: message,
        status: ERROR_HTTP_STATUS[error.code],
      });
    }
  });

  app.get("/admin/annonces", adminGuard, (c) => {
    const user = currentUser(c);
    const raw = (c.req.query("status") ?? "").toLowerCase();
    const allowed = ["active", "paused", "sold", "expired", "removed"];
    const statusFilter = allowed.includes(raw) ? raw : "";
    return renderListings(c, user, {
      statusFilter,
      pageNumber: parsePage(c.req.query("page")),
      errorMessage: null,
    });
  });

  app.post(
    "/admin/annonces/:id/retirer",
    adminGuard,
    idempotencyMiddleware({ client, clock, endpoint: "page.admin.listing.remove" }),
    async (c) => {
      const user = currentUser(c);
      try {
        const body = await readForm(c);
        const reason = requireReason(formValue(body, "reason"), 3, 500);
        listings.adminRemove(user.id, c.req.param("id") ?? "", reason);
        return c.redirect("/admin/annonces", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderListings(c, user, {
          statusFilter: "",
          pageNumber: 1,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/admin/commandes", adminGuard, (c) => {
    const q = (c.req.query("q") ?? "").trim();
    const rawStatus = (c.req.query("status") ?? "").toLowerCase();
    const status = (ORDER_STATUS_LABELS as readonly string[]).includes(rawStatus) ? rawStatus : "";
    return renderOrders(c, currentUser(c), {
      q,
      statusFilter: status,
      pageNumber: parsePage(c.req.query("page")),
      errorMessage: null,
    });
  });

  app.post(
    "/admin/commandes/:id/annuler",
    adminGuard,
    idempotencyMiddleware({ client, clock, endpoint: "page.admin.order.cancel" }),
    async (c) => {
      const user = currentUser(c);
      try {
        const body = await readForm(c);
        const reason = requireReason(formValue(body, "reason"), 1, 200);
        orders.cancelAdmin({ id: user.id, role: "ADMIN" }, c.req.param("id") ?? "", reason);
        return c.redirect("/admin/commandes", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderOrders(c, user, {
          q: "",
          statusFilter: "",
          pageNumber: 1,
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.get("/admin/commandes/:id", adminGuard, (c) => {
    const user = currentUser(c);
    try {
      const order = orders.get({ id: user.id, role: "ADMIN" }, c.req.param("id") ?? "");
      return c.html(
        <AdminOrderDetailPage
          user={user}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          order={order}
          csrfToken={formToken(c)}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />,
      );
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return renderError(
        c,
        user,
        "Commande introuvable",
        "Cette commande n'existe pas.",
        ERROR_HTTP_STATUS.NOT_FOUND,
      );
    }
  });

  app.get("/admin/litiges", adminGuard, (c) => {
    const user = currentUser(c);
    const result = disputes.list({ id: user.id, role: "ADMIN" }, { page: 1, limit: PAGE_SIZE });
    return c.html(
      <AdminDisputesPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={result.data}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });

  app.get("/admin/registre", adminGuard, (c) => {
    const user = currentUser(c);
    const typeRaw = c.req.query("type") ?? "";
    const selectedType = (TRANSACTION_TYPES as readonly string[]).includes(typeRaw) ? typeRaw : "";
    const page = parsePage(c.req.query("page"));
    const accountsPage = parsePage(c.req.query("accounts_page"));
    const accountsResult = ledger.listAccounts({ page: accountsPage, limit: PAGE_SIZE });
    const result = ledger.listTransactions({
      ...(selectedType === "" ? {} : { type: selectedType as TransactionType }),
      page,
      limit: PAGE_SIZE,
    });
    const links = pageLinks(
      "/admin/registre",
      { type: selectedType, accounts_page: String(accountsPage) },
      page,
      result.total,
      PAGE_SIZE,
    );
    const accountsLinks = pageLinks(
      "/admin/registre",
      { type: selectedType, page: String(page) },
      accountsPage,
      accountsResult.total,
      PAGE_SIZE,
      "accounts_page",
    );
    return c.html(
      <AdminLedgerPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        accounts={accountsResult.data}
        transactions={result.data}
        selectedType={selectedType}
        previousHref={links.previousHref}
        nextHref={links.nextHref}
        accountsPreviousHref={accountsLinks.previousHref}
        accountsNextHref={accountsLinks.nextHref}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });

  app.get("/admin/registre/:id", adminGuard, (c) => {
    const user = currentUser(c);
    try {
      const detail = ledger.getTransaction(c.req.param("id") ?? "");
      return c.html(
        <AdminLedgerDetailPage
          user={user}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          detail={detail}
          csrfToken={formToken(c)}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />,
      );
    } catch (error) {
      if (!isAppError(error)) {
        throw error;
      }
      return renderError(
        c,
        user,
        "Transaction introuvable",
        "Cette transaction n'existe pas.",
        ERROR_HTTP_STATUS.NOT_FOUND,
      );
    }
  });

  app.get("/admin/emails", adminGuard, (c) => {
    const user = currentUser(c);
    const page = parsePage(c.req.query("page"));
    const result = logs.listOutbox({ page, limit: PAGE_SIZE });
    const links = pageLinks("/admin/emails", {}, page, result.total, PAGE_SIZE);
    return c.html(
      <AdminEmailsPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={result.data}
        previousHref={links.previousHref}
        nextHref={links.nextHref}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });

  app.get("/admin/audit", adminGuard, (c) => {
    const user = currentUser(c);
    const actor = c.req.query("actor") ?? "";
    const action = c.req.query("action") ?? "";
    const entityType = c.req.query("entity_type") ?? "";
    const entityId = c.req.query("entity_id") ?? "";
    const page = parsePage(c.req.query("page"));
    const result = logs.listAudit({
      ...(actor === "" ? {} : { actor }),
      ...(action === "" ? {} : { action }),
      ...(entityType === "" ? {} : { entityType }),
      ...(entityId === "" ? {} : { entityId }),
      page,
      limit: PAGE_SIZE,
    });
    const links = pageLinks(
      "/admin/audit",
      { actor, action, entity_type: entityType, entity_id: entityId },
      page,
      result.total,
      PAGE_SIZE,
    );
    return c.html(
      <AdminAuditPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        rows={result.data}
        filters={{ actor, action, entityType, entityId }}
        previousHref={links.previousHref}
        nextHref={links.nextHref}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
    );
  });
}
