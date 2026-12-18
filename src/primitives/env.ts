import { getPlatform } from "../runtime/platform.js";

/**
 * Strongly typed configuration. Declare the shape once; reads are validated and
 * typed. Values come from process.env / .env files on Node and from Worker vars
 * and secrets on Cloudflare.
 *
 *   export const config = defineEnv({
 *     OPENAI_API_KEY: e.string().secret(),
 *     MAX_ITEMS: e.number().default(20),
 *     DEBUG: e.boolean().optional(),
 *   });
 *   config.MAX_ITEMS // number
 */

type Parser<T> = (raw: string, key: string) => T;

export class EnvField<T, Opt extends boolean = false> {
  constructor(
    readonly parse: Parser<T>,
    readonly kind: string,
    readonly isOptional: boolean = false,
    readonly defaultValue: T | undefined = undefined,
    readonly isSecret: boolean = false,
    readonly description: string | undefined = undefined,
  ) {}
  optional(): EnvField<T, true> {
    return new EnvField<T, true>(this.parse, this.kind, true, this.defaultValue, this.isSecret, this.description);
  }
  default(value: T): EnvField<T, false> {
    return new EnvField<T, false>(this.parse, this.kind, true, value, this.isSecret, this.description);
  }
  secret(): EnvField<T, Opt> {
    return new EnvField<T, Opt>(this.parse, this.kind, this.isOptional, this.defaultValue, true, this.description);
  }
  describe(text: string): EnvField<T, Opt> {
    return new EnvField<T, Opt>(this.parse, this.kind, this.isOptional, this.defaultValue, this.isSecret, text);
  }
}

export const e = {
  string: () => new EnvField<string>((v) => v, "string"),
  number: () =>
    new EnvField<number>((v, k) => {
      const n = Number(v);
      if (v.trim() === "" || Number.isNaN(n)) throw new Error(`${k} must be a number, got ${JSON.stringify(v)}`);
      return n;
    }, "number"),
  boolean: () =>
    new EnvField<boolean>((v, k) => {
      const s = v.trim().toLowerCase();
      if (["1", "true", "yes", "on"].includes(s)) return true;
      if (["0", "false", "no", "off", ""].includes(s)) return false;
      throw new Error(`${k} must be a boolean, got ${JSON.stringify(v)}`);
    }, "boolean"),
  enum: <const T extends string>(values: readonly T[]) =>
    new EnvField<T>((v, k) => {
      if (!(values as readonly string[]).includes(v)) throw new Error(`${k} must be one of ${values.join(", ")}`);
      return v as T;
    }, `enum(${values.join("|")})`),
  url: () =>
    new EnvField<string>((v, k) => {
      try {
        new URL(v);
      } catch {
        throw new Error(`${k} must be a URL`);
      }
      return v;
    }, "url"),
  json: <T = unknown>() =>
    new EnvField<T>((v, k) => {
      try {
        return JSON.parse(v) as T;
      } catch {
        throw new Error(`${k} must be valid JSON`);
      }
    }, "json"),
};

type Shape = Record<string, EnvField<any, boolean>>;
export type EnvOf<S extends Shape> = {
  readonly [K in keyof S]: S[K] extends EnvField<infer T, infer O> ? (O extends true ? T | undefined : T) : never;
};

export class EnvError extends Error {}

export function defineEnv<S extends Shape>(shape: S): EnvOf<S> & { $validate(): void; $shape: S } {
  const read = (key: string) => {
    const field = shape[key]!;
    const raw = getPlatform().env[key];
    if (raw === undefined || raw === "") {
      if (field.defaultValue !== undefined) return field.defaultValue;
      if (field.isOptional) return undefined;
      throw new EnvError(`[plinth] Missing required environment variable ${key} (${field.kind})`);
    }
    try {
      return field.parse(raw, key);
    } catch (err) {
      throw new EnvError(`[plinth] ${(err as Error).message}`);
    }
  };
  const target = {
    $shape: shape,
    $validate() {
      const problems: string[] = [];
      for (const key of Object.keys(shape)) {
        try {
          read(key);
        } catch (err) {
          problems.push((err as Error).message);
        }
      }
      if (problems.length) throw new EnvError(problems.join("\n"));
    },
  };
  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop === "string" && prop in shape) return read(prop);
      return (t as any)[prop];
    },
    ownKeys: () => Object.keys(shape),
    getOwnPropertyDescriptor: (_t, prop) =>
      typeof prop === "string" && prop in shape ? { enumerable: true, configurable: true } : undefined,
  }) as any;
}

/** Untyped escape hatch for a single variable. */
export function getEnv(key: string): string | undefined {
  return getPlatform().env[key];
}
