import { sql } from "drizzle-orm";
import type { Env } from "@/config/env";
import type { DbOrTx } from "@/lib/db";
import { log } from "@/lib/log";
import { MAX_IMAGE_BYTES, newStorageKey, sniffImage, type StorageDriver } from "@/lib/storage";
import { httpClientFor } from "@/modules/providers/core/config";
import { ProviderHttpError, type ProviderHttpClient } from "@/modules/providers/core/http";
import { ProviderQuotaExceededError } from "@/modules/providers/core/quota";
import type { ProviderAdapter, ProviderImage } from "@/modules/providers/core/types";

/**
 * Re-hosting of provider images (DECISIONS D88). Some providers (Open Icecat) ask that their
 * files are downloaded and served from our own storage instead of linked. Before a record is
 * imported, its `rehost` images are downloaded through the provider's image client (image hosts
 * only, quota ledger, spacing), checked like an admin upload (size cap, real JPEG/PNG/WebP bytes,
 * never SVG) and put into the storage driver. The import then stores the storage key, with the
 * file link kept in `origin_url` (admin-only) so the same file is not downloaded twice.
 *
 * Downloads happen outside the import transaction; files that end up unused (the import failed,
 * or the row already existed) are deleted again with `discardUnused`.
 */

export const MAX_REHOST_IMAGES = 10;

export interface StoredImage {
  storageKey: string;
  mimeType: string;
}

export interface RehostResult {
  /** Keyed by the provider's file link. */
  stored: Map<string, StoredImage>;
  notes: string[];
}

/** Why re-hosting cannot run in this environment, or null when it can. */
export function rehostBlocked(env: Env): string | null {
  if (env.IMPORT_REQUIRE_SHARED_STORAGE && env.STORAGE_DRIVER !== "s3")
    return "images not imported: this worker needs shared storage (STORAGE_DRIVER=s3) so the website can serve them";
  return null;
}

/** Client for an adapter's image hosts (never its API hosts), or null if it re-hosts nothing. */
export function imageClientFor(
  adapter: ProviderAdapter,
  env: Env,
  db: DbOrTx,
): ProviderHttpClient | null {
  const r = adapter.imageRehost;
  if (!r) return null;
  return httpClientFor(adapter, env, db, {
    allowedHosts: r.hosts,
    quotas: r.quotas,
    minIntervalMs: r.minIntervalMs,
    maxAttempts: 2,
  });
}

/** Longest time one image body may take to arrive (the request timeout covers the headers). */
export const IMAGE_BODY_TIMEOUT_MS = 30_000;

/**
 * Reads at most `max` bytes (null when larger). A body that stalls is cancelled after
 * `timeoutMs` and reported as a timeout, so a slow server can never hang the worker.
 */
export async function readCapped(
  body: ReadableStream<Uint8Array>,
  max: number,
  timeoutMs = IMAGE_BODY_TIMEOUT_MS,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, timeoutMs);
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut)
        throw new ProviderHttpError("image", `body timed out after ${timeoutMs} ms`, null, true);
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return new Uint8Array(Buffer.concat(chunks));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Downloads and stores the `rehost` images of one provider record that its product does not
 * already have (matched through the record's source record). Failures are notes, not errors:
 * the product is imported without that image.
 */
export async function rehostImages(
  db: DbOrTx,
  deps: {
    http: ProviderHttpClient;
    storage: StorageDriver;
    /** The provider's image-host credentials (adapter.imageRehost.headers). */
    headers?: Readonly<Record<string, string>>;
  },
  record: { sourceId: string; providerProductId: string; images: readonly ProviderImage[] },
): Promise<RehostResult> {
  const stored = new Map<string, StoredImage>();
  const notes: string[] = [];
  const wanted = [
    ...new Set(
      record.images
        .filter((i) => i.rehost && /^https:\/\//i.test(i.url))
        .map((i) => i.url)
        .slice(0, MAX_REHOST_IMAGES),
    ),
  ];
  if (wanted.length === 0) return { stored, notes };

  const have = await db.execute<{ origin_url: string }>(sql`
    SELECT i.origin_url FROM product_images i
    JOIN product_source_records r ON r.product_id = i.product_id
    WHERE r.source_id = ${record.sourceId} AND r.provider_product_id = ${record.providerProductId}
      AND i.origin_url = ANY(${sql.param(wanted)}::text[])`);
  const known = new Set(have.map((h) => h.origin_url));

  for (const url of wanted) {
    if (known.has(url)) continue;
    let bytes: Uint8Array | null;
    try {
      bytes = await readCapped(
        await deps.http.openStream(url, { headers: { ...deps.headers, accept: "image/*" } }),
        MAX_IMAGE_BYTES,
      );
    } catch (e) {
      notes.push(`Image download failed: ${e instanceof Error ? e.message : String(e)}`);
      // A used-up quota or a refused login applies to every file: stop for this record.
      if (
        e instanceof ProviderQuotaExceededError ||
        (e instanceof ProviderHttpError && (e.status === 401 || e.status === 403))
      )
        break;
      continue;
    }
    if (!bytes) {
      notes.push(`Image skipped: larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
      continue;
    }
    const kind = sniffImage(bytes);
    if (!kind) {
      notes.push("Image skipped: not a JPEG, PNG or WebP file");
      continue;
    }
    const storageKey = newStorageKey("products", kind.ext);
    await deps.storage.put(storageKey, bytes, kind.contentType);
    stored.set(url, { storageKey, mimeType: kind.contentType });
  }
  return { stored, notes };
}

/** Deletes stored files that no product_images row references (import failed or row existed). */
export async function discardUnused(
  db: DbOrTx,
  storage: StorageDriver,
  stored: Map<string, StoredImage>,
): Promise<void> {
  const keys = [...stored.values()].map((s) => s.storageKey);
  if (keys.length === 0) return;
  const used = await db.execute<{ storage_key: string }>(sql`
    SELECT storage_key FROM product_images WHERE storage_key = ANY(${sql.param(keys)}::text[])`);
  const keep = new Set(used.map((u) => u.storage_key));
  for (const key of keys)
    if (!keep.has(key))
      await storage
        .delete(key)
        .catch((e) => log("warn", "unused re-hosted image not deleted", { key, error: String(e) }));
}
