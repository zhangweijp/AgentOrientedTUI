import { SnapshotDataError, type AppObservation, type Invocation, type InvokeResult, type Issue, type Receipt, type ReceiptLocator, type RefDescriptor,
  type ToolParameterCompileResult, type ToolResult, type Turn, type ViewToolInvocationTerminal } from '@aotui/core';
import { captureSnapshotPrepareIssue, AppProducer,
  type SnapshotPrepareIssue } from '@aotui/core/producer';
import { createSnapshotCore, type CommitResult, type ExecutionBinding, type InstanceInteraction,
  type SnapshotDraftEnvelope, type SnapshotStoreOptions } from '@aotui/core/host';
const identity = { appId: 'notes', instanceId: 'limits-check' };
export const defaultLimits: SnapshotStoreOptions = { ...identity };
export const partialLimits: SnapshotStoreOptions = { ...identity, maxCurrentBytes: 64 * 1024, maxHeldSnapshotBytes: 256 * 1024 };
type Assert<T extends true> = T;
type RemainingOptions = Exclude<keyof SnapshotStoreOptions, 'appId' | 'instanceId' |
  'maxHeldSnapshotBytes' | 'maxIdentityBytes' | 'maxCurrentBytes'>;
export type SnapshotOptionsHaveKnownOwners = Assert<[RemainingOptions] extends [never] ? true : false>;
export function snapshotLifecycle() {
  // @ts-expect-error A Core must bind its App and instance at construction.
  createSnapshotCore({ maxCurrentBytes: 1024 });
  const core = createSnapshotCore(defaultLimits);
  // @ts-expect-error Delivery-order confirmation is not part of the Core surface.
  core.currentPublication();
  // @ts-expect-error An existing Core cannot start a different instance.
  core.lifecycle.startApp('notes', 'next');
  core.lifecycle.stop();
  core.lifecycle.dispose();
}
export function publishAppFrame() {
  const projection = new AppProducer(identity.appId, identity.instanceId);

  projection.defineViewTypes([{ name: 'Guide', staticText: 'Guide' }]);
  const committed = projection.commit(() => ({ views: [{ type: 'Guide' }] }));
  const core = createSnapshotCore(identity);
  const observer = { recorded: 0, record(this: { recorded: number }, update: { epoch: number }) { this.recorded = update.epoch; } };
  projection.subscribe(update => { observer.record(update); });
  // @ts-expect-error The Producer calls subscribers without a receiver.
  projection.subscribe(observer.record);
  // @ts-expect-error A different Producer cannot supply the registry.
  projection.commit(new AppProducer('other', 'limits-check'), () => ({ views: [] }));
  // @ts-expect-error A different Producer cannot supply the registry for a query.
  projection.readViewId(new AppProducer('other', 'limits-check'), 'Guide');
  // @ts-expect-error First-frame declarations always come from this Producer.
  projection.publishTo(core.committer, [{ name: 'Guide', id: 'Guide', staticText: 'External declaration' }]);
  // @ts-expect-error The raw preparation method is private at runtime too.
  projection.prepare({ views: [], refs: [], tools: [] });
  // @ts-expect-error There is no independent delivery confirmation or sequence.
  projection.confirmsPublication({});
  // @ts-expect-error Openings are installed only by committing a complete frame.
  projection.prepareFrame([]);
  return committed.ok ? committed.viewId('Guide') : committed.issue;
}
export function publicSnapshotIssues(coordinator: AppProducer, envelope: SnapshotDraftEnvelope, diagnostic: Issue) {
  const core = createSnapshotCore(defaultLimits);
  core.committer.rejectPrepared(envelope, diagnostic);
  core.committer.reportPrepareFailure({ ...envelope, issue: diagnostic });

  const coordinatorIssue: NonNullable<AppProducer['failure']> = diagnostic;
  type PublicationFailure = Extract<ReturnType<AppProducer['nextPublication']>, { failure: unknown }>;
  const publicationIssue: PublicationFailure['failure']['issue'] = diagnostic;
  type ValidationFailure = Extract<CommitResult, { status: 'rejected' }>;
  const frameIssue: ValidationFailure['issue'] = diagnostic;
  new SnapshotDataError(diagnostic.code, diagnostic.path ?? '$', diagnostic.message);
  // @ts-expect-error Snapshot routing metadata is not part of the public Issue.
  coordinator.failure?.snapshotId;

  const captured: SnapshotPrepareIssue = captureSnapshotPrepareIssue(diagnostic);
  // @ts-expect-error Only captured diagnostics have a code allowed on the producer wire.
  const uncaptured: SnapshotPrepareIssue = diagnostic;
  return { coordinatorIssue, publicationIssue, frameIssue, captured, uncaptured };
}
export function declarationCategory(result: ToolParameterCompileResult) {
  if (result.ok) return 'accepted';
  const code = result.issue.code;
  switch (code) {
    case 'PARAMETER_DECLARATION_INVALID': return 'invalid';
    case 'PARAMETER_DECLARATION_UNSUPPORTED': return 'unsupported';
    case 'PARAMETER_DECLARATION_CAPACITY': return 'capacity';
  }
  const unreachable: never = code;
  return unreachable;
}
export function noHistoricalReceiptLookup(client: InstanceInteraction, turnId: string, invocationId: string) {
  // @ts-expect-error Historical receipt lookup has been retired.
  client.readReceipt({ turnId, invocationId });
}
export const invoke = (turn: Turn, request: Invocation) => turn.invoke(request);
export function noInstanceBypass(client: InstanceInteraction, request: Invocation) {
  // @ts-expect-error An instance cannot independently adopt or invoke.
  client.invoke(request);
}
export function describeRef(ref: RefDescriptor) {
  // @ts-expect-error Ordinary snapshot metadata does not expose private data.
  ref.value;
  return ref.valueSchema;
}
export function inspectObservation(sample: AppObservation) {
  // @ts-expect-error Snapshot metadata does not expose Context or handlers.
  sample.views[0].context;
  // @ts-expect-error A read-only observation has no independent release.
  sample.release();
  // @ts-expect-error A read-only observation has no public sample identity.
  sample.id;
  return sample.instanceId;
}
export function readInvocationResult(receipt: Receipt) {
  if (receipt.status === 'completed') return receipt.result;
  return receipt.issue;
}
export function unavailableAccess(issue: Issue, locator: ReceiptLocator) {
  // @ts-expect-error An unavailable direct result must identify the admitted operation.
  const hidden: InvokeResult = { status: 'unavailable', issue };
  const admitted: InvokeResult = { status: 'unavailable', issue, admitted: true, ...locator };
  // @ts-expect-error Confirmed admission requires its locator.
  const missingLocator: InvokeResult = { status: 'unavailable', issue, admitted: true };
  // @ts-expect-error A hidden result cannot include part of a locator.
  const leaked: InvokeResult = { status: 'unavailable', issue, invocationId: 'edit' };
  // @ts-expect-error Unavailable does not establish that an operation was refused.
  const refused: InvokeResult = { status: 'unavailable', issue, admitted: false };
  return { hidden, admitted, missingLocator, leaked, refused };
}
export function originalInvocation(result: InvokeResult): string | undefined {
  if (result.status === 'unavailable' && result.admitted === true) return result.invocationId;
}
const result: ToolResult = { success: false, error: { code: 'PARTIAL', message: 'Application reports partial work' } };
const terminal: ViewToolInvocationTerminal = { status: 'completed', result };
const execute: ExecutionBinding['execute'] = ({ source }) => source.receiver.viewId
  ? terminal
  : { status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN', message: 'No verified return' } };
void execute;
