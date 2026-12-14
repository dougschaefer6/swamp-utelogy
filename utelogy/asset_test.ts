import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import type {
  DataHandle,
  MethodContext,
  UtelogyGlobalArgs,
} from "./_client.ts";
import { model } from "./asset.ts";

const g: UtelogyGlobalArgs = {
  apiKey: "test-key",
  authorization: "test-auth",
  baseUrl: "https://utelogy.example.com",
};

/** Swap `globalThis.fetch` for a stub that records request paths. */
function mockFetch(
  calls: string[],
  handler: (path: string) => { status: number; body: unknown },
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const path = new URL(typeof input === "string" ? input : input.toString())
      .pathname;
    calls.push(path);
    const { status, body } = handler(path);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** A fake context that records every write and validates it against the resource schema. */
function fakeContext() {
  const writes: Array<{ spec: string; name: string }> = [];
  const ctx: MethodContext = {
    globalArgs: g,
    logger: { info: () => {} },
    writeResource: (spec, name, data): Promise<DataHandle> => {
      const resources = model.resources as Record<
        string,
        { schema: { parse: (d: unknown) => unknown } }
      >;
      resources[spec].schema.parse(data);
      writes.push({ spec, name });
      return Promise.resolve({ name, specName: spec });
    },
    createFileWriter: () => {
      throw new Error("not used");
    },
  };
  return { ctx, writes };
}

/** An asset document with placeholder values and the nulls the portal sends. */
function asset(id: string): Record<string, unknown> {
  return {
    _id: id,
    AccountKey: "000-0000-00",
    RoomID: null,
    RoomName: "Acme Lobby",
    DeviceKindCode: "Display",
    ManufacturerName: "Acme",
    ModelName: "Acme Display 1",
    ClmID: null,
    Metrics: [],
    Alerts: null,
  };
}

Deno.test("asset sync validates every asset before writing any", async () => {
  const restore = mockFetch([], () => ({
    status: 200,
    body: [asset("a1"), { _id: "a2" }],
  }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.sync.execute({}, ctx),
      Error,
      "asset record 1 (_id a2) failed validation at AccountKey",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("asset get writes an object body and rejects a non-object one", async () => {
  let body: unknown = asset("a1");
  const restore = mockFetch([], () => ({ status: 200, body }));
  try {
    const { ctx, writes } = fakeContext();
    // Named by the returned _id, not the id argument as typed.
    await model.methods.get.execute({ id: "A1" }, ctx);
    assertEquals(writes, [{ spec: "asset", name: "a1" }]);
    body = "not an object";
    await assertRejects(
      () => model.methods.get.execute({ id: "a1" }, ctx),
      Error,
      "returned string where a JSON object was expected",
    );
    assertEquals(writes.length, 1);
  } finally {
    restore();
  }
});

Deno.test("asset list writes one asset per record, keyed by _id", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({
    status: 200,
    body: [asset("a1"), asset("a2")],
  }));
  try {
    const { ctx, writes } = fakeContext();
    const result = await model.methods.list.execute({}, ctx);
    assertEquals(calls, ["/api/asset/list"]);
    assertEquals(result.dataHandles.length, 2);
    assertEquals(writes.map((w) => w.name), ["a1", "a2"]);
  } finally {
    restore();
  }
});

Deno.test("asset get encodes the id and writes nothing on a 404", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({ status: 404, body: "missing" }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.get.execute({ id: "a/1" }, ctx),
      Error,
      "404",
    );
    assertEquals(calls, ["/api/asset/a%2F1"]);
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("asset sync throws on a 500 without writing", async () => {
  const restore = mockFetch([], () => ({ status: 500, body: "boom" }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.sync.execute({}, ctx),
      Error,
      "500",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});
