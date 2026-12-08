'use strict';

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { after, test } = require('node:test');
const { installSpawnHook } = require('../extension/lib/hostpatch');

const originalSpawn = cp.spawn;
const children = [];
cp.spawn = () => {
    const child = new EventEmitter();
    child.pid = children.length + 1;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    children.push(child);
    return child;
};
const state = installSpawnHook();
after(() => {
    cp.spawn = originalSpawn;
    delete cp.__cpptoolsCompanionSpawn;
});

function frame(message) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

function send(child, chunk) {
    return new Promise((resolve, reject) => {
        child.stdin.write(chunk, (error) => error ? reject(error) : resolve());
    });
}

function spawnServer(t) {
    const child = cp.spawn('cpptools');
    const stdoutEmit = child.stdout.emit;
    t.after(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.emit('exit', 0, null);
    });
    assert.equal(child.stdout.listenerCount('data'), 0);
    assert.equal(child.stdout.readableFlowing, null);
    return { child, stdoutEmit };
}

function assertObserverStopped(child) {
    assert.equal(Object.hasOwn(child.stdout, 'emit'), false);
}

test('only the matching accepted response marks the child ready', async (t) => {
    const { child, stdoutEmit } = spawnServer(t);
    const standardRequest = frame({ id: 1, method: 'initialize', params: { clientInfo: {} } });
    const cpptoolsRequest = frame({ id: '部署-2', method: 'cpptools/initialize', params: {} });
    const outgoing = Buffer.concat([standardRequest, cpptoolsRequest]);
    for (const byte of outgoing) {
        await send(child, Buffer.from([byte]));
    }
    assert.equal(state.initialized.has(child), true);

    const otherMessages = Buffer.concat([
        frame({ id: 1, result: { capabilities: {} } }),
        frame({ id: 2, result: {} }),
        frame({ id: '部署-2', method: 'cpptools/serverRequest' })
    ]);
    child.stdout.write(otherMessages);
    assert.deepEqual(child.stdout.read(), otherMessages);
    assert.equal(state.ready.has(child), false);

    const response = frame({ id: '部署-2', result: { shouldShutdown: false } });
    const tail = frame({ method: 'cpptools/notification', params: { value: '状态' } });
    child.stdout.write(response.subarray(0, 18));
    assert.deepEqual(child.stdout.read(), response.subarray(0, 18));
    assert.equal(state.ready.has(child), false);
    const remainder = Buffer.concat([response.subarray(18), tail]);
    child.stdout.write(remainder);
    assert.deepEqual(child.stdout.read(), remainder);
    assert.equal(state.ready.has(child), true);
    assert.notEqual(child.stdout.emit, stdoutEmit);
    assertObserverStopped(child);

    child.emit('exit', 0, null);
    assert.equal(state.ready.has(child), false);
    assert.equal(state.servers.has(child), false);
});

test('an accepted result without shouldShutdown works with a flowing consumer', async (t) => {
    const { child } = spawnServer(t);
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    await send(child, frame({ id: 0, method: 'cpptools/initialize' }));
    const reply = frame({ id: 0, result: {} });
    child.stdout.write(reply);
    assert.deepEqual(Buffer.concat(chunks), reply);
    assert.equal(state.ready.has(child), true);
    assertObserverStopped(child);
});

test('initialization is tracked independently when children reuse a request ID', async (t) => {
    const { child: first } = spawnServer(t);
    const { child: second } = spawnServer(t);
    const request = frame({ id: 1, method: 'cpptools/initialize' });
    await send(first, request);
    await send(second, request);

    first.stdout.write(frame({ id: 1, result: {} }));
    first.stdout.read();
    assert.equal(state.ready.has(first), true);
    assert.equal(state.ready.has(second), false);

    second.stdout.write(frame({ id: 1, result: { shouldShutdown: true } }));
    second.stdout.read();
    assert.equal(state.ready.has(first), true);
    assert.equal(state.ready.has(second), false);
});

for (const [description, outcome] of [
    ['shutdown', { result: { shouldShutdown: true } }],
    ['invalid shutdown field', { result: { shouldShutdown: 'false' } }],
    ['JSON-RPC error', { error: { code: -32603, message: 'Initialization failed' } }],
    ['invalid result shape', { result: [] }],
    ['invalid JSON-RPC version', { jsonrpc: '1.0', result: {} }]
]) {
    test(`a response with ${description} stops observation`, async (t) => {
        const { child } = spawnServer(t);
        await send(child, frame({ id: 2, method: 'cpptools/initialize' }));
        const replies = Buffer.concat([frame({ id: 2, ...outcome }), frame({ id: 2, result: {} })]);
        child.stdout.write(replies);
        assert.deepEqual(child.stdout.read(), replies);
        assert.equal(state.ready.has(child), false);
        assertObserverStopped(child);
    });
}

test('an oversized header stops observation while preserving stdout', async (t) => {
    const { child } = spawnServer(t);
    await send(child, frame({ id: 2, method: 'cpptools/initialize' }));
    const header = Buffer.alloc(8196, 65);
    child.stdout.write(header);
    assert.deepEqual(child.stdout.read(), header);
    assert.equal(state.ready.has(child), false);
    assertObserverStopped(child);
});

test('an oversized declared body stops observation before allocation', async (t) => {
    const { child } = spawnServer(t);
    await send(child, frame({ id: 2, method: 'cpptools/initialize' }));
    const header = Buffer.from('Content-Length: 16777217\r\n\r\n');
    child.stdout.write(header);
    assert.deepEqual(child.stdout.read(), header);
    assert.equal(state.ready.has(child), false);
    assertObserverStopped(child);
});

test('a child process error stops observation and reaches the original listener', async (t) => {
    const { child } = spawnServer(t);
    await send(child, frame({ id: 2, method: 'cpptools/initialize' }));
    const processError = new Error('Child process error');
    let received;
    child.on('error', (error) => { received = error; });
    child.emit('error', processError);
    assert.equal(received, processError);
    assert.equal(state.ready.has(child), false);
    assertObserverStopped(child);
});
