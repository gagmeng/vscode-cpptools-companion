'use strict';

/**
 * killCpptoolsServersByImage 的兜底行为验证。
 *
 * 这是「本扩展晚于 cpptools 激活、此前没有任何 spawn 经过钩子」时唯一的
 * 恢复手段：按进程名结束 cpptools，让它判定崩溃并重建客户端，新的
 * spawn 才会经过钩子被改写。
 *
 * 这里不真的杀进程，只验证命令构造：目标必须是 cpptools 的四个可执行
 * 文件，且绝对不能是通配或范围过宽的匹配。
 */

const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { test } = require('node:test');
const { killCpptoolsServersByImage } = require('../extension/lib/hostpatch');

function capture(task) {
    const calls = [];
    const original = cp.execFile;
    cp.execFile = (file, args, options, callback) => {
        calls.push({ file, args });
        callback(null);
    };
    return Promise.resolve()
        .then(task)
        .finally(() => { cp.execFile = original; })
        .then(() => calls);
}

test('Windows 上按四个 cpptools 可执行文件名依次结束', async () => {
    const calls = await capture(() => killCpptoolsServersByImage());
    if (process.platform !== 'win32') {
        return;
    }
    assert.deepEqual(calls.map((call) => call.file), ['taskkill', 'taskkill', 'taskkill', 'taskkill']);
    assert.deepEqual(calls.map((call) => call.args), [
        ['/F', '/IM', 'cpptools.exe'],
        ['/F', '/IM', 'cpptools-srv.exe'],
        ['/F', '/IM', 'cpptools-srv2.exe'],
        ['/F', '/IM', 'cpptools-wordexp.exe']
    ]);
});

test('每个参数都是精确的 /IM 映像名，不含通配符', async () => {
    const calls = await capture(() => killCpptoolsServersByImage());
    for (const call of calls) {
        assert.equal(call.args.includes('/F'), true);
        assert.equal(call.args.includes('/IM'), true);
        assert.equal(/[*?]/.test(call.args.join(' ')), false);
    }
});

test('按顺序串行执行，前一条失败不影响后续', async () => {
    const calls = [];
    const original = cp.execFile;
    cp.execFile = (file, args, options, callback) => {
        calls.push(args.at(-1));
        // 模拟进程不存在：taskkill 返回非零退出码
        callback(new Error('not found'));
    };
    try {
        await killCpptoolsServersByImage();
    } finally {
        cp.execFile = original;
    }
    if (process.platform === 'win32') {
        assert.equal(calls.length, 4);
    }
});
