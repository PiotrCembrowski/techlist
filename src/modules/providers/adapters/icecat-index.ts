import type { Env } from "@/config/env";
import { ProviderHttpError, type ProviderHttpClient } from "../core/http";

/**
 * Open Icecat product discovery from the repository index files (DECISIONS D87).
 *
 * The Product JSON API has no search (icecat.ts). Icecat publishes, per language, index files of
 * the Open Icecat repository on data.icecat.biz — one `<file …>` element per product with its
 * Icecat ID, category ID, brand ID, data-sheet quality, whether it is on the market and how often
 * its data sheet was viewed (iceclog.com, "Open Catalog Interface (OCI)", checked 2026-12-07).
 * Discovery streams one index file, keeps the most-viewed editor-checked products of the chosen
 * Icecat categories, and returns their IDs; the normal ID preview/import (Product JSON) does the
 * rest, so every product still goes through matching, review and the quota ledger.
 *
 * - data.icecat.biz takes the API token as the `Api-Token` header (Icecat "Manual for Channel and
 *   Brand Partners: Access Tokens", v2.0, updated 2026-10-27, read 2026-12-07); it also skips the
 *   account's IP whitelist. The user name + password (HTTP Basic) is only a fallback (D89).
 * - Files are multi-gigabyte: they are streamed (gzip detected from the bytes), never buffered.
 * - Nothing from the index is stored; it only chooses which IDs to request.
 */

export const ICECAT_DATA_HOST = "data.icecat.biz";
/** Index downloads per UTC day (each is one large file); our own limit, not Icecat's. */
export const ICECAT_INDEX_DAILY_LIMIT = 24;
/** Index of the products that have at least one distributor (smaller than files.index). */
export const DEFAULT_INDEX_FILE = "on_market.index.xml.gz";
/** e.g. on_market.index.xml.gz, files.index.xml, 2833.vertical.files.index.xml.gz */
const INDEX_FILE_RE = /^(?:\d{1,9}\.vertical\.)?[a-z_]+\.index\.xml(\.gz)?$/;
/** Longest start tag kept while waiting for more data; real tags are a few hundred bytes. */
const MAX_TAG_BYTES = 1 << 20;

export interface XmlTag {
  name: string;
  attrs: Record<string, string>;
  closing: boolean;
  selfClosing: boolean;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function decodeXmlEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code =
        e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_:][\w.:-]*)\s*=\s*"([^"]*)"/g))
    out[m[1]!] = decodeXmlEntities(m[2]!);
  return out;
}

/**
 * Index just after the ">" that closes the tag whose attributes start at `from`, skipping quoted
 * values (which may contain ">"); -1 when the tag is not complete yet. Linear in the input, so
 * a tag split across chunks costs nothing extra (a backtracking regex would).
 */
function tagEnd(buf: string, from: number): number {
  let i = from;
  for (;;) {
    const gt = buf.indexOf(">", i);
    if (gt < 0) return -1;
    const q = buf.indexOf('"', i);
    if (q < 0 || q > gt) return gt + 1;
    const close = buf.indexOf('"', q + 1);
    if (close < 0) return -1;
    i = close + 1;
  }
}

/**
 * Yields the start and end tags named in `names` from streamed XML text, skipping everything
 * else without parsing it (index files are mostly per-product child elements nobody needs).
 * Attribute values may contain `>`; tags split across chunks are completed from the next chunk.
 */
export async function* scanXmlTags(
  chunks: AsyncIterable<string>,
  names: readonly string[],
): AsyncGenerator<XmlTag> {
  const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const start = new RegExp(`<(/?)(${alt})(?=[\\s/>])`, "g");
  const keep = Math.max(...names.map((n) => n.length)) + 2;
  let buf = "";
  for await (const chunk of chunks) {
    buf += chunk;
    let pos = 0;
    for (;;) {
      start.lastIndex = pos;
      const m = start.exec(buf);
      if (!m) {
        pos = Math.max(pos, buf.length - keep);
        break;
      }
      const end = tagEnd(buf, m.index + m[0].length);
      if (end < 0) {
        pos = m.index;
        break;
      }
      const body = buf.slice(m.index + m[0].length, end);
      pos = end;
      yield {
        name: m[2]!,
        closing: m[1] === "/",
        selfClosing: body.endsWith("/>"),
        attrs: m[1] === "/" ? {} : parseAttrs(body),
      };
    }
    buf = buf.slice(pos);
    if (buf.length > MAX_TAG_BYTES) throw new Error("index file: malformed XML (unterminated tag)");
  }
}

export interface IcecatIndexEntry {
  icecatId: string;
  categoryId: string;
  supplierId: string | null;
  quality: string | null;
  onMarket: boolean | null;
  views: number;
  modelName: string | null;
}

/**
 * One `<file …>` element → entry. The Icecat ID is `Product_ID`, or the file name of `path`
 * (`/export/freexml/EN/123.xml`) when Product_ID is absent or 0, as in Icecat's own example.
 */
export function indexEntry(attrs: Record<string, string>): IcecatIndexEntry | null {
  const fromPath = /\/(\d{1,12})\.xml$/.exec(attrs.path ?? "")?.[1];
  const pid =
    attrs.Product_ID && /^\d{1,12}$/.test(attrs.Product_ID) && attrs.Product_ID !== "0"
      ? attrs.Product_ID
      : fromPath;
  const cat = attrs.Catid?.trim();
  if (!pid || !cat) return null;
  const views = Number(attrs.Product_View);
  return {
    icecatId: pid,
    categoryId: cat,
    supplierId: attrs.Supplier_id?.trim() || null,
    quality: attrs.Quality?.trim().toUpperCase() || null,
    onMarket: attrs.On_Market === undefined ? null : attrs.On_Market === "1",
    views: Number.isFinite(views) && views > 0 ? views : 0,
    modelName: attrs.Model_Name?.trim() || null,
  };
}

export interface SelectOptions {
  categoryIds: readonly string[];
  /** Most-viewed products kept per category. */
  perCategory: number;
  /** Data-sheet qualities accepted; default editor-checked only ("ICECAT"). */
  qualities?: readonly string[];
  /** Icecat product IDs to leave out (e.g. already previewed or imported), so a later run
   * returns the next most-viewed products instead of the same ones. */
  exclude?: ReadonlySet<string>;
}

export interface SelectResult {
  /** Most-viewed first within each category; categories in the order given. */
  ids: string[];
  /** The same IDs per category (an ID listed under two categories counts for the first). */
  byCategory: Record<string, string[]>;
  scanned: number;
  /** Products in each chosen category that passed the filters (before the per-category cap). */
  candidates: Record<string, number>;
  /** Products that passed the filters but were left out by `exclude`. */
  excluded: number;
}

/**
 * Keeps the `perCategory` most-viewed on-market products of the chosen categories with an
 * accepted quality. Memory stays bounded: each category's list is trimmed whenever it doubles.
 */
export async function selectFromIndex(
  entries: AsyncIterable<IcecatIndexEntry>,
  opts: SelectOptions,
): Promise<SelectResult> {
  const qualities = new Set((opts.qualities ?? ["ICECAT"]).map((q) => q.toUpperCase()));
  const top = new Map<string, IcecatIndexEntry[]>(opts.categoryIds.map((c) => [c, []]));
  const candidates: Record<string, number> = Object.fromEntries(
    opts.categoryIds.map((c) => [c, 0]),
  );
  const byViews = (a: IcecatIndexEntry, b: IcecatIndexEntry) =>
    b.views - a.views || Number(a.icecatId) - Number(b.icecatId);
  let scanned = 0;
  let excluded = 0;
  for await (const e of entries) {
    scanned++;
    const list = top.get(e.categoryId);
    if (!list) continue;
    if (e.onMarket === false) continue;
    if (!e.quality || !qualities.has(e.quality)) continue;
    if (opts.exclude?.has(e.icecatId)) {
      excluded++;
      continue;
    }
    candidates[e.categoryId]!++;
    list.push(e);
    if (list.length >= opts.perCategory * 2) {
      list.sort(byViews);
      list.length = opts.perCategory;
    }
  }
  const ids: string[] = [];
  const byCategory: Record<string, string[]> = {};
  const seen = new Set<string>();
  for (const c of opts.categoryIds) {
    const list = top.get(c)!.sort(byViews).slice(0, opts.perCategory);
    byCategory[c] = [];
    for (const e of list)
      if (!seen.has(e.icecatId) && seen.add(e.icecatId)) {
        ids.push(e.icecatId);
        byCategory[c].push(e.icecatId);
      }
  }
  return { ids, byCategory, scanned, candidates, excluded };
}

export interface IcecatCategoryHit {
  id: string;
  name: string;
}

/**
 * English names (langid 1) of the categories in CategoriesList.xml whose name contains `term`.
 * Names inside ParentCategory / VirtualCategory elements belong to other categories and are
 * skipped.
 */
export async function findCategories(
  tags: AsyncIterable<XmlTag>,
  term: string,
  limit = 50,
): Promise<IcecatCategoryHit[]> {
  const needle = term.trim().toLowerCase();
  const out: IcecatCategoryHit[] = [];
  let current: string | null = null;
  let nested = 0;
  for await (const t of tags) {
    if (t.name === "Category") {
      if (t.closing) current = null;
      else if (!t.selfClosing) current = t.attrs.ID ?? null;
      nested = 0;
    } else if (t.name === "ParentCategory" || t.name === "VirtualCategory") {
      if (t.closing) nested = Math.max(0, nested - 1);
      else if (!t.selfClosing) nested++;
    } else if (t.name === "Name" && current && nested === 0 && t.attrs.langid === "1") {
      const name = t.attrs.Value?.trim();
      if (name && name.toLowerCase().includes(needle)) {
        out.push({ id: current, name });
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

/** Byte stream → text chunks, gunzipping when the bytes are gzip (whatever the file name). */
export async function* textChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const first = await reader.read();
  if (first.done) return;
  const gz = first.value.length >= 2 && first.value[0] === 0x1f && first.value[1] === 0x8b;
  const replay = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(first.value);
    },
    async pull(c) {
      const next = await reader.read();
      if (next.done) c.close();
      else c.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  const bytes = gz
    ? replay.pipeThrough(
        new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
      )
    : replay;
  const text = bytes.pipeThrough(
    new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>,
  );
  const r = text.getReader();
  try {
    for (;;) {
      const { done, value } = await r.read();
      if (done) return;
      yield value;
    }
  } finally {
    await r.cancel().catch(() => {});
  }
}

/** The API token header when configured, else HTTP Basic with the user name + password. */
export function icecatDataAuth(env: Env): Record<string, string> {
  if (env.ICECAT_API_TOKEN) return { "api-token": env.ICECAT_API_TOKEN };
  if (env.ICECAT_USERNAME && env.ICECAT_PASSWORD)
    return {
      authorization: `Basic ${Buffer.from(`${env.ICECAT_USERNAME}:${env.ICECAT_PASSWORD}`).toString("base64")}`,
    };
  throw new ProviderHttpError(
    "icecat",
    "configuration: product discovery needs ICECAT_API_TOKEN (or ICECAT_USERNAME with ICECAT_PASSWORD)",
    null,
    false,
  );
}

async function download(http: ProviderHttpClient, env: Env, path: string) {
  try {
    return await http.openStream(`https://${ICECAT_DATA_HOST}${path}`, {
      headers: { ...icecatDataAuth(env), accept: "*/*" },
    });
  } catch (e) {
    if (e instanceof ProviderHttpError && e.status === 401)
      throw new ProviderHttpError(
        "icecat",
        `data.icecat.biz refused the login (HTTP 401): check ${env.ICECAT_API_TOKEN ? "ICECAT_API_TOKEN (the API token, not the content token)" : "ICECAT_USERNAME / ICECAT_PASSWORD"}`,
        401,
        false,
      );
    if (e instanceof ProviderHttpError && (e.status === 403 || e.status === 404))
      throw new ProviderHttpError(
        "icecat",
        `data.icecat.biz refused ${path} (HTTP ${e.status}): wrong file name, wrong password, or the account's "Allowed IP addresses" setting blocks this machine`,
        e.status,
        false,
      );
    throw e;
  }
}

function langFolder(env: Env) {
  return env.ICECAT_DEFAULT_LANG.toUpperCase();
}

/** Most preview jobs one "<category id>*<n>" may ask for. */
export const MAX_JOBS_PER_CATEGORY = 5;

/**
 * Parses "151*3, 1637" into category IDs and how many preview jobs each gets (default 1). A
 * count is accepted only when `allowCounts` (the "index-each:" form).
 */
export function parseCategorySpec(
  text: string,
  allowCounts: boolean,
): { categoryIds: string[]; jobs: Record<string, number> } {
  const jobs: Record<string, number> = {};
  for (const token of text.split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d{1,9})(?:\*(\d{1,2}))?$/.exec(token);
    if (!m) throw new Error(`"${token}" is not an Icecat category ID, e.g. 151 or 151*3`);
    if (m[2] !== undefined && !allowCounts)
      throw new Error(`"${token}": a job count ("*n") needs the "index-each:" form`);
    const n = m[2] === undefined ? 1 : Number(m[2]);
    if (n < 1 || n > MAX_JOBS_PER_CATEGORY)
      throw new Error(`"${token}": between 1 and ${MAX_JOBS_PER_CATEGORY} jobs per category`);
    jobs[m[1]!] = Math.max(jobs[m[1]!] ?? 0, n);
  }
  return { categoryIds: Object.keys(jobs), jobs };
}

/** Splits IDs into consecutive chunks of at most `size` (most-viewed in the first chunk). */
export function chunkIds(ids: readonly string[], size: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** Streams the Open Icecat index and returns the chosen product IDs (see selectFromIndex). */
export async function discoverIcecatIds(
  http: ProviderHttpClient,
  env: Env,
  opts: SelectOptions & { file?: string },
): Promise<SelectResult & { file: string }> {
  const file = opts.file ?? DEFAULT_INDEX_FILE;
  if (!INDEX_FILE_RE.test(file)) throw new Error(`"${file}" is not an Icecat index file name`);
  if (opts.categoryIds.length === 0 || opts.categoryIds.some((c) => !/^\d{1,9}$/.test(c)))
    throw new Error("Icecat category IDs must be numbers, e.g. 151");
  const body = await download(http, env, `/export/freexml/${langFolder(env)}/${file}`);
  async function* entries() {
    for await (const t of scanXmlTags(textChunks(body), ["file"])) {
      if (t.closing) continue;
      const e = indexEntry(t.attrs);
      if (e) yield e;
    }
  }
  return { ...(await selectFromIndex(entries(), opts)), file };
}

/** Looks up Icecat category IDs by English name in the reference CategoriesList. */
export async function searchIcecatCategories(
  http: ProviderHttpClient,
  env: Env,
  term: string,
): Promise<IcecatCategoryHit[]> {
  if (term.trim().length < 2) throw new Error("Enter at least 2 characters");
  const body = await download(http, env, "/export/freexml/refs/CategoriesList.xml.gz");
  return findCategories(
    scanXmlTags(textChunks(body), ["Category", "ParentCategory", "VirtualCategory", "Name"]),
    term,
  );
}
