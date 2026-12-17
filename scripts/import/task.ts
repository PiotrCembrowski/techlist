/**
 * `pnpm import:task [options]` — one-off import administration from the command line or the
 * manual "Import admin task" workflow, through the same services as the admin (audited, with no
 * admin user as actor). Options, applied in this order:
 *
 *   --provider <key>                     Provider for the options below (e.g. wikidata). Required.
 *   --brand "<name>[=<alias>|<alias>]"   Create this brand unless a brand or alias already has it;
 *                                        add the aliases (a provider's other spellings, e.g. a
 *                                        company name or product line). Repeatable.
 *   --map-category "<name>=<our slug>"   Map the provider category that the latest preview of this
 *                                        provider shows as unmapped under <name> (its ID is read
 *                                        from that preview, never typed) to our category <slug>.
 *                                        Repeatable.
 *   --list-unmapped                      Print the provider features of imported products that no
 *                                        mapping covers yet (name, ID, example value, category).
 *   --map-feature "<name>=<spec key>"    Map the unmapped feature listed under <name> (its ID is read
 *                                        from the imported records, never typed) to our
 *                                        specification <key> in that feature's category. Repeatable.
 *                                        "<category slug>:<name>=<key>" maps it in that category
 *                                        only (for names several categories share, e.g.
 *                                        "cpus:Processor cores=cores").
 *   --preview "<search text>"            Queue a preview (dry run, nothing imported) of that search;
 *                                        "job:<uuid>" uses an existing preview job instead;
 *                                        "repeat:<uuid>" previews that job's provider IDs again
 *                                        (e.g. after new mappings). Open Icecat (no search):
 *                                        "categories:<name>" lists Icecat category IDs by name;
 *                                        "index:<id>,<id>[@file]" previews the most-viewed
 *                                        products of those Icecat categories from the index file
 *                                        (--max-items in total, split across the categories) that
 *                                        no earlier Icecat job has queued, so each run brings the
 *                                        next ones; "index-each:<id>,<id>" queues one preview per
 *                                        category with up to --max-items each (one download);
 *                                        "<id>*<n>" queues n previews of that category.
 *   --import-ids "<id>,<id>"             Queue an import of these provider IDs (e.g. to apply new
 *                                        feature mappings to products imported earlier).
 *   --max-items <n>                      Item cap for the preview (≤ IMPORT_JOB_MAX_ITEMS).
 *   --drain                              Then process due jobs (up to 9 minutes) and print totals
 *                                        and the first records of the preview or import.
 *   --import-eligible                    After the preview of this run finished: import all its
 *                                        eligible records (as "needs review") and process them.
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getEnv, type Env } from "@/config/env";
import { brands, categories, importJobItems, importJobs } from "@/db/schema";
import { closeDb, getDb } from "@/lib/db";
import { createBrand, findBrandByNameOrAlias, updateBrand } from "@/modules/brands/service";
import { saveMapping } from "@/modules/import-center/service";
import { resolveBrand } from "@/modules/import-core/match";
import { unmappedFeatureReport } from "@/modules/import-core/reports";
import type { RecordPreview } from "@/modules/import-jobs/preview";
import { workLoop } from "@/modules/import-jobs/runner";
import {
  enqueueProviderJob,
  getProviderJob,
  importFromPreview,
  knownProviderKeys,
} from "@/modules/import-jobs/service";
import { ensureAdaptersRegistered } from "@/modules/providers/adapters";
import {
  chunkIds,
  discoverIcecatIds,
  ICECAT_DATA_HOST,
  ICECAT_INDEX_DAILY_LIMIT,
  parseCategorySpec,
  searchIcecatCategories,
} from "@/modules/providers/adapters/icecat-index";
import { httpClientFor } from "@/modules/providers/core/config";
import { getAdapter } from "@/modules/providers/core/registry";
import { isProviderKey } from "@/modules/providers/core/settings";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string" },
    brand: { type: "string", multiple: true, default: [] },
    "map-category": { type: "string", multiple: true, default: [] },
    "list-unmapped": { type: "boolean", default: false },
    "map-feature": { type: "string", multiple: true, default: [] },
    preview: { type: "string" },
    "import-ids": { type: "string" },
    "max-items": { type: "string" },
    "import-eligible": { type: "boolean", default: false },
    drain: { type: "boolean", default: false },
  },
});

/** Client for the Icecat index files: their own host and a small daily download limit. */
function icecatHttp(env: Env) {
  return httpClientFor(getAdapter("icecat")!, env, getDb(), {
    allowedHosts: [ICECAT_DATA_HOST],
    quotas: [{ bucket: "index_files", limit: ICECAT_INDEX_DAILY_LIMIT, windowSeconds: 86_400 }],
    timeoutMs: 60_000,
  });
}

async function main() {
  const env = getEnv();
  const db = getDb();
  const ctx = { db, actorId: null };
  ensureAdaptersRegistered(env);
  const provider = args.provider?.trim() ?? "";
  if (!isProviderKey(provider))
    throw new Error(`--provider must be a provider key, got "${provider}"`);

  for (const spec of args.brand.map((b) => b.trim()).filter(Boolean)) {
    // "Name" or "Name=alias|alias": aliases are the spellings providers use for the same brand
    // (e.g. a company name or a product line), so their records match it.
    const [rawName, rawAliases] = spec.split("=");
    const name = rawName!.trim();
    // The brand as the importer would match it (spelling, corporate suffixes, mappings), so e.g.
    // "Acme Corp" next to an existing "Acme" is not created as a second, clashing brand.
    const literal = await findBrandByNameOrAlias(db, name);
    const matched = literal ? null : await resolveBrand(db, provider, name);
    if (matched?.kind === "ambiguous") {
      console.log(`Brand "${name}": matches several existing brands; nothing changed`);
      continue;
    }
    const existing =
      literal ??
      (matched?.kind === "found" ? await findBrandByNameOrAlias(db, matched.name) : null);
    const aliases: string[] = [];
    for (const alias of (rawAliases ?? "").split("|").map((a) => a.trim())) {
      if (!alias || alias.toLowerCase() === name.toLowerCase()) continue;
      // A spelling another brand already matches would become ambiguous (records using it would
      // be held back for review), so it is reported instead of added. The check is the importer's
      // own brand matching (normalised spelling, corporate suffixes, brand mappings).
      const owner = await resolveBrand(db, provider, alias);
      const ownerIds =
        owner.kind === "found" ? [owner.brandId] : owner.kind === "ambiguous" ? owner.brandIds : [];
      const others = ownerIds.filter((id) => id !== existing?.id);
      if (others.length) {
        const names = await db
          .select({ name: brands.name })
          .from(brands)
          .where(inArray(brands.id, others));
        console.log(
          `Alias "${alias}" for "${name}": already matches brand ${names.map((b) => `"${b.name}"`).join(", ")}; skipped`,
        );
        continue;
      }
      aliases.push(alias);
    }
    if (!existing) {
      const created = await createBrand(ctx, { name, aliases });
      console.log(
        `Brand "${name}": created (${created.slug})` +
          (aliases.length ? ` with aliases ${aliases.join(", ")}` : ""),
      );
      continue;
    }
    const known = new Set([existing.name, ...(existing.aliases ?? [])].map((a) => a.toLowerCase()));
    const missing = aliases.filter((a) => !known.has(a.toLowerCase()));
    if (missing.length) {
      await updateBrand(ctx, existing.id, { aliases: [...(existing.aliases ?? []), ...missing] });
      console.log(
        `Brand "${name}": exists as "${existing.name}"; aliases added: ${missing.join(", ")}`,
      );
    } else console.log(`Brand "${name}": already exists as "${existing.name}"`);
  }

  for (const spec of args["map-category"]) {
    const [rawName, rawSlug] = spec.split("=");
    const name = rawName?.trim().toLowerCase() ?? "";
    const slug = rawSlug?.trim() ?? "";
    if (!name || !slug) throw new Error(`--map-category must look like "smartphone=smartphones"`);
    const [target] = await db.select().from(categories).where(eq(categories.slug, slug));
    if (!target) throw new Error(`No category with slug "${slug}"`);
    // The provider's ID for that category, as the latest preview of this provider saw it.
    const rows = await db
      .select({ result: importJobItems.result })
      .from(importJobItems)
      .innerJoin(importJobs, eq(importJobs.id, importJobItems.jobId))
      .where(and(eq(importJobs.provider, provider), sql`${importJobItems.result} ? 'preview'`))
      .orderBy(desc(importJobs.createdAt))
      .limit(500);
    const match = rows
      .flatMap((r) => (r.result as { preview?: RecordPreview[] } | null)?.preview ?? [])
      .find((p) => p.category.name?.trim().toLowerCase() === name && p.category.externalId);
    if (!match) {
      console.log(`Category "${rawName}": not found in this provider's previews; nothing mapped`);
      continue;
    }
    await saveMapping(ctx, {
      provider,
      mappingType: "category",
      externalId: match.category.externalId!,
      externalName: match.category.name,
      targetCategoryId: target.id,
    });
    console.log(
      `Category "${match.category.name}" (${match.category.externalId}) mapped to ${target.name}`,
    );
  }

  if (args["list-unmapped"] || args["map-feature"].length) {
    const unmapped = await unmappedFeatureReport(db, provider, { limit: 1000 });
    if (args["list-unmapped"]) {
      console.log(`Unmapped features of imported ${provider} products: ${unmapped.length}`);
      for (const u of unmapped)
        console.log(
          `  ${u.categorySlug}  ${u.externalId}  "${u.name}"  e.g. ${u.exampleValue ?? "—"}` +
            `${u.exampleUnit ? ` ${u.exampleUnit}` : ""}  (${u.products} product${u.products === 1 ? "" : "s"})`,
        );
    }
    for (const spec of args["map-feature"]) {
      const sep = spec.lastIndexOf("=");
      const rawName = sep > 0 ? spec.slice(0, sep) : "";
      const key = sep > 0 ? spec.slice(sep + 1).trim() : "";
      // Optional "<category slug>:" prefix; feature names themselves never start with a slug.
      const scoped = /^\s*([a-z0-9-]+)\s*:\s*(.+)$/.exec(rawName);
      const slug = scoped && unmapped.some((u) => u.categorySlug === scoped[1]) ? scoped[1] : null;
      const name = (slug ? scoped![2]! : rawName).trim().toLowerCase();
      if (!name || !key)
        throw new Error(`--map-feature must look like "operating system=operating_system"`);
      const hits = unmapped.filter(
        (u) => u.name.trim().toLowerCase() === name && (!slug || u.categorySlug === slug),
      );
      if (hits.length === 0) {
        console.log(`Feature "${rawName.trim()}": not among the unmapped features; nothing mapped`);
        continue;
      }
      for (const hit of hits) {
        const [cat] = await db
          .select()
          .from(categories)
          .where(eq(categories.slug, hit.categorySlug));
        await saveMapping(ctx, {
          provider,
          mappingType: "feature",
          externalId: hit.externalId,
          externalName: hit.name,
          categoryId: cat!.id,
          definitionKey: key,
        });
        console.log(`Feature "${hit.name}" (${hit.externalId}) mapped to ${cat!.name} › ${key}`);
      }
    }
  }

  let jobId: string | null = null;
  const maxItems = args["max-items"]
    ? Math.max(1, Number.parseInt(args["max-items"], 10) || 0)
    : null;
  const ids = (args["import-ids"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length) {
    const job = await enqueueProviderJob(ctx, env, {
      provider,
      query: { mode: "ids", values: ids },
    });
    jobId = job.id;
    console.log(`Import queued: job ${job.id} (${ids.join(", ")})`);
  }
  const previewText = args.preview?.trim() ?? "";
  const existing = /^job:([0-9a-f-]{36})$/i.exec(previewText);
  const repeat = /^repeat:([0-9a-f-]{36})$/i.exec(previewText);
  const icecatIndex = /^index(-each)?:([\d,\s*]+)(?:@(\S+))?$/i.exec(previewText);
  const icecatCategories = /^categories:(.+)$/i.exec(previewText);
  if (existing && !jobId) {
    jobId = existing[1]!;
    console.log(`Using existing preview job ${jobId}`);
  } else if (repeat && !jobId) {
    // A fresh preview of the same provider IDs, e.g. after new brand or category mappings.
    const old = await getProviderJob(db, repeat[1]!);
    if (!old || old.job.provider !== provider) throw new Error(`No ${provider} job ${repeat[1]}`);
    const values = old.items.map((i) => i.externalKey);
    const job = await enqueueProviderJob(ctx, env, {
      provider,
      query: { mode: "ids", values, dryRun: true },
      maxItems: values.length,
    });
    jobId = job.id;
    console.log(`Preview queued: job ${job.id} (${values.length} IDs of job ${repeat[1]})`);
  } else if ((icecatIndex || icecatCategories) && provider !== "icecat") {
    throw new Error(`"index:" and "categories:" previews are for --provider icecat only`);
  } else if (icecatCategories) {
    const hits = await searchIcecatCategories(icecatHttp(env), env, icecatCategories[1]!);
    console.log(`Icecat categories matching "${icecatCategories[1]!.trim()}": ${hits.length}`);
    for (const h of hits) console.log(`  ${h.id}  ${h.name}`);
  } else if (icecatIndex && !jobId) {
    const each = Boolean(icecatIndex[1]);
    // "index-each:151*3,1637" queues three preview jobs of category 151 and one of 1637.
    const { categoryIds, jobs } = parseCategorySpec(icecatIndex[2]!, each);
    // "index:" --max-items is the total across the categories (never above the job cap): each
    // category gets an equal share rounded up, and the combined list is cut to the total.
    // "index-each:" queues one preview job per category (or "*n" jobs) with up to --max-items
    // each, from a single index download (the index file quota is small), e.g. for parallel
    // import lanes.
    const cap = Math.min(maxItems ?? env.IMPORT_JOB_MAX_ITEMS, env.IMPORT_JOB_MAX_ITEMS);
    // Products any earlier Icecat job queued are skipped, so each run brings the next ones.
    const known = await knownProviderKeys(db, provider);
    const found = await discoverIcecatIds(icecatHttp(env), env, {
      categoryIds,
      perCategory: each
        ? cap * Math.max(...Object.values(jobs))
        : Math.ceil(cap / categoryIds.length),
      file: icecatIndex[3],
      exclude: known,
    });
    console.log(
      `Icecat index ${found.file}: ${found.scanned} products scanned; ` +
        categoryIds.map((c) => `category ${c}: ${found.candidates[c]} new candidates`).join(", ") +
        `; ${found.excluded} seen in earlier jobs skipped`,
    );
    const batches = each
      ? categoryIds.flatMap((c) =>
          chunkIds((found.byCategory[c] ?? []).slice(0, cap * jobs[c]!), cap).map((ids) => ({
            label: ` of category ${c}`,
            ids,
          })),
        )
      : [{ label: "", ids: found.ids.slice(0, cap) }];
    for (const b of batches) {
      if (b.ids.length === 0) {
        console.log(`No products found${b.label}; nothing queued`);
        continue;
      }
      const job = await enqueueProviderJob(ctx, env, {
        provider,
        query: { mode: "ids", values: b.ids, dryRun: true },
        maxItems: b.ids.length,
      });
      jobId ??= job.id;
      console.log(`Preview queued: job ${job.id} (${b.ids.length} most-viewed products${b.label})`);
    }
  } else if (previewText && !jobId) {
    const job = await enqueueProviderJob(ctx, env, {
      provider,
      query: { mode: "search", text: previewText, dryRun: true },
      maxItems: maxItems ?? undefined,
    });
    jobId = job.id;
    console.log(`Preview queued: job ${job.id} ("${previewText}")`);
  }

  const drain = async () => {
    const worked = await workLoop(db, {
      env,
      workerId: `import-task-${process.pid}`,
      deadline: new Date(Date.now() + 9 * 60_000),
      drain: true,
    });
    console.log(`Worker processed ${worked} job run(s)`);
  };

  if (args.drain) await drain();
  if (jobId) await report(jobId);

  if (args["import-eligible"] && jobId) {
    const data = await getProviderJob(db, jobId);
    if (data?.job.status !== "committed") {
      console.log(`Preview not finished yet (${data?.job.status}); run again to import`);
    } else {
      const job = await importFromPreview(ctx, env, jobId);
      console.log(`Import of all eligible records queued: job ${job.id}`);
      await drain();
      await report(job.id);
    }
  }
}

/** Totals first, then up to 40 records. */
async function report(jobId: string) {
  const data = await getProviderJob(getDb(), jobId);
  if (!data) return;
  const { job, items } = data;
  const checkpoint = (job.checkpoint ?? {}) as { totalHits?: number; kept?: number };
  console.log(
    `Job ${jobId}: ${job.status}${job.lastError ? ` — ${job.lastError}` : ""}` +
      (checkpoint.totalHits !== undefined ? ` · search hits ${checkpoint.totalHits}` : "") +
      ` · items ${items.length}`,
  );
  const lines: string[] = [];
  const tally = new Map<string, number>();
  const bump = (k: string) => tally.set(k, (tally.get(k) ?? 0) + 1);
  for (const item of items) {
    bump(`item ${item.status}`);
    type Rec = {
      providerProductId: string;
      status: string;
      changes: number;
      notes: string[];
      rejected?: string[];
    };
    for (const r of (item.result as { records?: Rec[] } | null)?.records ?? []) {
      bump(`record ${r.status}`);
      lines.push(
        `  ${r.status}  ${r.providerProductId}  ${r.changes} change(s)` +
          (r.notes?.length ? `  notes: ${r.notes.join("; ")}` : "") +
          (r.rejected?.length ? `  rejected: ${r.rejected.join("; ")}` : ""),
      );
    }
    if (item.error) lines.push(`  ${item.status}  ${item.externalKey}  ${item.error}`);
    for (const p of (item.result as { preview?: RecordPreview[] } | null)?.preview ?? []) {
      bump(p.eligible ? "preview eligible" : "preview not eligible");
      if (!p.brandFound && p.brand) bump(`  unknown brand: ${p.brand}`);
      if (!p.category.mappedTo)
        bump(`  unmapped category: ${p.category.name ?? "?"} (${p.category.externalId ?? "—"})`);
      lines.push(
        `  ${p.eligible ? "ELIGIBLE " : "not eligible"}  ${p.providerProductId}  ${p.brand ?? "?"} ${p.name ?? "?"}` +
          `  category: ${p.category.mappedTo ?? `unmapped "${p.category.name}" (${p.category.externalId})`}` +
          `  specs: ${p.specs.length}` +
          (p.issues.length ? `  issues: ${p.issues.join("; ")}` : "") +
          (p.specs.length
            ? `  values: ${p.specs.map((x) => `${x.key}=${x.value}`).join(", ")}`
            : "") +
          (p.rejectedFeatures.length ? `  rejected: ${p.rejectedFeatures.join("; ")}` : ""),
      );
    }
  }
  for (const [k, n] of [...tally.entries()].sort((a, b) => b[1] - a[1]))
    console.log(`  ${n}× ${k}`);
  for (const l of lines.slice(0, 40)) console.log(l);
  if (lines.length > 40) console.log(`  … ${lines.length - 40} more`);
}

try {
  await main();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await closeDb();
}
