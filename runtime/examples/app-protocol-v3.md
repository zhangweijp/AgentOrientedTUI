# External App protocol v3

A trusted Host registers a fixed command and gives the Agent an installation ID. Runtime starts the command only when opening that installation. Use UTF-8 JSON Lines for standard input and output and put App logs on standard error. Commands run directly with the registered argument vector.

```ts
desktop.registerApp({
  installationId: 'files',
  name: 'files',
  command: ['python3', '-u', '/absolute/path/to/python-files.py'],
  config: { folder: '/path/to/files' },
});
const app = await desktop.openApp('files');
const preview = await app.preview();
// When finished, close the original instance and wait for resource release.
await app.beginClose().completion;
```

The Python App opens direct regular files named in its directory and reads them as UTF-8. A file page binds the version that the App observed. Editing checks its current write permission, identity and contents before writing. Hard-linked files are readable. Set `A.txt` read-only with `disable_a` and refresh its page with `reload_a`.

## Handshake

Runtime and App exchange `{"type":"hello","protocol":"aotui-app","major":3,"capabilities":["attention"],"requires":[]}`. Both lists are optional. Unknown optional capabilities may be ignored and unsupported required capabilities are rejected. An incompatible identity or major fails with `PROTOCOL_UNSUPPORTED`. Retained samples are part of major 3. The Host connection uses a separate protocol.

Write and flush one object per line. The local transport bounds each encoded line to 16 MiB and accepts a complete final object at end of stream. In this release, Node Worker and Command share an 8 MiB limit on the UTF-8 JSON of the complete logical projection. That size includes the restored static page text, View metadata, Ref ownership and payloads, active Tool definitions, and the declarations during the first Commit. Delivery fields such as the epoch do not consume the logical byte budget. App-side Commit must account for the expanded data before installing the Frame. A logical projection that exceeds this byte limit is reported as `SNAPSHOT_CAPACITY`.

## Requests and replies

Requests after hello carry a string `id`. The following replies echo that ID and use the `appId` and `instanceId` from initialization. An execution confirmation has the form `{"type":"reply","id":"…","appId":"…","instanceId":"…","status":"…"}`.

| Request `type` | Fields and result |
| --- | --- |
| `initialize` | `appId`, `instanceId`, `desktopId`, registered `name`, optional JSON `config`, boolean `toolsEnabled`, negotiated `capabilities`. Reply `ready` or `failed` with an `issue`. |
| `open` | Reply `done` with a healthy `frame` and its one-time sealed `viewTypes`, or `failed` with an `issue`. Open retains no sample. |
| `observe` | Boolean `retain`. Reply `done` with the complete current `frame`, or `failed` with an `issue`. When `retain` is true, keep that same Frame's original execution bindings under the request ID. |
| `releaseSample` | `id` identifies the original retained observe. Releasing it is idempotent and one-way. Work already entered keeps its own execution references. |
| `invoke` | `appId`, `instanceId`, retained `sampleId`, resolved receiving `viewId` and `operation`. The `tool` operation adds `tool: { viewType, name }` and resolved business `input`. The `closeView` operation has no Tool or input fields. Reply `tool` with a terminal fact. |
| `stop` | Stop admission and notify the App's lifecycle. Reply `done` or `failed` with an `issue`. |
| `close` | Wait for entered work and finish actual App cleanup. Reply `done` with `cleanup: { status: 'completed' }` or `{ status: 'not-required' }`, or `failed` with its `issue` and any confirmed cleanup status. `failed` and `unknown` cleanup statuses carry their own `issue`. |

An issue has `code`, `message` and optional `path`. A terminal is one of these shapes.

```ts
{ status: 'completed', result: toolResult }
{ status: 'rejected', issue: knownNonEntry }
{ status: 'unknown', issue: unavailableOutcome }
```

A completed ToolResult contains `success` and may report a business failure with `success: false`. Validate the original retained operation, actual receiving opening, fixed `toolsEnabled`, and final business input before handler entry. Page updates keep the original sampled bindings available while the receiving page remains the same opening. If the App loses its result channel, Runtime still owns the execution until actual exit and channel drain. A successful close reply alone settles App cleanup. Runtime tracks the process and awaits actual release independently.

## Declarations and Frame

The `viewTypes` array declares `{ name, id, staticText }` for a static single ViewType, `{ name, multiplicity: 'single', id, tools }` for an ordinary single ViewType, or `{ name, multiplicity: 'multiple', tools }`. Each Tool declares `name`, `description` and the canonical business `inputSchema`. The ViewType's declaration is sealed on the first successful open reply.

A Frame has `sourceEpoch`, `views` and `refs`. Every successful local Commit advances the epoch. Several observations of an unchanged Commit can use the same epoch and each retained observation has a separate sample ID.

- Static entry `{ id, type, viewInstanceId }`. The declaration supplies its fixed text and routing ID.
- Ordinary entry `{ id, type, viewInstanceId, name, body, tools, canClose }`. The `tools` list contains the names enabled in this opening. The `canClose` flag marks an available App close action.
- Ref entry `{ viewId, id, scope, valueSchema, value, refType?, itemType? }`. The root and array element nominal types are explicit and independent. Runtime resolves values using the adopted sample and actual grant before sending the business input.

Publish the complete local Frame and its bindings atomically before answering a sample request. A failed Commit leaves the original opened identities intact and returns a failure on the next observation until a successful Commit. The App can send a lightweight `update` with `appId`, `instanceId`, and reason `view_updated`, `projection_failed` or `projection_recovered`. A projection failure may include an `issue`. When both peers negotiated attention, the App may send `attention` with its two identity fields.

The [Python reference App](python-files.py) and [wire test vectors](app-protocol-v3-vectors.json) can be used independently of the TypeScript SDK.
