/**
 * Re-hosting of Open Icecat gallery images (D88) through the real job runner and import pipeline.
 * SYNTHETIC responses only (shapes from Icecat's Product JSON manual, sections 6.3–6.4; brand,
 * product, IDs and files invented). `fetch` is replaced and storage is in memory, so nothing
 * leaves the process.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { categories, importJobItems, productImages, reviewItems, sources } from "@/db/schema";
import { parseEnv, type Env } from "@/config/env";
import { closeDb } from "@/lib/db";
import { setLogSink } from "@/lib/log";
import type { StorageDriver } from "@/lib/storage";
import { createBrand } from "@/modules/brands/service";
import { bootstrapCatalog } from "@/modules/import-core/bootstrap";
import { workLoop } from "@/modules/import-jobs/runner";
import { enqueueProviderJob } from "@/modules/import-jobs/service";
import { ensureProviderSource } from "@/modules/import-jobs/sources";
import { ensureAdaptersRegistered } from "@/modules/providers/adapters";
import { resetRequestSpacing } from "@/modules/providers/core/http";
import { getAdapter, unregisterAdapter } from "@/modules/providers/core/registry";
import { setProviderEnabled } from "@/modules/providers/core/settings";
import { approveImageRightsInBulk, countOpenImageRights } from "@/modules/review-queue/service";
import { ctx, db, truncateAll } from "./helpers";

const baseEnv = {
  DATABASE_URL: "postgres://u:p@localhost/db",
  AUTH_SECRET: "x".repeat(32),
  ICECAT_USERNAME: "fixture-user",
  IMPORT_JOB_MAX_ITEMS: "20",
};
const future = () => new Date(Date.now() + 60_000);

const IMG = "https://images.icecat.biz/img/gallery_mediums";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

const gallery = [
  // Listed out of order: the main image must come first, then by No.
  {
    Pic500x500: `${IMG}/side.png`,
    Pic500x500Width: "500",
    Pic500x500Height: "400",
    No: "2",
    IsMain: "N",
    IsPrivate: "0",
    Type: "ProductImage",
  },
  {
    Pic500x500: `${IMG}/front.jpg`,
    Pic500x500Width: "500",
    Pic500x500Height: "500",
    No: "1",
    IsMain: "Y",
    IsPrivate: "0",
    Type: "ProductImage",
  },
  { Pic500x500: `${IMG}/private.jpg`, No: "3", IsMain: "N", IsPrivate: "1", Type: "ProductImage" },
  { Pic500x500: `${IMG}/logo.jpg`, No: "4", IsMain: "N", IsPrivate: "0", Type: "BrandLogo" },
  { Pic500x500: `${IMG}/broken.jpg`, No: "5", IsMain: "N", IsPrivate: "0", Type: "ProductImage" },
  { Pic500x500: `${IMG}/notimage.jpg`, No: "6", IsMain: "N", IsPrivate: "0", Type: "ProductImage" },
];

const sheet = {
  msg: "OK",
  data: {
    GeneralInfo: {
      IcecatId: 990201,
      TitleInfo: { GeneratedIntTitle: "Zorvik Pell 4" },
      Brand: "Zorvik",
      BrandPartCode: "ZP4-256",
      Category: { CategoryID: "990-phones", Name: { Value: "Smartphones" } },
    },
    FeaturesGroups: [],
    Gallery: gallery,
    CatalogObjectCloud: {},
    DemoAccount: false,
  },
};

const requested: URL[] = [];
/** Files that answer 503 for now (e.g. a host that is briefly down). */
const unavailable = new Set<string>();
/** Request headers by host, to check which credentials went where. */
const headersSent: { host: string; headers: Record<string, string> }[] = [];
const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  requested.push(url);
  headersSent.push({ host: url.host, headers: (init?.headers ?? {}) as Record<string, string> });
  if (unavailable.has(url.pathname.split("/").pop()!)) return new Response("busy", { status: 503 });
  if (url.host === "live-origin.icecat.biz")
    return new Response(JSON.stringify(sheet), { headers: { "content-type": "application/json" } });
  if (url.pathname.endsWith("/front.jpg")) return new Response(JPEG);
  if (url.pathname.endsWith("/side.png")) return new Response(PNG);
  if (url.pathname.endsWith("/notimage.jpg")) return new Response("<svg onload=alert(1)>");
  return new Response("missing", { status: 404 });
});

function memoryStorage() {
  const files = new Map<string, { body: Uint8Array; contentType: string }>();
  const driver: StorageDriver = {
    name: "memory",
    async put(key, body, contentType) {
      files.set(key, { body, contentType });
    },
    async get(key) {
      return files.get(key) ?? null;
    },
    async delete(key) {
      files.delete(key);
    },
  };
  return { driver, files };
}

const imageRequests = () => requested.filter((u) => u.host === "images.icecat.biz");

async function runImport(env: Env, storage: StorageDriver) {
  const job = await enqueueProviderJob(ctx(), env, {
    provider: "icecat",
    query: { mode: "ids", values: ["990201"] },
  });
  await workLoop(db(), { env, workerId: "test", deadline: future(), drain: true, storage });
  const [item] = await db().select().from(importJobItems).where(eq(importJobItems.jobId, job.id));
  return item!;
}

async function setup(env: Env) {
  ensureAdaptersRegistered(env);
  await setProviderEnabled(ctx(), "icecat", true, env);
  await ensureProviderSource(ctx(), getAdapter("icecat")!);
  await db().update(sources).set({ usagePermitted: true }).where(eq(sources.providerKey, "icecat"));
}

beforeEach(async () => {
  await truncateAll();
  setLogSink(() => {});
  resetRequestSpacing();
  requested.length = 0;
  headersSent.length = 0;
  unavailable.clear();
  vi.stubGlobal("fetch", fakeFetch);
  await bootstrapCatalog(ctx());
  await createBrand(ctx(), { name: "Zorvik" });
  const [phones] = await db().select().from(categories).where(eq(categories.slug, "smartphones"));
  await db().execute(sql`
    INSERT INTO provider_mappings (provider, mapping_type, external_id, target_category_id)
    VALUES ('icecat', 'category', '990-phones', ${phones!.id})`);
});
afterEach(() => {
  setLogSink();
  vi.unstubAllGlobals();
  unregisterAdapter("icecat");
});
afterAll(closeDb);

describe("Open Icecat images", () => {
  it("downloads public product images into storage, for review, and never twice", async () => {
    const env = parseEnv(baseEnv);
    await setup(env);
    const { driver, files } = memoryStorage();
    const item = await runImport(env, driver);
    expect(item.status).toBe("applied");

    // Private images and brand logos are never requested.
    const asked = imageRequests().map((u) => u.pathname.split("/").pop());
    expect(asked).toEqual(["front.jpg", "side.png", "broken.jpg", "notimage.jpg"]);

    const rows = await db().select().from(productImages).orderBy(productImages.displayOrder);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.originUrl)).toEqual([`${IMG}/front.jpg`, `${IMG}/side.png`]);
    for (const r of rows) {
      expect(r.remoteUrl).toBeNull();
      expect(r.storageKey).toMatch(/^products\/[0-9a-f-]{36}\.(jpg|png)$/);
      expect(r.rightsStatus).toBe("needs_review");
      expect(r.licenseType).toBe("Open Content License (Open Icecat) v1.4");
      expect(r.attributionText).toMatch(/^Database Right data-sheet \d{4} Icecat/);
    }
    expect(rows[0]).toMatchObject({ mimeType: "image/jpeg", width: 500, height: 500 });
    expect(rows[1]).toMatchObject({ mimeType: "image/png", width: 500, height: 400 });
    // Only the files that became images are kept; the bytes are what was downloaded.
    expect([...files.keys()].sort()).toEqual(rows.map((r) => r.storageKey!).sort());
    expect(files.get(rows[0]!.storageKey!)!.body).toEqual(JPEG);

    const notes = (item.result as { records: { notes: string[] }[] }).records[0]!.notes;
    expect(notes.join(" | ")).toMatch(/download failed.*404/i);
    expect(notes.join(" | ")).toMatch(/not a JPEG, PNG or WebP/);

    const reviews = await db()
      .select()
      .from(reviewItems)
      .where(eq(reviewItems.itemType, "image_rights"));
    expect(reviews).toHaveLength(2);
    expect(reviews[0]!.payload).toMatchObject({ provider: "icecat" });
    expect(String((reviews[0]!.payload as { storageKey: string }).storageKey)).toMatch(
      /^products\//,
    );

    // A second import of the same sheet downloads nothing it already has.
    requested.length = 0;
    await db().execute(sql`UPDATE product_source_records SET payload_hash = NULL`);
    await runImport(env, driver);
    expect(imageRequests().map((u) => u.pathname.split("/").pop())).toEqual([
      "broken.jpg",
      "notimage.jpg",
    ]);
    expect(await db().select().from(productImages)).toHaveLength(2);
    expect(files.size).toBe(2);

    // Bulk approval resolves every open check of the provider through the normal path.
    expect(await countOpenImageRights(db())).toEqual([{ provider: "icecat", n: 2 }]);
    await expect(approveImageRightsInBulk(ctx(), { provider: "icecat", note: "" })).rejects.toThrow(
      /licence/,
    );
    expect(
      await approveImageRightsInBulk(ctx(), { provider: "icecat", note: "OCL v1.4 checked" }),
    ).toBe(2);
    const approved = await db().select().from(productImages);
    expect(approved.every((r) => r.rightsStatus === "approved")).toBe(true);
    expect(await countOpenImageRights(db())).toEqual([]);
    const audits = await db().execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM audit_logs WHERE entity_type = 'review_item'`,
    );
    expect(Number(audits[0]!.n)).toBeGreaterThanOrEqual(2);
  });

  it("adds an image that failed last time on a later sync of the same, unchanged sheet", async () => {
    const env = parseEnv(baseEnv);
    await setup(env);
    const { driver, files } = memoryStorage();
    unavailable.add("side.png");
    await runImport(env, driver);
    expect((await db().select().from(productImages)).map((r) => r.originUrl)).toEqual([
      `${IMG}/front.jpg`,
    ]);

    // Same payload (no hash reset): the sheet is "unchanged", but the missing file is added.
    unavailable.clear();
    const item = await runImport(env, driver);
    const record = (item.result as { records: { status: string }[] }).records[0]!;
    expect(record.status).toBe("updated");
    const rows = await db().select().from(productImages).orderBy(productImages.displayOrder);
    expect(rows.map((r) => r.originUrl)).toEqual([`${IMG}/front.jpg`, `${IMG}/side.png`]);
    expect(rows[1]!.rightsStatus).toBe("needs_review");
    expect(files.size).toBe(2);
  });

  it("sends the content token to the image host only, as a header", async () => {
    const apiToken = "0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const contentToken = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
    const env = parseEnv({
      ...baseEnv,
      ICECAT_API_TOKEN: apiToken,
      ICECAT_CONTENT_TOKEN: contentToken,
    });
    await setup(env);
    const { driver } = memoryStorage();
    await runImport(env, driver);
    const api = headersSent.filter((h) => h.host === "live-origin.icecat.biz");
    const images = headersSent.filter((h) => h.host === "images.icecat.biz");
    expect(api.length).toBeGreaterThan(0);
    expect(images.length).toBeGreaterThan(0);
    for (const h of api) {
      expect(h.headers["api-token"]).toBe(apiToken);
      expect(h.headers["content-token"]).toBeUndefined();
    }
    for (const h of images) {
      expect(h.headers["api-token"]).toBe(apiToken);
      expect(h.headers["content-token"]).toBe(contentToken);
    }
    // Neither token ends up in a stored link.
    const rows = await db().select().from(productImages);
    expect(JSON.stringify(rows)).not.toContain(contentToken);
    expect(JSON.stringify(rows)).not.toContain(apiToken);
  });

  it("refuses to put images on the worker's own disk when shared storage is required", async () => {
    const env = parseEnv({ ...baseEnv, IMPORT_REQUIRE_SHARED_STORAGE: "true", STORAGE_DRIVER: "" });
    await setup(env);
    const { driver, files } = memoryStorage();
    const item = await runImport(env, driver);
    expect(item.status).toBe("applied");
    expect(imageRequests()).toHaveLength(0);
    expect(files.size).toBe(0);
    expect(await db().select().from(productImages)).toHaveLength(0);
    const notes = (item.result as { records: { notes: string[] }[] }).records[0]!.notes;
    expect(notes.join(" ")).toMatch(/STORAGE_DRIVER=s3/);
  });

  it("deletes downloaded files when the import itself fails", async () => {
    const env = parseEnv(baseEnv);
    await setup(env);
    const { driver, files } = memoryStorage();
    // Make the import fail after the downloads: inserting any image row raises.
    await db().execute(sql`
      CREATE OR REPLACE FUNCTION test_fail_images() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic failure'; END $$`);
    await db().execute(sql`
      CREATE TRIGGER test_fail_images BEFORE INSERT ON product_images
      FOR EACH ROW EXECUTE FUNCTION test_fail_images()`);
    try {
      const item = await runImport(env, driver);
      expect(item.status).toBe("failed");
      expect(imageRequests().length).toBeGreaterThan(0);
      expect(files.size).toBe(0);
    } finally {
      await db().execute(sql`DROP TRIGGER IF EXISTS test_fail_images ON product_images`);
      await db().execute(sql`DROP FUNCTION IF EXISTS test_fail_images()`);
    }
  });
});
