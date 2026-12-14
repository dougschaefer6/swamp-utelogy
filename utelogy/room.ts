import { z } from "npm:zod@4.3.6";
import {
  type MethodContext,
  sanitizeId,
  UtelogyGlobalArgsSchema,
  utelogyList,
  utelogyObject,
  validateAll,
} from "./_client.ts";

// `RoomDocument`, `MetricValue` and `ClmService` from Utelogy's Swagger v1;
// every documented field is declared. `ScheduleService` is kept untyped and
// the embedded `Alerts` entries are AlertDocuments typed only as far as this
// model relies on them. These vendor Mongo documents keep `.passthrough()`
// because the live API returns fields the Swagger omits (per-room metrics and
// service state vary by CLM version); those are kept as returned.
const MetricSchema = z.object({
  MetricKey: z.string(),
  // The Swagger types Value as an object; live metrics carry strings, and
  // other CLM versions may send numbers or booleans, so any JSON is kept.
  Value: z.unknown(),
  Timestamp: z.string().nullish(),
  // Null on live metrics that have never reported (seen 2026-12-14).
  LastReportedTimestamp: z.string().nullish(),
  IsOverridden: z.boolean().nullish(),
}).passthrough();

// An embedded AlertDocument. The Swagger marks no field required and
// `AlertKind` is absent from many live alerts, so only `_id` is required.
const AlertSummarySchema = z.object({
  _id: z.string(),
  Severity: z.string().nullish(),
  Subject: z.string().nullish(),
  Message: z.string().nullish(),
  State: z.string().nullish(),
  Occurred: z.string().nullish(),
  Cleared: z.string().nullish(),
  Acknowledged: z.boolean().nullish(),
  AlertKind: z.string().nullish(),
  TargetInfo: z.record(z.string(), z.unknown()).nullish(),
}).passthrough();

const ClmServiceSchema = z.object({
  ClmID: z.string().nullish(),
  StatusTimestamp: z.string().nullish(),
  IsReporting: z.boolean().nullish(),
  CreateTimestamp: z.string().nullish(),
  HostName: z.string().nullish(),
  ExecState: z.string().nullish(),
  ClusterID: z.string().nullish(),
  ClusterName: z.string().nullish(),
}).passthrough();

const RoomSchema = z.object({
  _id: z.string(),
  AccountKey: z.string().nullish(),
  Name: z.string().nullish(),
  ClmName: z.string().nullish(),
  IsPool: z.boolean().nullish(),
  IsManual: z.boolean().nullish(),
  ClmService: ClmServiceSchema.nullish(),
  ScheduleService: z.unknown().nullish(),
  LocationID: z.string().nullish(),
  LocationName: z.string().nullish(),
  Metrics: z.array(MetricSchema).nullish(),
  Alerts: z.array(AlertSummarySchema).nullish(),
}).passthrough();

// GET /api/room/{id}/alerts: the Swagger declares a Packet with untyped
// Content, but the live portal answers the alert array itself (verified
// read-only 2026-12-14), which utelogyList accepts bare or in an `Items`
// envelope. The entries are AlertDocuments without `AlertKind`; only `_id`
// is relied on.
const RoomAlertSchema = AlertSummarySchema;

const RoomAlertSetSchema = z.object({
  roomId: z.string(),
  alerts: z.array(RoomAlertSchema),
  capturedAt: z.string(),
});

/**
 * The one instance name for a room: `room-<sanitized _id>`, like alerts and
 * assets. The `_id` is the only stable key: display names repeat across sites
 * and change when a room is renamed, and a name-based instance would either
 * overwrite another room or start a new record on every rename.
 *
 * @param room - a room record with `_id`
 * @returns the data instance name
 */
export function roomInstanceName(room: Record<string, unknown>): string {
  return `room-${sanitizeId(String(room._id))}`;
}

/**
 * Validate every room, then write them all under {@link roomInstanceName}.
 * A record that fails the schema fails the method before anything is
 * written.
 */
async function writeRooms(
  rooms: Array<Record<string, unknown>>,
  context: MethodContext,
) {
  validateAll(RoomSchema, rooms, "room");
  const handles = [];
  for (const room of rooms) {
    handles.push(
      await context.writeResource("room", roomInstanceName(room), room),
    );
  }
  return handles;
}

/**
 * `@dougschaefer/utelogy-room` model — manages Utelogy room inventory and
 * per-room status across one or more Utelogy accounts. List enumerates rooms
 * with CLM service state, schedule binding, location, metrics, and any
 * embedded alert summaries. Get returns a single room by id. getAlerts
 * stores the active alert set scoped to a room, for incident-driven
 * workflows that need just the alert tail; it reads the room first so an
 * unknown room ID fails rather than reporting zero alerts.
 */
export const model = {
  type: "@dougschaefer/utelogy-room",
  version: "2026.12.14.2",
  globalArguments: UtelogyGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.10.07.1",
      description: "Typed method context; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.08.1",
      description:
        "List bodies must be JSON arrays; HTTP errors name the path; globalArguments unchanged (baseUrl now must be https)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "Rooms are named room-<sanitized _id> (was the sanitized Name, so same-named rooms collided and a rename started a new record). " +
        "Old Name-based records are no longer written and, with infinite lifetime, stay until deleted (swamp data delete <behavior> --all, then sync; see README). " +
        "Room and embedded-alert schemas follow the Swagger (nullable fields, AlertKind optional, Metric Value any JSON); " +
        "list and sync validate every room before writing any; get requires a JSON object body; getAlerts reads the room first and fails on an unknown room ID; globalArguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    room: {
      description:
        "Utelogy-monitored room with CLM status, metrics, and alerts",
      schema: RoomSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    alertSet: {
      description: "Active alerts scoped to a specific room",
      schema: RoomAlertSetSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: {
    list: {
      description:
        "List all rooms in the Utelogy portal with metrics, CLM status, and active alerts.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy room list: start");
        const rooms = await utelogyList("/api/room/list", g);

        context.logger.info("Found {count} rooms", { count: rooms.length });

        return { dataHandles: await writeRooms(rooms, context) };
      },
    },

    get: {
      description: "Get detailed information about a specific room by ID.",
      arguments: z.object({
        id: z.string().describe("Utelogy room ID"),
      }),
      execute: async (args: { id: string }, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy room get: start");
        const room = await utelogyObject(
          `/api/room/${encodeURIComponent(args.id)}`,
          g,
        );
        validateAll(RoomSchema, [room], "room");

        const handle = await context.writeResource(
          "room",
          roomInstanceName(room),
          room,
        );

        context.logger.info("Retrieved room {name}", { name: room.Name });

        return { dataHandles: [handle] };
      },
    },

    getAlerts: {
      description:
        "List active alerts for a specific room. The room is read first, so an unknown room ID fails instead of reporting zero alerts.",
      arguments: z.object({
        id: z.string().describe("Utelogy room ID"),
      }),
      execute: async (args: { id: string }, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy room getAlerts: start");
        // The alerts route answers 200 [] for a room ID that does not exist,
        // which would read as a healthy room. Confirm the room first: the
        // room route answers null for an unknown ID, which utelogyObject
        // rejects, and the record must carry an _id.
        const room = await utelogyObject(
          `/api/room/${encodeURIComponent(args.id)}`,
          g,
        ).catch((err: unknown) => {
          throw new Error(
            `Utelogy room ${args.id} could not be confirmed before reading its alerts: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
        validateAll(RoomSchema, [room], "room");
        const alertList = await utelogyList(
          `/api/room/${encodeURIComponent(args.id)}/alerts`,
          g,
        );

        validateAll(RoomAlertSchema, alertList, "room alert");

        context.logger.info("Found {count} alerts for room {id}", {
          count: alertList.length,
          id: args.id,
        });

        const handle = await context.writeResource(
          "alertSet",
          `room-alerts-${sanitizeId(args.id)}`,
          {
            roomId: args.id,
            alerts: alertList,
            capturedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh all room state from the Utelogy portal. Alias of list, intended for scheduled refresh.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy room sync: start");
        const rooms = await utelogyList("/api/room/list", g);

        context.logger.info("Synced {count} rooms", { count: rooms.length });

        return { dataHandles: await writeRooms(rooms, context) };
      },
    },
  },
};
