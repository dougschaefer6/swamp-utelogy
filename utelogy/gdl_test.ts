import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import type {
  DataHandle,
  MethodContext,
  UtelogyGlobalArgs,
} from "./_client.ts";
import { driverDataStem, MAX_DRIVER_FILE_BYTES, model } from "./gdl.ts";
import { model as alertModel } from "./alert.ts";
import { model as assetModel } from "./asset.ts";
import { model as roomModel } from "./room.ts";

const g: UtelogyGlobalArgs = {
  apiKey: "test-key",
  authorization: "test-auth",
  baseUrl: "https://utelogy.example.com",
};

/** Swap `globalThis.fetch` for a stub; returns a restore function. */
function mockFetch(
  handler: (
    url: string,
    init?: RequestInit,
  ) => { status: number; body: string | Uint8Array; contentType?: string },
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const { status, body, contentType } = handler(url, init);
    // The portal labels JSON answers application/json unless told otherwise.
    return Promise.resolve(
      new Response(body as BodyInit, {
        status,
        headers: {
          "content-type": contentType ?? "application/json; charset=utf-8",
        },
      }),
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

interface FileWrite {
  spec: string;
  name: string;
  opts: { contentType: string; tags?: Record<string, string> };
  bytes?: Uint8Array;
}

/** A fake method context that records every resource and file write. */
function fakeContext(): {
  ctx: MethodContext;
  writes: Array<{ spec: string; name: string; data: Record<string, unknown> }>;
  files: FileWrite[];
} {
  const writes: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  const files: FileWrite[] = [];
  const ctx: MethodContext = {
    globalArgs: g,
    logger: { info: () => {} },
    writeResource: (spec, name, data): Promise<DataHandle> => {
      writes.push({ spec, name, data });
      return Promise.resolve({ name, specName: spec });
    },
    createFileWriter: (spec, name, opts) => {
      const entry: FileWrite = { spec, name, opts };
      files.push(entry);
      return {
        writeAll: (bytes: Uint8Array): Promise<DataHandle> => {
          entry.bytes = bytes;
          return Promise.resolve({ name, specName: spec });
        },
      };
    },
  };
  return { ctx, writes, files };
}

const DRIVER_XML = '<?xml version="1.0"?><Driver Name="Example Codec"/>';
const DRIVER_B64 = btoa(DRIVER_XML);

Deno.test("every utelogy model ends its upgrades chain at its version", () => {
  // Every model carries the manifest version, so the chain check follows bumps.
  const manifest = Deno.readTextFileSync(
    new URL("./manifest.yaml", import.meta.url),
  );
  const manifestVersion = manifest.match(/^version: "([^"]+)"/m)?.[1];
  for (const m of [model, alertModel, assetModel, roomModel]) {
    assertEquals(m.version, manifestVersion);
    const last = m.upgrades[m.upgrades.length - 1];
    assertEquals(last.toVersion, m.version);
    const old = { apiKey: "test-key", authorization: "test-auth" };
    assertEquals(last.upgradeAttributes(old), old);
  }
});

Deno.test("getDriver decodes the base64 driver file and writes file + metadata", async () => {
  let seenUrl = "";
  let seenHeaders: Headers | undefined;
  const restore = mockFetch((url, init) => {
    seenUrl = url;
    seenHeaders = new Headers(init?.headers);
    // The API returns the file as a JSON-encoded base64 string.
    return { status: 200, body: JSON.stringify(DRIVER_B64) };
  });
  try {
    const { ctx, writes, files } = fakeContext();
    const result = await model.methods.getDriver.execute(
      { filename: "Example Codec v2.xml" },
      ctx,
    );

    assertEquals(
      seenUrl,
      "https://utelogy.example.com/api/gdl/driver/Example%20Codec%20v2.xml/",
    );
    assertEquals(seenHeaders?.get("api_key"), "test-key");
    assertEquals(seenHeaders?.get("Authorization"), "Basic test-auth");

    const stem = await driverDataStem("Example Codec v2.xml");
    assert(/^example-codec-v2-xml-[0-9a-f]{8}$/.test(stem), stem);

    assertEquals(files.length, 1);
    assertEquals(files[0].spec, "driverFile");
    assertEquals(files[0].name, `driver-file-${stem}`);
    assertEquals(files[0].opts.contentType, "application/xml");
    assertEquals(files[0].opts.tags, { filename: "Example Codec v2.xml" });
    assertEquals(new TextDecoder().decode(files[0].bytes), DRIVER_XML);

    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "driverDetail");
    assertEquals(writes[0].name, `driver-detail-${stem}`);
    assertEquals(writes[0].data.filename, "Example Codec v2.xml");
    assertEquals(
      writes[0].data.sizeBytes,
      new TextEncoder().encode(DRIVER_XML).length,
    );
    assertEquals(writes[0].data.contentType, "application/xml");
    assertEquals(writes[0].data.fileDataName, `driver-file-${stem}`);
    assert(typeof writes[0].data.capturedAt === "string");
    assertEquals(result.dataHandles.length, 2);

    // The persisted record satisfies the resource schema, which does not
    // pass unknown keys through.
    const extra = model.resources.driverDetail.schema.parse({
      ...writes[0].data,
      extra: true,
    });
    assertEquals("extra" in extra, false);
  } finally {
    restore();
  }
});

Deno.test("getDriver names cannot collide with searchDrivers names", async () => {
  const restore = mockFetch((url) => ({
    status: 200,
    body: url.includes("/search/") ? "[]" : JSON.stringify(DRIVER_B64),
  }));
  try {
    const { ctx, writes, files } = fakeContext();
    await model.methods.getDriver.execute({ filename: "search-codec" }, ctx);
    await model.methods.searchDrivers.execute({ keywords: "codec" }, ctx);

    const names = [...writes.map((w) => w.name), ...files.map((f) => f.name)];
    assertEquals(names.length, 3);
    assertEquals(new Set(names).size, 3);
    assert(names.some((n) => /^driver-search-codec-[0-9a-f]{8}$/.test(n)));
  } finally {
    restore();
  }
});

Deno.test("searchDrivers keeps case/punctuation variants of keywords distinct", async () => {
  const restore = mockFetch(() => ({ status: 200, body: "[]" }));
  try {
    const { ctx, writes } = fakeContext();
    await model.methods.searchDrivers.execute({ keywords: "Acme Codec" }, ctx);
    await model.methods.searchDrivers.execute({ keywords: "acme-codec" }, ctx);
    const names = writes.map((w) => w.name);
    assertEquals(names.length, 2);
    assertEquals(new Set(names).size, 2);
    assert(names.every((n) => n.startsWith("driver-search-acme-codec-")));
  } finally {
    restore();
  }
});

Deno.test("getDriver keeps case/punctuation variants of a filename distinct", async () => {
  const restore = mockFetch(() => ({
    status: 200,
    body: JSON.stringify(DRIVER_B64),
  }));
  try {
    const { ctx, writes, files } = fakeContext();
    for (const filename of ["Codec.xml", "codec-xml", "CODEC_xml"]) {
      await model.methods.getDriver.execute({ filename }, ctx);
    }
    assertEquals(new Set(writes.map((w) => w.name)).size, 3);
    assertEquals(new Set(files.map((f) => f.name)).size, 3);
    for (const w of writes) {
      assert(/^driver-detail-codec-xml-[0-9a-f]{8}$/.test(w.name), w.name);
    }
  } finally {
    restore();
  }
});

Deno.test("getDriver rejects a non-string body and invalid base64", async () => {
  for (
    const [body, msg] of [
      [JSON.stringify({ FileName: "x.xml" }), "expected a base64 string"],
      [JSON.stringify("not*base64!"), "not valid base64"],
    ]
  ) {
    const restore = mockFetch(() => ({ status: 200, body }));
    try {
      const { ctx, writes, files } = fakeContext();
      await assertRejects(
        () => model.methods.getDriver.execute({ filename: "x.xml" }, ctx),
        Error,
        msg,
      );
      assertEquals(writes.length + files.length, 0);
    } finally {
      restore();
    }
  }
});

Deno.test("getDriver enforces the driver file size cap", async () => {
  // One byte over the cap, base64-encoded without building the bytes.
  const overB64 = "A".repeat(Math.ceil((MAX_DRIVER_FILE_BYTES + 1) / 3) * 4);
  const restore = mockFetch(() => ({
    status: 200,
    body: JSON.stringify(overB64),
  }));
  try {
    const { ctx, writes, files } = fakeContext();
    await assertRejects(
      () => model.methods.getDriver.execute({ filename: "big.xml" }, ctx),
      Error,
      "-byte cap",
    );
    assertEquals(writes.length + files.length, 0);
  } finally {
    restore();
  }
});

Deno.test("utelogyApi reports a non-JSON body with path and content-type, never the key", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response("<html>oops</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    )) as typeof fetch;
  try {
    const { ctx } = fakeContext();
    const err = await assertRejects(
      () => model.methods.listDrivers.execute({}, ctx),
      Error,
    );
    assert(err.message.includes("/api/gdl/driver/list"), err.message);
    assert(err.message.includes("text/html"), err.message);
    assert(!err.message.includes("test-key"), err.message);
    assert(!err.message.includes("test-auth"), err.message);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("getDriver surfaces API errors without writing", async () => {
  const restore = mockFetch(() => ({ status: 404, body: "not found" }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.getDriver.execute({ filename: "missing.xml" }, ctx),
      Error,
      "not found (404 on /api/gdl/driver/missing.xml/)",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

// A minimal stand-in for a .NET assembly: the `MZ` header and filler bytes.
const FAKE_DLL = new Uint8Array([
  0x4d,
  0x5a,
  0x90,
  0x00,
  0x03,
  0x00,
  0xff,
  0x22,
]);

Deno.test("getDriver stores the raw file the live portal sends, byte for byte", async () => {
  let seenUrl = "";
  let accept = "";
  const restore = mockFetch((url, init) => {
    seenUrl = url;
    accept = new Headers(init?.headers).get("accept") ?? "";
    // The live portal answers the raw assembly labelled text/html.
    return { status: 200, body: FAKE_DLL, contentType: "text/html" };
  });
  try {
    const { ctx, writes, files } = fakeContext();
    await model.methods.getDriver.execute(
      { filename: "Acme.ExampleSeries.dll" },
      ctx,
    );
    assertEquals(
      seenUrl,
      "https://utelogy.example.com/api/gdl/driver/Acme.ExampleSeries.dll/",
    );
    assert(accept.includes("application/octet-stream"), accept);
    assertEquals(files[0].bytes, FAKE_DLL);
    assertEquals(files[0].opts.contentType, "application/octet-stream");
    assertEquals(writes[0].data.sizeBytes, FAKE_DLL.length);
  } finally {
    restore();
  }
});

Deno.test("getDriver refuses a raw file over the cap without writing", async () => {
  const restore = mockFetch(() => ({
    status: 200,
    body: new Uint8Array(MAX_DRIVER_FILE_BYTES + 1),
    contentType: "application/octet-stream",
  }));
  try {
    const { ctx, writes, files } = fakeContext();
    await assertRejects(
      () => model.methods.getDriver.execute({ filename: "big.dll" }, ctx),
      Error,
      "-byte cap",
    );
    assertEquals(writes.length + files.length, 0);
  } finally {
    restore();
  }
});

Deno.test("getDriver stops reading a streamed body past the response cap", async () => {
  let pulls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    // An endless stream with no content-length: the reader must cancel it.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    return Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  }) as typeof fetch;
  try {
    const { ctx, writes, files } = fakeContext();
    await assertRejects(
      () => model.methods.getDriver.execute({ filename: "huge.dll" }, ctx),
      Error,
      "-byte cap",
    );
    assertEquals(writes.length + files.length, 0);
    assert(pulls < 64, `read ${pulls} chunks`);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("getDriver reports a dropped connection with the path, never the key", async () => {
  const original = globalThis.fetch;
  globalThis.fetch =
    (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
  try {
    const { ctx, writes } = fakeContext();
    const err = await assertRejects(
      () => model.methods.getDriver.execute({ filename: "x.dll" }, ctx),
      Error,
      "request failed: fetch failed",
    );
    assert(err.message.includes("/api/gdl/driver/x.dll/"), err.message);
    assert(!err.message.includes("test-key"), err.message);
    assertEquals(writes.length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("getDriver passes non-404 API errors through with status", async () => {
  const restore = mockFetch(() => ({ status: 500, body: "boom" }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () => model.methods.getDriver.execute({ filename: "x.dll" }, ctx),
      Error,
      "Utelogy API 500",
    );
  } finally {
    restore();
  }
});

Deno.test("getDriver rejects an empty filename", () => {
  const parsed = model.methods.getDriver.arguments.safeParse({ filename: "" });
  assertEquals(parsed.success, false);
});

Deno.test("getDriver rejects filenames that escape the driver route", () => {
  for (
    const filename of [
      ".",
      "..",
      "list",
      "search",
      "LIST",
      "Search",
      "a/b.xml",
      "..\\x.xml",
      "../list",
    ]
  ) {
    const parsed = model.methods.getDriver.arguments.safeParse({ filename });
    assertEquals(parsed.success, false, filename);
  }
  for (const filename of ["Codec.xml", "list.xml", "...xml", "search-codec"]) {
    const parsed = model.methods.getDriver.arguments.safeParse({ filename });
    assertEquals(parsed.success, true, filename);
  }
});

Deno.test("gdlEntry and driverSearch schemas type the catalog items per kind", () => {
  const gdl = model.resources.gdlEntry.schema;
  const driver = {
    AssemblyName: "Acme.ExampleSeries.dll",
    ManufacturerCode: "ACM",
    Version: "1.0.0.0",
    IsAsync: true,
    VendorExtra: "kept",
  };
  const ok = gdl.safeParse({
    kind: "drivers",
    count: 1,
    items: [driver],
    capturedAt: "2026-01-01T00:00:00Z",
  });
  assert(ok.success);
  // Undeclared vendor fields on an item survive.
  assertEquals(
    (ok.data as { items: Array<Record<string, unknown>> }).items[0].VendorExtra,
    "kept",
  );
  // A driver without its AssemblyName is not a driver getDriver can fetch.
  assert(
    !gdl.safeParse({
      kind: "drivers",
      count: 1,
      items: [{ ManufacturerCode: "ACM" }],
      capturedAt: "x",
    }).success,
  );
  assert(
    gdl.safeParse({
      kind: "manufacturers",
      count: 1,
      items: [{ ManufacturerCode: "ACM", Name: "Acme", Website: null }],
      capturedAt: "x",
    }).success,
  );
  assert(
    !gdl.safeParse({
      kind: "unknownKind",
      count: 0,
      items: [],
      capturedAt: "x",
    })
      .success,
  );
  const search = model.resources.driverSearch.schema;
  assert(
    search.safeParse({
      keywords: "acme",
      count: 1,
      results: [driver],
      capturedAt: "x",
    }).success,
  );
  assert(
    !search.safeParse({
      keywords: "acme",
      count: 1,
      results: [{}],
      capturedAt: "x",
    }).success,
  );
});

Deno.test("room alertSet and asset schemas declare the Swagger fields", () => {
  const alertSet = roomModel.resources.alertSet.schema;
  assert(
    alertSet.safeParse({
      roomId: "room-1",
      alerts: [{ _id: "a1", Severity: "High", Extra: 1 }],
      capturedAt: "x",
    }).success,
  );
  assert(
    !alertSet.safeParse({
      roomId: "room-1",
      alerts: [{ Severity: "High" }],
      capturedAt: "x",
    }).success,
  );
  const asset = assetModel.resources.asset.schema;
  assert(
    asset.safeParse({
      _id: "as1",
      AccountKey: "acct",
      ModelName: "Example Codec",
      RoomName: null,
    }).success,
  );
  assert(
    !asset.safeParse({ _id: "as1", AccountKey: "acct", Notes: 5 }).success,
  );
});
