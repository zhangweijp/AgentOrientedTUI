# App protocol v9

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

Node Apps export a plain `{ app_name, connect(send) }` object. `connect` synchronously returns a receive function for one independent connection. The two functions exchange the same App packets as the command transport. Both backends use the Runtime’s parent-side hello and initialize handling. A Worker uses a dedicated port for App packets and its parent port for bootstrap and delivery failures. The App starts author initialization only during `open`. It owns declarations, local commits, action dispatch and cleanup. The Runtime retains original observations and checks every received Frame.

## Handshake

Runtime and App exchange `{"type":"hello","protocol":"aotui-app","major":9,"capabilities":["attention"],"requires":[]}`. Both lists are optional lists of distinct nonempty strings. Each required capability must also be advertised. Initialize carries exactly the intersection of both advertised sets and binds the execution and configuration. When initialization was attempted, Runtime preserves the App cleanup obligation even if delivery could not be confirmed. The subsequent open performs author initialization and delivers the healthy first frame. Unknown optional capabilities may be ignored and unsupported required capabilities are rejected. An incompatible protocol identity or major fails with `PROTOCOL_UNSUPPORTED` before business handler entry and triggers resource cleanup. The Host connection uses `aotui-stdio`.

Write and flush one object per line using strict UTF-8 without a leading BOM. Every JSON object must have unique decoded member names; duplicate keys (including via `\uXXXX` escapes), invalid UTF-8 bytes, and lone UTF-16 surrogates are rejected. The shared JSON number domain is finite IEEE 754 binary64 with `|x| <= 9007199254740991` (`-0` normalizes to `0`); integer schemas require safe integers, and arbitrary-precision identifiers should be sent as strings. Control characters, valid surrogate pairs, and Unicode noncharacters are preserved verbatim in business strings. The Command transport defaults to 16 MiB per encoded line and accepts a complete final object at end of stream. Deployments may set the transport line limit. App and Runtime each protect their own serialization, parsing, and retained data (`APP_PROTOCOL_CAPACITY` for transport/parser resource limits vs `APP_PROTOCOL_INVALID` for syntax/protocol violations). A successful local Commit can outlive a failed observation. Return a correlated failure when the current Frame cannot safely cross the transport. Neither local Commit nor a Command App depends on Runtime's internal Snapshot representation.

## Requests and replies

Requests after hello carry a string `id`. The following replies echo that ID and use the `appId` and `instanceId` from initialization. An execution confirmation has the form `{"type":"reply","id":"…","appId":"…","instanceId":"…","status":"…"}`.

| Request `type` | Fields and result |
| --- | --- |
| `initialize` | `appId`, `instanceId`, `desktopId`, registered `name`, optional JSON `config`, boolean `toolsEnabled`, negotiated `capabilities`. Reply `ready` or `failed` with an `issue`. |
| `open` | Reply `done` with a healthy `frame` and its one-time sealed `viewTypes`, or `failed` with an `issue` (without `sourceEpoch`). Running-only `projection_failed` is not valid for `open`. |
| `observe` | Optional positive safe integer `knownSourceEpoch` (only when Runtime holds an accepted healthy snapshot at that exact epoch for this running instance). Reply `done` with the complete current `frame`, `unchanged` with `sourceEpoch` equal to `knownSourceEpoch` when the producer is healthy at that exact epoch (replying full `done` is always legal), `projection_failed` with positive safe integer `sourceEpoch >= 1` and `issue` for a confirmed producer projection failure, or `failed` with an `issue` for non-projection/transport failures (such as `TRANSPORT_MESSAGE_TOO_LARGE`). The Runtime owns historical observations and clears a confirmed fault only after accepting a strictly higher-epoch healthy Frame. |
| `invoke` | `appId`, `instanceId`, original `viewId`, `viewInstanceId`, `viewType`, and `operation`. Include the original `context` object for a contextual type only. For `tool`, include its name as `tool` and resolved business `input` (receiving page metadata is separate, so business fields named `view_id`, `args`, or `refSlots` are ordinary properties). For `closeView`, omit `tool` and `input`. Reply `tool` with the terminal fact. |
| `stop` | Stop admission and notify the App's lifecycle. Reply `done` or `failed` with an `issue`. |
| `close` | Wait for entered work and finish actual App cleanup. Reply `done` with `cleanup: { status: 'completed' }` or `{ status: 'not-required' }`, or `failed` with its `issue` and any confirmed cleanup status. `failed` and `unknown` cleanup statuses carry their own `issue`. |

Unsolicited `update` packets use `{"type":"update","appId":"…","instanceId":"…","reason":"…"}`: `view_updated` and `projection_recovered` carry no extra fields, while `projection_failed` requires positive safe integer `sourceEpoch >= 1` and `issue`. A `projection_recovered` update only hints the Host to re-observe; Runtime clears degraded health only when a strictly higher-epoch healthy Frame is accepted.

An issue has `code`, `message` and optional `path`. A terminal is one of these shapes.

```ts
{ status: 'completed', result: toolResult }
{ status: 'rejected', issue: knownNonEntry }
{ status: 'unknown', issue: unavailableOutcome }
```

A completed ToolResult contains `success` and may report a business failure with `success: false`. Validate the bound App instance, fixed operation and Context presence, `toolsEnabled`, and business input. Check the original opening immediately before entering the fixed handler. Use the Context returned by the Runtime and evaluate current business permissions and version conflicts in the handler. The current Frame's enablement or Context cannot replace the original evidence. If the App sends a correlated malformed/oversized `tool` reply or non-`tool` reply for an in-flight business `id`, Runtime settles the receipt once as `unknown` while keeping the execution slot occupied until either a legitimate `tool` completion arrives on a healthy channel or the backend exits. If the App loses its result channel, Runtime requests termination and holds the execution capacity until actual exit and channel drain. A successful close reply alone settles App cleanup. Runtime tracks the process and awaits actual release independently.

## Declarations and Frame

The `viewTypes` array is sealed on the first successful `open`. It accepts these declarations.

- Static single ViewType `{ name, id, staticText }`
- Ordinary single ViewType `{ name, multiplicity: 'single', id, contextual, hasClose, tools }`
- Ordinary multiple ViewType `{ name, multiplicity: 'multiple', contextual, hasClose, tools }`

`id` is the fixed View ID. `contextual` and `hasClose` are booleans. Each Tool declares `name`, `description`, and a business `inputSchema` following the shared JSON Schema 2020-12 profile maintained in `@aotui/core` (`core/README.md`, `@aotui/core/schema-contract-vectors.json`, and `@aotui/core/ref-conformance-vectors.json`). Wire Tool roots must explicitly declare `type: "object"`, an object `properties`, and boolean `additionalProperties` (`true` or `false`); `required` is optional (omitted means empty), must list unique declared property names, and is set-normalized on first seal so property order in `required` does not alter schema identity. Top-level business parameters such as `view_id`, `args`, and `refSlots` are ordinary business properties because receiving page routing is transmitted separately in `invoke.viewId`. `Ref.valueSchema` and nested object schemas keep their own `additionalProperties` rules, and business arrays, `enum`, and `prefixItems` preserve order.

A Frame has `sourceEpoch`, `views`, and `refs`. `sourceEpoch` is a monotonic safe integer (`>= 1` on the wire) uniquely identifying each published state transition within one App execution instance: every successful Commit, every new confirmed publication failure, and every recovery from a fault advances `sourceEpoch` by `+1` (even when a recovered Frame has identical body text to an earlier healthy Frame). Repeated `observe` pulls or repeated notifications of the same healthy Frame or same confirmed fault keep the same `sourceEpoch`. When an opened instance has a current accepted healthy snapshot at `N`, Runtime may send `{"type":"observe","id":"…","knownSourceEpoch":N}`; if the App is healthy at `sourceEpoch === N`, it may reply `{"type":"reply","id":"…","appId":"…","instanceId":"…","status":"unchanged","sourceEpoch":N}`, which Runtime verifies synchronously and atomically before acquiring a new `SnapshotHold` on that snapshot (unexpected or mismatched `unchanged` replies are rejected without installing stale holds or retrying). Contradictory healthy/fault states or changed semantic data/Context at the same `sourceEpoch` are rejected with `SNAPSHOT_SOURCE_EPOCH_CONFLICT`; older epochs after a newer state are rejected with `SNAPSHOT_SEQUENCE_STALE`. Local receiver capacity rejection does not advance the producer's `sourceEpoch` and allows resubmitting the same valid Frame once local holds clear.

Each View opening carries a monotonic `viewInstanceId` of the form `m:<n>` (a positive safe integer). A Host sends the Core Tool ID from its observation unchanged. App wire routes by the original View opening, ViewType and operation. Reordering Views, skipping intermediate sampling epochs, or retrying after a failed Commit preserves active opening identities and the opening high-water mark. Closing and reopening a View mints a strictly higher `m:<n>`; retired openings cannot be resurrected. Fixed single-View IDs (for example `fd_2`) remain reserved even when omitted, so multiple Views allocate past reserved IDs (for example `fd_3`).

A static View contains only `id`, `type`, and `viewInstanceId`. Runtime reads its body from the sealed `staticText` declaration.

Ordinary Views contain `id`, `type`, `viewInstanceId`, `name`, Markdown `body`, names of enabled `tools`, and boolean `canClose`. A contextual View must include a JSON object `context`, including when the object is empty. Other Views omit the field. Keep Context limited to necessary original business evidence such as an object identifier and version. It travels only on the trusted execution connection. Credentials and live resources belong to the App.

Each Ref record contains `viewId`, `id`, `valueSchema` and `value`. Its complete JSON subtree can be read when the Host’s Turn selects the record. It refers to an ordinary page in the same Frame. Runtime derives Tool and Ref indexes, projects safe Host metadata, and resolves Ref input using the original adopted observation.

The [Python reference App](python-files.py) and [wire test vectors](app-protocol-v9-vectors.json) can be used independently of the TypeScript SDK.
