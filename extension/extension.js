'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const hostpatch = require('./lib/hostpatch');
const { matchesCpptoolsServer } = require('./lib/paths');

const CPPTOOLS_ID = 'ms-vscode.cpptools';
const MAX_LOG_BYTES = 1024 * 1024;   // 日志超过 1 MB 时轮转为 .old
const CPP_LANGUAGES = new Set(['c', 'cpp', 'cuda-cpp']);
const STARTUP_GRACE_MS = 8000;
const RESTART_TIMEOUT_MS = 15000;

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

/** 用扩展宿主当次给出的 extensionPath 判定；拿不到时交给共享实现按目录特征判断。 */
function isCpptoolsServerCommand(command) {
    return matchesCpptoolsServer(command, vscode.extensions.getExtension(CPPTOOLS_ID)?.extensionPath);
}

function isIntelliSenseEnabled(uri) {
    return vscode.workspace.getConfiguration('C_Cpp', uri).get('intelliSenseEngine') !== 'disabled';
}

function hasEnabledCppDocument() {
    return vscode.workspace.textDocuments.some((document) =>
        document.uri.scheme === 'file' && CPP_LANGUAGES.has(document.languageId) &&
        isIntelliSenseEnabled(document.uri));
}

function hasEnabledScope() {
    const folders = vscode.workspace.workspaceFolders;
    return hasEnabledCppDocument() || (folders?.length
        ? folders.some((folder) => isIntelliSenseEnabled(folder.uri))
        : isIntelliSenseEnabled());
}

function canRestart(automatic) {
    return isEnabled(configOf()) && (automatic ? hasEnabledCppDocument() : hasEnabledScope());
}

function statusText(moduleState, spawnState) {
    const ext = vscode.extensions.getExtension(CPPTOOLS_ID);
    const config = configOf();
    const lines = [
        `宿主 appName: ${vscode.env.appName}`,
        `运行时补丁: ${isEnabled(config) ? '已启用' : '已禁用'}`,
        `cpptools: ${ext ? `${ext.packageJSON.version} (${ext.isActive ? '已激活' : '未激活'})` : '未安装'}`,
        `cpptools extensionPath: ${ext ? ext.extensionPath : '-'}`,
        `module hook 已加载改写模块: ${moduleState ? moduleState.hits : 0}`,
        `spawn hook 已识别 initialize: ${spawnState ? spawnState.hits : 0}`,
        `当前宿主追踪的语言服务器: ${spawnState?.servers.size ?? 0}`,
        `当前已通过初始化握手的语言服务器: ${spawnState?.ready.size ?? 0}`,
        `监视窗口: ${watchSeconds(config)} 秒`,
        `日志: ${logFile}`
    ];
    if (spawnState) {
        lines.push(`spawn 总次数: ${spawnState.spawned ?? 0}`);
        const recent = spawnState.recent ?? [];
        if (recent.length > 0) {
            lines.push('最近的 spawn 命令:');
            for (const command of recent) {
                lines.push(`  ${command}`);
            }
        }
        const rejected = spawnState.rejected ?? [];
        if (rejected.length > 0) {
            lines.push('未匹配的 cpptools 相关 spawn（最近几条）:');
            for (const item of rejected) {
                lines.push(`  ${item.command} [${item.reason}] args=${JSON.stringify(item.args)}`);
            }
        }
    }
    return lines.join('\n');
}

/** 在预期运行语言服务时等待握手；给已经启动的进程留出监视窗口。 */
function watchForLateActivation(spawnState, restart) {
    const startedAt = Date.now();
    let expectedSince = null;
    const stop = () => clearInterval(timer);
    const timer = setInterval(() => {
        const config = configOf();
        if (!isEnabled(config) || config.get('autoRestart', true) === false) {
            stop();
            return;
        }
        const now = Date.now();
        const expired = now - startedAt >= watchSeconds(config) * 1000;
        if (spawnState.ready.size > 0) {
            stop();
            log('当前语言服务器已通过初始化握手，结束监视');
            return;
        }
        const expected = vscode.extensions.getExtension(CPPTOOLS_ID)?.isActive && hasEnabledCppDocument();
        expectedSince = expected ? (expectedSince ?? now) : null;
        if (expectedSince !== null && now - expectedSince >= STARTUP_GRACE_MS &&
            (spawnState.servers.size === 0 || expired)) {
            stop();
            log('监视期间未确认语言服务器完成握手，尝试恢复当前窗口的语言服务');
            restart(true);
            return;
        }
        if (expired) {
            stop();
            log('语言服务器监视窗口结束');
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
            clearInterval(pendingRestart.timer);
            pendingRestart = null;
        }
    };
    const stopWatch = () => {
        watch?.dispose();
        watch = null;
    };
    const hasReplacement = (restart) => {
        for (const server of spawnState?.ready ?? []) {
            if (!restart.previousServers.has(server)) {
                return true;
            }
        }
        return false;
    };

    context.subscriptions.push({
        dispose() {
            stopWatch();
            cancelPendingRestart();
        }
    });

    const promptReload = async (restart, message) => {
        restart.prompting = true;
        try {
            const answer = await vscode.window.showWarningMessage(message, '重载窗口');
            if (pendingRestart === restart && answer === '重载窗口' &&
                canRestart(restart.automatic) && !hasReplacement(restart)) {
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

    const restartServer = (automatic = false) => {
        if (pendingRestart) {
            if (!pendingRestart.prompting ||
                (canRestart(pendingRestart.automatic) && !hasReplacement(pendingRestart))) {
                return;
            }
            cancelPendingRestart();
        }
        if (!vscode.extensions.getExtension(CPPTOOLS_ID)) {
            void vscode.window.showInformationMessage('当前扩展宿主未安装 C/C++ 扩展。');
            return;
        }
        if (!canRestart(automatic)) {
            void vscode.window.showInformationMessage('cpptools companion 或 C/C++ IntelliSense 已禁用。');
            return;
        }
        stopWatch();
        const restart = { automatic, previousServers: new Set(spawnState?.servers) };
        pendingRestart = restart;
        const signaled = spawnState ? hostpatch.restartTrackedServers(spawnState, log) : 0;
        if (signaled === 0) {
            // 没有追踪到任何服务器：cpptools 可能早于本扩展激活，服务器早已启动
            // 甚至退出，之后不会再有 spawn 经过钩子。旧版用 taskkill 按进程名兜底，
            // 让 cpptools 判定崩溃并重建客户端，新进程才会经过钩子被改写。
            if (spawnState) {
                const rejected = spawnState.rejected ?? [];
                log(`诊断：spawn 总次数=${spawnState.spawned ?? 0}, ` +
                    `未匹配的 cpptools 相关 spawn=${rejected.length}, ` +
                    `initialize 命中=${spawnState.hits}`);
                for (const item of rejected) {
                    log(`诊断：未匹配 ${item.command}（${item.reason}）`);
                }
            }
            log('没有追踪到可重启的服务器，按进程名结束 cpptools 语言服务');
            void hostpatch.killCpptoolsServersByImage(log).then((killed) => {
                if (killed || pendingRestart !== restart) {
                    return;
                }
                // 一个进程都没杀到：服务器早已被 license 拒绝并退出，cpptools 不会
                // 自行重试，也没有可编程的重建入口。此时只能请用户重载窗口。
                log('没有可结束的 cpptools 进程：服务器可能已被拒绝并退出，需要重载窗口');
            });
        }
        const startedAt = Date.now();
        restart.timer = setInterval(() => {
            if (!canRestart(automatic)) {
                cancelPendingRestart();
                return;
            }
            if (hasReplacement(restart)) {
                log('重启后新的语言服务器已通过初始化握手');
                cancelPendingRestart();
                return;
            }
            if (Date.now() - startedAt >= RESTART_TIMEOUT_MS) {
                clearInterval(restart.timer);
                log('重启后未确认新的语言服务器完成握手，建议重载窗口');
                void promptReload(restart, '未确认 C/C++ 语言服务完成初始化。可以重载此窗口。');
            }
        }, 500);
    };

    const enableHooks = () => {
        // 记录安装时刻 cpptools 的状态：已加载说明本扩展到得太晚，
        // 模块层钩子不会再有机会命中，只剩 spawn 层可以覆盖重启。
        const extAtInstall = vscode.extensions.getExtension(CPPTOOLS_ID);
        const loadedAtInstall = extAtInstall?.isActive;
        log(`安装钩子时 cpptools: ${extAtInstall ? `已安装 ${extAtInstall.packageJSON.version}，` : '未安装，'}` +
            `${loadedAtInstall ? '已激活（本扩展到得较晚，模块层可能已错过）' : '尚未激活'}`);
        moduleState = hostpatch.installModuleHook(log, matchesCpptoolsMain);
        spawnState = hostpatch.installSpawnHook(log, isCpptoolsServerCommand);
        log(`hooks 就绪 (module=${moduleState.hits}, spawn=${spawnState.hits})`);
    };
    const startWatch = () => {
        stopWatch();
        if (!pendingRestart && configOf().get('autoRestart', true) !== false) {
            watch = watchForLateActivation(spawnState, restartServer);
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
            if (pendingRestart && e.affectsConfiguration('C_Cpp.intelliSenseEngine') &&
                !canRestart(pendingRestart.automatic)) {
                cancelPendingRestart();
            }
            return;
        }
        const config = configOf();
        const on = isEnabled(config);
        const autoRestart = config.get('autoRestart', true) !== false;
        hostpatch.setEnabled(on);
        if (!on || (!autoRestart && pendingRestart?.automatic)) {
            cancelPendingRestart();
        }
        log(`配置变更：enabled=${on}, autoRestart=${autoRestart}, watchSeconds=${watchSeconds(config)}`);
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
