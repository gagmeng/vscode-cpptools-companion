'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension', 'extension.js'), 'utf8');
const extensionPath = path.resolve('official-cpptools');
const enabledFolder = { scheme: 'file', path: '/workspace/enabled' };
const disabledFolder = { scheme: 'file', path: '/workspace/disabled' };
const cppFile = { scheme: 'file', path: '/workspace/enabled/main.cpp' };
const disabledFile = { scheme: 'file', path: '/workspace/disabled/main.cpp' };
const looseFile = { scheme: 'file', path: '/loose/main.cpp' };
const restartCommand = 'cpptoolsCompanion.restartServer';
const statusCommand = 'cpptoolsCompanion.status';

function clock() {
    let now = 0;
    const timers = new Set();
    return {
        Date: class extends Date {
            constructor() { super(now); }
            static now() { return now; }
        },
        setInterval(callback, interval) {
            const timer = { callback, interval, due: now + interval };
            timers.add(timer);
            return timer;
        },
        clearInterval(timer) {
            timers.delete(timer);
        },
        tick(duration) {
            const end = now + duration;
            for (;;) {
                const next = [...timers].sort((left, right) => left.due - right.due)[0];
                if (!next || next.due > end) {
                    now = end;
                    return;
                }
                now = next.due;
                next.due += next.interval;
                next.callback();
            }
        },
        count: () => timers.size
    };
}

function start(options = {}) {
    const time = clock();
    const settings = { ...options.settings };
    const engine = new Map(options.engine);
    const moduleState = { hits: options.moduleHits ?? 0 };
    const spawnState = { hits: options.spawnHits ?? 0, servers: new Set(), ready: new Set() };
    const ext = {
        isActive: options.active ?? true,
        extensionPath,
        packageJSON: { main: './dist/main', version: '1.36.0' }
    };
    const commands = new Map();
    const executed = [];
    const logs = [];
    const warnings = [];
    const information = [];
    const spies = { enabled: [], installs: [], restarts: 0, byImage: 0, byImageResult: options.byImageResult ?? true };
    let configurationListener;
    const vscode = {
        env: { appName: 'Test Host' },
        extensions: {
            getExtension(id) { return id === 'ms-vscode.cpptools' && options.installed !== false ? ext : undefined; }
        },
        workspace: {
            workspaceFolders: (options.folders ?? []).map((uri) => ({ uri })),
            textDocuments: [...(options.documents ?? [])],
            getConfiguration(section, uri) {
                if (section === 'cpptoolsCompanion') {
                    return { get: (key, fallback) => settings[key] ?? fallback };
                }
                assert.equal(section, 'C_Cpp');
                return {
                    get: () => engine.get(uri?.path) ?? engine.get(undefined) ?? 'default',
                    async update(_key, value) {
                        engine.set(uri?.path, value);
                        // 复现 cpptools 的监听：值从 disabled 变成其它时重建客户端。
                        configurationListener?.({
                            affectsConfiguration: (name) => name === 'C_Cpp.intelliSenseEngine'
                        });
                    }
                };
            },
            onDidChangeConfiguration(listener) {
                configurationListener = listener;
                return { dispose: () => { configurationListener = undefined; } };
            }
        },
        window: {
            createOutputChannel: () => ({ appendLine: (line) => logs.push(line), show() {}, dispose() {} }),
            showWarningMessage: (message) => new Promise((resolve) => warnings.push({ message, resolve })),
            showInformationMessage: async (message) => { information.push(message); }
        },
        commands: {
            registerCommand(name, callback) {
                commands.set(name, callback);
                return { dispose: () => commands.delete(name) };
            },
            executeCommand: async (name) => { executed.push(name); }
        }
    };
    const hostpatch = {
        setEnabled: (value) => spies.enabled.push(value),
        installModuleHook(_log, matches) {
            spies.installs.push({ type: 'module', matches });
            return moduleState;
        },
        installSpawnHook(_log, matches) {
            spies.installs.push({ type: 'spawn', matches });
            return spawnState;
        },
        restartTrackedServers(state) {
            assert.equal(state, spawnState);
            spies.restarts++;
            return state.servers.size;
        },
        killCpptoolsServersByImage() {
            spies.byImage++;
            return Promise.resolve(spies.byImageResult);
        }
    };
    const module = { exports: {} };
    const mockFs = { statSync() { throw new Error('log file missing'); }, appendFileSync() {} };
    const imports = new Map([['fs', mockFs], ['os', os], ['path', path], ['vscode', vscode],
        ['./lib/hostpatch', hostpatch], ['./lib/paths', require('../extension/lib/paths')]]);
    vm.runInNewContext(source, {
        ...time, module, process,
        require: (id) => imports.get(id)
    });
    const context = { extension: { packageJSON: { version: '1.0.0' } }, subscriptions: [] };
    module.exports.activate(context);

    return {
        time, ext, vscode, spawnState, warnings, information, logs, executed, spies,
        command: (name) => commands.get(name)(),
        configure(values) {
            Object.assign(settings, values);
            configurationListener({ affectsConfiguration: (section) => section === 'cpptoolsCompanion' });
        },
        setEngine(uri, value) {
            engine.set(uri?.path, value);
            configurationListener({ affectsConfiguration: (section) => section === 'C_Cpp.intelliSenseEngine' });
        },
        dispose() {
            module.exports.deactivate();
            for (const subscription of context.subscriptions) {
                subscription.dispose();
            }
        }
    };
}

test('manual restart falls back to killing by image name when nothing is tracked', () => {
    const app = start({ folders: [disabledFolder, enabledFolder], engine: [[disabledFolder.path, 'disabled']] });
    app.command(restartCommand);
    assert.equal(app.information.length, 0);
    assert.equal(app.spies.byImage, 1);
    assert.equal(app.warnings.length, 0);
    assert.ok(app.logs.some((line) => line.includes('按进程名结束 cpptools')));
});

test('manual restart respects disabled folders and recognizes an enabled loose C++ file', () => {
    const app = start({
        folders: [disabledFolder],
        engine: [[disabledFolder.path, 'disabled'], [disabledFile.path, 'disabled']],
        documents: [{ uri: disabledFile, languageId: 'cpp' }]
    });
    app.command(restartCommand);
    assert.equal(app.information.length, 1);
    assert.equal(app.spies.byImage, 0);
    app.vscode.workspace.textDocuments.push({ uri: looseFile, languageId: 'c' });
    app.command(restartCommand);
    assert.equal(app.spies.byImage, 1);
});

test('auto recovery waits for activation and a supported document with IntelliSense enabled', () => {
    const app = start({
        active: false,
        folders: [disabledFolder, enabledFolder],
        engine: [[disabledFolder.path, 'disabled'], [disabledFile.path, 'disabled']],
        documents: [{ uri: disabledFile, languageId: 'cpp' }, { uri: { scheme: 'untitled' }, languageId: 'cpp' }]
    });
    app.time.tick(10000);
    app.ext.isActive = true;
    app.time.tick(10000);
    assert.equal(app.warnings.length, 0);
    app.vscode.workspace.textDocuments.push({ uri: cppFile, languageId: 'cpp' });
    app.time.tick(8999);
    assert.equal(app.warnings.length, 0);
    assert.equal(app.spies.restarts, 0);
    app.time.tick(1);
    // 自动恢复在没有追踪到服务器时按进程名兜底，然后等待新的握手。
    assert.equal(app.spies.restarts, 1);
    assert.equal(app.spies.byImage, 1);
    app.time.tick(15000);
    assert.equal(app.warnings.length, 1);
});

test('a tracked starting process gets the watch window despite historic hook hits', () => {
    const app = start({
        settings: { watchSeconds: 20 }, moduleHits: 4, spawnHits: 3,
        documents: [{ uri: cppFile, languageId: 'cpp' }]
    });
    app.spawnState.servers.add({});
    app.time.tick(19999);
    assert.equal(app.spies.restarts, 0);
    app.time.tick(1);
    assert.equal(app.spies.restarts, 1);
});

test('a live accepted handshake stops automatic recovery and appears in status', async () => {
    const app = start({ documents: [{ uri: cppFile, languageId: 'cpp' }] });
    const process = {};
    app.spawnState.servers.add(process);
    app.spawnState.ready.add(process);
    app.time.tick(90000);
    assert.equal(app.spies.restarts, 0);
    assert.equal(app.time.count(), 0);
    assert.match(await app.command(statusCommand), /当前已通过初始化握手的语言服务器: 1/);
});

test('restart waits for an accepted handshake from a new process and deduplicates commands', () => {
    const app = start();
    const current = {};
    const replacement = {};
    app.spawnState.servers.add(current);
    app.spawnState.ready.add(current);
    app.command(restartCommand);
    app.command(restartCommand);
    app.spawnState.servers.add(replacement);
    app.time.tick(8000);
    assert.equal(app.spies.restarts, 1);
    assert.equal(app.time.count(), 1);
    app.spawnState.ready.add(replacement);
    app.time.tick(500);
    assert.equal(app.time.count(), 0);
    assert.match(app.logs.at(-1), /新的语言服务器已通过初始化握手/);
    assert.equal(app.warnings.length, 0);
});

test('restart times out without a new accepted handshake and disabling cancels the reload action', async () => {
    const app = start({ spawnHits: 1 });
    app.spawnState.servers.add({});
    app.command(restartCommand);
    app.spawnState.servers.add({});
    app.time.tick(14999);
    assert.equal(app.warnings.length, 0);
    app.time.tick(1);
    assert.equal(app.warnings.length, 1);
    app.configure({ enabled: false });
    app.warnings[0].resolve('重载窗口');
    await new Promise(setImmediate);
    assert.deepEqual(app.executed, []);
    assert.equal(app.time.count(), 0);
});

test('a late successful handshake invalidates a displayed reload prompt', async () => {
    const app = start();
    app.spawnState.servers.add({});
    app.command(restartCommand);
    app.time.tick(15000);
    assert.equal(app.warnings.length, 1);
    const replacement = {};
    app.spawnState.servers.add(replacement);
    app.spawnState.ready.add(replacement);
    app.warnings[0].resolve('重载窗口');
    await new Promise(setImmediate);
    assert.deepEqual(app.executed, []);
});

test('automatic recovery cancels once the last qualifying document closes', () => {
    const app = start({
        settings: { watchSeconds: 10 },
        folders: [enabledFolder, disabledFolder],
        documents: [{ uri: cppFile, languageId: 'cpp' }]
    });
    app.spawnState.servers.add({});
    app.time.tick(10000);
    assert.equal(app.spies.restarts, 1);
    app.vscode.workspace.textDocuments.length = 0;
    app.time.tick(15000);
    assert.equal(app.warnings.length, 0);
    assert.equal(app.time.count(), 0);
});

test('enable installs hooks with production path filters and deactivation clears the watch', () => {
    const app = start({ settings: { enabled: false } });
    assert.deepEqual(app.spies.installs, []);
    app.configure({ enabled: true });
    assert.equal(app.time.count(), 1);
    const [{ matches: moduleMatches }, { matches: spawnMatches }] = app.spies.installs;
    assert.equal(moduleMatches(path.join(extensionPath, 'dist', 'main.js')), true);
    assert.equal(moduleMatches(path.join(extensionPath, 'other', 'main.js')), false);
    assert.equal(spawnMatches(path.join(extensionPath, 'bin', 'cpptools')), true);
    assert.equal(spawnMatches(path.join(extensionPath, 'other', 'cpptools')), false);
    assert.equal(spawnMatches('cpptools'), false);
    app.dispose();
    assert.equal(app.time.count(), 0);
    assert.deepEqual(app.spies.enabled, [false, true, false]);
});
