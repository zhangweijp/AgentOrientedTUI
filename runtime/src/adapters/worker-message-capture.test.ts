import { describe, expect, it } from 'vitest';
import { captureExecutionReply, captureExecutionUpdate, readExecutionReply } from './worker-message-capture.js';

const reply = { type: 'reply', id: 'call', appId: 'app', instanceId: 'original', status: 'tool' };
describe('bounded execution reply capture', () => {
    it('detaches the complete valid result and preserves its business outcome', () => {
        const value = { ...reply, terminal: { status: 'completed', result: { success: false, error: { code: 'BUSINESS', message: 'Rejected' } } } };
        const parsed = captureExecutionReply(value, 'type');
        value.terminal.result.error.code = 'MODIFIED';
        expect(parsed).toMatchObject({ kind: 'reply', status: 'tool', terminal: {
            status: 'completed', result: { success: false, error: { code: 'BUSINESS' } },
        } });
        expect(Object.isFrozen(parsed)).toBe(true);
        expect(captureExecutionReply(parsed)).toBe(parsed);
    });
    it('rejects phase aliases, oversized terminal results, and exotic records', () => {
        for (const terminal of [
            { phase: 'entered-returned', result: { success: true } },
            { status: 'pending' },
            { status: 'completed', result: { success: true, data: { text: 'a'.repeat(521 * 1024) } } },
            { status: 'unknown', issue: { code: 'LOSS', get message() { throw new Error('Do not invoke'); } } },
        ]) expect(captureExecutionReply({ ...reply, terminal }, 'type')).toBeUndefined();
        expect(captureExecutionReply({ ...reply, terminal: { status: 'rejected', issue: { code: 'CLOSED', message: 'Closed' } },
            kind: 'reply' }, 'type')).toBeUndefined();
    });
    it('accepts only lightweight source-bound notifications', () => {
        const update = { type: 'update', appId: 'app', instanceId: 'original', reason: 'view_updated' };
        expect(captureExecutionUpdate(update, 'type')).toEqual({ kind: 'update', appId: 'app', instanceId: 'original', reason: 'view_updated' });
        expect(captureExecutionUpdate({ ...update, frame: {} }, 'type')).toBeUndefined();
    });
    it('retains a control reply correlation when its content fails delivery validation', () => {
        const control = { ...reply, id: 'sample', status: 'done', frame: { views: [] }, extra: true };
        expect(readExecutionReply(control, 'type')).toEqual({
            kind: 'waitFailed', id: 'sample', appId: 'app', instanceId: 'original',
        });
        expect(readExecutionReply({ ...control, id: undefined }, 'type')).toBeUndefined();
        expect(readExecutionReply({ ...reply, terminal: { status: 'pending' } }, 'type')).toBeUndefined();
    });
});
