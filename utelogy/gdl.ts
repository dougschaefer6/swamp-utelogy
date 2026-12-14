import { z } from "npm:zod@4.3.6";
import {
  isNotFound,
  type MethodContext,
  sanitizeId,
  shortHash,
  utelogyGetBytes,
  UtelogyGlobalArgsSchema,
  utelogyList,
} from "./_client.ts";

// GDL catalog entries. The wrapper objects are this model's own shapes and
// are strict. Each catalog item declares the fields Utelogy's Swagger v1
// documents (Manufacturer, DeviceKind, FeatureKind) or, for drivers, which the
// Swagger leaves as an untyped Packet `Content`, the fields the live
// /api/gdl/driver/list returns. Items keep `.passthrough()` because they are
// vendor Mongo documents that carry fields the Swagger omits (`_id` at least)
// and Utelogy adds fields as the GDL evolves; undeclared ones are kept as
// returned rather than dropped.

/** `Manufacturer` (GET /api/gdl/manufacturer/list). */
const ManufacturerSchema = z.object({
  ManufacturerCode: z.string().nullish(),
  Name: z.string().nullish(),
  Website: z.string().nullish(),
  _id: z.string().nullish(),
}).passthrough();

/** `DeviceKind` (GET /api/gdl/devicekind/list). */
const DeviceKindSchema = z.object({
  Code: z.string().nullish(),
  Label: z.string().nullish(),
  ImageUri: z.string().nullish(),
  FullImageUri: z.string().nullish(),
  _id: z.string().nullish(),
}).passthrough();

/** `FeatureKind` (GET /api/gdl/featurekind/list). */
const FeatureKindSchema = z.object({
  FeatureKindCode: z.string().nullish(),
  Label: z.string().nullish(),
  Signal: z.string().nullish(),
  Direction: z.string().nullish(),
  _id: z.string().nullish(),
}).passthrough();

/** One driver from /api/gdl/driver/list or /search; AssemblyName is getDriver's filename. */
export const DriverItemSchema = z.object({
  AssemblyName: z.string(),
  Extension: z.string().nullish(),
  FeatureTypes: z.unknown().nullish(),
  ManufacturerCode: z.string().nullish(),
  ManufacturerName: z.string().nullish(),
  DeviceKindCode: z.string().nullish(),
  DeviceKind: z.string().nullish(),
  Model: z.string().nullish(),
  Version: z.string().nullish(),
  VersionDate: z.string().nullish(),
  ClassName: z.string().nullish(),
  CoreVersion: z.string().nullish(),
  IsAsync: z.boolean().nullish(),
}).passthrough();

const gdlEntry = <K extends string, T extends z.ZodType>(kind: K, item: T) =>
  z.object({
    kind: z.literal(kind),
    count: z.number().int().nonnegative(),
    items: z.array(item),
    capturedAt: z.string(),
  });

const GdlEntrySchema = z.discriminatedUnion("kind", [
  gdlEntry("manufacturers", ManufacturerSchema),
  gdlEntry("deviceKinds", DeviceKindSchema),
  gdlEntry("featureKinds", FeatureKindSchema),
  gdlEntry("drivers", DriverItemSchema),
]);

const DriverSearchSchema = z.object({
  keywords: z.string(),
  count: z.number().int().nonnegative(),
  results: z.array(DriverItemSchema),
  capturedAt: z.string(),
});

// Gdl_DriverFileGet returns the driver file itself. Swagger declares the 200
// body as `{type: string, format: byte}` (a JSON base64 string), but the live
// portal sends the raw file bytes (a .NET assembly starting `MZ`, labelled
// text/html; verified 2026-12-14). getDriver accepts both. The file is
// persisted through the `driverFile` files spec; this resource keeps only the
// metadata about it.
const DriverDetailSchema = z.object({
  filename: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  contentType: z.string(),
  fileDataName: z.string(),
  capturedAt: z.string(),
});

/** The base64 JSON string form Swagger declares for the driver file body. */
const DriverFileBodySchema = z.string();

/** Largest decoded driver file getDriver will persist. */
export const MAX_DRIVER_FILE_BYTES = 25 * 1024 * 1024;

// Path segments that would resolve to a different route once placed in
// /api/gdl/driver/{filename}: encodeURIComponent leaves dot segments intact,
// and `list` / `search` are sibling routes.
const RESERVED_DRIVER_FILENAMES = new Set([".", "..", "list", "search"]);

export const DriverFilenameSchema = z
  .string()
  .min(1)
  .refine((f) => !/[\\/]/.test(f), {
    message: "Driver filename must not contain '/' or '\\'",
  })
  .refine((f) => !RESERVED_DRIVER_FILENAMES.has(f.toLowerCase()), {
    message: "Driver filename must not be '.', '..', 'list' or 'search'",
  })
  .describe("GDL driver filename");

/**
 * Collision-free data-name stem for one driver filename: the sanitized
 * filename for readability plus an 8-hex hash of the raw filename, so
 * `Codec.xml`, `codec-xml` and `CODEC_xml` stay distinct.
 */
export async function driverDataStem(filename: string): Promise<string> {
  return `${sanitizeId(filename)}-${await shortHash(filename)}`;
}

function driverContentType(filename: string): string {
  return /\.xml$/i.test(filename)
    ? "application/xml"
    : "application/octet-stream";
}

/** Decode the base64 driver body, enforcing MAX_DRIVER_FILE_BYTES. */
export function decodeDriverFile(filename: string, b64: string): Uint8Array {
  // Bound the work before decoding: base64 is 4 chars per 3 bytes.
  if (b64.length > Math.ceil(MAX_DRIVER_FILE_BYTES / 3) * 4 + 4) {
    throw new Error(
      `Driver file ${filename} exceeds the ${MAX_DRIVER_FILE_BYTES}-byte cap (base64 body is ${b64.length} chars)`,
    );
  }
  let binary: string;
  try {
    binary = atob(b64);
  } catch {
    throw new Error(
      `Driver file ${filename}: response body is not valid base64`,
    );
  }
  if (binary.length > MAX_DRIVER_FILE_BYTES) {
    throw new Error(
      `Driver file ${filename} is ${binary.length} bytes, over the ${MAX_DRIVER_FILE_BYTES}-byte cap`,
    );
  }
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Largest raw response getDriver will read: the cap plus base64 overhead. */
const MAX_DRIVER_RESPONSE_BYTES = Math.ceil(MAX_DRIVER_FILE_BYTES / 3) * 4 + 16;

/**
 * Turn a driver download body into the file bytes. A JSON content-type whose
 * body is a JSON string is the Swagger form (base64) and is decoded; anything
 * else is the raw file the live portal sends, kept byte for byte.
 */
export function driverBytesFromBody(
  filename: string,
  body: Uint8Array,
  contentType: string,
): Uint8Array {
  const firstByte = body.find((b) => b !== 0x20 && b !== 0x0a && b !== 0x0d);
  if (/json/i.test(contentType) && firstByte === 0x22 /* '"' */) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw new Error(
        `Driver file ${filename}: JSON response body is not a valid JSON string`,
      );
    }
    const str = DriverFileBodySchema.safeParse(parsed);
    if (!str.success) {
      throw new Error(
        `Driver file ${filename}: expected a base64 string body, got ${typeof parsed}`,
      );
    }
    return decodeDriverFile(filename, str.data);
  }
  if (/json/i.test(contentType)) {
    throw new Error(
      `Driver file ${filename}: expected a base64 string or the raw file, got a JSON ${
        firstByte === 0x5b ? "array" : "object"
      }`,
    );
  }
  if (body.length > MAX_DRIVER_FILE_BYTES) {
    throw new Error(
      `Driver file ${filename} is ${body.length} bytes, over the ${MAX_DRIVER_FILE_BYTES}-byte cap`,
    );
  }
  return body;
}

/**
 * `@dougschaefer/utelogy-gdl` model — read-only access to Utelogy's
 * Global Device Library, the canonical catalog of supported
 * manufacturers, device kinds (codecs, displays, microphones, control
 * processors, etc.), and feature kinds (capabilities). Use these
 * enumerations to validate or shape device records before they post
 * upstream — they reflect Utelogy's current driver coverage, not an
 * arbitrary catalog.
 */
export const model = {
  type: "@dougschaefer/utelogy-gdl",
  version: "2026.12.14.2",
  globalArguments: UtelogyGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.10.07.1",
      description:
        "Adds getDriver, the driverDetail resource and the driverFile files spec; globalArguments unchanged",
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
        "list endpoints unwrap an Items envelope; getDriver calls the trailing-slash route and stores the raw file; driverSearch instances are named driver-search-<sanitized keywords>-<8-hex hash of the keywords> so searches differing only in case or punctuation no longer overwrite each other (older driver-search-<keywords> records expire with the driverSearch 7-day lifetime); globalArguments unchanged",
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
    gdlEntry: {
      description:
        "A catalog collection from the Utelogy Global Device Library (manufacturers, device kinds, feature kinds, or drivers)",
      schema: GdlEntrySchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
    driverSearch: {
      description: "Result of a driver keyword search in the GDL",
      schema: DriverSearchSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
    driverDetail: {
      description:
        "Metadata for a GDL driver file fetched by getDriver: filename, decoded byte size, content type, and the driverFile data name holding the file",
      schema: DriverDetailSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  files: {
    driverFile: {
      description:
        "The decoded GDL driver file returned by getDriver, tagged with its original filename",
      contentType: "application/octet-stream",
      lifetime: "7d" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    listManufacturers: {
      description:
        "List all manufacturers in the Utelogy Global Device Library.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy gdl listManufacturers: start");
        const list = await utelogyList(
          "/api/gdl/manufacturer/list",
          g,
        );

        context.logger.info("Found {count} manufacturers", {
          count: list.length,
        });

        const handle = await context.writeResource(
          "gdlEntry",
          "manufacturers",
          {
            kind: "manufacturers",
            count: list.length,
            items: list,
            capturedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },

    listDeviceKinds: {
      description: "List all device kinds (categories) in the GDL.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy gdl listDeviceKinds: start");
        const list = await utelogyList("/api/gdl/devicekind/list", g);

        context.logger.info("Found {count} device kinds", {
          count: list.length,
        });

        const handle = await context.writeResource("gdlEntry", "device-kinds", {
          kind: "deviceKinds",
          count: list.length,
          items: list,
          capturedAt: new Date().toISOString(),
        });

        return { dataHandles: [handle] };
      },
    },

    listFeatureKinds: {
      description:
        "List all feature kinds (capabilities like power, volume, input) in the GDL.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy gdl listFeatureKinds: start");
        const list = await utelogyList("/api/gdl/featurekind/list", g);

        context.logger.info("Found {count} feature kinds", {
          count: list.length,
        });

        const handle = await context.writeResource(
          "gdlEntry",
          "feature-kinds",
          {
            kind: "featureKinds",
            count: list.length,
            items: list,
            capturedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },

    listDrivers: {
      description: "List all device drivers in the Global Device Library.",
      arguments: z.object({}),
      execute: async (_args: unknown, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy gdl listDrivers: start");
        const list = await utelogyList("/api/gdl/driver/list", g);

        context.logger.info("Found {count} drivers", { count: list.length });

        const handle = await context.writeResource("gdlEntry", "drivers", {
          kind: "drivers",
          count: list.length,
          items: list,
          capturedAt: new Date().toISOString(),
        });

        return { dataHandles: [handle] };
      },
    },

    searchDrivers: {
      description:
        "Search for device drivers by keyword (manufacturer, model, etc.).",
      arguments: z.object({
        keywords: z.string().describe("Search keywords for driver lookup"),
      }),
      execute: async (args: { keywords: string }, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy gdl searchDrivers: start");
        const list = await utelogyList(
          `/api/gdl/driver/search/${encodeURIComponent(args.keywords)}`,
          g,
        );

        context.logger.info("Driver search for '{keywords}': {count} results", {
          keywords: args.keywords,
          count: list.length,
        });

        const handle = await context.writeResource(
          "driverSearch",
          `driver-search-${sanitizeId(args.keywords)}-${await shortHash(
            args.keywords,
          )}`,
          {
            keywords: args.keywords,
            count: list.length,
            results: list,
            capturedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [handle] };
      },
    },

    getDriver: {
      description:
        "Download one driver file from the GDL by its AssemblyName as listDrivers or searchDrivers return it (e.g. Vendor.Series.dll). The portal sends the raw file (or, per its Swagger, a base64 string, which is decoded); the file is stored in driverFile and its metadata in driverDetail. Some listed drivers have no downloadable file and answer 404.",
      arguments: z.object({
        filename: DriverFilenameSchema,
      }),
      execute: async (args: { filename: string }, context: MethodContext) => {
        const g = context.globalArgs;
        context.logger.info("utelogy gdl getDriver: start");
        // The trailing slash is required. The portal runs on IIS, which hands
        // a path whose last segment has a file extension (`Vendor.Series.dll`)
        // to its static-file handler: without the slash a real driver name
        // gets the portal's HTML 404 page or a dropped connection instead of
        // reaching the API route. With it the route answers the file, or an
        // empty 404 when no file exists under that name. Verified 2026-12-14.
        const path = `/api/gdl/driver/${encodeURIComponent(args.filename)}/`;
        let body: { bytes: Uint8Array; contentType: string };
        try {
          body = await utelogyGetBytes(path, g, {
            maxBytes: MAX_DRIVER_RESPONSE_BYTES,
          });
        } catch (err) {
          if (isNotFound(err)) {
            throw new Error(
              `Driver file ${args.filename} not found (404 on ${path}). Pass the AssemblyName from listDrivers or searchDrivers exactly (e.g. Vendor.Series.dll). Not every listed driver has a downloadable file: some AssemblyNames return 404 even though listDrivers includes them.`,
            );
          }
          throw err;
        }
        const bytes = driverBytesFromBody(
          args.filename,
          body.bytes,
          body.contentType,
        );
        const contentType = driverContentType(args.filename);
        const stem = await driverDataStem(args.filename);
        const fileDataName = `driver-file-${stem}`;

        context.logger.info("Retrieved driver {filename} ({bytes} bytes)", {
          filename: args.filename,
          bytes: bytes.length,
        });

        const fileHandle = await context
          .createFileWriter("driverFile", fileDataName, {
            contentType,
            tags: { filename: args.filename },
          })
          .writeAll(bytes);

        const handle = await context.writeResource(
          "driverDetail",
          `driver-detail-${stem}`,
          {
            filename: args.filename,
            sizeBytes: bytes.length,
            contentType,
            fileDataName,
            capturedAt: new Date().toISOString(),
          },
        );

        return { dataHandles: [fileHandle, handle] };
      },
    },
  },
};
