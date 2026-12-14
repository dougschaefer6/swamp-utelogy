import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import type {
  DataHandle,
  MethodContext,
  UtelogyGlobalArgs,
} from "./_client.ts";
import { model, roomInstanceName } from "./room.ts";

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

/**
 * A fake context that records every write and validates it against the
 * resource's schema, as swamp does, so a record the schema rejects fails the
 * test the way it would fail a live run.
 */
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

/** An alert as the portal embeds it: server-level, no device fields. */
const ALERT_NO_KIND = {
  _id: "000000000000000000000a01",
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
    ManufacturerName: "Acme",
    AssetID: null,
    SerialNumber: null,
    Reference: "ACME-SRV01",
    ModelName: "Acme Server",
    Room: null,
  },
  LocationID: null,
  LocationName: null,
  State: "Active",
  Feature: null,
  Subject: "Queue delayed",
  Severity: "Warning",
  Occurred: "2026-01-01T00:00:00Z",
  Cleared: null,
  Message: "Queue delayed 5 minutes",
  Acknowledged: false,
  AcknowledgeUserID: null,
  AcknowledgeUser: null,
  AcknowledgeDate: null,
};

/** A realistic room document with placeholder values. */
function room(id: string, name: string): Record<string, unknown> {
  return {
    _id: id,
    AccountKey: "000-0000-00",
    Name: name,
    ClmName: "clm-test-0001",
    IsPool: false,
    IsManual: false,
    ClmService: {
      ClmID: "00000000-0000-0000-0000-000000000001",
      StatusTimestamp: "2026-01-01T00:00:00Z",
      IsReporting: true,
      HostName: "clm-test-0001",
      ExecState: "Running",
    },
    ScheduleService: null,
    LocationID: null,
    LocationName: null,
    Metrics: [
      {
        MetricKey: "Power",
        Value: "On",
        Timestamp: "2026-01-01T00:00:00Z",
        LastReportedTimestamp: null,
        IsOverridden: false,
      },
      {
        // The Swagger types Value as an object.
        MetricKey: "Volume",
        Value: { level: 40 },
        Timestamp: "2026-01-01T00:00:00Z",
        LastReportedTimestamp: "2026-01-01T00:00:00Z",
        IsOverridden: false,
      },
    ],
    Alerts: [ALERT_NO_KIND],
  };
}

Deno.test("room list keeps two rooms with the same name apart", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({
    status: 200,
    body: [
      room("000000000000000000000r01", "Conference Room A"),
      room("000000000000000000000r02", "Conference Room A"),
    ],
  }));
  try {
    const { ctx, writes } = fakeContext();
    const result = await model.methods.list.execute({}, ctx);
    assertEquals(calls, ["/api/room/list"]);
    assertEquals(result.dataHandles.length, 2);
    assertEquals(writes.map((w) => w.name), [
      "room-000000000000000000000r01",
      "room-000000000000000000000r02",
    ]);
  } finally {
    restore();
  }
});

Deno.test("roomInstanceName depends only on _id", () => {
  assertEquals(
    roomInstanceName({ _id: "R1", Name: "Lobby" }),
    roomInstanceName({ _id: "R1", Name: "Renamed Lobby" }),
  );
  assertEquals(roomInstanceName({ _id: "R1" }), "room-r1");
});

Deno.test("a renamed room keeps writing the same record", async () => {
  let name = "Lobby";
  const restore = mockFetch([], () => ({
    status: 200,
    body: [room("000000000000000000000r01", name)],
  }));
  try {
    const { ctx, writes } = fakeContext();
    await model.methods.sync.execute({}, ctx);
    name = "Main Lobby";
    await model.methods.sync.execute({}, ctx);
    assertEquals(writes.length, 2);
    assertEquals(writes[0].name, writes[1].name);
    assertEquals(writes[0].name, "room-000000000000000000000r01");
    assertEquals(writes[1].data.Name, "Main Lobby");
  } finally {
    restore();
  }
});

Deno.test("room sync validates every room before writing any", async () => {
  const restore = mockFetch([], () => ({
    status: 200,
    body: [
      room("000000000000000000000r01", "Lobby"),
      { Name: "No id" },
    ],
  }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.sync.execute({}, ctx),
      Error,
      "room record 1 (_id (no _id)) failed validation at _id",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("room get writes the room under its _id name", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, () => ({
    status: 200,
    body: room("000000000000000000000r01", "Lobby"),
  }));
  try {
    const { ctx, writes } = fakeContext();
    await model.methods.get.execute({ id: "000000000000000000000r01" }, ctx);
    assertEquals(calls, ["/api/room/000000000000000000000r01"]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].name, "room-000000000000000000000r01");
  } finally {
    restore();
  }
});

Deno.test("room get rejects a non-object body without writing", async () => {
  const restore = mockFetch([], () => ({ status: 200, body: [] }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.get.execute({ id: "r1" }, ctx),
      Error,
      "returned an array where a JSON object was expected",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("room getAlerts confirms the room, then writes one alertSet", async () => {
  const calls: string[] = [];
  const restore = mockFetch(calls, (path) => ({
    status: 200,
    body: path.endsWith("/alerts") ? [ALERT_NO_KIND] : room("r1", "Lobby"),
  }));
  try {
    const { ctx, writes } = fakeContext();
    await model.methods.getAlerts.execute({ id: "r1" }, ctx);
    assertEquals(calls, ["/api/room/r1", "/api/room/r1/alerts"]);
    assertEquals(writes.length, 1);
    assertEquals(writes[0].spec, "alertSet");
    assertEquals(writes[0].name, "room-alerts-r1");
    assertEquals(writes[0].data.roomId, "r1");
    assertEquals((writes[0].data.alerts as unknown[]).length, 1);
  } finally {
    restore();
  }
});

Deno.test("room getAlerts fails on an unknown room id instead of reporting zero alerts", async () => {
  const calls: string[] = [];
  // Live: the room route answers null and the alerts route 200 [] for an
  // unknown id.
  const restore = mockFetch(calls, (path) => ({
    status: 200,
    body: path.endsWith("/alerts") ? [] : null,
  }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.getAlerts.execute({ id: "missing" }, ctx),
      Error,
      "Utelogy room missing could not be confirmed",
    );
    assertEquals(calls, ["/api/room/missing"]);
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("room getAlerts rejects an alert without _id and writes nothing", async () => {
  const restore = mockFetch([], (path) => ({
    status: 200,
    body: path.endsWith("/alerts")
      ? { Items: [{ Subject: "no id" }] }
      : room("r1", "Lobby"),
  }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.getAlerts.execute({ id: "r1" }, ctx),
      Error,
      "room alert record 0",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("room get throws on a 403 without writing", async () => {
  const restore = mockFetch([], () => ({ status: 403, body: "denied" }));
  try {
    const { ctx, writes } = fakeContext();
    await assertRejects(
      () => model.methods.get.execute({ id: "r1" }, ctx),
      Error,
      "403",
    );
    assertEquals(writes.length, 0);
  } finally {
    restore();
  }
});

Deno.test("room schema accepts embedded alerts without AlertKind and object metric values", () => {
  assert(
    model.resources.room.schema.safeParse(room("r1", "Acme Lobby")).success,
  );
});
