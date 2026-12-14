import { z } from "npm:zod@4.3.6";
import {
  type MethodContext,
  sanitizeId,
  UtelogyGlobalArgsSchema,
  utelogyList,
  utelogyObject,
  validateAll,
} from "./_client.ts";

// `AssetDocument` from Utelogy's Swagger v1. Every documented field is
// declared; only `_id` and `AccountKey` are always present. The object keeps
// `.passthrough()` because assets are vendor Mongo documents whose driver and
// feature data vary by device kind and are not in the Swagger; those fields
// are kept as returned rather than dropped.
const AssetSchema = z.object({
  _id: z.string(),
  AccountKey: z.string(),
  RoomID: z.string().nullish(),
  RoomName: z.string().nullish(),
  RoomKind: z.string().nullish(),
  DeviceID: z.string().nullish(),
  LocationID: z.string().nullish(),
  LocationName: z.string().nullish(),
  Reference: z.string().nullish(),
  DeviceKindCode: z.string().nullish(),
  DeviceKindName: z.string().nullish(),
  ManufacturerCode: z.string().nullish(),
  ManufacturerName: z.string().nullish(),
  Notes: z.string().nullish(),
  ModelName: z.string().nullish(),
  CreateTimestamp: z.string().nullish(),
  ClmID: z.string().nullish(),
  Metrics: z.array(z.record(z.string(), z.unknown())).nullish(),
  Alerts: z.array(z.record(z.string(), z.unknown())).nullish(),
}).passthrough();

/**
 * Validate every asset, then write them all keyed by `_id`. A record that
 * fails the schema fails the method before anything is written.
 */
async function writeAssets(
  assets: Array<Record<string, unknown>>,
  context: MethodContext,
) {
  validateAll(AssetSchema, assets, "asset");
  const handles = [];
  for (const asset of assets) {
    handles.push(
      await context.writeResource(
        "asset",
        sanitizeId(asset._id as string),
        asset,
      ),
    );
  }
  return handles;
}

/**
 * `@dougschaefer/utelogy-asset` model — Utelogy asset inventory across
 * monitored rooms. An asset is anything Utelogy tracks below the room
 * level — codecs, microphones, displays, compute endpoints. List
 * enumerates all assets and is the entry point for fleet inventory
 * workflows; Get returns a single asset with the driver and feature
 * attribution Utelogy records for it.
 */
export const model = {
  type: "@dougschaefer/utelogy-asset",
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
        "list and sync validate every asset before writing any; get requires a JSON object body; list endpoints unwrap an Items envelope; globalArguments unchanged",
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
    asset: {
      description:
        "Utelogy-monitored asset (AV device, compute endpoint, etc.)",
      schema: AssetSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description: "List all monitored assets (devices) across all rooms.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy asset list: start");
        const assets = await utelogyList("/api/asset/list", g);

        context.logger.info("Found {count} assets", { count: assets.length });

        return { dataHandles: await writeAssets(assets, context) };
      },
    },

    get: {
      description: "Get detailed information about a specific asset by ID.",
      arguments: z.object({
        id: z.string().describe("Utelogy asset ID"),
      }),
      execute: async (args: { id: string }, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy asset get: start");
        const asset = await utelogyObject(
          `/api/asset/${encodeURIComponent(args.id)}`,
          g,
        );
        validateAll(AssetSchema, [asset], "asset");

        const name = sanitizeId(asset._id as string);
        const handle = await context.writeResource("asset", name, asset);

        context.logger.info("Retrieved asset {id}", { id: args.id });

        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Refresh all asset state from the Utelogy portal. Alias of list, intended for scheduled refresh.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy asset sync: start");
        const assets = await utelogyList("/api/asset/list", g);

        context.logger.info("Synced {count} assets", { count: assets.length });

        return { dataHandles: await writeAssets(assets, context) };
      },
    },
  },
};
