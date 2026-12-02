import { Context, Effect, Layer } from "effect";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { LedgerRepo } from "../db/repositories/ledger.repo.js";
import { type Clock, createClock } from "../lib/clock.js";
import { type Crypto, createCrypto } from "../lib/crypto.js";
import { createEmail, type Email } from "../lib/email.js";
import { createFiles, type Files } from "../lib/files.js";
import { createLogger, type Logger } from "../lib/logger.js";
import { createRateLimiter, type RateLimiter } from "../lib/rate-limit.js";
import { createLedgerService } from "./ledger.service.js";

export type ConfigServiceShape = Config;
export type DatabaseServiceShape = DbClient;
export type ClockServiceShape = Clock;
export type CryptoServiceShape = Crypto;
export type EmailServiceShape = Email;
export type FilesServiceShape = Files;
export type RateLimiterServiceShape = RateLimiter;
export type LoggerServiceShape = Logger;

export class ConfigService extends Context.Service<ConfigService, ConfigServiceShape>()(
  "souk/ConfigService",
) {}
export class DatabaseService extends Context.Service<DatabaseService, DatabaseServiceShape>()(
  "souk/DatabaseService",
) {}
export class ClockService extends Context.Service<ClockService, ClockServiceShape>()(
  "souk/ClockService",
) {}
export class CryptoService extends Context.Service<CryptoService, CryptoServiceShape>()(
  "souk/CryptoService",
) {}
export class EmailService extends Context.Service<EmailService, EmailServiceShape>()(
  "souk/EmailService",
) {}
export class FilesService extends Context.Service<FilesService, FilesServiceShape>()(
  "souk/FileService",
) {}
export class RateLimiterService extends Context.Service<
  RateLimiterService,
  RateLimiterServiceShape
>()("souk/RateLimiterService") {}
export class LoggerService extends Context.Service<LoggerService, LoggerServiceShape>()(
  "souk/LoggerService",
) {}

export type AppServices =
  | ConfigService
  | DatabaseService
  | ClockService
  | CryptoService
  | EmailService
  | FilesService
  | RateLimiterService
  | LoggerService
  | LedgerRepo;

export type AppLayerOptions = {
  config: Config;
  client: DbClient;
  realNow?: () => number;
};

export function createAppLayer(options: AppLayerOptions): Layer.Layer<AppServices> {
  const { config, client, realNow } = options;
  const databaseLayer = Layer.succeed(DatabaseService, client);

  const clockLayer = Layer.effect(
    ClockService,
    Effect.gen(function* () {
      const database = yield* DatabaseService;
      return createClock(database, realNow);
    }),
  );

  const emailLayer = Layer.effect(
    EmailService,
    Effect.gen(function* () {
      const database = yield* DatabaseService;
      return createEmail(database);
    }),
  );

  const ledgerRepoLayer = Layer.effect(
    LedgerRepo,
    Effect.gen(function* () {
      const database = yield* DatabaseService;
      return createLedgerService(database);
    }),
  );

  const databaseDependent = Layer.mergeAll(clockLayer, emailLayer, ledgerRepoLayer).pipe(
    Layer.provideMerge(databaseLayer),
  );

  const independent = Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(CryptoService, createCrypto()),
    Layer.succeed(FilesService, createFiles(config.uploadDir)),
    Layer.succeed(RateLimiterService, createRateLimiter()),
    Layer.succeed(LoggerService, createLogger(config)),
  );

  return Layer.mergeAll(independent, databaseDependent) as Layer.Layer<AppServices>;
}

export function runApp<A, E>(
  effect: Effect.Effect<A, E, AppServices>,
  options: AppLayerOptions,
): Promise<A> {
  return Effect.runPromise(Effect.provide(effect, createAppLayer(options)));
}
