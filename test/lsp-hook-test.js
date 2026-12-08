/**
 * 用真实的 cpptools.exe 验证 spawn hook（LSP 帧改写）。
 *
 * 用法：
 *   node lsp-hook-test.js                # 装了 hook，客户端自称 Cursor
 *   USE_HOOK=0 node lsp-hook-test.js     # 不装 hook（对照组，应当被拒绝）
 *
 * 期望：装了 hook → 服务器不再发 license 提示，cpptools/initialize 不返回 shouldShutdown。
 */
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installSpawnHook } = require('../extension/lib/hostpatch');

const EXE = process.env.CPPTOOLS_EXE
    || path.join(os.homedir(), '.cursor', 'extensions', 'ms-vscode.cpptools-1.36.0', 'bin', 'cpptools.exe');
const BIN = path.dirname(EXE);
const USE_HOOK = process.env.USE_HOOK !== '0';
const CLIENT_NAME = process.env.CLIENT_NAME || 'Cursor';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 30000);

if (!fs.existsSync(EXE)) {
    console.error(`找不到 cpptools.exe: ${EXE}`);
    process.exit(2);
}

const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));
const storage = path.join(os.tmpdir(), 'cpptools-hooktest-' + Date.now());
fs.mkdirSync(storage, { recursive: true });

const hookLog = (m) => console.log('  [hook] ' + m);

if (USE_HOOK) {
    const state = installSpawnHook(hookLog);
    console.log(`hook installed (hits=${state.hits})`);
} else {
    console.log('hook DISABLED (control run)');
}

const child = cp.spawn(EXE, [], { cwd: BIN, stdio: ['pipe', 'pipe', 'pipe'] });
child.on('error', (e) => console.error('spawn error', e));

const notifications = [];
const pending = new Map();
let buffer = Buffer.alloc(0);

child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const header = buffer.subarray(0, headerEnd).toString('latin1');
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) { buffer = buffer.subarray(headerEnd + 4); continue; }
        const length = parseInt(m[1], 10);
        if (buffer.length < headerEnd + 4 + length) return;
        const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8');
        buffer = buffer.subarray(headerEnd + 4 + length);
        let msg;
        try { msg = JSON.parse(body); } catch { continue; }
        if (msg.method) notifications.push(msg);
        else if (msg.id !== undefined) {
            const resolver = pending.get(msg.id);
            if (resolver) { pending.delete(msg.id); resolver(msg); }
        }
    }
});

let stderrText = '';
child.stderr.on('data', (c) => { stderrText += c.toString(); });

function send(payload) {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    child.stdin.write(`Content-Length: ${data.length}\r\n\r\n`);
    child.stdin.write(data);
}

function request(id, method, params, timeout = TIMEOUT_MS) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => { pending.delete(id); resolve({ timeout: true }); }, timeout);
        pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
        send({ jsonrpc: '2.0', id, method, params });
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const init = await request(1, 'initialize', {
        processId: null,
        clientInfo: { name: CLIENT_NAME, version: '1.99.0' },
        locale: 'en',
        rootPath: null,
        rootUri: null,
        capabilities: {},
        initializationOptions: { loggingLevel: 4 },
        trace: 'off',
        workspaceFolders: null
    });

    const cppInit = await request(2, 'cpptools/initialize', {
        packageVersion: '1.36.0',
        extensionPath: path.dirname(BIN),
        databaseStoragePath: '',
        workspaceStoragePath: storage,
        cacheStoragePath: '',
        vcpkgRoot: '',
        intelliSenseCacheDisabled: true,
        caseSensitiveFileSupport: false,
        resetDatabase: false,
        edgeMessagesDirectory: path.join(BIN, 'messages', 'en'),
        localizedStrings: [],
        settings
    });

    await sleep(1200);

    const licenseMessages = notifications.filter((n) =>
        n.method === 'cpptools/showMessageWindow'
        || JSON.stringify(n.params || {}).includes('may be used only with Microsoft Visual Studio'));
    const telemetry = notifications.filter((n) => n.method === 'telemetry/event');
    const shouldShutdown = Boolean(cppInit && cppInit.result && cppInit.result.shouldShutdown);
    const capabilities = Boolean(init && init.result && init.result.capabilities);

    const summary = {
        clientInfoName: CLIENT_NAME,
        hook: USE_HOOK,
        initializeAnswered: capabilities,
        licenseBlocked: licenseMessages.length > 0,
        shouldShutdown,
        notifications: notifications.map((n) => n.method).slice(0, 12),
        telemetryEvents: telemetry.map((t) => (t.params && t.params.event) || '?').slice(0, 8)
    };

    console.log('\n==== RESULT ====');
    console.log(JSON.stringify(summary, null, 2));
    if (stderrText.trim()) {
        console.log('stderr:', stderrText.trim().slice(0, 400));
    }

    child.kill();
    setTimeout(() => process.exit(0), 300);
})().catch((e) => {
    console.error(e);
    try { child.kill(); } catch { /* ignore */ }
    process.exit(1);
});
