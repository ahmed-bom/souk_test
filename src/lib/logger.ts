import type { Config } from "../config.js";

export type LogFields = Record<string, unknown>;

export type Logger = {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
};

const LEVEL_WEIGHT: Record<Config["logLevel"], number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function readableLine(
  time: string,
  level: Config["logLevel"],
  message: string,
  fields?: LogFields,
): string {
  const suffix =
    fields === undefined || Object.keys(fields).length === 0 ? "" : ` ${JSON.stringify(fields)}`;
  return `${time} ${level.toUpperCase()} ${message}${suffix}`;
}

export function createLogger(config: Pick<Config, "logLevel" | "nodeEnv">): Logger {
  const minimum = LEVEL_WEIGHT[config.logLevel];

  function write(level: Config["logLevel"], message: string, fields?: LogFields): void {
    try {
      if (LEVEL_WEIGHT[level] < minimum) {
        return;
      }

      const time = new Date().toISOString();
      if (config.nodeEnv === "production") {
        console.log(JSON.stringify({ time, level, message, ...fields }));
      } else {
        console.log(readableLine(time, level, message, fields));
      }
    } catch {
      // Logging must never throw.
    }
  }

  return {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}
