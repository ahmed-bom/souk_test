import { describe, expect, it } from "vitest";
import { type Config, loadConfig } from "../../src/config.js";

// API contract for M1-01:
// - `src/config.ts` exports `loadConfig(env: Record<string, string | undefined>): Config`.
// - `loadConfig` is pure: it reads only the supplied environment and never `process.env`.
// - Invalid configuration throws an Error whose message names the offending variable.
// - `Config` uses the camelCase fields asserted below.
const defaults: Config = {
  nodeEnv: "development",
  port: 3000,
  baseUrl: "http://localhost:3000",
  databasePath: "./data/souk.db",
  uploadDir: "./data/uploads",
  demoMode: true,
  sessionTtlDays: 7,
  logLevel: "info",
  cookieSecure: false,
  trustProxy: false,
  maxUploadMb: 5,
};

const productionEnv = {
  NODE_ENV: "production",
  DEMO_MODE: "false",
  COOKIE_SECURE: "true",
  BASE_URL: "https://souk.example",
} as const;

describe("loadConfig defaults", () => {
  it("applies the documented defaults when the environment is empty", () => {
    expect(loadConfig({})).toEqual(defaults);
  });

  it("uses the supplied environment instead of process.env", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      PORT: "4100",
      BASE_URL: "http://127.0.0.1:4100",
      DATABASE_PATH: "/tmp/souk-test.db",
      UPLOAD_DIR: "/tmp/souk-uploads",
      DEMO_MODE: "false",
      SESSION_TTL_DAYS: "3",
      LOG_LEVEL: "warn",
      COOKIE_SECURE: "false",
      TRUST_PROXY: "true",
      MAX_UPLOAD_MB: "2",
    });

    expect(config).toEqual({
      nodeEnv: "test",
      port: 4100,
      baseUrl: "http://127.0.0.1:4100",
      databasePath: "/tmp/souk-test.db",
      uploadDir: "/tmp/souk-uploads",
      demoMode: false,
      sessionTtlDays: 3,
      logLevel: "warn",
      cookieSecure: false,
      trustProxy: true,
      maxUploadMb: 2,
    });
  });
});

describe("loadConfig parsing", () => {
  it("parses PORT as an integer", () => {
    expect(loadConfig({ PORT: "8080" }).port).toBe(8080);
  });

  it("parses DEMO_MODE=true and DEMO_MODE=false", () => {
    expect(loadConfig({ DEMO_MODE: "true" }).demoMode).toBe(true);
    expect(loadConfig({ DEMO_MODE: "false" }).demoMode).toBe(false);
  });

  it("parses strict booleans only from true and false", () => {
    expect(loadConfig({ COOKIE_SECURE: "true" }).cookieSecure).toBe(true);
    expect(loadConfig({ COOKIE_SECURE: "false" }).cookieSecure).toBe(false);
    expect(loadConfig({ TRUST_PROXY: "true" }).trustProxy).toBe(true);
    expect(loadConfig({ TRUST_PROXY: "false" }).trustProxy).toBe(false);
  });

  it.each(["development", "test", "production"] as const)("accepts NODE_ENV=%s", (nodeEnv) => {
    expect(loadConfig({ NODE_ENV: nodeEnv }).nodeEnv).toBe(nodeEnv);
  });

  it.each(["debug", "info", "warn", "error"] as const)("accepts LOG_LEVEL=%s", (logLevel) => {
    expect(loadConfig({ LOG_LEVEL: logLevel }).logLevel).toBe(logLevel);
  });

  it("normalizes a trailing slash from BASE_URL", () => {
    expect(loadConfig({ BASE_URL: "http://localhost:3000/" }).baseUrl).toBe(
      "http://localhost:3000",
    );
    expect(loadConfig({ BASE_URL: "https://souk.example/" }).baseUrl).toBe("https://souk.example");
  });

  it("accepts https BASE_URL in development", () => {
    expect(loadConfig({ BASE_URL: "https://souk.example" }).baseUrl).toBe("https://souk.example");
  });
});

describe("loadConfig validation", () => {
  it.each(["abc", "", "0", "-1", "65536", "3000.5"])(
    "rejects PORT=%j with a message naming PORT",
    (port) => {
      expect(() => loadConfig({ PORT: port })).toThrow(/PORT/);
    },
  );

  it.each([
    ["DEMO_MODE", "1"],
    ["DEMO_MODE", "yes"],
    ["DEMO_MODE", ""],
    ["DEMO_MODE", "TRUE"],
    ["COOKIE_SECURE", "1"],
    ["COOKIE_SECURE", "yes"],
    ["COOKIE_SECURE", ""],
    ["TRUST_PROXY", "1"],
    ["TRUST_PROXY", "yes"],
    ["TRUST_PROXY", ""],
  ])("rejects %s=%j with a message naming the variable", (variable, value) => {
    expect(() => loadConfig({ [variable]: value })).toThrow(new RegExp(variable));
  });

  it("rejects an unknown LOG_LEVEL with a message naming LOG_LEVEL", () => {
    expect(() => loadConfig({ LOG_LEVEL: "verbose" })).toThrow(/LOG_LEVEL/);
  });

  it("rejects an unknown NODE_ENV with a message naming NODE_ENV", () => {
    expect(() => loadConfig({ NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
  });

  it.each(["localhost:3000", "/relative", "ftp://souk.example", "", "http://", "not a url"])(
    "rejects malformed BASE_URL=%j with a message naming BASE_URL",
    (baseUrl) => {
      expect(() => loadConfig({ BASE_URL: baseUrl })).toThrow(/BASE_URL/);
    },
  );

  it.each(["DATABASE_PATH", "UPLOAD_DIR"] as const)(
    "rejects an empty %s with a message naming the variable",
    (variable) => {
      expect(() => loadConfig({ [variable]: "" })).toThrow(new RegExp(variable));
    },
  );

  it.each(["0", "-1", "1.5", "abc", ""])(
    "rejects SESSION_TTL_DAYS=%j with a message naming SESSION_TTL_DAYS",
    (value) => {
      expect(() => loadConfig({ SESSION_TTL_DAYS: value })).toThrow(/SESSION_TTL_DAYS/);
    },
  );

  it.each(["0", "-1", "1.5", "abc", ""])(
    "rejects MAX_UPLOAD_MB=%j with a message naming MAX_UPLOAD_MB",
    (value) => {
      expect(() => loadConfig({ MAX_UPLOAD_MB: value })).toThrow(/MAX_UPLOAD_MB/);
    },
  );
});

describe("loadConfig production guards", () => {
  it("accepts production with demo mode off when COOKIE_SECURE=true and BASE_URL is https", () => {
    const config = loadConfig(productionEnv);

    expect(config.nodeEnv).toBe("production");
    expect(config.demoMode).toBe(false);
    expect(config.cookieSecure).toBe(true);
    expect(config.baseUrl).toBe("https://souk.example");
  });

  it("rejects production with demo mode off and COOKIE_SECURE=false", () => {
    expect(() =>
      loadConfig({
        ...productionEnv,
        COOKIE_SECURE: "false",
      }),
    ).toThrow(/COOKIE_SECURE/);
  });

  it("rejects production with demo mode off and an http BASE_URL", () => {
    expect(() =>
      loadConfig({
        ...productionEnv,
        BASE_URL: "http://souk.example",
      }),
    ).toThrow(/BASE_URL/);
  });

  it("allows the local demo container: production with demo mode on keeps http and insecure cookies", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DEMO_MODE: "true",
    });

    expect(config.nodeEnv).toBe("production");
    expect(config.demoMode).toBe(true);
    expect(config.cookieSecure).toBe(false);
    expect(config.baseUrl).toBe("http://localhost:3000");
  });

  it("does not apply the production guards in development", () => {
    expect(() => loadConfig({ DEMO_MODE: "false" })).not.toThrow();
  });
});
