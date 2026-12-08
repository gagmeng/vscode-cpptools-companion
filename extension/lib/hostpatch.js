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
const { Writable } = require('stream');

const HOST_NAME = 'Visual Studio Code';
const SERVER_BASENAMES = new Set(['cpptools.exe', 'cpptools']);
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_INITIALIZE_BYTES = 16 * 1024 * 1024;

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
    return SERVER_BASENAMES.has(path.basename(command).toLowerCase());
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

/**
 * 只代理 stdin 的首帧。stdout 仍由 ChildProcess 管理，退出后可以继续读取尾部数据。
 */
function attachRewrite(child, log, onInitialize) {
    const realIn = child.stdin;
    if (!realIn || !child.stdout || typeof realIn.write !== 'function') {
        return false;
    }

    let buffered = Buffer.alloc(0);
    let done = false;
    const finish = () => {
        done = true;
        const pending = buffered;
        buffered = Buffer.alloc(0);
        return pending;
    };

    const toServer = new Writable({
        write(chunk, _encoding, callback) {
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
    realIn.once('close', () => toServer.destroy());
    realIn.on('error', (error) => toServer.destroy(error));
    child.stdin = toServer;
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
        initialized: new WeakSet()
    };

    cp.spawn = function (command, args, options) {
        const child = original.apply(this, arguments);
        try {
            if (active && isCpptoolsServer(command) && matchesFile(command)) {
                if (child.pid) {
                    state.servers.add(child);
                    child.once('exit', () => state.servers.delete(child));
                }
                attachRewrite(child, log, () => {
                    state.hits++;
                    state.initialized.add(child);
                    log?.('spawn hook: 已识别 initialize 请求');
                });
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
    restartTrackedServers
};
