/**
 * AWS Signature Version 4 with WebCrypto, so S3- and SQS-compatible drivers run
 * on any runtime without the AWS SDK.
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const enc = new TextEncoder();

const hex = (buf: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    (typeof key === "string" ? enc.encode(key) : key) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

/** RFC 3986 encoding as SigV4 requires. */
export function uriEncode(value: string, keepSlash = false): string {
  return [...enc.encode(value)]
    .map((b) => {
      const c = String.fromCharCode(b);
      if (/[A-Za-z0-9\-._~]/.test(c) || (keepSlash && c === "/")) return c;
      return "%" + b.toString(16).toUpperCase().padStart(2, "0");
    })
    .join("");
}

const pad = (n: number) => String(n).padStart(2, "0");

/** YYYYMMDD'T'HHMMSS'Z' from UTC fields (independent of Date#toISOString). */
export function amzDate(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

export interface SignInput {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: Uint8Array | string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  date?: Date;
  /** S3 signs "UNSIGNED-PAYLOAD" or the body hash in x-amz-content-sha256. */
  includeContentSha?: boolean;
}

/** Returns the headers to send (input headers plus host, x-amz-date, authorization ...). */
export async function signRequest(input: SignInput): Promise<Record<string, string>> {
  const date = input.date ?? new Date();
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);
  const payloadHash = await sha256Hex(input.body ?? "");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = String(v).trim();
  headers.host = input.url.host;
  headers["x-amz-date"] = stamp;
  if (input.includeContentSha) headers["x-amz-content-sha256"] = payloadHash;
  if (input.credentials.sessionToken) headers["x-amz-security-token"] = input.credentials.sessionToken;

  const signedHeaders = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaders.map((k) => `${k}:${headers[k]!.replace(/\s+/g, " ")}\n`).join("");
  const query = [...input.url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const path = input.service === "s3" ? input.url.pathname : uriEncode(decodeURIComponent(input.url.pathname), true);
  const canonicalRequest = [input.method, path || "/", query, canonicalHeaders, signedHeaders.join(";"), payloadHash].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256Hex(canonicalRequest)].join("\n");

  let key = await hmac(`AWS4${input.credentials.secretAccessKey}`, day);
  key = await hmac(key, input.region);
  key = await hmac(key, input.service);
  key = await hmac(key, "aws4_request");
  const signature = hex(await hmac(key, stringToSign));

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders.join(";")}, Signature=${signature}`;
  delete headers.host; // fetch sets it
  return headers;
}
