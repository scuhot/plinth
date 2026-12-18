import { hasPlatform, getPlatform } from "../runtime/platform.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

/** Where log records go. Replaceable for tests or custom sinks. */
export let logSink: (record: Record<string, unknown>) => void = (record) => {
  const line = JSON.stringify(record, errorReplacer);
  if (record.level === "error") console.error(line);
  else if (record.level === "warn") console.warn(line);
  else console.log(line);
};

export function setLogSink(sink: (record: Record<string, unknown>) => void): void {
  logSink = sink;
}

function errorReplacer(_key: string, value: unknown) {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  return value;
}

function minLevel(): LogLevel {
  const raw = hasPlatform() ? getPlatform().env.LOG_LEVEL : undefined;
  return raw && raw in ORDER ? (raw as LogLevel) : "info";
}

function make(base: Record<string, unknown>): Logger {
  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < ORDER[minLevel()]) return;
    logSink({ time: new Date().toISOString(), level, message, ...base, ...fields });
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (fields) => make({ ...base, ...fields }),
  };
}

/** Structured JSON logging. One JSON object per line, filtered by the LOG_LEVEL env var. */
export const log: Logger = make({});
