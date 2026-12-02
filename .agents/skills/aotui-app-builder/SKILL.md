---
name: aotui-app-builder
description: Use when designing or implementing an AOTUI application with @aotui/sdk, especially Root instructions, shared ViewType tools and page context, typed Ref selection, and progressive disclosure.
---

# AOTUI App Builder

Build applications for Agent use. Views present current state. Tools return concise receipts. Build the note App in the [SDK README](../../../sdk/README.md) and run it with the Host example in the [Runtime README](../../../runtime/README.md).

Import `createApp` and `defineViewType` from the TypeScript SDK root `@aotui/sdk`. Default to plain JSON Schema and use `as const` for TypeScript literal inference. Third-party schemas can use the public Standard JSON Schema v1 interface to export draft-2020-12 within the AOTUI Schema subset.

## Declare the type and provide page context

Register all ViewTypes once with `app.defineViewTypes([...])` inside `initialize(app)`. Build each Frame from the exact declaration registered for that App, including when a shared component supplies the declaration. Use `defineViewType({ name, multiplicity, tools })` for ordinary tools. Use `defineViewType<Context>()({...})` when each page needs frozen execution data. A `single` type has at most one open page. A `multiple` type allows several open pages with the same Tool Schema. Use `app.launchConfig` for Host-provided JSON configuration.

Use `Type.frame({ key, body, ... })` to publish a page. Use the same non-empty string `key` in consecutive successful Frames to keep an opening, including when a file is renamed. A stable file slot can serve as the key. A successful Frame that omits a page closes that opening. If the type declares Context, every ordinary frame for it supplies `context` as JSON, such as a file name and version. Commit copies and deeply freezes it for `enabled({ context })`, `execute({ input, context })` and optional `onClose.execute({ context })`. Keep live services and setters in the App instance's closure. With ordinary declarations, use zero-argument `enabled()` and omit `context` from the frame. Multi-instance tool calls require the receiving page's XML `view_id`. For a single-instance Tool, the framework selects the original page. The handler receives business fields separately from the frozen Context.

Use Root to explain the App's workflow. The model request carries available operations and their schemas. [Runnable Files App](../../../sdk/examples/files/author-plain.ts)

## App metadata and result records

Pass `app_name` to `createApp` and set the same value in `package.json` at `aotui.app_name`. Put optional `whatItIs` and `whenToUse` in the `aotui` object. `version`, `description`, `main`, and `types` are top-level package fields. After building, run the SDK's `generate-aoapp <app-dir>` command to write the static manifest. Runtime checks the loaded factory against that manifest. The Desktop opens an installation by `installationId`. Runtime returns the `appId` and `instanceId` for that running instance.

Return a short `ToolResult`. Success uses `success: true` and optional JSON object data. Failure uses `success: false` with a plain JSON error record containing `code` and `message`, optionally JSON context and recovery data. Keep the current business data on the View. If an outcome is unknown, check the original operation and current business state before retrying.

An App instance admits one actual business operation at a time. For long-running work that needs further interaction or cancellation, confirm the start, publish the running state and return a start receipt rather than awaiting the entire job in `execute()`. Own the background work, update Views, request attention only when warranted, and expose cancellation as an ordinary Tool. A start receipt is not completion, and a cancellation request is not confirmed termination. Handle actual completion, errors, business conflicts and lifecycle cleanup in the App. Operations that need no interim interaction may await their real outcome.

For the standard native Tool adapter choose ASCII letters, digits and underscores for Tool and ViewType names. Include a letter in each ViewType name. The model alias is always `appId-viewType-toolName`. Keep the alias within 64 characters and use the callable names from the current Tools array.

## Select published objects through Ref

For a business object published as a Ref, show a meaningful label and its local Ref marker. Use the App and View IDs from the publishing page XML to build the bare address `app_id.view_id.local_ref`. Native tools pass it as `"$ref.app_id.view_id.local_ref"`. Console uses `ref("app_id.view_id.local_ref")`. Core resolves against the adopted Turn's original Snapshot. The handler receives deeply readonly business parameters. IDs can remain inside App state and Ref payloads.

Declare Refs and build the body in one `Type.frame(({ ref }) => ...)` callback. The callback runs once synchronously and returns the ordinary Frame fields, including `context` when required. Each `ref(id, value, options)` registers one Ref for that Frame. Pass `ref` to synchronous helpers using the SDK's exported `FrameRef` type.

Every Ref declares a value schema and scope. Use `private` for the owning page, `protected` for pages in the same App instance, or `public` for authorized cross-App use in the Turn. Register a single object with `ref('current', value, { scope: 'protected', refType: 'Note', schema: NoteSchema })`. For an array, use `const notes = ref('notes', values, { scope: 'protected', refType: 'NotebookNotes', itemType: 'Note', schema: NoteListSchema })`. `refType` labels the root value. `itemType` independently labels array elements.

Use `notes.link('Notes')` for the collection marker. Inside the same callback, call `notes.link('Draft', 0)` for the element marker `[Draft](notes[0])`. In App `journal`, View `notes_view`, the full address is `journal.notes_view.notes[0]`. For an object key containing a dot, use a JSON-quoted member after the Ref ID, such as `journal.notes_view.current["file.name"]`. Ordinary named business fields accept a literal or an explicit Ref selection. In Native Tools, add one leading `$` when a literal argument or direct array element starts with one or more dollar signs followed by `ref.`. Send literal `$ref.x` as `$$ref.x` and literal `$$ref.x` as `$$$ref.x`. Other leading dollar signs, nested JSON, and text containing `$ref.` in the middle are ordinary data. Use `refParam` where the App requires a published source.

For an ordinary string parameter, the Agent can select a granted field at `journal.notes_view.notes[0].title`. Object keys use dot notation or JSON-quoted brackets, and array indices use numbers. A `refParam` parameter requires a whole published Ref or an array element with a nominal type declared by `itemType`. Host policy can restrict each visible Ref to particular receiving mounts. The Agent can inspect the declared schema of any visible Ref and directly read a visible public value through `system-inspect_ref`.

```ts
import { defineViewType, refParam } from '@aotui/sdk';

const NoteSchema = {
  type: 'object',
  properties: { id: { type: 'string' }, title: { type: 'string' } },
  required: ['id', 'title'],
  additionalProperties: false,
} as const;
const NoteListSchema = { type: 'array', items: NoteSchema } as const;
type Note = { readonly id: string; readonly title: string };
type NotesContext = { notebookId: string };

export function defineNotes(
  inspect: (notebookId: string, selected: readonly Note[], whole?: readonly Note[], message?: string) => void,
) {
  return defineViewType<NotesContext>()({ name: 'Notes', id: 'notes_view', multiplicity: 'single', tools: {
    inspect: {
      description: 'Inspect selected notes and read the Notes View.',
      inputSchema: {
        type: 'object',
        properties: {
          selected: { type: 'array', items: refParam('Note', NoteSchema), maxItems: 50 },
          whole: refParam('NotebookNotes', NoteListSchema),
          message: { type: 'string' },
        },
        required: ['selected'],
        additionalProperties: false,
      } as const,
      execute({ input, context }) {
        inspect(context.notebookId, input.selected, input.whole, input.message);
        return { success: true };
      },
    },
  } });
}
// App journal and View notes_view. Model input:
// { selected: ['$ref.journal.notes_view.notes[1]', '$ref.journal.notes_view.notes[0]'], whole: '$ref.journal.notes_view.notes' }
// selected is an ordered readonly array of Note objects.
// whole is the original readonly list when supplied.
```

- `refParam(type, ObjectSchema)` selects a whole object Ref or an object element of an array Ref with that type.
- `refParam(type, { type: "array", items: ObjectSchema } as const)` selects a complete list whose root `refType` matches. Its model input is one string.
- `{ type: "array", items: refParam(...) }` takes an array of complete Ref or element addresses. Order and duplicates remain. `[]` is a supplied empty selection.
- Omit optional property names from `required`; omitted fields remain absent. An explicit Ref input must be a valid address string even when the selected JSON value is null.

Multiple, optional and selection fields compose at the Tool parameter root. A Ref may select any supported JSON value, including a scalar, null, a nested object, or an array. The target schema validates the selected value after dereferencing. The complete invocation shares one parameter budget. [Schema compiler](../../../core/src/tool/tool-parameters.ts)

Use an object for the Tool's `inputSchema`. A member declared as `{}` accepts bounded JSON, including when placed in array items or nested fields. A declared Ref value and the value schema passed to `refParam` need a root shape such as `{ type: 'object' }`. Provider tool policies separately check whether the selected encoder and mode can transmit the schema.

The App still checks that resolved objects exist, belong to the intended current business context, and are permitted. Ref does not replace those checks or freeze the App's live data. Meaningful paths, titles, edit contents and amounts can remain ordinary fields. Readonly argument values do not constrain App business effects; authorization and current-state checks remain independent.

## Views and instructions

A View is an independent Agent work page. For fixed guidance use `defineViewType({ name, id, staticText })` and call `Type.frame()`. A `single` page takes its declared `id` or type name and may omit the key for a permanent panel. Changing a single page's key keeps its public ID and replaces its opening. A `multiple` page requires a key and gets a fresh `<prefix>_<n>` ID on every new opening. Set `idPrefix` on the ViewType or use its default type name.

When an open receipt needs a routing ID, use the successful result's `viewId(Type, key?)`. For the current healthy local frame use `app.readViewId(Type, key?)`. Pass the key for every multiple page. Omission queries the default slot for a single page.

Submit the raw Markdown body. The Runtime message boundary encodes XML text once, including CR/CRLF, and Host preview decodes it once. Use Markdown code fences for exact file, patch and log text. [SDK View API](../../../sdk/README.md)

Keep Root instructions in English unless the application requires another language. Cover the following points.

- What the application does and the normal workflow.
- Which ViewTypes are currently relevant and which Tools apply to each.
- The containing View id and local Ref names used to select existing objects and how to recover after an invalid choice.
- Where to inspect the resulting current state after a receipt.

Keep the Schema, handler, rendered references and recovery guidance in agreement. Do not hide IDs in text while still requiring them as model inputs. Keep business data in View instead of duplicating its current contents in a receipt.

## Commit, sampling, and verification

Use `app.publish(builder)` for every open View's Frame after an App state change. The builder is synchronous. Require a healthy first Commit and check every `PublishResult`. A failed Commit leaves the original opening identities intact and makes the next sample report the projection fault. An adopted Turn retains its original data and grants. Preserve a successful write result when its projection fails and repair the projection from actual App state.

For a tentative open or close, calculate the proposed navigation locally, publish its complete Frame, and update the App's navigation when Commit succeeds. On `SNAPSHOT_CAPACITY`, use the App's existing navigation and a valid complete Frame to recover, or explain which page size or content needs to change.

Use `PublishResult` for local projection failures. Runtime applies separate resource checks when it samples the Frame. A successful local Commit can be sampled later if Runtime capacity is currently occupied. The Host budgets its assembled model input and output separately.

Trusted Hosts use `desktop.beginTurn()`, observe the chosen App instances once with `turn.observe(apps)`, and adopt the actual page, Tool, Ref and close selections on that same Turn. Calls use the Active Turn, the target App ID, a Tool ID and a per-App `invocationId`, plus a receiving `viewId` for a multiple Tool. Release the Turn in `finally`. Use `preview()` for page previews. [Runtime integration](../../../runtime/README.md)

Verify first/last matching View activation, disabled/re-enabled Tools, correct and invalid Ref selections, optional absence, ordering and duplicates, business membership checks, updated View state and final resource release. Test through the matching actual SDK/Runtime packages; visibility or matching version strings alone do not prove compatibility.

The App owns business persistence. Use `launchConfig` for Host-provided paths and `registerLifecycle({ close })` to join saves or release resources during shutdown. Confirm a save before the receipt promises that it completed. [IDE session persistence](../../../demo-apps/aotui-ide/README.md)
