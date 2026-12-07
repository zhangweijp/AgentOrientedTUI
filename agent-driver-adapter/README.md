# AOTUI Agent Driver adapter

`@aotui/agent-driver-adapter` connects an AOTUI Runtime to `@aotui/agent-driver-v2`.
Install it in the host that uses both packages. Runtime and SDK consumers using
another Agent system do not need this adapter or this Driver.

Use the exact Runtime and Driver peers declared in the Adapter package manifest. The local delivery manifest records matching artifacts. The README shipped with `@aotui/runtime` covers installing an App and managing the Runtime.

```ts
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';
export async function useTurn(source: SemanticAOTUIDrivenSource) {
  const context = await source.getContext();
  try {
    await context.adopt?.();
    // Send this Context's messages and tools and use its execution bindings.
  } finally {
    await context.release?.();
  }
}
```

Create one Source per live Agent session. Keep each captured Context alive until
its model turn and tool calls finish. Releasing a Context releases the observations
it still owns or its adopted Turn. At session shutdown, `await source.dispose()` to release any
remaining Contexts, subscriptions and the Console process. When the Host saves
conversation history, await `driver.closeToolTurn()` before releasing the owning
session. It stops new dispatches and delivers one Tool message for every call in
the published assistant turn through `onToolResult`. Save the message and its
execution metadata to the original session, including during close.

```ts
import { attachTrustedToolOutcomes, type AgentDriverV2Config } from '@aotui/agent-driver-v2';

const onToolResult: AgentDriverV2Config['onToolResult'] = (message, results) =>
  saveToolMessage(attachTrustedToolOutcomes(message, results));
```

Here `saveToolMessage` is the Host's history writer for that session. Return its
promise so the Driver can await persistence before continuing.

Runtime shutdown remains the host's separate responsibility. The Driver calls `context.adopt()` after the final model input check. The Source adopts the complete selection as one Desktop turn. The saved route uses that turn for all its App Tools. On rejection the Driver reports an error and stops the send. The previous live selection keeps its eligibility. Manual consumers also call `context.adopt()`. For diagnostic rendering, use `RunningApp.preview()`.

The Source forwards `attention_requested` from a current, enabled App to the Driver and renders adopted attention notices in the current request's Projection metadata (ordered by event time, and noting when View bodies are unavailable during a `managementOnly` recovery turn). Page, projection health and App lifecycle notices can update an open Host preview without scheduling a model request. The next model request takes fresh observations.

Each adopted Context emits frozen `static` messages (the AOTUI instruction and any static View whose body was adopted) plus at most one `projection` `user` message (`<aotui_projection>`) containing Desktop metadata, escaped `<console_bindings>`, `<aotui_diagnostic>` items, `<aotui_attention>` notices, and selected ordinary Views ordered by their latest presentation content-change time. Ordinary App/View closes do not remove already-adopted static messages; `resetStaticPresentation()` (used on history compaction) and `setAppsEnabled` / `setAppEnabled` rebuild or revoke static knowledge as authorized. `managementOnly` recovery turns preserve the last normal turn's `staticMessages`, `presentations`, and `presentationTime`.

Use `system-inspect_ref` with a bare Ref address to read the adopted root
schema and selected path (`mode: "schema"`) or the frozen value (`mode: "value"`).
App and Desktop policies can grant explicit transfer to particular receiving
openings. Business parameters go under `args`. Multiple-instance tools also
receive the target page's `view_id` on the call envelope.

Native calls put the bare address in the business value and mark its location
in `refSlots`. For example, pass `{"args":{"invitation":{"person":"contacts.list.people[0]"}},"refSlots":["invitation.person"]}`.
Use `refSlots: []` for literal Native arguments. In Console, list
`contacts.list.people` in `imports`, then pass `refs.contacts.list.people[0]`
directly in the business arguments. Imported data is ordinary JSON, not a
special argument object. Core validates the final business value against the
App's declaration.

When App access is enabled, the Source advertises `system-open_app` and `system-close_app` with required string `installation_id` and `app_id`, respectively. Choose the applicable ID from the current Context's Desktop list. Choose an installation published as available to open. If that registration is already starting or running when the call arrives, open shares the original instance. A repeated call ID returns that instance while it is still running. Close uses the exact appId and instanceId captured by the Context, even while that owner is closing; it does not open a replacement. A settled close attempt with resourcesReleased=false is not a released installation. An ineligible target is rejected. `setAppsEnabled(false)` removes these App controls. Desktop previews show installation state for inspection. Context tools and their targets are scoped to the conversation.

The Desktop directory also advertises App and View collapse and expansion, and independent close for Views with an App handler. View controls use `app_id` with `view_id`. Collapse can preserve an optional note. With the Driver's model budget enabled, the Source tests complete pages, selected hints, and management-only requests against the Provider's encoded input. Expansion updates the layout for the next Turn. The rest of the current Tool batch keeps the original selection. The next request includes bodies, hints or management controls according to its budget. A page needs selected body content for its business tools and Refs. Management controls remain available where supported and close is selected independently. The original tool message can carry a budget report available through `system-read_window_budget` in the same conversation. The Source reuses the ID of an equivalent report while its original lifetime and authorization are valid, so the Driver can deduplicate unchanged requests.

App Tools always use `appId-viewType-toolName`. Names and standard schemas derive from the declared Tool and its multiplicity, not current mounts or Ref values. Use only names from the final request.

The Source presents Runtime observations as Driver messages and callable tools, and maps
invocation results for the Driver. It builds native schemas and Console
signatures from the selected pages and their original business declarations.
Both routes use the same Runtime entry for binding, authorization and business
parameter validation. Native resolves marked slots at invocation; Console reads
selected Ref values at import and passes JSON directly. Apps own business state
and permissions.

The Driver checks the Native tools against the selected Provider's schema policy.
The Console derives its declarations from the App's business schemas. When both
entrances are enabled, a business tool appears only if both can present it.
The Source adopts one set of per-page tool grants after the complete request
passes the Host's budget check. Native and Console calls to the same page and
tool use the same grant. Layout trials share one observation. A Host calling
the Source directly can obtain the policy with `createProviderToolSchemaPolicy(config)`.

For a pending Runtime call, the Source reports `INVOCATION_PENDING` with the
`accepted` outcome, while Runtime keeps the original execution slot occupied until
the real call settles or exits. A direct `unknown` or live `unavailable` outcome
retains its original issue (such as `ACTION_OUTCOME_UNKNOWN`) and maps to `unknown`.
Save the results received by the Host in conversation history. After a wait
ends or a response is lost, inspect the current App state or business records
and confirm the previous operation's effects before deciding whether to retry.

### Scoped Console

The standard Source supplies one `run_code` Tool on ordinary turns. Submit
JavaScript with top-level `await`. Variables and functions persist in the live
session, and each submission runs only its new code. Redeclaration creates a
new binding, while an older closure keeps the binding it captured. A failed
initializer preserves the previous binding, and completed changes remain.
The Projection includes a `<console_bindings>` block using TypeScript syntax to
describe the current `refs` and `tools`. Scoped programs use JavaScript, with no
cross-run type checking.

```js
import { SemanticAOTUIDrivenSource } from '@aotui/agent-driver-adapter';

export function createScopedSource(desktop, options = {}) {
    return new SemanticAOTUIDrivenSource(desktop, options);
}
```

Add this Source to the Driver for the lifetime of the Agent session. A Host
can use `createNodeScopedConsoleExecutor` for explicit Node or timeout settings.
Give each live Source its own executor. The first authorized run starts the
process. `reset: true` starts an empty scope before it runs the supplied code.
After a timeout, cancellation or process exit that loses the scope, rebuild local
values from the current request and inspect current App state or business records
before deciding next steps; do not repeat writes unless you confirm they did not
take effect. Recovering conversation history starts with an empty Console scope.

Each run gets a new binding of `refs` and `tools` from the adopted request.
Omitting `imports` or passing `[]` starts with an empty `refs` object.
List bare addresses to load selected values for calculations. Importing `contacts.list.people` makes its frozen value available as `refs.contacts.list.people`. A failed Ref grant or batch size check rejects the program before it starts.
Imported values saved in local variables can outlive their source App or Turn.
A partial import contains only the selected paths, not unseen sibling values.
Saved Tool handles expire at the end of their run. A reusable function can look up `tools[name]` when it
is called in a new run. Output and pending callbacks are scoped to their own
run. Use separate local names when saving copies of the Console bindings.
Window recovery turns contain only their management Tools.

Console input has a required JavaScript code string, an optional imports array
(at most 256 complete addresses), and an optional reset boolean. If a Provider
cannot represent the standard schema, the Source publishes the Native tools
and omits `run_code` and its bindings.

A custom `consoleExecutor` implements `ScopedConsoleExecutor` with
`mode: 'scoped'`, one live session, `reset`, and `dispose()`. Use top-level
`await` and `inspect(value)` in the scoped Console.

Add this Source to the Driver as usual. A custom Host can use the captured
`tools`, `messages`, `adopt()`, `executeTool()`, and `release()`
at its existing send and dispatch boundaries. Observe on every turn. Release
the captured context on exit, including on failure. A supplied execution
`AbortSignal` ends the current program and prevents undispatched child
actions. Each parent call ID can enter Console execution once per Turn, with
capacity for 16 admitted programs. The result records each child's deterministic
invocation ID and direct execution status; if any child outcome is pending or
unknown, inspect the current App state or business records and do not retry blindly.

To keep Console available for an Agent with no App access, keep the Source in
the Driver and call `source.setAppsEnabled(false)`. Its `run_code` will have an
empty `refs` root and an empty `tools` table. Per-installation restrictions
continue to apply when Apps are enabled again.

A failed child Tool returned by the Host rejects with `ToolCallError`. Catch
it to use the public tool name, AOTUI code and message and continue the program.
The following example calls `notes-Note-edit` from the current model request.

```js
try {
    await tools['notes-Note-edit']({ args: { text: 'draft' } });
} catch (failure) {
    if (!(failure instanceof ToolCallError)) throw failure;
    inspect({ toolName: failure.toolName, code: failure.code, message: failure.message });
}
```

The bundled backend uses macOS Seatbelt and Node 24. The repository's `run.sh`
passes its Node executable to Electron. Other Electron launchers can set
`AOTUI_CONSOLE_NODE` to the absolute path of a trusted Node 24 executable.
The backend starts with an empty environment and has no project
file access, network or ability to launch child processes. Time, V8 heap,
message size, output and child-call count are bounded. Missing isolation
returns `CONSOLE_ENVIRONMENT_UNAVAILABLE` before running code. The executor
boundary accepts a trusted Host implementation for other deployment
environments. Adapted declaration, scope and process protocol code is attributed
in `LICENSE.deepseek-harness`. The child bundles Acorn with its own MIT license.

## Desktop presentation

Import the Source from `@aotui/agent-driver-adapter`. The Source and Runtime stdio share the default instruction, View XML, Desktop directory, native tools and routes through `@aotui/runtime/adapters`. When `includeInstruction` is `false`, no instruction is injected and no path is read. Otherwise instruction selection uses explicit text, an explicit instruction path (throwing an error if reading fails), `AOTUI_SYSTEM_INSTRUCTION_PATH`, then the built-in default.

Use the App installation's `toolsEnabled` setting for read-only access. The Source budgets layouts against observations and adopts the actual selection once. It releases all unused turns and reports cleanup issues through the optional `onCleanupIssues` callback. Native and Console calls use the same adopted Turn. Collapse notes are keyed by App instance and View opening.

The Source maintains the stable Static prefix for its conversation. It deduplicates complete messages in the active prefix and can retain text after a normal App close. When the Host compacts history, call `resetStaticPresentation()` to rebuild the prefix from the currently available Static pages. Disabling an installation removes its Static history from subsequent input together with its operation grants.

## Verification boundary

The full Source consumer uses TypeScript 7.0.2 with `strict`, `exactOptionalPropertyTypes: true` and `skipLibCheck: false`. Configure the temporary pnpm declaration patch in the consumer before installing. The exact dependency graph, patch, and removal condition are in `@aotui/agent-driver-v2` under `STRICT_TYPES.md`. Build, type and behavior results apply to the artifacts identified by the delivery manifest.

Application authors start with the README shipped with `@aotui/sdk`.
