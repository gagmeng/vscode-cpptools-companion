'use strict';
/**
 * cpptools 宿主名称修正 —— 运行时补丁核心
 *
 * 背景：ms-vscode.cpptools 的语言服务器（bin/cpptools.exe）在 LSP initialize 阶段
 * 只认 clientInfo.name ∈ {"Visual Studio Code", "Visual Studio Code - Insiders"}，
 * 其它宿主（Cursor / Windsurf / VSCodium …）会被判定为不允许的产品组合：
 * 服务器回 InitFailed + showMessageWindow(license_terms) + shouldShutdown=true，
 * 扩展随后停掉客户端，IntelliSense 不可用。
 *
 * 本模块提供两层拦截，都不修改磁盘上 cpptools 的任何文件：
 *   1) installModuleHook — 在 cpptools 的打包产物被 require 时，内存里改写
 *      clientInfo.name 的赋值（clientInfo: { name: vscode_1.env.appName }）。
 *   2) installSpawnHook — 在 child_process.spawn 返回的 ChildProcess 的 stdin 上
 *      加一个可写流代理，把发往服务器的第一帧 initialize 里的 clientInfo.name 改掉。
 *      这一层不依赖 cpptools 的源码形态，服务器重启后依然生效。
 */

const fs = require('fs');
const path = require('path');
const { errorMonitor } = require('events');
const { Writable } = require('stream');

const HOST_NAME = 'Visual Studio Code';
const SERVER_BASENAMES = new Set(['cpptools.exe', 'cpptools']);
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_INITIALIZE_BYTES = 16 * 1024 * 1024;
const MAX_DIAGNOSTIC_FILES = 5;   // 诊断日志最多记录几个「疑似但未匹配」的路径

/**
 * 运行时总开关。关闭后已安装的钩子立即变成透传（不卸载、不恢复原函数），
 * 扩展宿主进程结束前不会再改写任何东西；重新打开即恢复。
 */
let active = true;

function setEnabled(value) {
    active = value !== false;
    return active;
}

function isEnabled() {
    return active;
}

/* ------------------------------------------------------------------ utils */

function isCpptoolsServer(command) {
    if (typeof command !== 'string' || command.length === 0) {
        return false;
    }
    return SERVER_BASENAMES.has(path.basename(command.trim()).toLowerCase());
}

/**
 * 把路径统一成便于比较的形式：去掉 Windows 的 \\?\ 前缀、斜杠统一、大小写归一。
 * 仅用于诊断匹配，不用于访问文件。
 */
function normalizePathForMatch(value) {
    if (typeof value !== 'string') {
        return '';
    }
    let normalized = value.trim();
    if (normalized.startsWith('\\\\?\\')) {
        normalized = normalized.slice(4);
        // \\?\UNC\server\share → \\server\share
        if (/^UNC\\/i.test(normalized)) {
            normalized = `\\\\${normalized.slice(4)}`;
        }
    }
    return normalized.replace(/\//g, '\\').toLowerCase();
}

/** 路径是否落在某个已知的 cpptools 安装目录里（诊断用，与具体版本无关）。 */
function looksLikeCpptoolsPath(value) {
    return typeof value === 'string' && /[\\/]ms-vscode\.cpptools/i.test(value);
}

/** 把一段 LSP JSON 里的 initialize.clientInfo.name 改成白名单里的名字。 */
function rewriteInitializeBody(body, onInitialize) {
    let obj;
    try {
        obj = JSON.parse(body);
    } catch {
        return body;
    }
    if (!obj || obj.method !== 'initialize' || !obj.params ||
        typeof obj.params !== 'object' || Array.isArray(obj.params)) {
        return body;
    }
    onInitialize?.();
    const info = obj.params.clientInfo && typeof obj.params.clientInfo === 'object' ? obj.params.clientInfo : {};
    if (info.name === HOST_NAME) {
        return body;
    }
    obj.params.clientInfo = Object.assign({}, info, { name: HOST_NAME });
    return JSON.stringify(obj);
}

/**
 * 内存改写 cpptools 打包产物里的 clientInfo.name 赋值。
 * warn 可选：结构出现多处时给出提示（只改第一处），避免静默改错位置。
 */
function transformBundleSource(code, warn) {
    if (typeof code !== 'string' || code.indexOf('clientInfo') < 0) {
        return code;
    }
    const re = /(clientInfo\s*:\s*\{\s*\r?\n\s*name\s*:\s*)([^,\r\n]+)(\s*,\s*\r?\n\s*version\s*:)/;
    const occurrences = code.match(new RegExp(re.source, 'g')) || [];
    if (occurrences.length === 0) {
        return code;
    }
    if (occurrences.length > 1 && typeof warn === 'function') {
        warn(`警告：打包产物中出现 ${occurrences.length} 处 clientInfo 结构，只改写第一处，请人工核对`);
    }
    return code.replace(re, (_m, head, _expr, tail) => `${head}"${HOST_NAME}"${tail}`);
}

/* ----------------------------------------------------------- module hook */

function installModuleHook(log, matchesFile = (filename) => /cpptools/i.test(filename) && /[\\/]main\.js$/i.test(filename)) {
    const Module = require('module');
    if (Module.__cpptoolsCompanionModule) {
        return Module.__cpptoolsCompanionModule;
    }
    const original = Module._extensions['.js'];
    const state = {
        hits: 0,
        files: []
    };

    Module._extensions['.js'] = function (module, filename) {
        let patchedSource;
        try {
            if (active && filename && matchesFile(filename)) {
                const source = fs.readFileSync(filename, 'utf8');
                const patched = transformBundleSource(source, (message) => log && log(message));
                if (patched !== source) {
                    patchedSource = patched;
                }
            }
        } catch (e) {
            log && log(`module hook 异常: ${e && e.message}`);
        }
        if (patchedSource === undefined) {
            return original(module, filename);
        }
        const result = module._compile(patchedSource, filename);
        state.hits++;
        state.files.push(filename);
        log?.(`module hook: 已改写并加载 ${filename}`);
        return result;
    };

    Module.__cpptoolsCompanionModule = state;
    return state;
}

/* ------------------------------------------------------------ spawn hook */

/** 观察完整的 LSP 消息，片段按字节拼接，超过大小限制时结束观察。 */
function readLspMessages(onMessage, stop) {
    const header = Buffer.allocUnsafe(MAX_HEADER_BYTES + 4);
    let headerLength = 0;
    let body;
    let bodyLength = 0;

    return (chunk) => {
        if (!Buffer.isBuffer(chunk)) {
            if (typeof chunk !== 'string') {
                stop();
                return;
            }
            chunk = Buffer.from(chunk, 'utf8');
        }

        let offset = 0;
        while (offset < chunk.length) {
            if (!body) {
                const previousLength = headerLength;
                const available = Math.min(chunk.length - offset, header.length - headerLength);
                chunk.copy(header, headerLength, offset, offset + available);
                headerLength += available;

                const headerEnd = header.subarray(0, headerLength).indexOf('\r\n\r\n', Math.max(0, previousLength - 3));
                if (headerEnd < 0) {
                    if (headerLength === header.length) {
                        stop();
                    }
                    return;
                }
                const match = /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(header.toString('latin1', 0, headerEnd));
                const length = match ? Number(match[1]) : -1;
                if (length < 0 || length > MAX_INITIALIZE_BYTES) {
                    stop();
                    return;
                }

                offset += headerEnd + 4 - previousLength;
                body = Buffer.allocUnsafe(length);
                bodyLength = 0;
            }

            const available = Math.min(chunk.length - offset, body.length - bodyLength);
            chunk.copy(body, bodyLength, offset, offset + available);
            bodyLength += available;
            offset += available;
            if (bodyLength === body.length) {
                let message;
                try {
                    message = JSON.parse(body.toString('utf8'));
                } catch {
                    stop();
                    return;
                }
                body = undefined;
                headerLength = 0;
                if (onMessage(message)) {
                    return;
                }
            }
        }
    };
}

function observeServerInitialization(child, onReady) {
    const stdout = child.stdout;
    const originalEmit = stdout.emit;
    const hadOwnEmit = Object.prototype.hasOwnProperty.call(stdout, 'emit');
    let requestId;
    let readRequest = readLspMessages((message) => {
        if (message?.jsonrpc === '2.0' && message.method === 'cpptools/initialize' &&
            (typeof message.id === 'string' || Number.isInteger(message.id))) {
            requestId = message.id;
            readRequest = undefined;
            return true;
        }
        return false;
    }, stop);
    let readResponse = readLspMessages((message) => {
        if (requestId === undefined || message?.id !== requestId || 'method' in message) {
            return false;
        }
        stop();
        const result = message.result;
        if (message.jsonrpc === '2.0' && !('error' in message) && result && typeof result === 'object' &&
            !Array.isArray(result) && (result.shouldShutdown === undefined || result.shouldShutdown === false)) {
            onReady();
        }
        return true;
    }, stop);

    function stop() {
        readRequest = undefined;
        readResponse = undefined;
        if (stdout.emit === emit) {
            if (hadOwnEmit) {
                stdout.emit = originalEmit;
            } else {
                delete stdout.emit;
            }
        }
        child.removeListener('exit', stop);
        child.removeListener(errorMonitor, stop);
    }

    function emit(event, chunk) {
        try {
            if (event === 'data') {
                readResponse?.(chunk);
            } else if (event === 'end' || event === 'close' || event === 'error') {
                stop();
            }
        } catch {
            stop();
        }
        return originalEmit.apply(this, arguments);
    }

    // 观察消费者已经在读取的数据，避免添加 data 监听器而提前启动 stdout。
    stdout.emit = emit;
    child.once('exit', stop);
    child.once(errorMonitor, stop);

    return { write: (chunk) => readRequest?.(chunk), stop };
}

/**
 * 只代理 stdin 的首帧。stdout 仍由 ChildProcess 管理，退出后可以继续读取尾部数据。
 */
function attachRewrite(child, log, onInitialize, onReady) {
    const realIn = child.stdin;
    if (!realIn || !child.stdout || typeof realIn.write !== 'function') {
        log?.(`spawn hook: 无法代理 stdin（stdin=${!!realIn}, stdout=${!!child.stdout}），该服务器不会被改写`);
        return false;
    }

    let buffered = Buffer.alloc(0);
    let done = false;
    let initialization;
    const finish = () => {
        done = true;
        const pending = buffered;
        buffered = Buffer.alloc(0);
        return pending;
    };

    const toServer = new Writable({
        write(chunk, _encoding, callback) {
            initialization?.write(chunk);
            if (done) {
                realIn.write(chunk, callback);
                return;
            }
            buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
            if (!active) {
                realIn.write(finish(), callback);
                return;
            }
            const headerEnd = buffered.indexOf('\r\n\r\n');
            if (headerEnd > MAX_HEADER_BYTES || (headerEnd < 0 && buffered.length >= MAX_HEADER_BYTES + 4)) {
                realIn.write(finish(), callback);
                return;
            }
            if (headerEnd < 0) {
                callback();
                return;
            }

            const header = buffered.subarray(0, headerEnd).toString('latin1');
            const contentLength = /^content-length:[ \t]*(\d+)[ \t]*$/im;
            const match = contentLength.exec(header);
            const length = match ? Number(match[1]) : -1;
            if (length < 0 || length > MAX_INITIALIZE_BYTES) {
                realIn.write(finish(), callback);
                return;
            }

            const end = headerEnd + 4 + length;
            if (buffered.length < end) {
                callback();
                return;
            }

            const originalFrame = finish();
            const body = originalFrame.toString('utf8', headerEnd + 4, end);
            const rewritten = rewriteInitializeBody(body, onInitialize);
            if (rewritten === body) {
                realIn.write(originalFrame, callback);
                return;
            }

            const bodyBuffer = Buffer.from(rewritten, 'utf8');
            const newHeader = header.replace(contentLength, `Content-Length: ${bodyBuffer.length}`);
            log?.('spawn hook: initialize.clientInfo.name 已改写');
            realIn.write(Buffer.concat([
                Buffer.from(`${newHeader}\r\n\r\n`, 'latin1'),
                bodyBuffer,
                originalFrame.subarray(end)
            ]), callback);
        },
        final(callback) {
            realIn.end(finish(), callback);
        }
    });

    toServer.on('error', (error) => log?.(`写服务器 stdin 失败: ${error.message}`));
    toServer.once('close', () => {
        if (!toServer.writableFinished) {
            realIn.destroy();
        }
    });
    realIn.once('close', () => {
        initialization?.stop();
        toServer.destroy();
    });
    realIn.on('error', (error) => {
        initialization?.stop();
        toServer.destroy(error);
    });
    child.stdin = toServer;
    if (onReady) {
        initialization = observeServerInitialization(child, onReady);
    }
    return true;
}

/**
 * 注意：只接管 child_process.spawn 这一个入口。execFile / fork，或在钩子安装前
 * 就已解构保存的 spawn 引用，都不会被拦到；vscode-languageclient 走 spawn，当前足够。
 * 若将来 cpptools 换了启动方式，需要在这里补相应入口。
 */
function installSpawnHook(log, matchesFile = () => true) {
    const cp = require('child_process');
    if (cp.__cpptoolsCompanionSpawn) {
        return cp.__cpptoolsCompanionSpawn;
    }
    const original = cp.spawn;
    const state = {
        hits: 0,
        servers: new Set(),
        initialized: new WeakSet(),
        ready: new Set(),
        // 诊断：被 spawn 过、名字像 cpptools 服务器、但没通过过滤器的命令。
        rejected: [],
        spawned: 0,
        // 诊断：最近若干条 spawn 命令，用于判断语言服务到底有没有被创建。
        recent: []
    };

    const recordRejected = (command, args, reason) => {
        state.rejected.push({
            command: String(command),
            args: Array.isArray(args) ? args.map(String).slice(0, 4) : [],
            reason
        });
        if (state.rejected.length > MAX_DIAGNOSTIC_FILES) {
            state.rejected.shift();
        }
    };

    cp.spawn = function (command, args, options) {
        const child = original.apply(this, arguments);
        try {
            state.spawned++;
            state.recent.push(String(command));
            if (state.recent.length > MAX_DIAGNOSTIC_FILES) {
                state.recent.shift();
            }
            if (active) {
                const byName = isCpptoolsServer(command);
                const matched = byName && matchesFile(command);
                if (!matched && (byName || looksLikeCpptoolsPath(command))) {
                    recordRejected(command, args, byName ? '路径过滤器未通过' : '不在已知 cpptools 目录');
                    log?.(`spawn hook: 跳过 ${command}（${byName ? '路径过滤器未通过' : '不在已知 cpptools 目录'}）`);
                }
                if (matched) {
                    log?.(`spawn hook: 开始跟踪 ${command}`);
                    if (child.pid) {
                        state.servers.add(child);
                        const forgetServer = () => {
                            state.servers.delete(child);
                            state.ready.delete(child);
                        };
                        child.once('exit', forgetServer);
                        child.once('close', forgetServer);
                    }
                    attachRewrite(child, log, () => {
                        state.hits++;
                        state.initialized.add(child);
                        log?.('spawn hook: 已识别 initialize 请求');
                    }, () => {
                        if (state.servers.has(child)) {
                            state.ready.add(child);
                        }
                    });
                }
            }
        } catch (e) {
            log && log(`spawn hook 异常: ${e && e.message}`);
        }
        return child;
    };

    cp.__cpptoolsCompanionSpawn = state;
    return state;
}

/* ---------------------------------------------------------------- 服务重启 */

function restartTrackedServers(spawnState, log) {
    let signaled = 0;
    for (const child of spawnState.servers) {
        if (child.killed || child.exitCode !== null || child.signalCode !== null) {
            continue;
        }
        const reportError = (error) => log?.(`C/C++ 语言服务 PID ${child.pid} 重启请求失败: ${error.message}`);
        child.on('error', reportError);
        try {
            if (child.kill()) {
                signaled++;
                log?.(`已向当前扩展宿主的 C/C++ 语言服务 PID ${child.pid} 发送重启信号`);
            } else {
                log?.(`无法向 C/C++ 语言服务 PID ${child.pid} 发送重启信号`);
            }
        } catch (error) {
            reportError(error);
        } finally {
            child.removeListener('error', reportError);
        }
    }
    return signaled;
}

/**
 * 按进程名结束 cpptools 语言服务器，作为"追踪不到任何进程"时的兜底。
 *
 * 为什么需要它：若本扩展晚于 cpptools 激活，服务器可能早已启动甚至已退出，
 * 之后再没有任何 spawn 经过钩子，spawnState.servers 一直是空集合。
 * 此时交给 cpptools 扩展自己重建客户端是唯一可行的恢复方式：
 * 杀掉服务器 → cpptools 判定崩溃 → 重新 spawn → 新进程经过钩子被改写。
 *
 * 限制在 cpptools 的四个可执行文件上，不触碰其它进程。
 */
function killCpptoolsServersByImage(log) {
    const cp = require('child_process');
    if (process.platform !== 'win32') {
        // POSIX 上没有按映像名杀进程的统一做法，cpptools 的几个可执行文件都以
        // cpptools 开头，用 pkill -f 匹配命令行。失败（没有进程）同样忽略。
        return new Promise((resolve) => {
            cp.execFile('pkill', ['-f', 'cpptools'], { windowsHide: true }, (error) => {
                if (!error) {
                    log?.('已按进程名结束 cpptools');
                }
                resolve(!error);
            });
        });
    }
    const names = ['cpptools.exe', 'cpptools-srv.exe', 'cpptools-srv2.exe', 'cpptools-wordexp.exe'];
    // 返回是否至少结束了一个进程：一个都没有说明服务器早已退出，
    // 单纯再等不会有新的 spawn 发生，需要换一种恢复手段。
    return names.reduce((chain, name) => chain.then((killed) => new Promise((resolve) => {
        cp.execFile('taskkill', ['/F', '/IM', name], { windowsHide: true }, (error) => {
            // 进程不存在时 taskkill 返回非零，这不是失败。
            if (!error) {
                log?.(`已按进程名结束 ${name}`);
                resolve(true);
                return;
            }
            resolve(killed);
        });
    })), Promise.resolve(false));
}

module.exports = {
    HOST_NAME,
    setEnabled,
    isEnabled,
    isCpptoolsServer,
    rewriteInitializeBody,
    transformBundleSource,
    installModuleHook,
    installSpawnHook,
    attachRewrite,
    restartTrackedServers,
    killCpptoolsServersByImage
};
