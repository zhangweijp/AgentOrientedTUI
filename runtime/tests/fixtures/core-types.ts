import { SnapshotDataError, type AppObservation, type Invocation, type InvokeResult, type Issue, type Receipt, type ReceiptLocator, type RefDescriptor,
  type ToolParameterCompileResult, type ToolResult, type Turn } from '@aotui/core';
import { captureSnapshotPrepareIssue, commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator,
  validatePreparedSnapshot, type SnapshotDraftEnvelope,
  type SnapshotPrepareIssue, type ViewToolInvocationTerminal } from '@aotui/core/producer';
import { createSnapshotCore, type ExecutionBinding, type InstanceInteraction, type SnapshotStoreOptions } from '@aotui/core/host';
// @ts-expect-error The JSON copy budget reason is internal to Core.
import { JsonCopyLimitError } from '@aotui/core';
// @ts-expect-error A sample is adopted directly into a Turn.
import type { Observation, ObservationCandidate, ActiveTurn } from '@aotui/core';
// @ts-expect-error Snapshot diagnostics use the shared Issue type.
import type { SnapshotIssue } from '@aotui/core/host';
// @ts-expect-error The shared Issue uses a string code.
import type { SnapshotIssueCode } from '@aotui/core';
// @ts-expect-error A producer diagnostic uses the existing bound envelope and Issue.
import type { PreparedSnapshotFailure } from '@aotui/core/producer';
// @ts-expect-error Installing prepared frames is internal to Core.
import { commitPreparedFrame } from '@aotui/core/producer';
// @ts-expect-error A mount plan is available only within an atomic Core commit.
import { prepareMountedFrame } from '@aotui/core/producer';
const identity = { appId: 'notes', instanceId: 'limits-check' };
export const defaultLimits: SnapshotStoreOptions = { ...identity };
export const partialLimits: SnapshotStoreOptions = { ...identity, maxCurrentBytes: 64 * 1024, maxHeldSnapshotBytes: 256 * 1024 };
// @ts-expect-error The logical Frame limit was retired.
export const legacyLogicalBytes: SnapshotStoreOptions = { ...identity, limits: { maxSnapshotBytes: 1 } };
// @ts-expect-error Core only accepts actual resource limits.
export const legacyLimits: SnapshotStoreOptions = { ...identity, limits: { maxViews: 1 } };
// @ts-expect-error Held Snapshot count is not a resource limit.
export const legacySnapshotCount: SnapshotStoreOptions = { ...identity, maxHeldSnapshots: 1 };
// @ts-expect-error A hold's lifetime belongs to its owner.
export const legacyHoldCount: SnapshotStoreOptions = { ...identity, maxActiveHolds: 1 };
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
  const projection = new SemanticProjectionCoordinator({ identity: () => identity });
  const registry = createViewOwnedTools(identity.appId, identity.instanceId);
  registry.defineViewTypes([{ name: 'Guide', staticText: 'Guide' }]);
  const owner = {};
  const committed = commitAppFrame(projection, registry, () => ({ views: [{ owner, type: 'Guide' }] }));
  // @ts-expect-error The public coordinator cannot install caller-supplied snapshot identities.
  projection.commit(() => ({ views: [], refs: [], tools: [], accept() {} }));
  // @ts-expect-error The raw preparation method is private at runtime too.
  projection.prepare({ views: [], refs: [], tools: [] });
  // @ts-expect-error There is no independent delivery confirmation or sequence.
  projection.confirmsPublication({});
  // @ts-expect-error A registry cannot install openings independently of the frame.
  registry.prepareFrame([]);
  return committed.ok ? committed.viewId(owner) : committed.issue;
}
export function publicSnapshotIssues(coordinator: SemanticProjectionCoordinator, envelope: SnapshotDraftEnvelope, diagnostic: Issue) {
  const core = createSnapshotCore(defaultLimits);
  core.lifecycle.invalidatePublication(diagnostic);
  core.committer.rejectPrepared(envelope, diagnostic);
  core.committer.reportPrepareFailure({ ...envelope, issue: diagnostic });

  const coordinatorIssue: NonNullable<SemanticProjectionCoordinator['failure']> = diagnostic;
  type PublicationFailure = Extract<ReturnType<SemanticProjectionCoordinator['nextPublication']>, { failure: unknown }>;
  const publicationIssue: PublicationFailure['failure']['issue'] = diagnostic;
  type ValidationFailure = Extract<ReturnType<typeof validatePreparedSnapshot>, { ok: false }>;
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
export const readOriginal = (client: InstanceInteraction, invocationId: string) => client.readReceipt(invocationId);
export const invoke = (turn: Turn, request: Invocation) => turn.invoke(request);
export function noInstanceBypass(client: InstanceInteraction, request: Invocation) {
  // @ts-expect-error An instance cannot independently adopt or invoke.
  client.invoke(request);
}
export function describeRef(ref: RefDescriptor) {
  // @ts-expect-error Ordinary snapshot metadata does not expose private data.
  ref.target;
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
export function readReceipt(receipt: Receipt) {
  if (receipt.status === 'completed') return receipt.result;
  return receipt.issue;
}
export function unavailableAccess(issue: Issue, locator: ReceiptLocator) {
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
// @ts-expect-error The former Tool failure classification is retired.
const oldResult: ToolResult = { ...result, effects: 'none' };
const terminal: ViewToolInvocationTerminal = { status: 'completed', result };
// @ts-expect-error The former terminal field is retired.
const oldTerminal: ViewToolInvocationTerminal = { ...terminal, failureEffects: 'partial' };
const execute: ExecutionBinding['execute'] = ({ source }) => source.receiver.viewId
  ? terminal
  : { status: 'unknown', issue: { code: 'ACTION_OUTCOME_UNKNOWN', message: 'No verified return' } };
void [result, oldResult, oldTerminal, execute];
