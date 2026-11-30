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
its model turn and tool calls finish. Releasing a Context releases the samples
it still owns or its adopted Turn. At session shutdown, `await source.dispose()` to release any
remaining Contexts, subscriptions and the Console process. When the Host saves
conversation history, await `driver.closeToolTurn()` before releasing the owning
session. It stops new dispatches and delivers one Tool message for every call in
the published assistant turn through `onToolResult`. Save that message to the
original session, including during close, and return the save promise if needed.
Runtime shutdown remains the host's separate responsibility. The Driver calls `context.adopt()` after the final model input check. The Source adopts the complete selection as one Desktop turn. The saved route uses that turn for all its App Tools. A `public` Ref can be used across Apps presented in the same request. On rejection the Driver reports an error and stops the send. The previous live selection keeps its eligibility. Manual consumers also call `context.adopt()`. For diagnostic rendering, use `RunningApp.preview()`.

The Source forwards `attention_requested` from a current, enabled App to the Driver. Page, projection health and App lifecycle notices can update an open Host preview without scheduling a model request. The next model request takes fresh samples.

Use the App or Desktop interaction policy to allow an entire Ref for specific
receiving mounts when needed. View messages show the selected Ref addresses.
`system-inspect_ref` can read a visible declaration with `mode: "schema"` and
an original public value with `mode: "value"`. Both Native calls and
`tools[name](args)` in `run_code` use `$ref.app_id.view_id.ref_id` with an
optional path. For a literal argument or direct array element starting with
one or more dollar signs followed by `ref.`, add one leading `$`. The Source
uses the same observed mounts for the model schema and dispatch.
Each business parameter is validated using the App's declaration after any
reference is resolved. A program can use only the tools published at the
start of its turn.

When App access is enabled, the Source advertises `system-open_app` and `system-close_app` with required string `installation_id` and `app_id`, respectively. Choose the applicable ID from the current Context's Desktop list. Open accepts only an installation with no retained owner. Close uses the exact appId and instanceId captured by the Context, even while that owner is closing; it does not open a replacement. A settled close attempt with resourcesReleased=false is not a released installation. An ineligible target is rejected. `setAppsEnabled(false)` removes these App controls. Desktop previews show installation state for inspection. Context tools and their targets are scoped to the conversation.

The Desktop directory also advertises App and View collapse and expansion, and independent close for Views with an App handler. View controls use `app_id` with `view_id`. Collapse can preserve an optional note. With the Driver's model budget enabled, the Source tests complete pages, selected hints, and management-only requests against the Provider's encoded input. An expansion must fit the selected View body, or the selected App's previously expanded child bodies and collapsed child notes. Other pages can keep their budget hints. Layout applies to the next adopted Turn. A page needs selected body content for its business tools and Refs. Management controls remain available where supported and close is selected independently. The original tool message can carry a budget report available through `system-read_window_budget` in the same conversation. The Source reuses the ID of an equivalent report while its original lifetime and authorization are valid, so the Driver can deduplicate unchanged requests.

App Tools always use `appId-viewType-toolName`. Names and standard schemas derive from the declared Tool and its multiplicity, not current mounts or Ref values. Use only names from the final request.

The Source presents Runtime samples as Driver messages and callable tools, and maps
invocation results for the Driver. It builds native schemas and Console
signatures from the selected pages and their original business declarations.
Both routes use the same Runtime entry for Ref resolution, binding, authorization
and parameter validation. Apps own business state and permissions.

The Driver passes the selected Provider's tool schema policy into `getContext(policy)`. The Source reports incompatible ordinary Tools and selects the remaining Tool IDs from each original sample. Each layout uses those same samples for View messages, routes, Refs, Console bindings and close selections. The chosen layout transfers the sample holds and installs the Turn once. Open and close are required when App controls are enabled, including an empty directory. The collapse note is optional, budget page is a positive integer, and Console imports and reset have fixed schemas. Optional incompatible controls and Console bindings are removed together with their qualifications. A required incompatible control rejects the plan. The Driver checks the final encoded request before adopting and sending. A Host calling the Source directly can obtain the policy with `createProviderToolSchemaPolicy(config)`.

For a pending Runtime call, the Source reports `INVOCATION_PENDING` with the
`accepted` outcome so the Agent can check the original operation before retrying.
The trusted Host can supply `onReceiptPending(locator, result, subcallId?)` to
retain the original Desktop, App, instance and invocation IDs in the owning
session. The Driver supplies those execution result objects to
`onToolResult(message, results)`. At save time, the topic Host associates each
pending locator with the saved message ID and its tool call ID. A caller can
then use `readAppReceipt(topicId, { messageId, toolCallId }, timeoutMs?)` on the
topic session manager. The Host checks session ownership, App permission and
the original instance before and after Runtime's `readReceipt`. An `unknown`
receipt retains its original issue, such as `ACTION_OUTCOME_UNKNOWN`.

### Scoped Console

The standard Source supplies one `run_code` Tool on ordinary turns. Submit
JavaScript with top-level `await`. Variables and functions persist in the live
session, and each submission runs only its new code. Redeclaration creates a
new binding, while an older closure keeps the binding it captured. A failed
initializer preserves the previous binding, and completed changes remain.
The Tool description uses TypeScript syntax to describe the current `refs`
and `tools`. Scoped programs use JavaScript, with no cross-run type checking.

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
values from the current request and check any original receipts before repeating
writes. Recovering conversation history starts with an empty Console scope.

Each run gets a new binding of `refs` and `tools` from the adopted request.
Omitting `imports` selects all granted public Refs, and `[]` sets an
empty root. A failed Ref grant or batch size check rejects the program before it starts.
A saved copy can outlive its source App. Saved Tool handles expire
at the end of their run. A reusable function can look up `tools[name]` when it
is called in a new run. Output and pending callbacks are scoped to their own
run. Use separate local names when saving copies of the Console bindings.
Window recovery turns contain only their management Tools.

Console input has a required code string, optional imports array (at most 256 complete addresses), and, in scoped mode only, optional reset boolean. Omitted imports selects all authorized public Refs; an empty array selects none. Null is not omission. The standard schema never changes for strict mode; if a Provider cannot represent it, run_code and its bindings are omitted together. This is an explicit Native-only plan, not a removal of ordinary Tool grants.

### One-shot Console

For a fresh environment on every call, explicitly supply the one-shot executor.
Its function body supports erasable TypeScript, `await`, `return`, `inspect(...)`
and `console.log(...)`. The Source still presents the same `run_code` name with
the one-shot description and its own parameter schema.

```js
import { SemanticAOTUIDrivenSource, createNodeConsoleExecutor } from '@aotui/agent-driver-adapter';

export function createConsoleSource(desktop, options = {}) {
    return new SemanticAOTUIDrivenSource(desktop, {
        onReceiptPending: options.onReceiptPending,
        consoleExecutor: createNodeConsoleExecutor({ nodePath: options.nodePath, timeoutMs: options.timeoutMs }),
    });
}
```

Add this Source to the Driver as usual. A custom Host can use the captured
`tools`, `messages`, `adopt()`, `executeTool()`, and `release()`
at its existing send and dispatch boundaries. Observe on every turn. Release
the captured context on exit, including on failure. A supplied execution
`AbortSignal` ends the current program and prevents undispatched child
actions. The result records each child's original invocation. When
`onReceiptPending` receives a third argument, associate that child ID with the
saved parent tool message and query the original Runtime receipt.

To keep Console available for an Agent with no App access, keep the Source in
the Driver and call `source.setAppsEnabled(false)`. Its `run_code` will have an
empty `refs` root and an empty `tools` table. Per-installation restrictions
continue to apply when Apps are enabled again.

A failed child Tool returned by the Host rejects with `ToolCallError`. Catch
it to use the public tool name, AOTUI code and message and continue the program.
The following example calls `notes-Note-edit` from the current model request.

```js
try {
    await tools['notes-Note-edit']({ text: 'draft' });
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

Import the Source from `@aotui/agent-driver-adapter`. The Source and Runtime stdio share the default instruction, View XML, Desktop directory, native tools and routes through `@aotui/runtime/adapters`. Instruction selection uses explicit text, an explicit instruction path, `AOTUI_SYSTEM_INSTRUCTION_PATH`, then the built-in default.

Set the Desktop's default interaction policy at creation or supply an App's policy when opening it. The Source budgets layouts against samples and adopts the actual selection once. It releases all unused samples and reports cleanup issues through the optional `onCleanupIssues` callback. Native and Console calls use the same adopted Turn. Collapse notes are keyed by App instance and View opening.

The Source maintains the stable Static prefix for its conversation. It deduplicates complete messages in the active prefix and can retain text after a normal App close. When the Host compacts history, call `resetStaticPresentation()` to rebuild the prefix from the currently available Static pages. Disabling an installation removes its Static history from subsequent input together with its operation grants.

## Verification boundary

The full Source consumer uses TypeScript 7.0.2 with `strict`, `exactOptionalPropertyTypes: true` and `skipLibCheck: false`. Configure the temporary pnpm declaration patch in the consumer before installing. The exact dependency graph, patch, and removal condition are in `@aotui/agent-driver-v2` under `STRICT_TYPES.md`. Build, type and behavior results apply to the artifacts identified by the delivery manifest.

Application authors start with the README shipped with `@aotui/sdk`.
