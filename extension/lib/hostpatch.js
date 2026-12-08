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
 *   2) installSpawnHook — 在 child_process.spawn 返回的 ChildProcess 上挂两个
 *      PassThrough，把发往服务器的第一帧 initialize 里的 clientInfo.name 改掉。
 *      这一层不依赖 cpptools 的源码形态，服务器重启后依然生效。
 */

const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');

const HOST_NAME = 'Visual Studio Code';
const SERVER_BASENAMES = new Set(['cpptools.exe', 'cpptools']);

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
function rewriteInitializeBody(body) {
    let obj;
    try {
        obj = JSON.parse(body);
    } catch {
        return body;
    }
    if (!obj || obj.method !== 'initialize' || !obj.params) {
        return body;
    }
    const info = obj.params.clientInfo && typeof obj.params.clientInfo === 'object' ? obj.params.clientInfo : {};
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

function installModuleHook(log) {
    const Module = require('module');
    if (Module.__cpptoolsHostUnlockModule) {
        return Module.__cpptoolsHostUnlockModule;
    }
    const original = Module._extensions['.js'];
    const state = {
        hits: 0,
        files: []
    };

    Module._extensions['.js'] = function (module, filename) {
        try {
            if (active && filename && /cpptools/i.test(filename) && /[\\/]main\.js$/i.test(filename)) {
                const source = fs.readFileSync(filename, 'utf8');
                const patched = transformBundleSource(source, (message) => log && log(message));
                if (patched !== source) {
                    state.hits++;
                    state.files.push(filename);
                    log && log(`module hook: 已改写 ${filename}`);
                    return module._compile(patched, filename);
                }
            }
        } catch (e) {
            log && log(`module hook 异常: ${e && e.message}`);
        }
        return original(module, filename);
    };

    Module.__cpptoolsHostUnlockModule = state;
    return state;
}

/* ------------------------------------------------------------ spawn hook */

/**
 * 在 ChildProcess 上换掉 stdin/stdout，做一帧级改写。
 * 只关心客户端 → 服务器的第一帧（initialize），之后原样透传。
 */
function attachRewrite(child, log) {
    const realIn = child.stdin;
    const realOut = child.stdout;
    if (!realIn || !realOut || typeof realIn.write !== 'function' || typeof realOut.pipe !== 'function') {
        return false;
    }

    const toServer = new PassThrough();   // 客户端写入 → 我们改写 → 真 stdin
    const fromServer = new PassThrough(); // 真 stdout → 客户端读取

    let buffered = Buffer.alloc(0);
    let done = false;

    const push = (chunk) => {
        try {
            realIn.write(chunk);
        } catch (e) {
            log && log(`写服务器 stdin 失败: ${e && e.message}`);
        }
    };

    toServer.on('data', (chunk) => {
        if (done) {
            push(chunk);
            return;
        }
        buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
        for (;;) {
            const headerEnd = buffered.indexOf('\r\n\r\n');
            if (headerEnd < 0) {
                return;
            }
            const header = buffered.subarray(0, headerEnd).toString('latin1');
            const m = /content-length:\s*(\d+)/i.exec(header);
            if (!m) {
                // 不是 LSP 分帧（异常情况）：原样透传，放弃改写
                done = true;
                push(buffered);
                buffered = Buffer.alloc(0);
                return;
            }
            const length = parseInt(m[1], 10);
            const end = headerEnd + 4 + length;
            if (buffered.length < end) {
                return;
            }
            let bodyBuffer = buffered.subarray(headerEnd + 4, end);
            const body = rewriteInitializeBody(bodyBuffer.toString('utf8'));
            if (body !== bodyBuffer.toString('utf8')) {
                bodyBuffer = Buffer.from(body, 'utf8');
                log && log('spawn hook: initialize.clientInfo.name 已改写');
            }
            const newHeader = header.replace(/content-length:\s*\d+/i, `Content-Length: ${bodyBuffer.length}`);
            push(Buffer.from(`${newHeader}\r\n\r\n`, 'latin1'));
            push(bodyBuffer);
            buffered = buffered.subarray(end);

            // initialize 是客户端发出的第一帧，处理完就整体透传
            done = true;
            if (buffered.length > 0) {
                push(buffered);
                buffered = Buffer.alloc(0);
            }
            return;
        }
    });

    toServer.on('finish', () => {
        try {
            realIn.end();
        } catch { /* ignore */ }
    });

    realOut.pipe(fromServer);
    realOut.on('end', () => fromServer.end());
    child.on('exit', () => {
        // 子进程先退出时，Node 只会 destroy 我们替换后的 toServer，
        // 真正的 stdin 在这里显式释放，避免句柄悬挂。
        try {
            realIn.destroy();
        } catch { /* ignore */ }
        fromServer.end();
    });
    realIn.on('error', () => { /* EPIPE，服务器先死，忽略 */ });

    child.stdin = toServer;
    child.stdout = fromServer;
    return true;
}

/**
 * 注意：只接管 child_process.spawn 这一个入口。execFile / fork，或在钩子安装前
 * 就已解构保存的 spawn 引用，都不会被拦到；vscode-languageclient 走 spawn，当前足够。
 * 若将来 cpptools 换了启动方式，需要在这里补相应入口。
 */
function installSpawnHook(log) {
    const cp = require('child_process');
    if (cp.__cpptoolsHostUnlockSpawn) {
        return cp.__cpptoolsHostUnlockSpawn;
    }
    const original = cp.spawn;
    const state = {
        hits: 0,
        commands: []
    };

    cp.spawn = function (command, args, options) {
        const child = original.apply(this, arguments);
        try {
            if (active && isCpptoolsServer(command) && attachRewrite(child, log)) {
                state.hits++;
                state.commands.push(command);
            }
        } catch (e) {
            log && log(`spawn hook 异常: ${e && e.message}`);
        }
        return child;
    };

    cp.__cpptoolsHostUnlockSpawn = state;
    return state;
}

/* ---------------------------------------------------------------- 服务重启 */

function killCpptoolsServers(log) {
    return new Promise((resolve) => {
        const cp = require('child_process');
        const exec = (file, args) => new Promise((res) => {
            cp.execFile(file, args, { windowsHide: true }, () => res());
        });
        (async () => {
            if (process.platform === 'win32') {
                for (const name of ['cpptools.exe', 'cpptools-srv.exe', 'cpptools-srv2.exe']) {
                    await exec('taskkill', ['/F', '/IM', name]);
                }
            } else {
                await exec('pkill', ['-f', 'cpptools']);
            }
            log && log('已请求重启 C/C++ 语言服务');
            resolve();
        })();
    });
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
    killCpptoolsServers
};
