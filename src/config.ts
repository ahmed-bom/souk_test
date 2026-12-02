export type Config = {
  nodeEnv: "development" | "test" | "production";
  port: number;
  baseUrl: string;
  databasePath: string;
  uploadDir: string;
  demoMode: boolean;
  sessionTtlDays: number;
  logLevel: "debug" | "info" | "warn" | "error";
  cookieSecure: boolean;
  trustProxy: boolean;
  maxUploadMb: number;
};

type Env = Record<string, string | undefined>;

const NODE_ENVS = ["development", "test", "production"] as const;
const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

function enumValue<T extends string>(env: Env, key: string, allowed: readonly T[], fallback: T): T {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const match = allowed.find((value) => value === raw);
  if (match === undefined) {
    throw new Error(`${key} must be one of: ${allowed.join(", ")}`);
  }
  return match;
}

function booleanValue(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${key} must be "true" or "false"`);
}

function integerValue(env: Env, key: string, fallback: number, max?: number): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  const valid = Number.isSafeInteger(value) && value >= 1 && (max === undefined || value <= max);
  if (!valid) {
    throw new Error(
      max === undefined
        ? `${key} must be a positive integer`
        : `${key} must be an integer between 1 and ${max}`,
    );
  }
  return value;
}

function pathValue(env: Env, key: string, fallback: string): string {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (value === "") throw new Error(`${key} must not be empty`);
  return value;
}

function parseBaseUrl(raw: string | undefined): { value: string; secure: boolean } {
  const input = (raw ?? "http://localhost:3000").trim();
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("BASE_URL must be an absolute http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("BASE_URL must be an absolute http or https URL");
  }
  return {
    value: input.endsWith("/") ? input.slice(0, -1) : input,
    secure: url.protocol === "https:",
  };
}

export function loadConfig(env: Env): Config {
  const nodeEnv = enumValue(env, "NODE_ENV", NODE_ENVS, "development");
  const demoMode = booleanValue(env, "DEMO_MODE", true);
  const cookieSecure = booleanValue(env, "COOKIE_SECURE", false);
  const baseUrl = parseBaseUrl(env.BASE_URL);

  if (nodeEnv === "production" && !demoMode) {
    if (!cookieSecure) {
      throw new Error("COOKIE_SECURE must be true when NODE_ENV=production and DEMO_MODE=false");
    }
    if (!baseUrl.secure) {
      throw new Error("BASE_URL must be https when NODE_ENV=production and DEMO_MODE=false");
    }
  }

  return {
    nodeEnv,
    port: integerValue(env, "PORT", 3000, 65535),
    baseUrl: baseUrl.value,
    databasePath: pathValue(env, "DATABASE_PATH", "./data/souk.db"),
    uploadDir: pathValue(env, "UPLOAD_DIR", "./data/uploads"),
    demoMode,
    sessionTtlDays: integerValue(env, "SESSION_TTL_DAYS", 7),
    logLevel: enumValue(env, "LOG_LEVEL", LOG_LEVELS, "info"),
    cookieSecure,
    trustProxy: booleanValue(env, "TRUST_PROXY", false),
    maxUploadMb: integerValue(env, "MAX_UPLOAD_MB", 5),
  };
}
