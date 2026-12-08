'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const hostpatch = require('./lib/hostpatch');

const CPPTOOLS_ID = 'ms-vscode.cpptools';
const MAX_LOG_BYTES = 1024 * 1024;   // 日志超过 1 MB 时轮转为 .old

let channel;
const logFile = path.join(os.tmpdir(), 'cpptools-companion.log');

function log(message) {
    const line = `[${new Date().toISOString()}] ${message}`;
    if (channel) {
        channel.appendLine(line);
    }
    try {
        try {
            if (fs.statSync(logFile).size > MAX_LOG_BYTES) {
                const old = logFile + '.old';
                try {
                    fs.unlinkSync(old);
                } catch { /* 旧文件不存在 */ }
                fs.renameSync(logFile, old);
            }
        } catch { /* 日志文件还不存在 */ }
        fs.appendFileSync(logFile, line + '\n');
    } catch { /* ignore */ }
}

function configOf() {
    return vscode.workspace.getConfiguration('cpptoolsHostUnlock');
}

function isEnabled(config) {
    return config.get('enabled', true) !== false;
}

function watchSeconds(config) {
    const n = Number(config.get('watchSeconds', 90));
    return Number.isFinite(n) ? Math.min(600, Math.max(10, n)) : 90;
}

function ensureHooks() {
    return {
        moduleState: hostpatch.installModuleHook(log),
        spawnState: hostpatch.installSpawnHook(log)
    };
}

function statusText(moduleState, spawnState) {
    const ext = vscode.extensions.getExtension(CPPTOOLS_ID);
    const config = configOf();
    return [
        `宿主 appName: ${vscode.env.appName}`,
        `运行时补丁: ${isEnabled(config) ? '已启用' : '已禁用'}`,
        `cpptools: ${ext ? `${ext.packageJSON.version} (${ext.isActive ? '已激活' : '未激活'})` : '未安装'}`,
        `module hook 命中: ${moduleState ? moduleState.hits : 0}`,
        `spawn hook 命中: ${spawnState ? spawnState.hits : 0}`,
        `监视窗口: ${watchSeconds(config)} 秒`,
        `日志: ${logFile}`
    ].join('\n');
}

/** cpptools 已激活但两层都没赶上时，让它重启一次语言服务。 */
function watchForLateActivation(moduleState, spawnState) {
    const startedAt = Date.now();
    let finished = false;
    let moduleHitAt = 0;

    const stop = () => {
        finished = true;
        clearInterval(timer);
    };

    const timer = setInterval(async () => {
        if (finished) {
            return;
        }
        const config = configOf();
        if (!isEnabled(config)) {
            stop();
            log('运行时补丁已禁用，停止监视');
            return;
        }
        if (Date.now() - startedAt > watchSeconds(config) * 1000) {
            stop();
            log(`监视结束：module=${moduleState.hits}, spawn=${spawnState.hits}`);
            return;
        }
        const ext = vscode.extensions.getExtension(CPPTOOLS_ID);
        if (!ext) {
            stop();
            log('未安装 ms-vscode.cpptools，结束监视');
            return;
        }
        if (!ext.isActive) {
            return;   // cpptools 还没激活，继续等
        }
        if (spawnState.hits > 0) {
            stop();
            log('OK：spawn hook 已接管语言服务器');
            return;
        }
        if (moduleState.hits > 0) {
            // 打包产物已被内存改写，等它 spawn；等不到也说明模块层已经在位
            if (!moduleHitAt) {
                moduleHitAt = Date.now();
            }
            if (Date.now() - moduleHitAt > 15000) {
                stop();
                log('OK：module hook 已接管打包产物（spawn 未命中，属于正常路径）');
            }
            return;
        }

        // cpptools 先于本扩展加载：语言服务可能已经带着错误的 clientInfo 起来/已进入 failsafe
        stop();
        log('LATE：cpptools 先于本扩展加载，触发一次语言服务重启');
        if (config.get('autoRestart', true) === false) {
            return;
        }
        await hostpatch.killCpptoolsServers(log);
        setTimeout(() => {
            if (!isEnabled(configOf())) {
                return;
            }
            if (spawnState.hits > 0) {
                log('OK：重启后 spawn hook 已接管');
                return;
            }
            log('重启后仍未接管，需要重载窗口');
            void vscode.window.showWarningMessage(
                'C/C++ 宿主限制修复需要重载一次窗口才能生效。',
                '重载窗口'
            ).then((answer) => {
                if (answer) {
                    void vscode.commands.executeCommand('workbench.action.reloadWindow');
                }
            });
        }, 8000);
    }, 1000);

    return { dispose: () => clearInterval(timer) };
}

function activate(context) {
    channel = vscode.window.createOutputChannel('cpptools companion');
    context.subscriptions.push(channel);

    log(`activate v${context.extension.packageJSON.version} | appName=${JSON.stringify(vscode.env.appName)}`);

    let moduleState = null;
    let spawnState = null;
    let watch = null;

    const startWatch = () => {
        if (watch) {
            watch.dispose();
            watch = null;
        }
        if (moduleState && spawnState) {
            watch = watchForLateActivation(moduleState, spawnState);
            context.subscriptions.push(watch);
        }
    };

    const enableHooks = () => {
        const hooks = ensureHooks();
        moduleState = hooks.moduleState;
        spawnState = hooks.spawnState;
        log(`hooks 就绪 (module=${moduleState.hits}, spawn=${spawnState.hits})`);
    };

    const enabled = isEnabled(configOf());
    hostpatch.setEnabled(enabled);
    if (enabled) {
        enableHooks();
        startWatch();
    } else {
        log('已被 cpptoolsHostUnlock.enabled=false 禁用（未安装钩子）');
    }

    context.subscriptions.push(vscode.commands.registerCommand('cpptoolsHostUnlock.status', async () => {
        const text = statusText(moduleState, spawnState);
        log(text);
        channel.show(true);
        void vscode.window.showInformationMessage(
            `cpptools companion：${isEnabled(configOf()) ? '已启用' : '已禁用'}，` +
            `module=${moduleState ? moduleState.hits : 0}, spawn=${spawnState ? spawnState.hits : 0}`
        );
        return text;
    }));

    context.subscriptions.push(vscode.commands.registerCommand('cpptoolsHostUnlock.restartServer', async () => {
        log('手动重启 C/C++ 语言服务');
        await hostpatch.killCpptoolsServers(log);
    }));

    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('cpptoolsHostUnlock')) {
            return;
        }
        const config = configOf();
        const on = isEnabled(config);
        hostpatch.setEnabled(on);
        log(`配置变更：enabled=${on}, autoRestart=${config.get('autoRestart', true)}, watchSeconds=${watchSeconds(config)}`);
        if (on) {
            enableHooks();
            startWatch();
        } else if (watch) {
            watch.dispose();
            watch = null;
        }
    }));
}

function deactivate() {
    // 钩子改的是扩展宿主进程里的共享对象，进程结束即消失；先让它们透传。
    hostpatch.setEnabled(false);
}

module.exports = { activate, deactivate };
