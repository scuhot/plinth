import type { BlobDriver, DbDriver, KvDriver } from "../runtime/platform.js";
import { libsqlDb } from "../drivers/libsql.js";
import { dbKv } from "../drivers/kv-db.js";
import { s3Blob } from "../drivers/s3.js";
import type { AwsCredentials } from "../drivers/sigv4.js";

/**
 * Drivers configured from environment variables, shared by adapters whose
 * platform has no native database or object storage (Vercel, AWS Lambda).
 *
 *   Database (libSQL / Turso):  LIBSQL_URL (or TURSO_DATABASE_URL), LIBSQL_AUTH_TOKEN (or TURSO_AUTH_TOKEN)
 *   Blob (any S3-compatible):   BLOB_S3_BUCKET, BLOB_S3_ENDPOINT, BLOB_S3_REGION,
 *                               BLOB_S3_ACCESS_KEY_ID, BLOB_S3_SECRET_ACCESS_KEY (fall back to AWS_* credentials)
 *   KV:                         stored in the database
 */

type Env = Record<string, string | undefined>;

function required(env: Env, names: string[], what: string): string {
  for (const n of names) if (env[n]) return env[n]!;
  throw new Error(`[plinth] ${what} is not configured: set ${names.join(" or ")}.`);
}

function lazy<T extends object>(make: () => T): T {
  let value: T | null = null;
  return new Proxy({} as T, { get: (_t, prop) => ((value ??= make()) as any)[prop] });
}

export function awsCredentialsFromEnv(env: Env, prefix = ""): () => AwsCredentials {
  return () => ({
    accessKeyId: required(env, [`${prefix}ACCESS_KEY_ID`, "AWS_ACCESS_KEY_ID"].filter((n) => n !== "ACCESS_KEY_ID"), "S3 credentials"),
    secretAccessKey: required(env, [`${prefix}SECRET_ACCESS_KEY`, "AWS_SECRET_ACCESS_KEY"].filter((n) => n !== "SECRET_ACCESS_KEY"), "S3 credentials"),
    sessionToken: env[`${prefix}SESSION_TOKEN`] ?? env.AWS_SESSION_TOKEN,
  });
}

export function envDb(env: Env): DbDriver {
  return lazy(() =>
    libsqlDb({
      url: required(env, ["LIBSQL_URL", "TURSO_DATABASE_URL"], "The database"),
      authToken: env.LIBSQL_AUTH_TOKEN ?? env.TURSO_AUTH_TOKEN,
    }),
  );
}

export function envKv(db: DbDriver): KvDriver {
  return dbKv(db);
}

export function envBlob(env: Env, defaults: { bucket?: string; endpoint?: string; region?: string } = {}): BlobDriver {
  return lazy(() => {
    const region = env.BLOB_S3_REGION ?? defaults.region ?? env.AWS_REGION ?? "auto";
    return s3Blob({
      bucket: env.BLOB_S3_BUCKET ?? defaults.bucket ?? required(env, ["BLOB_S3_BUCKET"], "Blob storage"),
      endpoint: env.BLOB_S3_ENDPOINT ?? defaults.endpoint ?? required(env, ["BLOB_S3_ENDPOINT"], "Blob storage"),
      region,
      credentials: awsCredentialsFromEnv(env, "BLOB_S3_"),
      prefix: env.BLOB_S3_PREFIX,
    });
  });
}
