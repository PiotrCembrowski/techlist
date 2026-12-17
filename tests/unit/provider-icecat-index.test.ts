import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "@/config/env";
import { setLogSink } from "@/lib/log";
import {
  decodeXmlEntities,
  discoverIcecatIds,
  findCategories,
  ICECAT_DATA_HOST,
  indexEntry,
  scanXmlTags,
  searchIcecatCategories,
  selectFromIndex,
  parseCategorySpec,
  chunkIds,
  textChunks,
  type IcecatIndexEntry,
} from "@/modules/providers/adapters/icecat-index";
import {
  ProviderHttpClient,
  ProviderHttpError,
  ProviderRequestRefusedError,
  resetRequestSpacing,
} from "@/modules/providers/core/http";

/*
 * SYNTHETIC FIXTURES — not real Icecat files. The element and attribute names follow the index
 * and CategoriesList structure documented in Icecat's "Open Catalog Interface (OCI)" article;
 * IDs, names and counts are invented.
 */

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (() => {
    throw new Error("Real network call attempted in a unit test");
  }) as typeof fetch;
  setLogSink(() => {});
});
afterAll(() => {
  globalThis.fetch = realFetch;
  setLogSink();
});
beforeEach(() => resetRequestSpacing());

async function* chunked(text: string, size: number) {
  for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

const file = (a: Record<string, string>) =>
  `<file ${Object.entries(a)
    .map(([k, v]) => `${k}="${v}"`)
    .join(
      " ",
    )}>\n  <EAN_UPCS><EAN_UPC Value="2000000000008"/></EAN_UPCS>\n  <Country_Markets><Country_Market Value="NL"/></Country_Markets>\n</file>\n`;

const INDEX =
  `<?xml version="1.0" encoding="UTF-8"?>\n<ICECAT-interface>\n<files.index Generated="20261201000000">\n` +
  file({
    path: "/export/freexml/EN/1001.xml",
    Product_ID: "1001",
    Catid: "151",
    Quality: "ICECAT",
    On_Market: "1",
    Product_View: "50",
    Model_Name: "Zentro Book 14 &amp; Dock",
  }) +
  file({
    path: "/export/freexml/EN/1002.xml",
    Product_ID: "0",
    Catid: "151",
    Quality: "ICECAT",
    On_Market: "1",
    Product_View: "900",
    Model_Name: "Zentro Book 16",
  }) +
  file({
    path: "/export/freexml/EN/1003.xml",
    Product_ID: "1003",
    Catid: "151",
    Quality: "SUPPLIER",
    On_Market: "1",
    Product_View: "5000",
  }) +
  file({
    path: "/export/freexml/EN/1004.xml",
    Product_ID: "1004",
    Catid: "151",
    Quality: "ICECAT",
    On_Market: "0",
    Product_View: "7000",
  }) +
  file({
    path: "/export/freexml/EN/1005.xml",
    Product_ID: "1005",
    Catid: "222",
    Quality: "ICECAT",
    On_Market: "1",
    Product_View: "10",
    HighPic: "https://img.example/a>b.jpg",
  }) +
  file({
    path: "/export/freexml/EN/1006.xml",
    Product_ID: "1006",
    Catid: "999",
    Quality: "ICECAT",
    On_Market: "1",
    Product_View: "99999",
  }) +
  file({
    path: "/export/freexml/EN/1007.xml",
    Product_ID: "1007",
    Catid: "151",
    Quality: "icecat",
    On_Market: "1",
    Product_View: "300",
  }) +
  `</files.index>\n</ICECAT-interface>\n`;

const CATEGORIES =
  `<ICECAT-interface><Response><CategoriesList>` +
  `<Category ID="151" Searchable="1"><Name ID="1" Value="notebooks" langid="1"/><Name ID="2" Value="Notebooks NL" langid="2"/>` +
  `<ParentCategory ID="2833"><Names><Name ID="3" Value="computers &amp; notebooks parent" langid="1"/></Names></ParentCategory>` +
  `<VirtualCategories><VirtualCategory ID="9"><Name ID="4" Value="gaming notebooks virtual" langid="1"/></VirtualCategory></VirtualCategories></Category>` +
  `<Category ID="222"><Name ID="5" Value="computer monitors" langid="1"/></Category>` +
  `<Category ID="333"><ParentCategory ID="1"/><Name ID="6" Value="Headphones &amp; Headsets" langid="1"/></Category>` +
  `</CategoriesList></Response></ICECAT-interface>`;

describe("scanXmlTags", () => {
  it("finds tags split across any chunk boundary and skips other elements", async () => {
    for (const size of [1, 7, 64, 100_000]) {
      const tags = await collect(scanXmlTags(chunked(INDEX, size), ["file"]));
      const starts = tags.filter((t) => !t.closing);
      expect(starts.map((t) => t.attrs.Product_ID)).toEqual([
        "1001",
        "0",
        "1003",
        "1004",
        "1005",
        "1006",
        "1007",
      ]);
      // A ">" inside a quoted value does not end the tag; "<files.index" is not "<file".
      expect(starts[4]!.attrs.HighPic).toBe("https://img.example/a>b.jpg");
      expect(starts[0]!.attrs.Model_Name).toBe("Zentro Book 14 & Dock");
      expect(tags.filter((t) => t.closing)).toHaveLength(7);
    }
  });

  it("reports self-closing tags and refuses an endless tag", async () => {
    const [t] = await collect(scanXmlTags(chunked(`<a><Name Value="x"/></a>`, 3), ["Name"]));
    expect(t).toMatchObject({ name: "Name", selfClosing: true, attrs: { Value: "x" } });
    async function* endless() {
      yield '<file path="';
      for (let i = 0; i < 40; i++) yield "x".repeat(64 * 1024);
    }
    await expect(collect(scanXmlTags(endless(), ["file"]))).rejects.toThrow(/unterminated/);
  });

  it("decodes XML entities", () => {
    expect(decodeXmlEntities("A &amp; B &lt;1&gt; &#233;&#x41; &bogus;")).toBe(
      "A & B <1> éA &bogus;",
    );
  });
});

describe("indexEntry", () => {
  it("takes the ID from Product_ID, or from the path when it is 0 or missing", () => {
    expect(
      indexEntry({ path: "/export/freexml/EN/77.xml", Product_ID: "0", Catid: "151" })?.icecatId,
    ).toBe("77");
    expect(indexEntry({ path: "/x/77.xml", Product_ID: "88", Catid: "151" })?.icecatId).toBe("88");
    expect(indexEntry({ path: "/x/77.xml" })).toBeNull();
    expect(indexEntry({ Catid: "151", path: "/x/a.xml" })).toBeNull();
    expect(indexEntry({ Catid: "1", path: "/x/5.xml", Product_View: "abc" })?.views).toBe(0);
  });
});

describe("selectFromIndex", () => {
  async function* entries(): AsyncGenerator<IcecatIndexEntry> {
    for await (const t of scanXmlTags(chunked(INDEX, 50), ["file"])) {
      const e = t.closing ? null : indexEntry(t.attrs);
      if (e) yield e;
    }
  }

  it("keeps the most-viewed editor-checked on-market products per category", async () => {
    const r = await selectFromIndex(entries(), { categoryIds: ["151", "222"], perCategory: 2 });
    // 1003 is SUPPLIER quality, 1004 is off the market, 1006 is another category.
    expect(r.ids).toEqual(["1002", "1007", "1005"]);
    expect(r.byCategory).toEqual({ "151": ["1002", "1007"], "222": ["1005"] });
    expect(r.scanned).toBe(7);
    expect(r.candidates).toEqual({ "151": 3, "222": 1 });
    expect(r.excluded).toBe(0);
  });

  it("leaves out excluded products, so the next run returns the next most-viewed", async () => {
    const r = await selectFromIndex(entries(), {
      categoryIds: ["151", "222"],
      perCategory: 2,
      exclude: new Set(["1002", "1003", "1006"]),
    });
    // 1003 (SUPPLIER) and 1006 (other category) were filtered anyway; only 1002 is excluded.
    expect(r.ids).toEqual(["1007", "1001", "1005"]);
    expect(r.byCategory).toEqual({ "151": ["1007", "1001"], "222": ["1005"] });
    expect(r.candidates).toEqual({ "151": 2, "222": 1 });
    expect(r.excluded).toBe(1);
  });

  it("accepts other qualities when asked and stays bounded with many products", async () => {
    const r = await selectFromIndex(entries(), {
      categoryIds: ["151"],
      perCategory: 1,
      qualities: ["ICECAT", "SUPPLIER"],
    });
    expect(r.ids).toEqual(["1003"]);

    async function* many(): AsyncGenerator<IcecatIndexEntry> {
      for (let i = 1; i <= 10_000; i++)
        yield {
          icecatId: String(i),
          categoryId: "5",
          supplierId: null,
          quality: "ICECAT",
          onMarket: null,
          views: i % 997,
          modelName: null,
        };
    }
    const big = await selectFromIndex(many(), { categoryIds: ["5"], perCategory: 3 });
    expect(big.ids).toEqual(["996", "1993", "2990"]);
    expect(big.candidates["5"]).toBe(10_000);
  });
});

describe("parseCategorySpec and chunkIds", () => {
  it("reads job counts only in the index-each form", () => {
    expect(parseCategorySpec("151*3, 1637", true)).toEqual({
      categoryIds: ["151", "1637"],
      jobs: { "151": 3, "1637": 1 },
    });
    expect(parseCategorySpec("151,222 151", false)).toEqual({
      categoryIds: ["151", "222"],
      jobs: { "151": 1, "222": 1 },
    });
    expect(() => parseCategorySpec("151*3", false)).toThrow(/index-each/);
    expect(() => parseCategorySpec("151*0", true)).toThrow(/between 1 and 5/);
    expect(() => parseCategorySpec("151*6", true)).toThrow(/between 1 and 5/);
    expect(() => parseCategorySpec("laptops", true)).toThrow(/not an Icecat category ID/);
  });

  it("splits IDs into chunks in order", () => {
    expect(chunkIds(["1", "2", "3", "4", "5"], 2)).toEqual([["1", "2"], ["3", "4"], ["5"]]);
    expect(chunkIds([], 2)).toEqual([]);
  });
});

describe("findCategories", () => {
  it("returns English names of matching categories, not of parents or virtual categories", async () => {
    const tags = scanXmlTags(chunked(CATEGORIES, 13), [
      "Category",
      "ParentCategory",
      "VirtualCategory",
      "Name",
    ]);
    expect(await findCategories(tags, "NOTEBOOK")).toEqual([{ id: "151", name: "notebooks" }]);
    const again = scanXmlTags(chunked(CATEGORIES, 13), [
      "Category",
      "ParentCategory",
      "VirtualCategory",
      "Name",
    ]);
    expect(await findCategories(again, "head")).toEqual([
      { id: "333", name: "Headphones & Headsets" },
    ]);
  });
});

describe("textChunks", () => {
  const stream = (bytes: Uint8Array, size = 5) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
        c.close();
      },
    });

  it("reads plain and gzip bytes alike", async () => {
    const text = "<a>zażółć</a>";
    expect((await collect(textChunks(stream(new TextEncoder().encode(text))))).join("")).toBe(text);
    expect((await collect(textChunks(stream(gzipSync(Buffer.from(text)))))).join("")).toBe(text);
  });
});

describe("discovery over HTTP", () => {
  const env = (extra: Record<string, string> = {}) =>
    parseEnv({
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      AUTH_SECRET: "x".repeat(32),
      SITE_URL: "https://example.test",
      ICECAT_USERNAME: "open-user",
      ICECAT_PASSWORD: "open-pass",
      ...extra,
    });

  function client(fetchFn: typeof fetch) {
    return new ProviderHttpClient({
      provider: "icecat",
      db: null,
      allowedHosts: [ICECAT_DATA_HOST],
      quotas: [],
      minIntervalMs: 0,
      userAgent: "test",
      fetch: fetchFn,
    });
  }

  it("prefers the API token header, and allows per-vertical index files", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return new Response(gzipSync(Buffer.from(INDEX)), { status: 200 });
    }) as unknown as typeof fetch;
    const token = "0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const r = await discoverIcecatIds(client(fetchFn), env({ ICECAT_API_TOKEN: token }), {
      categoryIds: ["151"],
      perCategory: 1,
      file: "2833.vertical.files.index.xml.gz",
    });
    expect(r.ids).toEqual(["1002"]);
    expect(calls[0]!.url).toBe(
      "https://data.icecat.biz/export/freexml/EN/2833.vertical.files.index.xml.gz",
    );
    expect(calls[0]!.headers["api-token"]).toBe(token);
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it("falls back to Basic auth without a token, and picks the IDs", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return new Response(gzipSync(Buffer.from(INDEX)), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await discoverIcecatIds(client(fetchFn), env(), {
      categoryIds: ["151"],
      perCategory: 5,
    });
    expect(r.ids).toEqual(["1002", "1007", "1001"]);
    expect(calls[0]!.url).toBe("https://data.icecat.biz/export/freexml/EN/on_market.index.xml.gz");
    expect(calls[0]!.headers.authorization).toBe(
      `Basic ${Buffer.from("open-user:open-pass").toString("base64")}`,
    );
  });

  it("finds categories from the reference list", async () => {
    const fetchFn = (async () =>
      new Response(gzipSync(Buffer.from(CATEGORIES)), { status: 200 })) as unknown as typeof fetch;
    expect(await searchIcecatCategories(client(fetchFn), env(), "monitor")).toEqual([
      { id: "222", name: "computer monitors" },
    ]);
  });

  it("explains missing credentials, refused logins and bad input without downloading", async () => {
    const never = vi.fn() as unknown as typeof fetch;
    await expect(
      discoverIcecatIds(client(never), env({ ICECAT_PASSWORD: "" }), {
        categoryIds: ["151"],
        perCategory: 1,
      }),
    ).rejects.toThrow(/ICECAT_PASSWORD/);
    await expect(
      discoverIcecatIds(client(never), env(), { categoryIds: ["15a"], perCategory: 1 }),
    ).rejects.toThrow(/numbers/);
    await expect(
      discoverIcecatIds(client(never), env(), { categoryIds: ["1"], perCategory: 1, file: "../x" }),
    ).rejects.toThrow(/index file name/);
    expect(never).not.toHaveBeenCalled();

    const refused = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    const err = await discoverIcecatIds(client(refused), env(), {
      categoryIds: ["151"],
      perCategory: 1,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect(String(err.message)).toMatch(/refused the login/);
  });

  it("only reaches the allowed host", async () => {
    const c = new ProviderHttpClient({
      provider: "icecat",
      db: null,
      allowedHosts: ["live-origin.icecat.biz"],
      quotas: [],
      minIntervalMs: 0,
      userAgent: "test",
      fetch: vi.fn() as unknown as typeof fetch,
    });
    await expect(
      discoverIcecatIds(c, env(), { categoryIds: ["151"], perCategory: 1 }),
    ).rejects.toBeInstanceOf(ProviderRequestRefusedError);
  });
});
