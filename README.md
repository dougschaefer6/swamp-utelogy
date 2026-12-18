# @dougschaefer/utelogy

A [Swamp](https://swamp.club) extension that integrates with the Utelogy AV
monitoring platform's REST API to pull room status with CLM health and metrics,
asset inventory with driver and feature details, active and historical alerts
with acknowledgement, and Global Device Library search for discovering supported
device drivers and capabilities. Each API response persists as a versioned Swamp
resource with automatic garbage collection, so your AV fleet state accumulates a
diffable history over time and participates in CEL expressions and workflow
triggers alongside everything else in your repo.

## Models

The extension ships four model types, one per area of the Utelogy API: rooms,
assets and alerts hold monitored fleet state with long version histories, while
the Global Device Library model holds short-lived reference data. Each type
needs its own instance, as the setup section below shows.

### `@dougschaefer/utelogy-room`

Rooms monitored by Utelogy, each carrying CLM (Connection Lifecycle Manager)
service status, real-time metrics, and embedded alert summaries. Resources
persist with infinite lifetime and garbage collection after 10 versions.

| Method      | Description                                                     | Arguments      |
| ----------- | --------------------------------------------------------------- | -------------- |
| `list`      | List all rooms with metrics, CLM status, and active alerts      | None           |
| `get`       | Get detailed information about a specific room                  | `id` (room ID) |
| `getAlerts` | List active alerts for a specific room                          | `id` (room ID) |
| `sync`      | Refresh all room state (alias of `list`, for scheduled refresh) | None           |

Each room is stored under `room-<_id>` (the `_id` lowercased, anything other
than letters, digits and hyphens turned into hyphens), like alerts and assets.
The `_id` is the only stable key: room names repeat across sites and change when
a room is renamed. `getAlerts` writes an `alertSet` named
`room-alerts-<room id>` after reading the room itself, because the alerts route
answers an empty list for a room ID that does not exist; an unknown ID fails the
method. The Swagger declares a Packet for `/api/room/{id}/alerts`, but the
portal answers the alert array itself.

Versions before 2026.12.14.1 named rooms by display name (an intermediate build
used name plus a hash). Those records are no longer written, and because room
lifetime is infinite and garbage collection only trims old versions, they stay
until you delete them. Point any CEL expression that read them at the
`room-<_id>` names. To list the stale records, then delete each one:

```bash
swamp data query 'modelName == "<behavior>" && specName == "room" && !name.matches("^room-[0-9a-f]{24}$") && isLatest' --select name
swamp data delete <behavior> <name>
```

Or clear everything for the behavior and rebuild it from the portal (this also
drops `alertSet` records and every room's version history):

```bash
swamp data delete <behavior> --all --dry-run
swamp data delete <behavior> --all
swamp behavior run <behavior> sync
```

### `@dougschaefer/utelogy-asset`

Monitored assets covering AV devices, compute endpoints, and network
infrastructure across all rooms. Same persistence and GC settings as rooms.

| Method | Description                                                      | Arguments       |
| ------ | ---------------------------------------------------------------- | --------------- |
| `list` | List all monitored assets across all rooms                       | None            |
| `get`  | Get detailed information about a specific asset                  | `id` (asset ID) |
| `sync` | Refresh all asset state (alias of `list`, for scheduled refresh) | None            |

### `@dougschaefer/utelogy-alert`

Alerts with full target info (room, device, manufacturer, serial number),
severity levels, and acknowledgment state. The `acknowledge` method is the only
write operation in the extension, as Utelogy's REST API does not expose
U-Automate script triggering or device control endpoints.

The public API has no single-alert lookup, so `acknowledge` checks the alert in
the active-alert list first. It skips the call only when that list shows the
alert already acknowledged; otherwise it calls the acknowledge endpoint and
fails if the returned Packet's `ResponseCode` is missing or is not `Ok` or
`Queued` (sent by name or as the enum number, 3 or 10). Either way it writes an
`acknowledgement` record (`alertId`, `acknowledged`, `skipped`,
`acknowledgedAt`, `response`) rather than touching the `alert` records.

| Method        | Description                                               | Arguments                                                              |
| ------------- | --------------------------------------------------------- | ---------------------------------------------------------------------- |
| `listActive`  | List all currently active alerts, acknowledged or not     | None                                                                   |
| `list`        | List alerts with optional date range filter               | `occurredFrom` (ISO 8601, optional), `occurredTo` (ISO 8601, optional) |
| `acknowledge` | Acknowledge an alert, writing an `acknowledgement` record | `id` (alert ID)                                                        |

The active-alert endpoint answers 404 when nothing is active. `listActive`
treats that as zero alerts and writes nothing, so a scheduled run on a healthy
fleet succeeds; any other error still fails the run.

Alerts follow the Swagger's AlertDocument, which marks no field required. Live
alerts carry nulls in most `TargetInfo` device fields when the alert is about a
server or a room rather than a device, and alerts from the list endpoints have
no `AlertKind`; the schema accepts both and requires only `_id`.

The room, asset and alert list and sync methods validate all records before they
write any, so a record the schema rejects fails the run with its index, `_id`
and field named, and nothing from that run is stored.

### `@dougschaefer/utelogy-gdl`

Global Device Library reference data covering manufacturers, device categories,
feature capabilities, and drivers. Because GDL entries are reference material
rather than monitored state, each call persists as a short-lived resource (7-day
lifetime, garbage collection after 5 versions) instead of the infinite history
kept for rooms, assets, and alerts. Catalog lists land in `gdlEntry`, keyword
searches in `driverSearch`, and single-driver downloads in the `driverFile` file
spec with their metadata in `driverDetail`. A search is stored as
`driver-search-<keywords>-<hash>`, the hash taken over the raw keywords, so
searches that differ only in case or punctuation do not overwrite each other.

| Method              | Description                                                  | Arguments                                                                                              |
| ------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `listManufacturers` | List all manufacturers in the GDL                            | None                                                                                                   |
| `listDeviceKinds`   | List all device categories                                   | None                                                                                                   |
| `listFeatureKinds`  | List feature capabilities (power, volume, input, etc.)       | None                                                                                                   |
| `listDrivers`       | List all device drivers                                      | None                                                                                                   |
| `searchDrivers`     | Search drivers by keyword                                    | `keywords` (search string)                                                                             |
| `getDriver`         | Download one driver file (`GET /api/gdl/driver/{filename}/`) | `filename` (a driver's `AssemblyName` from `listDrivers` or `searchDrivers`, e.g. `Vendor.Series.dll`) |

`getDriver` returns the driver file itself. Pass the driver's `AssemblyName`
exactly as `listDrivers` returns it. The method calls the route with a trailing
slash (`/api/gdl/driver/Vendor.Series.dll/`): the portal runs on IIS, and
without the slash a name ending in a file extension never reaches the API (you
get the portal's HTML 404 page or a dropped connection). Utelogy's Swagger
declares the response as base64 file content (`format: byte`), but the live
portal sends the raw file, a .NET assembly, labelled `text/html`. The method
accepts either form, streams the download with a 5-minute timeout, and stores
the file in the `driverFile` file spec, tagged with its original filename. A
small `driverDetail` resource records the filename, decoded byte size, content
type, and the name of the `driverFile` entry. Both are named
`driver-file-<filename>-<hash>` and `driver-detail-<filename>-<hash>`, where the
hash is the first 8 hex characters of the SHA-256 of the raw filename, so
filenames that differ only in case or punctuation do not overwrite each other.
Files over 25 MB are refused (the download is cancelled once it passes the cap),
as are filenames that are `.`, `..`, `list` or `search` or that contain `/` or
`\`, since those would reach a different route.

Not every driver in `listDrivers` has a downloadable file. Some `AssemblyName`s
answer an empty 404 from the API, and `getDriver` then fails with a message
saying so rather than storing anything.

## Installation

All four model types install together from the swamp registry.

```bash
swamp extension pull @dougschaefer/utelogy
```

## Setup

The extension authenticates against the Utelogy REST API using an API key and a
Base64-encoded authorization header, both of which come from the U-Manage admin
portal under your account's API settings.

Store both credentials in a Swamp vault:

```bash
swamp vault create my-vault
swamp vault put my-vault utelogy-api-key        # prompts for the value
swamp vault put my-vault utelogy-authorization  # prompts for the value
```

Then create model instances that reference the vault. You need one instance per
model type you want to use:

```bash
swamp model create @dougschaefer/utelogy-room my-rooms \
  --global-arg 'apiKey=${{ vault.get(my-vault, utelogy-api-key) }}' \
  --global-arg 'authorization=${{ vault.get(my-vault, utelogy-authorization) }}'

swamp model create @dougschaefer/utelogy-asset my-assets \
  --global-arg 'apiKey=${{ vault.get(my-vault, utelogy-api-key) }}' \
  --global-arg 'authorization=${{ vault.get(my-vault, utelogy-authorization) }}'

swamp model create @dougschaefer/utelogy-alert my-alerts \
  --global-arg 'apiKey=${{ vault.get(my-vault, utelogy-api-key) }}' \
  --global-arg 'authorization=${{ vault.get(my-vault, utelogy-authorization) }}'

swamp model create @dougschaefer/utelogy-gdl my-gdl \
  --global-arg 'apiKey=${{ vault.get(my-vault, utelogy-api-key) }}' \
  --global-arg 'authorization=${{ vault.get(my-vault, utelogy-authorization) }}'
```

The `baseUrl` defaults to `https://portal.utelogy.com` and only needs to be
overridden if your Utelogy instance runs on a different host.

## API Compatibility

The extension targets Utelogy's REST API as documented at the
[Swagger endpoint](https://portal.utelogy.com/swagger/docs/v1). All operations
are read-only except `acknowledge`, which marks an alert as acknowledged.

The authorization header requires the `Basic` prefix. The client prepends it
automatically if you pass just the Base64 value, so `Basic dXNlcjpwYXNz`,
`basic dXNlcjpwYXNz` and `dXNlcjpwYXNz` all work. Error messages quote at most
the first 500 characters of an error response body.

Utelogy supports webhooks for alert events (set/clear) with HMAC SHA-256
signing, configured per account in U-Manage. This extension does not implement
webhook ingestion.

## License

MIT. See [LICENSE](LICENSE.txt).
