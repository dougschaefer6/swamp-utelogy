import { z } from "npm:zod@4.3.6";

/**
 * Shared Utelogy API client and schemas for extension models.
 *
 * Credentials are passed via globalArguments, typically resolved from vault:
 *   apiKey:        ${{ vault.get(<client-vault>, utelogy-api-key) }}
 *   authorization: ${{ vault.get(<client-vault>, utelogy-authorization) }}
 */

export const UtelogyGlobalArgsSchema = z.object({
  apiKey: z.string().meta({ sensitive: true }).describe(
    "Utelogy API key. Use: ${{ vault.get(<client-vault>, utelogy-api-key) }}",
  ),
  authorization: z.string().meta({ sensitive: true }).describe(
    "Base64 authorization value. Use: ${{ vault.get(<client-vault>, utelogy-authorization) }}",
  ),
  baseUrl: z
    .string()
    .default("https://portal.utelogy.com")
    .refine((u) => u.toLowerCase().startsWith("https://"), {
      message: "baseUrl must use https:// (credentials travel in headers)",
    })
    .describe("Utelogy portal base URL (https only)"),
});

export type UtelogyGlobalArgs = z.infer<typeof UtelogyGlobalArgsSchema>;

/** Reference returned by `writeResource`, returned from a method's execute. */
export interface DataHandle {
  name: string;
  specName: string;
}

/** The subset of the swamp method context these models use. */
export interface MethodContext {
  globalArgs: UtelogyGlobalArgs;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
  createFileWriter: (
    spec: string,
    instance: string,
    opts: { contentType: string; tags?: Record<string, string> },
  ) => { writeAll: (bytes: Uint8Array) => Promise<DataHandle> };
}

/** Default per-request timeout; a hung portal fails the method instead of the lock. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** Timeout for a driver file download; driver assemblies can be several MB. */
export const DOWNLOAD_TIMEOUT_MS = 300_000;

/**
 * Error thrown by {@link utelogyApi} on a non-2xx response. Carries the HTTP
 * status so callers can branch on it without matching message text.
 */
export class UtelogyApiError extends Error {
  /** HTTP status code of the failed response. */
  readonly status: number;

  /**
   * @param status - HTTP status code of the failed response
   * @param message - full error message
   */
  constructor(status: number, message: string) {
    super(message);
    this.name = "UtelogyApiError";
    this.status = status;
  }
}

/**
 * True when `err` is a Utelogy API error with HTTP status 404.
 *
 * @param err - any caught value
 * @returns whether the failed call returned 404 Not Found
 */
export function isNotFound(err: unknown): boolean {
  return err instanceof UtelogyApiError && err.status === 404;
}

/** Longest slice of an error response body quoted in a thrown message. */
export const MAX_ERROR_BODY_CHARS = 500;

/**
 * The Authorization header value for a stored credential. A value that
 * already carries the Basic scheme (in any letter case) is sent as is;
 * a bare base64 token gets the `Basic ` prefix.
 *
 * @param authorization - stored authorization value
 * @returns the header value
 */
export function basicAuthHeader(authorization: string): string {
  return /^basic\s/i.test(authorization)
    ? authorization
    : `Basic ${authorization}`;
}

/**
 * GET a Utelogy endpoint and return its parsed JSON body.
 *
 * @param path - API path, e.g. `/api/room/{id}`
 * @param globalArgs - credentials and base URL
 * @param params - optional query parameters; empty values are dropped
 * @returns the parsed JSON body
 * @throws UtelogyApiError on a non-2xx status (body quoted up to
 *   {@link MAX_ERROR_BODY_CHARS} characters); Error on timeout, network
 *   failure or a non-JSON body
 */
export async function utelogyApi(
  path: string,
  globalArgs: { apiKey: string; authorization: string; baseUrl: string },
  params?: Record<string, string>,
): Promise<unknown> {
  const url = new URL(path, globalArgs.baseUrl);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
  }

  const auth = basicAuthHeader(globalArgs.authorization);

  let resp: Response;
  try {
    resp = await fetch(url.toString(), {
      headers: {
        "Authorization": auth,
        "api_key": globalArgs.apiKey,
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Only the path is reported; credentials travel in headers and never
    // appear in the message.
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(
        `Utelogy API ${url.pathname} timed out after ${REQUEST_TIMEOUT_MS}ms`,
      );
    }
    throw new Error(
      `Utelogy API ${url.pathname} request failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (!resp.ok) {
    const body = await resp.text();
    throw new UtelogyApiError(
      resp.status,
      `Utelogy API ${resp.status} ${resp.statusText} on ${url.pathname}: ${
        body.slice(0, MAX_ERROR_BODY_CHARS)
      }`,
    );
  }

  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch (err) {
    const contentType = resp.headers.get("content-type") ?? "(none)";
    throw new Error(
      `Utelogy API ${url.pathname} returned a non-JSON body (content-type ${contentType}, ${text.length} chars): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Call a Utelogy list endpoint and require a JSON array body. An object or
 * error-envelope body fails with the path named instead of surfacing later
 * as `count: undefined` or a TypeError.
 *
 * @param path - API path, e.g. `/api/alert/list/active`
 * @param globalArgs - credentials and base URL
 * @param params - optional query parameters
 * @returns the array body
 */
export async function utelogyList(
  path: string,
  globalArgs: { apiKey: string; authorization: string; baseUrl: string },
  params?: Record<string, string>,
): Promise<Array<Record<string, unknown>>> {
  let body = await utelogyApi(path, globalArgs, params);
  // Some list endpoints (e.g. /api/gdl/driver/list) wrap the array as
  // `{ Items: [...] }`; unwrap that envelope and nothing else.
  if (
    body !== null && typeof body === "object" && !Array.isArray(body) &&
    Array.isArray((body as Record<string, unknown>).Items)
  ) {
    body = (body as Record<string, unknown>).Items;
  }
  if (!Array.isArray(body)) {
    throw new Error(
      `Utelogy API ${path} returned ${
        body === null ? "null" : typeof body
      } where a JSON array was expected`,
    );
  }
  return body as Array<Record<string, unknown>>;
}

/**
 * Call a Utelogy single-object endpoint and require a JSON object body.
 *
 * @param path - API path, e.g. `/api/room/{id}`
 * @param globalArgs - credentials and base URL
 * @returns the object body
 * @throws Error naming the path when the body is null, an array or a scalar
 */
export async function utelogyObject(
  path: string,
  globalArgs: { apiKey: string; authorization: string; baseUrl: string },
): Promise<Record<string, unknown>> {
  const body = await utelogyApi(path, globalArgs);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(
      `Utelogy API ${path} returned ${
        body === null ? "null" : Array.isArray(body) ? "an array" : typeof body
      } where a JSON object was expected`,
    );
  }
  return body as Record<string, unknown>;
}

/** Minimal zod-compatible schema surface used by {@link validateAll}. */
interface SafeParser {
  safeParse: (
    data: unknown,
  ) => {
    success: boolean;
    error?: {
      issues: Array<{ path: PropertyKey[]; message: string }>;
    };
  };
}

/**
 * Validate every record against `schema` before any of them is written, so
 * a bad record fails the method with nothing stored instead of leaving a
 * partial set behind.
 *
 * @param schema - the resource schema the records will be written under
 * @param records - records from a list endpoint
 * @param label - what the records are, for the error message (e.g. "alert")
 * @throws Error naming the first failing record's index, `_id`, field path
 *   and message
 */
export function validateAll(
  schema: SafeParser,
  records: Array<Record<string, unknown>>,
  label: string,
): void {
  records.forEach((record, index) => {
    const result = schema.safeParse(record);
    if (result.success) return;
    const issue = result.error?.issues[0];
    const field = issue?.path.map(String).join(".") || "(root)";
    const id = typeof record?._id === "string" ? record._id : "(no _id)";
    throw new Error(
      `Utelogy ${label} record ${index} (_id ${id}) failed validation at ${field}: ${
        issue?.message ?? "invalid"
      }; nothing was written`,
    );
  });
}

export function sanitizeId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/**
 * First 8 hex characters of the SHA-256 of `value`. Appended to a sanitized
 * data name so inputs that sanitize identically (case, punctuation) still
 * land under distinct names.
 */
export async function shortHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest).slice(0, 4))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** A binary response body read by {@link utelogyGetBytes}. */
export interface BinaryBody {
  /** Raw response bytes. */
  bytes: Uint8Array;
  /** Response content-type header, or "" when absent. */
  contentType: string;
}

/**
 * GET a binary body, streaming it with a byte cap. Used for driver file
 * downloads, which the portal answers with the raw file rather than the JSON
 * base64 string its Swagger declares. A response over `maxBytes` is cancelled
 * as soon as the cap is crossed rather than buffered whole.
 *
 * @param path - API path (already encoded)
 * @param globalArgs - credentials and base URL
 * @param opts - `maxBytes` cap and optional `timeoutMs` (default {@link DOWNLOAD_TIMEOUT_MS})
 * @returns the body bytes and content-type
 * @throws UtelogyApiError on a non-2xx status; Error on timeout, network
 *   failure, or a body over the cap
 */
export async function utelogyGetBytes(
  path: string,
  globalArgs: { apiKey: string; authorization: string; baseUrl: string },
  opts: { maxBytes: number; timeoutMs?: number },
): Promise<BinaryBody> {
  const url = new URL(path, globalArgs.baseUrl);
  const timeoutMs = opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const auth = basicAuthHeader(globalArgs.authorization);

  const fail = (err: unknown): never => {
    // Only the path is reported; credentials never appear in the message.
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(
        `Utelogy API ${url.pathname} timed out after ${timeoutMs}ms`,
      );
    }
    throw new Error(
      `Utelogy API ${url.pathname} request failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  };

  let resp: Response;
  try {
    resp = await fetch(url.toString(), {
      headers: {
        "Authorization": auth,
        "api_key": globalArgs.apiKey,
        "Accept": "application/octet-stream, application/json;q=0.9, */*;q=0.8",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return fail(err);
  }

  if (!resp.ok) {
    const body = await resp.text();
    throw new UtelogyApiError(
      resp.status,
      `Utelogy API ${resp.status} ${resp.statusText} on ${url.pathname}: ${
        body.slice(0, MAX_ERROR_BODY_CHARS)
      }`,
    );
  }

  const contentType = resp.headers.get("content-type") ?? "";
  const declared = Number(resp.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > opts.maxBytes) {
    await resp.body?.cancel();
    throw new Error(
      `Utelogy API ${url.pathname} body is ${declared} bytes, over the ${opts.maxBytes}-byte cap`,
    );
  }
  if (!resp.body) return { bytes: new Uint8Array(0), contentType };

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = resp.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > opts.maxBytes) {
        await reader.cancel();
        throw new Error(
          `Utelogy API ${url.pathname} body exceeds the ${opts.maxBytes}-byte cap`,
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("-byte cap")) throw err;
    return fail(err);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.length;
  }
  return { bytes, contentType };
}
