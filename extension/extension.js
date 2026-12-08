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
    return vscode.workspace.getConfiguration('cpptoolsCompanion');
}

function isEnabled(config) {
    return config.get('enabled', true) !== false;
}

function watchSeconds(config) {
    const n = Number(config.get('watchSeconds', 90));
    return Number.isFinite(n) ? Math.min(600, Math.max(10, n)) : 90;
}

function samePath(left, right) {
    const normalizedLeft = path.resolve(left);
    const normalizedRight = path.resolve(right);
    return process.platform === 'win32'
        ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
        : normalizedLeft === normalizedRight;
}

function matchesCpptoolsMain(filename) {
    const ext = vscode.extensions.getExtension(CPPTOOLS_ID);
    const main = ext?.packageJSON.main;
    if (typeof main !== 'string') {
        return false;
    }
    const entry = path.resolve(ext.extensionPath, main);
    return samePath(filename, entry) || samePath(filename, `${entry}.js`);
}

function matchesCpptoolsServer(command) {
    const ext = vscode.extensions.getExtension(CPPTOOLS_ID);
    return !!ext && path.isAbsolute(command) &&
        samePath(path.dirname(command), path.join(ext.extensionPath, 'bin'));
}

function isIntelliSenseDisabled() {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    return vscode.workspace.getConfiguration('C_Cpp', folder).get('intelliSenseEngine') === 'disabled';
}

function statusText(moduleState, spawnState) {
    const ext = vscode.extensions.getExtension(CPPTOOLS_ID);
    const config = configOf();
    return [
        `宿主 appName: ${vscode.env.appName}`,
        `运行时补丁: ${isEnabled(config) ? '已启用' : '已禁用'}`,
        `cpptools: ${ext ? `${ext.packageJSON.version} (${ext.isActive ? '已激活' : '未激活'})` : '未安装'}`,
        `module hook 已加载改写模块: ${moduleState ? moduleState.hits : 0}`,
        `spawn hook 已识别 initialize: ${spawnState ? spawnState.hits : 0}`,
        `当前宿主追踪的语言服务器: ${spawnState?.servers.size ?? 0}`,
        `监视窗口: ${watchSeconds(config)} 秒`,
        `日志: ${logFile}`
    ].join('\n');
}

/** cpptools 已激活但两层都没赶上时，让它重启一次语言服务。 */
function watchForLateActivation(moduleState, spawnState, restart) {
    const startedAt = Date.now();
    let activeSince = null;
    const stop = () => clearInterval(timer);
    const timer = setInterval(() => {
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
        if (!ext.isActive || isIntelliSenseDisabled()) {
            activeSince = null;
            return;
        }
        if (spawnState.hits > 0 || moduleState.hits > 0) {
            stop();
            log(`监视结束：module=${moduleState.hits}, initialize=${spawnState.hits}`);
            return;
        }
        // 扩展激活完成后，语言客户端可能尚未启动。给正常初始化留出时间。
        activeSince ??= Date.now();
        if (Date.now() - activeSince < 3000) {
            return;
        }
        stop();
        if (config.get('autoRestart', true) !== false) {
            log('cpptools 已激活，尚未观察到初始化，尝试恢复当前窗口的语言服务');
            restart();
        }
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
    let pendingRestart = null;

    const cancelPendingRestart = () => {
        if (pendingRestart) {
            clearTimeout(pendingRestart.timer);
            pendingRestart = null;
        }
    };
    const stopWatch = () => {
        watch?.dispose();
        watch = null;
    };
    context.subscriptions.push({
        dispose() {
            stopWatch();
            cancelPendingRestart();
        }
    });

    const promptReload = async (restart, message) => {
        try {
            const answer = await vscode.window.showWarningMessage(message, '重载窗口');
            if (pendingRestart === restart && answer === '重载窗口') {
                await vscode.commands.executeCommand('workbench.action.reloadWindow');
            }
        } catch (error) {
            log(`无法重载窗口：${error.message}`);
        } finally {
            if (pendingRestart === restart) {
                pendingRestart = null;
            }
        }
    };

    const restartServer = () => {
        if (pendingRestart) {
            return;
        }
        stopWatch();
        if (!vscode.extensions.getExtension(CPPTOOLS_ID)) {
            void vscode.window.showInformationMessage('当前扩展宿主未安装 C/C++ 扩展。');
            return;
        }
        if (!isEnabled(configOf()) || isIntelliSenseDisabled()) {
            void vscode.window.showInformationMessage('cpptools companion 或 C/C++ IntelliSense 已禁用。');
            return;
        }
        const restart = { timer: undefined };
        pendingRestart = restart;
        const previousServers = new Set(spawnState?.servers);
        if (!spawnState || hostpatch.restartTrackedServers(spawnState, log) === 0) {
            log('当前扩展宿主没有可重启的 C/C++ 语言服务器，建议重载窗口');
            void promptReload(restart, '无法直接重启当前窗口的 C/C++ 语言服务。可以重载此窗口。');
            return;
        }
        restart.timer = setTimeout(() => {
            for (const server of spawnState.servers) {
                if (previousServers.has(server) || !spawnState.initialized.has(server)) {
                    continue;
                }
                log('重启后已观察到新的 initialize 请求');
                pendingRestart = null;
                return;
            }
            log('重启后尚未观察到新的 initialize 请求，建议重载窗口');
            void promptReload(restart, '尚未观察到 C/C++ 语言服务重新初始化。可以重载此窗口。');
        }, 8000);
    };

    const enableHooks = () => {
        moduleState = hostpatch.installModuleHook(log, matchesCpptoolsMain);
        spawnState = hostpatch.installSpawnHook(log, matchesCpptoolsServer);
        log(`hooks 就绪 (module=${moduleState.hits}, spawn=${spawnState.hits})`);
    };
    const startWatch = () => {
        stopWatch();
        if (configOf().get('autoRestart', true) !== false) {
            watch = watchForLateActivation(moduleState, spawnState, restartServer);
        }
    };

    const enabled = isEnabled(configOf());
    hostpatch.setEnabled(enabled);
    if (enabled) {
        enableHooks();
        startWatch();
    } else {
        log('已被 cpptoolsCompanion.enabled=false 禁用（未安装钩子）');
    }

    context.subscriptions.push(vscode.commands.registerCommand('cpptoolsCompanion.status', async () => {
        const text = statusText(moduleState, spawnState);
        log(text);
        channel.show(true);
        void vscode.window.showInformationMessage(
            `cpptools companion：${isEnabled(configOf()) ? '已启用' : '已禁用'}，` +
            `module=${moduleState ? moduleState.hits : 0}, spawn=${spawnState ? spawnState.hits : 0}`
        );
        return text;
    }));

    context.subscriptions.push(vscode.commands.registerCommand('cpptoolsCompanion.restartServer', () => {
        log('手动重启 C/C++ 语言服务');
        restartServer();
    }));

    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('cpptoolsCompanion')) {
            if (e.affectsConfiguration('C_Cpp.intelliSenseEngine') && isIntelliSenseDisabled()) {
                cancelPendingRestart();
            }
            return;
        }
        const config = configOf();
        const on = isEnabled(config);
        hostpatch.setEnabled(on);
        cancelPendingRestart();
        log(`配置变更：enabled=${on}, autoRestart=${config.get('autoRestart', true)}, watchSeconds=${watchSeconds(config)}`);
        if (on) {
            enableHooks();
            startWatch();
        } else {
            stopWatch();
        }
    }));
}

function deactivate() {
    // 钩子改的是扩展宿主进程里的共享对象，进程结束即消失；先让它们透传。
    hostpatch.setEnabled(false);
}

module.exports = { activate, deactivate };
