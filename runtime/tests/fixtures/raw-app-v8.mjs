import assert from 'node:assert/strict';
import examples from './app-protocol-v8-vectors.json' with { type: 'json' };

export default {
    app_name: 'protocol_baseline',
    connect(send) {
        let appId, instanceId;
        let entered = 0;
        return request => {
            if (request.type === 'hello') {
                assert.equal(request.protocol, examples.hello.protocol);
                assert.equal(request.major, examples.hello.major);
                send({ type: 'hello', ...examples.hello, capabilities: [examples.unknownOptional], requires: [] });
                return;
            }
            if (request.type === 'initialize') {
                ({ appId, instanceId } = request);
                assert.deepEqual(request.capabilities, []);
            }
            const reply = { type: 'reply', id: request.id, appId, instanceId };
            switch (request.type) {
                case 'initialize': send({ ...reply, status: 'ready' }); break;
                case 'open': send({ ...reply, status: 'done', viewTypes: examples.viewTypes, frame: examples.frame }); break;
                case 'observe': send({ ...reply, status: 'done', frame: examples.frame }); break;
                case 'invoke':
                    assert.equal(request.appId, appId);
                    assert.equal(request.instanceId, instanceId);
                    assert.equal(request.operation, 'tool');
                    assert.equal(request.viewId, 'work');
                    assert.equal(request.viewInstanceId, 'm:2');
                    assert.equal(request.tool, 'touch');
                    assert.deepEqual({ ...request.input }, {});
                    assert.deepEqual({ ...request.context }, {});
                    send({ ...reply, status: 'tool', terminal: { status: 'completed', result: { success: true, data: { entered: ++entered } } } });
                    break;
                case 'stop': send({ ...reply, status: 'done' }); break;
                case 'close': send({ ...reply, status: 'done', cleanup: { status: 'completed' } }); break;
                default: assert.fail('Unexpected v7 request type ' + request.type);
            }
        };
    },
};
