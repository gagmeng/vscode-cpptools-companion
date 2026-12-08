'use strict';

/**
 * 验证 spawn 层的服务器路径匹配在路径写法不一致时仍然命中。
 *
 * 背景：另有一台机器上报「无法直接重启」（追踪到的服务器为 0），而本机正常。
 * 差异只可能来自 extensionPath 的写法（符号链接 / 8.3 短路径 / \\?\ 前缀 /
 * 大小写 / 分隔符），使 path.dirname(command) 与扩展宿主给出的 bin 目录字符串
 * 不相等。这些用例固定住放宽后的行为。
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const {
    normalizeForMatch,
    matchesCpptoolsServer
} = require('../extension/lib/paths');

const extensionPath = 'C:\\Users\\someone\\.cursor\\extensions\\ms-vscode.cpptools-1.36.0';
const binDir = path.join(extensionPath, 'bin');
const server = path.join(binDir, 'cpptools.exe');

test('精确匹配 extensionPath 下的 bin 目录', () => {
    assert.equal(matchesCpptoolsServer(server, extensionPath), true);
    assert.equal(matchesCpptoolsServer(path.join(binDir, 'cpptools'), extensionPath), true);
});

test('扩展宿主给出的路径与实际启动路径写法不同也命中', () => {
    assert.equal(matchesCpptoolsServer(`\\\\?\\${server}`, extensionPath), true);
    assert.equal(matchesCpptoolsServer(server.replace(/\\/g, '/'), extensionPath), true);
    assert.equal(matchesCpptoolsServer(path.join(binDir, 'CPPTOOLS.EXE'), extensionPath), true);
});

test('拿不到 extensionPath 时按安装目录特征命中', () => {
    assert.equal(matchesCpptoolsServer(server, undefined), true);
    assert.equal(matchesCpptoolsServer(
        'C:\\Users\\x\\.cursor\\extensions\\ms-vscode.cpptools-1.99.9\\bin\\cpptools.exe', undefined), true);
});

test('无关命令不命中', () => {
    assert.equal(matchesCpptoolsServer('cpptools', extensionPath), false);
    assert.equal(matchesCpptoolsServer(path.join(binDir, 'cpptools-srv'), extensionPath), false);
    assert.equal(matchesCpptoolsServer(
        'C:\\Users\\x\\.cursor\\extensions\\other.extension\\bin\\cpptools.exe', extensionPath), false);
    assert.equal(matchesCpptoolsServer('', extensionPath), false);
});

test('路径归一化处理 \\?\ 前缀、斜杠与大小写', () => {
    assert.equal(normalizeForMatch(`\\\\?\\${binDir}`), normalizeForMatch(binDir));
    assert.equal(normalizeForMatch(binDir.replace(/\\/g, '/')), normalizeForMatch(binDir));
    assert.equal(normalizeForMatch(binDir.toUpperCase()), normalizeForMatch(binDir));
});
