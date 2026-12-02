# App protocol v5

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

Node Apps export a plain `{ app_name, connect(send) }` object. `connect` synchronously returns a receive function for one independent connection. The two functions exchange the same JSON packets as the command transport. The App starts author initialization only during `open`. It owns declarations, local commits, action dispatch and cleanup. The Runtime retains original observations and checks every received Frame.

## Handshake

Runtime and App exchange `{"type":"hello","protocol":"aotui-app","major":5,"capabilities":["attention"],"requires":[]}`. Both lists are optional lists of distinct nonempty strings. Each required capability must also be advertised. Initialize carries exactly the intersection of both advertised sets. Unknown optional capabilities may be ignored and unsupported required capabilities are rejected. An incompatible identity or major fails with `PROTOCOL_UNSUPPORTED`. The Host connection uses a separate protocol.

Write and flush one object per line. The Command transport defaults to 16 MiB per encoded line and accepts a complete final object at end of stream. Deployments may set the transport line limit. App and Runtime each protect their own serialization, parsing, and retained data. A successful local Commit can outlive a failed observation. Return a correlated failure when the current Frame cannot safely cross the transport. Neither local Commit nor a Command App depends on Runtime's internal Snapshot representation.

## Requests and replies

Requests after hello carry a string `id`. The following replies echo that ID and use the `appId` and `instanceId` from initialization. An execution confirmation has the form `{"type":"reply","id":"…","appId":"…","instanceId":"…","status":"…"}`.

| Request `type` | Fields and result |
| --- | --- |
| `initialize` | `appId`, `instanceId`, `desktopId`, registered `name`, optional JSON `config`, boolean `toolsEnabled`, negotiated `capabilities`. Reply `ready` or `failed` with an `issue`. |
| `open` | Reply `done` with a healthy `frame` and its one-time sealed `viewTypes`, or `failed` with an `issue`. |
| `observe` | Reply `done` with the complete current `frame`, or `failed` with an `issue`. The Runtime owns historical observations. |
| `invoke` | `appId`, `instanceId`, original `viewId`, `viewInstanceId`, `viewType`, and `operation`. Include the original `context` object for a contextual type only. For `tool`, include its name as `tool` and resolved business `input`. For `closeView`, omit `tool` and `input`. Reply `tool` with the terminal fact. |
| `stop` | Stop admission and notify the App's lifecycle. Reply `done` or `failed` with an `issue`. |
| `close` | Wait for entered work and finish actual App cleanup. Reply `done` with `cleanup: { status: 'completed' }` or `{ status: 'not-required' }`, or `failed` with its `issue` and any confirmed cleanup status. `failed` and `unknown` cleanup statuses carry their own `issue`. |

An issue has `code`, `message` and optional `path`. A terminal is one of these shapes.

```ts
{ status: 'completed', result: toolResult }
{ status: 'rejected', issue: knownNonEntry }
{ status: 'unknown', issue: unavailableOutcome }
```

A completed ToolResult contains `success` and may report a business failure with `success: false`. Validate the bound App instance, fixed operation and Context presence, `toolsEnabled`, and business input. Check the original opening immediately before entering the fixed handler. Use the Context returned by the Runtime and evaluate current business permissions and version conflicts in the handler. The current Frame's enablement or Context cannot replace the original evidence. If the App loses its result channel, Runtime still owns the execution until actual exit and channel drain. A successful close reply alone settles App cleanup. Runtime tracks the process and awaits actual release independently.

## Declarations and Frame

The `viewTypes` array is sealed on the first successful `open`. It accepts these declarations.

- Static single ViewType `{ name, id, staticText }`
- Ordinary single ViewType `{ name, multiplicity: 'single', id, contextual, hasClose, tools }`
- Ordinary multiple ViewType `{ name, multiplicity: 'multiple', contextual, hasClose, tools }`

`id` is the fixed View ID. `contextual` and `hasClose` are booleans. Each Tool declares `name`, `description`, and one supported normalized business `inputSchema`.

A Frame has `sourceEpoch`, `views`, and `refs`. Each successful local Commit advances the epoch. Repeated pulls of that Commit return the same data and epoch.

A static View contains only `id`, `type`, and `viewInstanceId`. Runtime reads its body from the sealed `staticText` declaration.

Ordinary Views contain `id`, `type`, `viewInstanceId`, `name`, Markdown `body`, names of enabled `tools`, and boolean `canClose`. A contextual View must include a JSON object `context`, including when the object is empty. Other Views omit the field. Keep Context limited to necessary original business evidence such as an object identifier and version. It travels only on the trusted execution connection. Credentials and live resources belong to the App.

A Ref contains `viewId`, `id`, `scope`, `valueSchema`, and `value`, with optional `refType` or array `itemType`. It refers to an ordinary page in the same Frame. Runtime derives Tool and Ref indexes, projects safe Host metadata, and resolves Ref input using the original adopted observation.

The [Python reference App](python-files.py) and [wire test vectors](app-protocol-v5-vectors.json) can be used independently of the TypeScript SDK.
