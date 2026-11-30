/**
 * `pnpm import:task [options]` — one-off import administration from the command line or the
 * manual "Import admin task" workflow, through the same services as the admin (audited, with no
 * admin user as actor). Options, applied in this order:
 *
 *   --provider <key>                     Provider for the options below (e.g. wikidata). Required.
 *   --brand <name>                       Create this brand unless a brand or alias already has it.
 *                                        Repeatable.
 *   --map-category "<name>=<our slug>"   Map the provider category that the latest preview of this
 *                                        provider shows as unmapped under <name> (its ID is read
 *                                        from that preview, never typed) to our category <slug>.
 *                                        Repeatable.
 *   --preview "<search text>"            Queue a preview (dry run, nothing imported) of that search.
 *   --drain                              Then process due jobs (up to 6 minutes) and print the
 *                                        preview: which records are eligible, and why not.
 */
import "dotenv/config";
import { parseArgs } from "node:util";
import { and, desc, eq, sql } from "drizzle-orm";
import { getEnv } from "@/config/env";
import { categories, importJobItems, importJobs } from "@/db/schema";
import { closeDb, getDb } from "@/lib/db";
import { createBrand, findBrandByNameOrAlias } from "@/modules/brands/service";
import { saveMapping } from "@/modules/import-center/service";
import type { RecordPreview } from "@/modules/import-jobs/preview";
import { workLoop } from "@/modules/import-jobs/runner";
import { enqueueProviderJob, getProviderJob } from "@/modules/import-jobs/service";
import { ensureAdaptersRegistered } from "@/modules/providers/adapters";
import { isProviderKey } from "@/modules/providers/core/settings";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string" },
    brand: { type: "string", multiple: true, default: [] },
    "map-category": { type: "string", multiple: true, default: [] },
    preview: { type: "string" },
    drain: { type: "boolean", default: false },
  },
});

async function main() {
  const env = getEnv();
  const db = getDb();
  const ctx = { db, actorId: null };
  ensureAdaptersRegistered(env);
  const provider = args.provider?.trim() ?? "";
  if (!isProviderKey(provider))
    throw new Error(`--provider must be a provider key, got "${provider}"`);

  for (const name of args.brand.map((b) => b.trim()).filter(Boolean)) {
    const existing = await findBrandByNameOrAlias(db, name);
    if (existing) console.log(`Brand "${name}": already exists as "${existing.name}"`);
    else console.log(`Brand "${name}": created (${(await createBrand(ctx, { name })).slug})`);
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

  let jobId: string | null = null;
  if (args.preview?.trim()) {
    const job = await enqueueProviderJob(ctx, env, {
      provider,
      query: { mode: "search", text: args.preview.trim(), dryRun: true },
    });
    jobId = job.id;
    console.log(`Preview queued: job ${job.id} ("${args.preview.trim()}")`);
  }

  if (args.drain) {
    const worked = await workLoop(db, {
      env,
      workerId: `import-task-${process.pid}`,
      deadline: new Date(Date.now() + 6 * 60_000),
      drain: true,
    });
    console.log(`Worker processed ${worked} job run(s)`);
  }

  if (jobId) {
    const data = await getProviderJob(db, jobId);
    console.log(
      `Job ${jobId}: ${data?.job.status}${data?.job.lastError ? ` — ${data.job.lastError}` : ""}`,
    );
    for (const item of data?.items ?? []) {
      for (const p of (item.result as { preview?: RecordPreview[] } | null)?.preview ?? []) {
        console.log(
          `  ${p.eligible ? "ELIGIBLE " : "not eligible"}  ${p.providerProductId}  ${p.brand ?? "?"} ${p.name ?? "?"}` +
            `  category: ${p.category.mappedTo ?? `unmapped "${p.category.name}" (${p.category.externalId})`}` +
            `  specs: ${p.specs.length}` +
            (p.issues.length ? `  issues: ${p.issues.join("; ")}` : ""),
        );
      }
    }
  }
}

try {
  await main();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await closeDb();
}
