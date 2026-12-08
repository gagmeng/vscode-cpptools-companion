/**
 * 验证 module hook：把 cpptools 打包产物的 clientInfo.name 在内存里改掉，
 * 磁盘文件保持原样。
 *
 * 官方 main.js 的查找顺序（任一失败就降级到内置假 bundle，不中断测试）：
 *   1) 环境变量 OFFICIAL_MAIN_JS 指定的路径
 *   2) 本机已安装的 ms-vscode.cpptools（Cursor / VS Code / VSCodium）
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { installModuleHook, transformBundleSource } = require('../extension/lib/hostpatch');

const state = installModuleHook((m) => console.log('  [hook] ' + m));

/** 在常见扩展目录里找官方 main.js。 */
function findOfficialMainJs() {
    if (process.env.OFFICIAL_MAIN_JS) {
        return fs.existsSync(process.env.OFFICIAL_MAIN_JS) ? process.env.OFFICIAL_MAIN_JS : null;
    }
    const roots = [
        path.join(os.homedir(), '.cursor', 'extensions'),
        path.join(os.homedir(), '.vscode', 'extensions'),
        path.join(os.homedir(), '.vscode-insiders', 'extensions'),
        path.join(os.homedir(), '.vscode-oss', 'extensions'),
        path.join(os.homedir(), '.windsurf', 'extensions'),
        process.env.VSCODE_EXTENSIONS || ''
    ].filter(Boolean);
    for (const root of roots) {
        let entries;
        try {
            entries = fs.readdirSync(root);
        } catch {
            continue;
        }
        const dir = entries
            .filter((n) => /^ms-vscode\.cpptools-\d/i.test(n))
            .sort()
            .pop();
        if (!dir) {
            continue;
        }
        const candidate = path.join(root, dir, 'dist', 'src', 'main.js');
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}

let failures = 0;
const check = (label, ok, detail) => {
    console.log(`${ok ? '  PASS' : '  FAIL'}  ${label}${detail ? ' — ' + detail : ''}`);
    if (!ok) {
        failures++;
    }
};

// ---------------------------------------------------------------- 1) 纯函数
console.log('\n[1] transformBundleSource');
const officialPath = findOfficialMainJs();
if (officialPath) {
    console.log('  官方 main.js:', officialPath);
    const official = fs.readFileSync(officialPath, 'utf8');
    const patched = transformBundleSource(official);
    check('源码被改写', patched !== official);
    check('文件名符合"只改命名"预期', patched.length === official.length,
        `before=${official.length} after=${patched.length}`);
    check('改写后的值是白名单名', patched.includes('name: "Visual Studio Code",'));
    check('磁盘文件未被触碰', fs.readFileSync(officialPath, 'utf8').includes('name: vscode_1.env.appName,'));
    const at = patched.indexOf('clientInfo');
    console.log(patched.slice(at, at + 90).split('\n').map((l) => '  | ' + l).join('\n'));
} else {
    console.log('  SKIP  未找到本机 cpptools（可用 OFFICIAL_MAIN_JS 指定），仅跑假 bundle 用例');
}

// 结构不符时应原样返回，不能崩
const bogus = 'const x = { clientInfo: { name: foo } };';
check('结构不匹配时原样返回', transformBundleSource(bogus) === bogus);

// ------------------------------------------------------- 2) 钩子链路（假 bundle）
console.log('\n[2] module hook 链路');
const fake = path.join(os.tmpdir(), 'cpptools-hooktest-module', 'ms-vscode.cpptools-fake', 'dist', 'src');
fs.mkdirSync(fake, { recursive: true });
const fakeMain = path.join(fake, 'main.js');
fs.writeFileSync(fakeMain, `
const vscode_1 = { env: { appName: 'Cursor' }, version: '1.99.0' };
const initParams = {
    processId: null,
    clientInfo: {
        name: vscode_1.env.appName,
        version: vscode_1.version
    },
};
module.exports = initParams;
`, 'utf8');

const loaded = require(fakeMain);
check('require 后 clientInfo.name 已改名', loaded.clientInfo.name === 'Visual Studio Code',
    JSON.stringify(loaded.clientInfo));

const onDisk = fs.readFileSync(fakeMain, 'utf8');
const m = onDisk.match(/name: (.*),/);
check('磁盘上的假 bundle 保持原样', Boolean(m) && m[1] === 'vscode_1.env.appName',
    m ? m[1] : '(结构未匹配)');

check('钩子命中计数 > 0', state.hits > 0, `hits=${state.hits}`);

console.log(`\nRESULT: ${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
