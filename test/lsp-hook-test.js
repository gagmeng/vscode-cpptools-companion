/**
 * 用真实的 cpptools.exe 验证 spawn hook（LSP 帧改写）。
 *
 * 用法：
 *   node lsp-hook-test.js                # 装了 hook，客户端自称 Cursor
 *   USE_HOOK=0 node lsp-hook-test.js     # 不装 hook（对照组，应当被拒绝）
 *
 * 两次握手成功，并且 license 提示与 shouldShutdown 均符合当前模式时，退出码为 0。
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

const hookLog = (m) => console.log('  [hook] ' + m);

if (USE_HOOK) {
    const state = installSpawnHook(hookLog);
    console.log(`hook installed (hits=${state.hits})`);
} else {
    console.log('hook DISABLED (control run)');
}

function createConnection(child) {
    const notifications = [];
    const pending = new Map();
    let buffer = Buffer.alloc(0);
    let transportError;

    function fail(error) {
        transportError ||= error;
        for (const complete of pending.values()) {
            complete(transportError);
        }
    }

    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.once('close', (code, signal) => {
        fail(new Error(`cpptools 进程已关闭（${signal || `退出码 ${code}`}）`));
    });
    child.stdout.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
            const headerEnd = buffer.indexOf('\r\n\r\n');
            if (headerEnd < 0) return;
            const header = buffer.subarray(0, headerEnd).toString('latin1');
            const match = /content-length:\s*(\d+)/i.exec(header);
            if (!match) {
                fail(new Error('cpptools 返回的 LSP 帧缺少 Content-Length'));
                return;
            }
            const end = headerEnd + 4 + Number(match[1]);
            if (buffer.length < end) return;
            const body = buffer.subarray(headerEnd + 4, end).toString('utf8');
            buffer = buffer.subarray(end);
            let message;
            try {
                message = JSON.parse(body);
            } catch {
                fail(new Error('cpptools 返回的 LSP 帧包含无效 JSON'));
                return;
            }
            if (message?.method) {
                notifications.push(message);
            } else if (message?.id !== undefined && pending.has(message.id)) {
                pending.get(message.id)(null, message);
            }
        }
    });

    function request(id, method, params) {
        if (transportError) {
            return Promise.reject(transportError);
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                complete(new Error(`${method} 请求超时（${TIMEOUT_MS} ms）`));
            }, TIMEOUT_MS);
            function complete(error, message) {
                clearTimeout(timer);
                pending.delete(id);
                if (error) {
                    reject(error);
                } else if (message.jsonrpc !== '2.0' || message.error !== undefined
                    || !message.result || typeof message.result !== 'object' || Array.isArray(message.result)) {
                    reject(new Error(`${method} 返回无效结果：${JSON.stringify(message)}`));
                } else {
                    resolve(message.result);
                }
            }
            pending.set(id, complete);
            const data = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8');
            try {
                child.stdin.write(`Content-Length: ${data.length}\r\n\r\n`);
                child.stdin.write(data);
            } catch (error) {
                complete(error);
            }
        });
    }

    return { notifications, request };
}

function isLicenseMessage(notification) {
    const params = JSON.stringify(notification.params || {});
    return params.includes('may be used only with Microsoft Visual Studio')
        || (notification.method === 'cpptools/showMessageWindow' && /"stringId":(?:"316"|316)[,}]/.test(params));
}

async function runHandshake(child, settings, storage) {
    const { notifications, request } = createConnection(child);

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
    if (!init.capabilities || typeof init.capabilities !== 'object' || Array.isArray(init.capabilities)) {
        throw new Error('initialize 响应缺少 capabilities 对象');
    }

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

    await new Promise((resolve) => setTimeout(resolve, 1200));

    const licenseBlocked = notifications.some(isLicenseMessage);
    const shouldShutdown = cppInit.shouldShutdown === true;
    const serverRunning = child.exitCode === null && child.signalCode === null;
    const telemetry = notifications.filter((n) => n.method === 'telemetry/event');
    const summary = {
        clientInfoName: CLIENT_NAME,
        hook: USE_HOOK,
        initializeAnswered: true,
        licenseBlocked,
        shouldShutdown,
        serverRunning,
        notifications: notifications.map((n) => n.method).slice(0, 12),
        telemetryEvents: telemetry.map((t) => (t.params && t.params.event) || '?').slice(0, 8)
    };

    console.log('\n==== RESULT ====');
    console.log(JSON.stringify(summary, null, 2));
    if (cppInit.shouldShutdown !== undefined && typeof cppInit.shouldShutdown !== 'boolean') {
        throw new Error(`cpptools/initialize 返回无效的 shouldShutdown：${JSON.stringify(cppInit.shouldShutdown)}`);
    }
    if (USE_HOOK ? licenseBlocked || shouldShutdown || !serverRunning : !licenseBlocked || !shouldShutdown) {
        throw new Error(USE_HOOK
            ? '有 hook 时，语言服务器应保持运行，且没有许可证提示或退出请求'
            : '对照组应收到许可证提示与退出请求');
    }
    console.log('PASS');
}

async function main() {
    const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));
    const tempRoot = fs.realpathSync(os.tmpdir());
    const storage = fs.mkdtempSync(path.join(tempRoot, 'cpptools-hooktest-'));
    if (path.dirname(path.resolve(storage)) !== tempRoot) {
        throw new Error(`临时目录位置无效：${storage}`);
    }
    try {
        const child = cp.spawn(EXE, [], { cwd: BIN, stdio: ['pipe', 'pipe', 'pipe'] });
        const closed = new Promise((resolve) => child.once('close', resolve));
        let stderrText = '';
        child.stderr.on('data', (chunk) => {
            if (stderrText.length < 400) {
                stderrText += chunk.toString().slice(0, 400 - stderrText.length);
            }
        });
        try {
            await runHandshake(child, settings, storage);
        } finally {
            if (child.pid && child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
            await closed;
            if (stderrText.trim()) {
                console.log('stderr:', stderrText.trim());
            }
        }
    } finally {
        fs.rmSync(storage, { recursive: true, force: true, maxRetries: 3 });
    }
}

main().catch((error) => {
    console.error('FAIL:', error.message);
    process.exitCode = 1;
});
