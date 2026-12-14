import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  type DataHandle,
  type MethodContext,
  type UtelogyGlobalArgs,
  UtelogyGlobalArgsSchema,
  utelogyList,
} from "./_client.ts";
import { model, redactPacket, responseCodeName } from "./alert.ts";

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

/** A fake context that records writes and validates them against the spec schema. */
function fakeContext() {
  const writes: Array<
    { spec: string; name: string; data: Record<string, unknown> }
  > = [];
  const ctx: MethodContext = {
    globalArgs: g,
    logger: { info: () => {} },
    writeResource: (spec, name, data): Promise<DataHandle> => {
      const resources = model.resources as Record<
        string,
        { schema: { parse: (d: unknown) => unknown } }
      >;
      resources[spec].schema.parse(data);
      writes.push({ spec, name, data });
      return Promise.resolve({ name, specName: spec });
    },
    createFileWriter: () => {
      throw new Error("not used");
    },
  };
  return { ctx, writes };
}

const ack = model.methods.acknowledge;

Deno.test("acknowledge skips an alert the active list shows as acknowledged", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({
    status: 200,
    body: [{
      _id: "a1",
      Acknowledged: true,
      AcknowledgeDate: "2026-10-08T12:00:00Z",
    }],
  }));
  try {
    const { ctx, writes } = fakeContext();
    await ack.execute({ id: "a1" }, ctx);
    assertEquals(calls, ["/api/alert/list/active"]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "acknowledgement");
    assertEquals(writes[0].data, {
      alertId: "a1",
      acknowledged: true,
      skipped: true,
      acknowledgedAt: "2026-10-08T12:00:00Z",
      response: null,
    });
  } finally {
    restore();
  }
});

Deno.test("acknowledge calls the endpoint and writes an acknowledgement", async () => {
  const calls: string[] = [];
  const restore = mockFetch(
    calls,
    (path) =>
      path.endsWith("/acknowledge")
        ? { status: 200, body: { ResponseCode: "Ok" } }
        : { status: 200, body: [{ _id: "a2", Acknowledged: false }] },
  );
  try {
    const { ctx, writes } = fakeContext();
    await ack.execute({ id: "a2" }, ctx);
    assertEquals(calls, [
      "/api/alert/list/active",
      "/api/alert/a2/acknowledge",
    ]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "acknowledgement");
    assertEquals(writes[0].name, "ack-a2");
    assertEquals(writes[0].data.skipped, false);
    assertEquals(writes[0].data.response, { ResponseCode: "Ok" });
    assert(typeof writes[0].data.acknowledgedAt === "string");
  } finally {
    restore();
  }
});

Deno.test("acknowledge throws on a pre-check 500 without acknowledging", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({ status: 500, body: "boom" }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => ack.execute({ id: "a3" }, ctx),
      Error,
      "500",
    );
    assertEquals(calls, ["/api/alert/list/active"]);
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("acknowledge treats a 404 active list as empty and still acknowledges", async () => {
  const calls: string[] = [];
  const restore = mockFetch(
    calls,
    (path) =>
      path.endsWith("/acknowledge")
        ? { status: 200, body: { ResponseCode: "Ok" } }
        : { status: 404, body: {} },
  );
  try {
    const { ctx, writes } = fakeContext();
    await ack.execute({ id: "a4" }, ctx);
    assertEquals(calls.length, 2);
    assertEquals(writes[0].data.skipped, false);
  } finally {
    restore();
  }
});

Deno.test("acknowledge throws when the Packet response code is not Ok", async () => {
  const calls: string[] = [];
  const restore = mockFetch(
    calls,
    (path) =>
      path.endsWith("/acknowledge")
        ? { status: 200, body: { ResponseCode: "NotFound" } }
        : { status: 200, body: [] },
  );
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => ack.execute({ id: "a5" }, ctx),
      Error,
      "ResponseCode NotFound",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("utelogyList rejects a non-array body and names the path", async () => {
  const restore = mockFetch([], () => ({ status: 200, body: { Errors: {} } }));
  try {
    await assertRejects(
      () => utelogyList("/api/room/list", g),
      Error,
      "/api/room/list returned object",
    );
  } finally {
    restore();
  }
});

Deno.test("HTTP errors name the request path", async () => {
  const restore = mockFetch([], () => ({ status: 403, body: "denied" }));
  try {
    await assertRejects(
      () => utelogyList("/api/asset/list", g),
      Error,
      "on /api/asset/list",
    );
  } finally {
    restore();
  }
});

Deno.test("baseUrl must be https", () => {
  const bad = UtelogyGlobalArgsSchema.safeParse({
    ...g,
    baseUrl: "http://utelogy.example.com",
  });
  assert(!bad.success);
  assert(UtelogyGlobalArgsSchema.safeParse(g).success);
});

Deno.test("alert-api-reachable passes on the empty-list 404 and fails on a 500", async () => {
  const check = model.checks["alert-api-reachable"];
  for (const [status, pass] of [[404, true], [500, false]] as const) {
    const restore = mockFetch([], () => ({ status, body: {} }));
    try {
      const r = await check.execute({ globalArgs: g });
      assertEquals(r.pass, pass);
    } finally {
      restore();
    }
  }
});

Deno.test("acknowledge never stores Packet session or device secrets", () => {
  assertEquals(
    redactPacket({
      ResponseCode: "Ok",
      UserAuthKey: "k",
      SessionID: "s",
      MAC: "m",
    }),
    { ResponseCode: "Ok" },
  );
  assertEquals(redactPacket(null), null);
});

const listActive = model.methods.listActive;

Deno.test("listActive treats the empty-list 404 as zero alerts with no writes", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({ status: 404, body: {} }));
  try {
    const { ctx, writes } = fakeContext();
    const result = await listActive.execute({}, ctx);
    assertEquals(calls, ["/api/alert/list/active"]);
    assertEquals(result.dataHandles.length, 0);
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("listActive throws on a 500", async () => {
  const restore = mockFetch([], () => ({ status: 500, body: "boom" }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(() => listActive.execute({}, ctx), Error, "500");
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("utelogyList unwraps an Items envelope", async () => {
  const restore = mockFetch(
    [],
    () => ({ status: 200, body: { Items: [{ a: 1 }, { a: 2 }] } }),
  );
  try {
    const items = await utelogyList("/api/gdl/driver/list", g);
    assertEquals(items.length, 2);
  } finally {
    restore();
  }
});

/** A server-level alert as /api/alert/list returns it: no AlertKind, null device fields. */
function serverAlert(id: string): Record<string, unknown> {
  return {
    _id: id,
    AccountKey: "000-0000-00",
    TargetInfo: {
      Target: "Server",
      TargetID: "000000000000000000000s01",
      Description: "ACME-SRV01",
      ClmID: null,
      DeviceKindCode: null,
      ManufacturerCode: null,
      RoomName: "",
      RoomKind: null,
      RoomID: null,
      DeviceKindName: null,
      ManufacturerName: null,
      AssetID: null,
      SerialNumber: null,
      Reference: null,
      ModelName: null,
      Room: null,
    },
    LocationID: null,
    LocationName: null,
    State: "History",
    Feature: null,
    Subject: "Queue delayed",
    Severity: "Warning",
    Occurred: "2026-01-01T00:00:00Z",
    Cleared: "2026-01-01T01:00:00Z",
    Message: "Queue delayed 5 minutes",
    Acknowledged: false,
    AcknowledgeUserID: null,
    AcknowledgeUser: null,
    AcknowledgeDate: null,
  };
}

Deno.test("listActive writes realistic alerts with nullable TargetInfo and no AlertKind", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({
    status: 200,
    body: [
      serverAlert("000000000000000000000a01"),
      serverAlert("000000000000000000000a02"),
    ],
  }));
  try {
    const { ctx, writes } = fakeContext();
    const result = await listActive.execute({}, ctx);
    assertEquals(calls, ["/api/alert/list/active"]);
    assertEquals(result.dataHandles.length, 2);
    assertEquals(writes.map((w) => w.name), [
      "000000000000000000000a01",
      "000000000000000000000a02",
    ]);
    assertEquals("AlertKind" in writes[0].data, false);
  } finally {
    restore();
  }
});

Deno.test("list passes date filters and validates every alert before writing any", async () => {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    urls.push(input.toString());
    return Promise.resolve(
      new Response(
        JSON.stringify([
          serverAlert("000000000000000000000a01"),
          { ...serverAlert("000000000000000000000a02"), Acknowledged: "no" },
        ]),
        { status: 200 },
      ),
    );
  }) as typeof fetch;
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () =>
        model.methods.list.execute({
          occurredFrom: "2026-01-01T00:00:00Z",
          occurredTo: "2026-01-02T00:00:00Z",
        }, ctx),
      Error,
      "alert record 1 (_id 000000000000000000000a02) failed validation at Acknowledged",
    );
    assertEquals(writes.length, 0);
    const u = new URL(urls[0]);
    assertEquals(u.pathname, "/api/alert/list");
    assertEquals(u.searchParams.get("occurredFrom"), "2026-01-01T00:00:00Z");
    assertEquals(u.searchParams.get("occurredTo"), "2026-01-02T00:00:00Z");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("alert schema accepts a missing TargetInfo and rejects a missing _id", () => {
  const schema = model.resources.alert.schema;
  const { TargetInfo: _t, ...noTarget } = serverAlert("a1");
  assert(schema.safeParse(noTarget).success);
  const { _id: _i, ...noId } = serverAlert("a1");
  assert(!schema.safeParse(noId).success);
});

Deno.test("acknowledge fails when the response has no ResponseCode", async () => {
  const restore = mockFetch(
    [],
    (path) =>
      path.endsWith("/acknowledge")
        ? { status: 200, body: {} }
        : { status: 200, body: [] },
  );
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => ack.execute({ id: "a6" }, ctx),
      Error,
      "without a ResponseCode",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("Authorization keeps an existing Basic scheme in any case and prefixes a bare token", async () => {
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("Authorization") ?? "");
    return Promise.resolve(new Response("[]", { status: 200 }));
  }) as typeof fetch;
  try {
    for (
      const authorization of ["basic dGVzdA==", "BASIC dGVzdA==", "dGVzdA=="]
    ) {
      await utelogyList("/api/room/list", { ...g, authorization });
    }
    assertEquals(seen, ["basic dGVzdA==", "BASIC dGVzdA==", "Basic dGVzdA=="]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("HTTP error messages quote at most 500 characters of the body", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response("x".repeat(5000), { status: 502 }),
    )) as typeof fetch;
  try {
    const err = await assertRejects(
      () => utelogyList("/api/alert/list", g),
      Error,
    );
    assert(err.message.includes("x".repeat(500)));
    assert(!err.message.includes("x".repeat(501)));
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("acknowledge accepts a numeric Ok ResponseCode and rejects a numeric NotFound", async () => {
  for (const [code, ok] of [[3, true], [10, true], [11, false]] as const) {
    const restore = mockFetch(
      [],
      (path) =>
        path.endsWith("/acknowledge")
          ? { status: 200, body: { ResponseCode: code } }
          : { status: 200, body: [] },
    );
    try {
      const { ctx, writes } = fakeContext();
      if (ok) {
        await ack.execute({ id: "a7" }, ctx);
        assertEquals(writes.length, 1);
      } else {
        await assertRejects(
          () => ack.execute({ id: "a7" }, ctx),
          Error,
          "ResponseCode NotFound",
        );
        assertEquals(writes.length, 0);
      }
    } finally {
      restore();
    }
  }
});

Deno.test("responseCodeName maps names, numbers and numeric strings", () => {
  assertEquals(responseCodeName("Ok"), "Ok");
  assertEquals(responseCodeName(3), "Ok");
  assertEquals(responseCodeName("10"), "Queued");
  assertEquals(responseCodeName(99), "99");
  assertEquals(responseCodeName(undefined), null);
  assertEquals(responseCodeName(""), null);
});
