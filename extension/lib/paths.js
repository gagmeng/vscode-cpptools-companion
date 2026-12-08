'use strict';
/**
 * 路径匹配工具 —— extension.js 与测试共用。
 *
 * cpptools 用 path.resolve(extensionPath, 'bin', 'cpptools.exe') 启动语言服务器。
 * 同一台机器上，扩展宿主给出的 extensionPath 与它自己解析出的路径可能写法不同
 * （符号链接、8.3 短路径、\\?\ 前缀、大小写、正反斜杠），直接用字符串相等判断
 * 会漏掉服务器。这里先做精确比较，失败再退到「路径位于 cpptools 安装目录中」。
 */

const path = require('path');

const SERVER_BASENAMES = new Set(['cpptools.exe', 'cpptools']);

/** 去掉 \\?\ 前缀并归一化分隔符与大小写，只用于比较，不访问磁盘。 */
function normalizeForMatch(value) {
    if (typeof value !== 'string') {
        return '';
    }
    return value.trim().replace(/^\\\\\?\\/, '').replace(/\//g, '\\').toLowerCase();
}

/** 路径是否位于某个 cpptools 安装目录中（不依赖扩展宿主给出的 extensionPath）。 */
function looksLikeCpptoolsExtensionPath(value) {
    return /[\\/]ms-vscode\.cpptools/i.test(value);
}

function samePath(left, right) {
    const normalizedLeft = path.resolve(left);
    const normalizedRight = path.resolve(right);
    return process.platform === 'win32'
        ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
        : normalizedLeft === normalizedRight;
}

/**
 * 判断一条 spawn 命令是不是 cpptools 语言服务器。
 * @param {string} command spawn 的命令
 * @param {string|undefined} extensionPath 扩展宿主给出的 cpptools 安装目录；
 *   给出时先做精确比较，给不出时（例如扩展尚未激活）退到目录特征判断。
 */
function matchesCpptoolsServer(command, extensionPath) {
    if (typeof command !== 'string' || command.length === 0 || !path.isAbsolute(command)) {
        return false;
    }
    if (!SERVER_BASENAMES.has(path.basename(command).toLowerCase())) {
        return false;
    }
    if (typeof extensionPath === 'string' && extensionPath.length > 0) {
        const bin = path.join(extensionPath, 'bin');
        if (samePath(path.dirname(command), bin)) {
            return true;
        }
        if (normalizeForMatch(path.dirname(command)) === normalizeForMatch(bin)) {
            return true;
        }
    }
    return looksLikeCpptoolsExtensionPath(command);
}

module.exports = {
    SERVER_BASENAMES,
    normalizeForMatch,
    looksLikeCpptoolsExtensionPath,
    matchesCpptoolsServer
};
