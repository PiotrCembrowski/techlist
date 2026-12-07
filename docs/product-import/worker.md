# The import worker

Provider jobs never run inside Next.js requests. They run in a separate process:

```bash
pnpm worker                                   # run until stopped; polls every 10 s
pnpm worker --drain --max-minutes 8           # process what is due, then exit (scheduled runs)
pnpm worker --drain --max-jobs 1              # one job
pnpm worker --drain --enqueue-sync            # first queue re-syncs for providers with an interval
```

It needs the same environment as the app (`DATABASE_URL`, `AUTH_SECRET`, provider settings).
Every run also deletes expired cached responses and quota rows older than 90 days.

## How jobs behave

- **Claiming:** `FOR UPDATE SKIP LOCKED` with a 5-minute lease that is renewed after every batch.
  Several workers can run at once; a job is never processed twice at the same time. If a worker
  dies, its lease expires and another worker continues from the pending items.
- **Batches:** 10 items at a time; each item is one transaction, so a crash never leaves half an
  item, and re-running an item changes nothing (idempotent upserts, payload hashes).
- **Time budget:** at `--max-minutes` the job pauses (back to `queued`) and resumes on the next run.
- **Quota:** when a limit is used up, the job goes back to the queue until the limit resets; a
  `Retry-After` longer than 2 minutes does the same. Items are not marked failed for this.
- **Errors:** an item that fails three times (or with a permanent error) is marked `failed` with
  the error; the job carries on. **Retry failed** on the job page re-queues only those items.
- **Cancel:** queued jobs stop at once; running jobs stop after the current item.
- **Caps:** each job has an item cap (≤ `IMPORT_JOB_MAX_ITEMS`); each provider can have a daily
  request cap. Identical jobs cannot be queued twice while one is queued or running.
- **Sync:** `--enqueue-sync` queues re-imports of records not seen for the provider's interval.
  Unchanged payloads only update “last seen”; a record a provider no longer returns is skipped —
  products are never deleted or marked discontinued because of that.

## Where to run it

| Host                                     | How                                                                                        | Trade-offs                                                                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Locally / any always-on machine or VM    | `pnpm worker` (e.g. under systemd, pm2 or a container restart policy)                      | Jobs start within seconds                                                                                                                                 |
| Vercel or another host without processes | `.github/workflows/import-worker.yml`: every 30 min, `pnpm worker --drain --max-minutes 8` | Free for public repositories; private ones use the account's included Actions minutes. Jobs start up to 30 min after queueing; big jobs take several runs |

### Enabling the scheduled workflow

It does nothing until you opt in. The job runs in the repository environment named
**`DATABASE_URL`** (that is the name this repository's environment was given; change
`environment:` in the workflow if you rename it), so put the settings either there (Settings →
Environments → `DATABASE_URL`) or at repository level (Settings → Secrets and variables →
Actions); environment values win when both exist:

- Variable `IMPORT_WORKER_ENABLED` = `true`, variable `SITE_URL`.
- Secrets `DATABASE_URL` and `AUTH_SECRET` (the production values), plus the provider secrets you
  use (`ICECAT_*`), and variables `WIKIDATA_USER_AGENT`, `UPCITEMDB_ENABLED`, `UPCITEMDB_DAILY_BUDGET`.
- For provider images that are re-hosted (Open Icecat), the same storage as the website:
  variables `STORAGE_DRIVER` = `s3`, `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT` (for R2 and other
  S3-compatible stores) and secrets `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. The workflows set
  `IMPORT_REQUIRE_SHARED_STORAGE=true`, so without them products are imported without images
  (never onto the runner's disk, which is thrown away after the run).

While it is off, each run stops after its first step with a notice. A drain run that finds nothing
due right now, but a job due again within its time budget (e.g. after a provider asked to retry in
30 s), waits for it instead of exiting. If that environment
has protection rules (required reviewers, a wait timer, branch restrictions), scheduled runs wait
for them: allow the `main` branch and do not require reviewers for this workflow. Each run is
recorded as a deployment to that environment in GitHub's Deployments list.

The workflow connects to the production database: give it a database role that only needs the
app's normal permissions, and check the provider's daily limits before setting a short schedule.
GitHub may delay or skip scheduled runs under load; “Run workflow” starts one by hand.

### One-off admin tasks

`pnpm import:task` (`scripts/import/task.ts`) does import administration from the command line,
through the same audited services as the admin: `--provider <key>` with
`--brand "<name>[=<alias>|<alias>]"` (create if missing, and add aliases — the other spellings a
provider uses, e.g. Wikidata's "Samsung Electronics" or the product line "Samsung Galaxy"), `--map-category "<name>=<our slug>"` (maps the provider category that the latest
preview shows as unmapped under that name — the ID is read from the preview), `--preview "<text>"`
(queue a dry-run search; `job:<id>` reuses a preview, `repeat:<id>` previews its IDs again; for
Open Icecat, which has no search, `categories:<name>` lists Icecat category IDs and
`index:<id>,…` previews the most-viewed products of those categories from Icecat's index file —
providers.md), `--list-unmapped` (features of imported products with no mapping yet),
`--map-feature "<name>=<spec key>"` (map one of those by name), `--import-ids "<id>,…"` (import or
re-import provider IDs — a re-import applies mappings added since), `--max-items <n>` (bigger
searches; Wikidata pages its search 50 hits at a time), `--drain` (process due jobs now and print
totals plus the first records) and `--import-eligible` (after the preview, import all its eligible
records as “needs review”). For production, run it from Actions → **Import admin task** → Run workflow; it uses
the same environment as the worker and never runs on a schedule.
