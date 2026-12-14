import { z } from "npm:zod@4.3.6";
import {
  isNotFound,
  type MethodContext,
  sanitizeId,
  utelogyApi,
  UtelogyGlobalArgsSchema,
  utelogyList,
  validateAll,
} from "./_client.ts";

// `AlertDocument` and `TargetInfo` from Utelogy's Swagger v1;
// every documented field is declared. The Swagger marks no field
// required, and the live portal returns nulls freely: TargetInfo device
// fields are null on server- and room-level alerts, and `AlertKind` (which
// the Swagger lists on AlertDocument but not on AlertProtocolDocument) is
// absent from the alerts /api/alert/list returns (alerts embedded in room
// documents do carry it). Only `_id`, which names
// the record, is required. Both objects keep `.passthrough()`: they are
// vendor Mongo documents and fields the Swagger omits are kept as returned.
const TargetInfoSchema = z.object({
  Target: z.string().nullish(),
  TargetID: z.string().nullish(),
  Description: z.string().nullish(),
  ClmID: z.string().nullish(),
  DeviceKindCode: z.string().nullish(),
  ManufacturerCode: z.string().nullish(),
  RoomName: z.string().nullish(),
  RoomKind: z.string().nullish(),
  RoomID: z.string().nullish(),
  DeviceKindName: z.string().nullish(),
  ManufacturerName: z.string().nullish(),
  AssetID: z.string().nullish(),
  SerialNumber: z.string().nullish(),
  Reference: z.string().nullish(),
  ModelName: z.string().nullish(),
  // A RoomDocument per the Swagger; null on every alert seen live.
  Room: z.record(z.string(), z.unknown()).nullish(),
}).passthrough();

const AlertSchema = z.object({
  _id: z.string(),
  AccountKey: z.string().nullish(),
  TargetInfo: TargetInfoSchema.nullish(),
  State: z.string().nullish(),
  Subject: z.string().nullish(),
  Severity: z.string().nullish(),
  Message: z.string().nullish(),
  Occurred: z.string().nullish(),
  Cleared: z.string().nullish(),
  Acknowledged: z.boolean().nullish(),
  AcknowledgeUserID: z.string().nullish(),
  AcknowledgeUser: z.string().nullish(),
  AcknowledgeDate: z.string().nullish(),
  AlertKind: z.string().nullish(),
  Feature: z.string().nullish(),
  LocationID: z.string().nullish(),
  LocationName: z.string().nullish(),
}).passthrough();

/** Result of an `acknowledge` call, kept apart from real alert records. */
const AcknowledgementSchema = z.object({
  alertId: z.string(),
  acknowledged: z.boolean(),
  skipped: z.boolean(),
  acknowledgedAt: z.string().nullable(),
  response: z.unknown().nullable(),
}).strict();

/** Packet response codes that mean the acknowledge request was accepted. */
const ACK_OK_CODES = new Set(["Ok", "Queued"]);

/**
 * The Swagger's `Packet.ResponseCode` enum in declaration order. A .NET
 * service that serializes enums as integers sends the index, so a numeric
 * code is mapped back to its name through this list.
 */
const RESPONSE_CODES = [
  "None",
  "InvalidRequest",
  "BadPacket",
  "Ok",
  "Error",
  "TransportError",
  "AuthenticationError",
  "ServerError",
  "UnknownMessage",
  "NotImplemented",
  "Queued",
  "NotFound",
  "NotAvailable",
  "RateLimitExceeded",
];

/**
 * Normalize a Packet `ResponseCode` to a name. A number, or a string of
 * digits, inside the enum's range becomes that enum name; one outside the
 * range comes back as its decimal string (a number) or as sent (a string).
 * Any other non-empty string comes back unchanged.
 *
 * @param code - the raw `ResponseCode` value
 * @returns the code name, or null when the code is absent, empty, or not a
 *   string or integer
 */
export function responseCodeName(code: unknown): string | null {
  if (typeof code === "string" && code !== "") {
    return /^\d+$/.test(code) ? RESPONSE_CODES[Number(code)] ?? code : code;
  }
  if (typeof code === "number" && Number.isInteger(code)) {
    return RESPONSE_CODES[code] ?? String(code);
  }
  return null;
}

/** Packet fields that carry session or device secrets; never stored. */
const PACKET_SECRET_FIELDS = ["UserAuthKey", "SessionID", "MAC"];

/** The acknowledge response with session and device secrets removed. */
export function redactPacket(response: unknown): unknown {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return response ?? null;
  }
  const copy = { ...(response as Record<string, unknown>) };
  for (const f of PACKET_SECRET_FIELDS) delete copy[f];
  return copy;
}

/**
 * Validate every alert, then write them all. A record that fails the schema
 * fails the method before anything is written.
 */
async function writeAlerts(
  alerts: Array<Record<string, unknown>>,
  context: MethodContext,
) {
  validateAll(AlertSchema, alerts, "alert");
  const handles = [];
  for (const alert of alerts) {
    handles.push(
      await context.writeResource(
        "alert",
        sanitizeId(alert._id as string),
        alert,
      ),
    );
  }
  return handles;
}

/**
 * `@dougschaefer/utelogy-alert` model — Utelogy alert lifecycle.
 * listActive returns currently-open alerts and is the primary feed for
 * triage and incident creation; List enumerates the broader alert
 * history with optional filters for retrospective analysis. Acknowledge
 * transitions an alert to acknowledged state via the alerts API — note
 * that Utelogy's read API is otherwise read-only, this is the only
 * supported mutation surface.
 */
export const model = {
  type: "@dougschaefer/utelogy-alert",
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
        "acknowledge writes an acknowledgement record and checks state via the active-alert list; globalArguments unchanged (baseUrl now must be https)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "listActive treats the empty-list 404 as zero alerts; list endpoints unwrap an Items envelope; the alert schema follows the Swagger (AlertKind optional, TargetInfo fields nullable) so live alerts validate; list and listActive validate every record before writing any; acknowledge requires a ResponseCode of Ok or Queued, by name or enum number (3 or 10); globalArguments unchanged",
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
    alert: {
      description:
        "Utelogy alert with target info, severity, and acknowledgment state",
      schema: AlertSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    acknowledgement: {
      description:
        "Outcome of an acknowledge call: whether the alert was acknowledged, skipped as already acknowledged, and the API response",
      schema: AcknowledgementSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    listActive: {
      description:
        "List all currently active alerts across all devices, acknowledged or not. An empty fleet is zero alerts, not an error: the API answers 404 when nothing is active.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy alert listActive: start");
        // The active list returns 404 when no alert is active. Treat only
        // that as an empty list; auth, 5xx and timeouts still throw.
        let alerts: Array<Record<string, unknown>>;
        try {
          alerts = await utelogyList("/api/alert/list/active", g);
        } catch (err) {
          if (!isNotFound(err)) throw err;
          context.logger.info(
            "No active alerts (the active list returned 404)",
          );
          alerts = [];
        }

        context.logger.info("Found {count} active alerts", {
          count: alerts.length,
        });

        return { dataHandles: await writeAlerts(alerts, context) };
      },
    },

    list: {
      description: "List alerts with optional date range filter.",
      arguments: z.object({
        occurredFrom: z
          .string()
          .optional()
          .describe("Start date filter (ISO 8601 datetime)"),
        occurredTo: z
          .string()
          .optional()
          .describe("End date filter (ISO 8601 datetime)"),
      }),
      execute: async (
        args: { occurredFrom?: string; occurredTo?: string },
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        context.logger.info("utelogy alert list: start");
        const params: Record<string, string> = {};
        if (args.occurredFrom) params.occurredFrom = args.occurredFrom;
        if (args.occurredTo) params.occurredTo = args.occurredTo;

        const alerts = await utelogyList(
          "/api/alert/list",
          g,
          params,
        );

        context.logger.info("Found {count} alerts", { count: alerts.length });

        return { dataHandles: await writeAlerts(alerts, context) };
      },
    },

    acknowledge: {
      description:
        "Acknowledge an alert by ID. Looks the alert up in the active-alert list first and skips the call only when that list shows it already acknowledged; an alert absent from the list is sent to the acknowledge endpoint, which decides. Writes an acknowledgement record.",
      arguments: z.object({
        id: z.string().min(1).describe("The alert ID to acknowledge"),
      }),
      execute: async (args: { id: string }, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy alert acknowledge: start");
        const ackPath = `/api/alert/${encodeURIComponent(args.id)}/acknowledge`;

        // The public API has no single-alert GET, so state comes from the
        // active list. Only a 404 (empty list) is tolerated; auth, 5xx and
        // timeout errors propagate rather than silently re-acknowledging.
        let active: Array<Record<string, unknown>> = [];
        try {
          active = await utelogyList("/api/alert/list/active", g);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        const existing = active.find((a) => a._id === args.id);

        if (existing?.Acknowledged === true) {
          context.logger.info("Alert {id} already acknowledged, no change", {
            id: args.id,
          });
          const handle = await context.writeResource(
            "acknowledgement",
            `ack-${sanitizeId(args.id)}`,
            {
              alertId: args.id,
              acknowledged: true,
              skipped: true,
              acknowledgedAt: typeof existing.AcknowledgeDate === "string"
                ? existing.AcknowledgeDate
                : null,
              response: null,
            },
          );
          return { dataHandles: [handle] };
        }

        context.logger.info("Acknowledging alert {id}", { id: args.id });
        const response = await utelogyApi(ackPath, g);
        const code = responseCodeName(
          (response as { ResponseCode?: unknown } | null)?.ResponseCode,
        );
        // The endpoint answers a Packet; only an explicit Ok or Queued code
        // (by name or enum number) counts as accepted. A body without a
        // ResponseCode is not proof of success and fails the method.
        if (code === null) {
          throw new Error(
            `Utelogy API ${ackPath} answered without a ResponseCode; the acknowledge was not confirmed`,
          );
        }
        if (!ACK_OK_CODES.has(code)) {
          throw new Error(
            `Utelogy API ${ackPath} refused the acknowledge: ResponseCode ${code}`,
          );
        }
        context.logger.info("Acknowledged alert {id}", { id: args.id });

        const handle = await context.writeResource(
          "acknowledgement",
          `ack-${sanitizeId(args.id)}`,
          {
            alertId: args.id,
            acknowledged: true,
            skipped: false,
            acknowledgedAt: new Date().toISOString(),
            response: redactPacket(response),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },

  checks: {
    "alert-api-reachable": {
      description:
        "Verify the Utelogy alert API is reachable before acknowledging.",
      labels: ["live"],
      appliesTo: ["acknowledge"],
      execute: async (context: Pick<MethodContext, "globalArgs">) => {
        try {
          await utelogyApi("/api/alert/list/active", context.globalArgs);
          return { pass: true };
        } catch (err) {
          // The active list 404s when nothing is active; acknowledge treats
          // that as an empty list, so the API is reachable.
          if (isNotFound(err)) return { pass: true };
          return {
            pass: false,
            errors: [
              `Utelogy alert API unreachable: ${String(err)}`,
            ],
          };
        }
      },
    },
  },
};
