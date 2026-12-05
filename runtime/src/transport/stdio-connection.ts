import { checkWireJson, type CancellationSignal, type Issue } from '@aotui/core';
import { types } from 'node:util';
import type { StdioOptions } from '../stdio-api.js';
import { scanStrictJsonLine } from './strict-jsonl.js';
import { maxRequestBytes } from './stdio-request.js';
import { WORKER_MESSAGE_LIMITS } from './worker-message-capture.js';

const MiB = 1024 * 1024;
export const stdioLimits = Object.freeze({
    ordinary: 24, refused: 4, control: 4,
    inputBytes: 2 * MiB, requestBytes: 64 * MiB, controlBytes: 64 * 1024,
    outputBytes: 64 * MiB, outputFrames: 64,
    progressMs: 30_000, finalMs: 30_000,
});
export type StdioLimits = Readonly<Record<keyof typeof stdioLimits, number>>;
type Id = string | number;
type Slot = 'ordinary' | 'control' | 'refused';
type Payload = { result: unknown } | { error: Issue };
export type StdioNotifyMeta = Readonly<{ appId: string; instanceId: string; coalescable: boolean }>;
type Frame = Readonly<{ line: string; bytes: number; response: boolean; signal?: StdioNotifyMeta; delivered: () => void }>;
const controls = new Set(['releaseTurn', 'closeApp', 'shutdown']);
const queries = new Set(['desktop', 'listApps', 'getRunningApp', 'preview', 'presentTurn', 'inspectRef', 'readRefs']);
const invalid = { code: 'INVALID_REQUEST', message: 'Provide a string or exact safe integer request id.' };
const duplicate = { code: 'REQUEST_ID_IN_USE', message: 'Provide a different id for each in-flight request.' };
const tooLong = (limit: number, observed: number) => ({ code: 'REQUEST_CAPACITY', message: `A request may use at most ${limit} bytes of UTF-8 JSON (received >= ${observed} bytes). Shrink the request payload.` });
const emptyBuffer = Buffer.alloc(0);

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

export function createStdioConnection(
    { input, output, signal }: Pick<StdioOptions, 'input' | 'output' | 'signal'>,
    respond: (value: unknown) => Promise<Payload>,
    limits: StdioLimits,
) {
    const cancellation = new AbortController();
    const inputClosed = deferred();
    const closed = deferred();
    const requests = new Set<Id>();
    const slots = { ordinary: 0, refused: 0, control: 0 };
    let occupied = 0, requestBytes = 0, controlBytes = 0;
    let started = false, sealed = false, ended = false, detached = false;

    // At a paused line boundary, only the current line and a bounded detached suffix survive.
    let partial = emptyBuffer, length = 0, oversized = false, oversizedBytes = 0, oversizedLimit = 0, lineReady = false;
    let tail: Buffer | undefined;
    let retryScheduled = false;

    const reservedResponses = limits.ordinary + limits.refused + limits.control;
    const maxNonResponses = Math.max(0, limits.outputFrames - reservedResponses);
    const queue: Frame[] = [];
    let writing: Frame | undefined;
    let queuedBytes = 0;
    let nonResponseFrames = 0;
    let waitingDrain = false, drainCount = 0, writeScheduled = false;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let finalTimer: ReturnType<typeof setTimeout> | undefined;

    function detach() {
        if (detached) return;
        detached = true;
        clearTimeout(progressTimer);
        clearTimeout(finalTimer);
        input.off('data', read);
        input.off('end', eof);
        input.off('error', abort);
        input.off('close', inputClose);
        output.off('error', abort);
        output.off('finish', abort);
        output.off('close', abort);
        output.off('drain', drain);
        signal?.removeEventListener('abort', abort);
        if (started) input.pause();
    }

    function finishIfDrained() {
        if (!sealed || occupied || writing || queue.length) return;
        detach();
        closed.resolve();
    }

    function startFinalDeadline() {
        if (finalTimer === undefined && !detached) finalTimer = setTimeout(abort, limits.finalMs);
    }

    function seal() {
        if (sealed) return;
        sealed = true;
        input.off('data', read);
        if (started) input.pause();
        tail = undefined;
        partial = emptyBuffer;
        inputClosed.resolve();
        startFinalDeadline();
        finishIfDrained();
    }

    function abort() {
        if (detached) return;
        cancellation.abort();
        seal();
        detach();
        writing = undefined;
        queue.length = 0;
        queuedBytes = 0;
        nonResponseFrames = 0;
        requests.clear();
        closed.resolve();
    }

    function updateProgress(advanced: boolean) {
        if (advanced || !writing && !waitingDrain) {
            clearTimeout(progressTimer);
            progressTimer = undefined;
        }
        if (!detached && (writing || waitingDrain) && progressTimer === undefined)
            progressTimer = setTimeout(abort, limits.progressMs);
    }

    function scheduleWrite() {
        if (detached || writeScheduled || writing || waitingDrain || !queue.length) return;
        writeScheduled = true;
        queueMicrotask(() => {
            writeScheduled = false;
            if (detached || writing || waitingDrain) return;
            const frame = queue.shift();
            if (!frame) return;
            const before = drainCount;
            writing = frame;
            try {
                const ready = output.write(frame.line, cause => {
                    if (writing !== frame || detached) return;
                    if (cause) { abort(); return; }
                    writing = undefined;
                    queuedBytes -= frame.bytes;
                    if (!frame.response) nonResponseFrames--;
                    frame.delivered();
                    updateProgress(true);
                    finishIfDrained();
                    scheduleWrite();
                });
                if (!ready && drainCount === before) waitingDrain = true;
                updateProgress(false);
            } catch { abort(); }
        });
    }

    function drain() {
        drainCount++;
        if (!waitingDrain) return;
        waitingDrain = false;
        updateProgress(true);
        scheduleWrite();
    }

    function findCoalescable(signal: StdioNotifyMeta): number {
        for (let index = queue.length - 1; index >= 0; index--) {
            const candidate = queue[index]!.signal;
            if (!candidate || candidate.appId !== signal.appId || candidate.instanceId !== signal.instanceId) continue;
            return candidate.coalescable ? index : -1;
        }
        return -1;
    }

    function enqueue(value: unknown, response: boolean, delivered = () => {}, signal?: StdioNotifyMeta): boolean {
        if (detached || cancellation.signal.aborted) return false;
        const replaceIndex = !response && signal?.coalescable ? findCoalescable(signal) : -1;
        if (replaceIndex >= 0) {
            const previous = queue[replaceIndex]!;
            const available = limits.outputBytes - (queuedBytes - previous.bytes);
            if (available <= 1) return false;
            try {
                checkWireJson(value, { ...WORKER_MESSAGE_LIMITS, maxCanonicalBytes: available - 1 });
                const line = JSON.stringify(value) + '\n';
                const bytes = Buffer.byteLength(line);
                if (bytes > available) return false;
                queuedBytes += bytes - previous.bytes;
                queue[replaceIndex] = { line, bytes, response: false, signal, delivered };
                scheduleWrite();
                return true;
            } catch { return false; }
        }
        if (queue.length + Number(writing !== undefined) >= limits.outputFrames) return false;
        if (!response && nonResponseFrames >= maxNonResponses) return false;
        const available = limits.outputBytes - queuedBytes;
        if (available <= 1) return false;
        try {
            checkWireJson(value, { ...WORKER_MESSAGE_LIMITS, maxCanonicalBytes: available - 1 });
            const line = JSON.stringify(value) + '\n';
            const bytes = Buffer.byteLength(line);
            if (bytes > available) return false;
            queuedBytes += bytes;
            if (!response) nonResponseFrames++;
            queue.push({ line, bytes, response, ...(signal === undefined ? {} : { signal }), delivered });
            scheduleWrite();
            return true;
        } catch { return false; }
    }

    function deliverResponse(id: Id | null, payload: Payload, delivered: () => void, method?: string) {
        if (detached) return;
        if (enqueue({ id, ...payload }, true, delivered)) return;
        if ('error' in payload || method && queries.has(method)) {
            const activeFrames = queue.length + Number(writing !== undefined);
            const reason = activeFrames >= limits.outputFrames
                ? `The response exceeds the connection delivery frame queue (${activeFrames}/${limits.outputFrames} frames queued). Drain output or wait for responses to flush.`
                : `The response exceeds the connection delivery byte budget (${limits.outputBytes - queuedBytes} B available of ${limits.outputBytes} B output buffer). Drain output or request smaller data.`;
            if (enqueue({ id, error: { code: 'RESPONSE_CAPACITY', message: reason } }, true, delivered)) return;
        }
        abort();
    }

    function retry() {
        if (retryScheduled || sealed || !lineReady && !ended) return;
        retryScheduled = true;
        queueMicrotask(() => {
            retryScheduled = false;
            if (sealed || !consumeReady()) return;
            const remainder = tail;
            tail = undefined;
            if (remainder) feed(remainder);
            if (lineReady || sealed) return;
            if (ended) finishEof();
            else input.resume();
        });
    }

    function reserve(slot: Slot, id: Id | null, bytes: number) {
        slots[slot]++;
        occupied++;
        if (id !== null) requests.add(id);
        if (slot === 'ordinary') requestBytes += bytes;
        if (slot === 'control') controlBytes += bytes;
        return () => {
            slots[slot]--;
            occupied--;
            if (id !== null) requests.delete(id);
            if (slot === 'ordinary') requestBytes -= bytes;
            if (slot === 'control') controlBytes -= bytes;
            retry();
        };
    }

    function consumeReady(): boolean {
        if (!lineReady) return true;
        const scan = oversized ? undefined :
            scanStrictJsonLine(partial.subarray(0, length), { ...WORKER_MESSAGE_LIMITS, maxLineBytes: maxRequestBytes }, { stdioMode: true });
        let id = scan?.id ?? null;
        let fault: Issue | undefined = scan ? scan.ok ? id === null ? invalid : undefined : scan : tooLong(oversizedLimit || Math.min(limits.inputBytes, maxRequestBytes), oversizedBytes);
        if (id !== null && requests.has(id)) {
            id = null;
            fault = duplicate;
        }
        const work = scan?.ok ? scan.approxBytes : 0;
        const method = scan?.ok ? scan.method : undefined;
        const eligible = !fault && method !== undefined && controls.has(method) ? 'control' : 'ordinary';
        const room = eligible === 'control' ? limits.controlBytes - controlBytes : limits.requestBytes - requestBytes;
        const slot = !fault && work <= room && slots[eligible] < limits[eligible] ? eligible : 'refused';
        if (slots[slot] >= limits[slot]) return false;
        const delivered = reserve(slot, id, slot === 'refused' ? 0 : work);
        lineReady = false;
        oversized = false;
        oversizedBytes = 0;
        oversizedLimit = 0;
        length = 0;
        if (slot === 'refused' || !scan?.ok) {
            const detail = fault ?? {
                code: 'REQUEST_CAPACITY',
                message: slots[eligible] >= limits[eligible]
                    ? `The connection has no ${eligible} request slots available (${slots[eligible]}/${limits[eligible]}). Wait for in-flight requests to finish.`
                    : `The connection ${eligible} request byte budget is exceeded (${work} approx B required, ${room} approx B available of ${eligible === 'control' ? limits.controlBytes : limits.requestBytes} B limit). Wait for in-flight requests to finish.`,
            };
            deliverResponse(id, { error: { code: detail.code, message: detail.message } }, delivered);
        } else {
            const request = scan.parse();
            void Promise.resolve().then(async () => {
                if (detached) return;
                deliverResponse(id, await respond(request), delivered, method);
            }).catch(abort);
        }
        return true;
    }

    function append(chunk: Buffer, start: number, end: number) {
        if (oversized) return;
        const total = length + end - start;
        const limit = Math.min(limits.inputBytes, maxRequestBytes);
        if (total > limit) {
            partial = emptyBuffer;
            length = 0;
            oversized = true;
            oversizedBytes = total;
            oversizedLimit = limit;
            return;
        }
        if (total > partial.length) {
            const buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(total, 256, partial.length * 2)));
            partial.copy(buffer, 0, 0, length);
            partial = buffer;
        }
        chunk.copy(partial, length, start, end);
        length = total;
    }

    function feed(chunk: Buffer) {
        for (let start = 0; start < chunk.length && !sealed;) {
            const newline = chunk.indexOf(10, start);
            append(chunk, start, newline === -1 ? chunk.length : newline);
            if (newline === -1) return;
            lineReady = true;
            start = newline + 1;
            if (consumeReady()) continue;
            if (chunk.length - start > limits.inputBytes - partial.length) { abort(); return; }
            tail = start < chunk.length ? Buffer.from(chunk.subarray(start)) : undefined;
            input.pause();
            return;
        }
    }

    function read(value: Uint8Array) {
        if (sealed) return;
        if (!types.isUint8Array(value)) {
            if (!enqueue({ id: null, error: { code: 'INVALID_DATA', message: 'Use a readable stream of raw UTF-8 bytes.' } }, false)) abort();
            else seal();
            return;
        }
        // A Node Readable stops emitting data until a paused line has been admitted.
        if (lineReady) { abort(); return; }
        feed(Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }

    function finishEof() {
        if (tail || lineReady || sealed) return;
        if (length || oversized) {
            lineReady = true;
            if (!consumeReady()) return;
        }
        seal();
    }

    function eof() {
        if (ended || sealed) return;
        ended = true;
        startFinalDeadline();
        finishEof();
    }

    function inputClose() {
        if (!ended && !sealed) abort();
    }

    input.on('error', abort);
    input.once('end', eof);
    input.once('close', inputClose);
    output.on('error', abort);
    output.on('drain', drain);
    output.once('close', abort);
    output.once('finish', abort);
    signal?.addEventListener('abort', abort, { once: true });

    return {
        signal: cancellation.signal as CancellationSignal,
        inputClosed: inputClosed.promise,
        closed: closed.promise,
        start() {
            if (signal?.aborted || input.destroyed && !input.readableEnded || output.destroyed || output.writableEnded) abort();
            else if (input.readableEnded) eof();
            if (sealed) return;
            started = true;
            input.on('data', read);
        },
        seal,
        abort,
        notify(frame: unknown, signal?: StdioNotifyMeta) {
            if (!sealed && !enqueue(frame, false, () => {}, signal)) abort();
        },
    };
}
