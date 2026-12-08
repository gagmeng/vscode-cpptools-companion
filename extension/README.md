# cpptools companion

> 让官方 **ms-vscode.cpptools** 在 Cursor / Windsurf / VSCodium / Trae / Grok Build 这类非微软宿主里
> 正常启动 C/C++ 语言服务 —— **不修改 cpptools 的任何安装文件**。

- 扩展 ID：`local.cpptools-companion`
- 版本：`1.0.0`
- 体积：单文件 VSIX 约 52 KB，零依赖、无网络请求、无遥测
- 已实测宿主：Cursor 3.33.23（产品名 Grok Build，`vscode.env.appName = "Cursor"`），Windows x64

---

## 目录

1. [你会遇到的症状](#1-你会遇到的症状)
2. [它到底卡在哪：原理](#2-它到底卡在哪原理)
3. [本扩展怎么绕过去：实现细节](#3-本扩展怎么绕过去实现细节)
4. [安装与使用](#4-安装与使用)
5. [验证是否生效](#5-验证是否生效)
6. [设置项与命令](#6-设置项与命令)
7. [常见问题](#7-常见问题)
8. [自己构建与测试](#8-自己构建与测试)
9. [友情链接](#9-友情链接)
10. [免责声明](#10-免责声明)

---

## 1. 你会遇到的症状

在 Cursor 等宿主里装完官方 C/C++ 扩展，打开任意 `.cpp` 文件，会弹一个窗口：

> The C/C++ extension may be used only with Microsoft Visual Studio, Visual Studio for Mac,
> Visual Studio Code, Azure DevOps, Team Foundation Server, and successor Microsoft products
> and services to develop and test your applications.

紧接着：IntelliSense、跳转定义、错误波浪线、格式化 —— 全部失效；
任务管理器里 `cpptools.exe` 起来一下又消失。扩展本身没有报错，因为它「以为」自己只是被策略拒绝了。

## 2. 它到底卡在哪：原理

`ms-vscode.cpptools` 的智能感知不是 TypeScript 写的，而是一个独立的语言服务器进程
`extension/bin/cpptools.exe`（闭源二进制）。扩展端启动它、走 LSP over stdio 通信：

```
扩展（客户端）                                    cpptools.exe（服务器）
     │  spawn --stdio                                │
     ├──────────────────────────────────────────────►│
     │  initialize { clientInfo: { name: <宿主名> }} │   ← 唯一的判定点
     │                                               │
     │                                  name ∈ { "Visual Studio Code",
     │                                           "Visual Studio Code - Insiders" } ?
     │                                               │
     │            否 ←───────────────────────────────┤  是
     │  InitFailed                                  │
     │  cpptools/showMessageWindow(license 文本)     │
     │  cpptools/initialize → { shouldShutdown:true }│
     │◄──────────────────────────────────────────────┤
     ├── 停掉客户端，IntelliSense 全灭                 │
```

三个关键事实（都是实测出来的，不是猜的）：

1. **判定只看 `clientInfo.name` 一个字段。** 这个名字由打包进 cpptools 的
   vscode-languageclient 自动填成 `vscode.env.appName`，在 Cursor 里就是 `"Cursor"`，
   在 Windsurf 里是 `"Windsurf"`……总之不在白名单。
2. **`VSCODE_PID`、父进程名、可执行文件路径都不参与判定**，只进遥测（而且是哈希过的）。
   所以「伪造父进程 / 改 PID」这类思路没有意义。
3. **判定发生在服务器进程里，不在扩展 JS 里。** 所以在扩展侧改配置、改设置、改环境变量都没用
   —— 除非改到发出去的那一帧数据本身。想直接篡改 `vscode.env.appName` 也不行：
   每个扩展拿到的 `env` 是各自新建的对象，改不到 cpptools 那一份。

实测对照（同一个真 `cpptools.exe`，客户端自称 `Cursor`，只切换有没有钩子）：

| | license 弹窗 | `cpptools/initialize.shouldShutdown` | 遥测 |
| --- | --- | --- | --- |
| 无钩子 | ✅ 弹出 | `true` | `CppToolsInitialize` + `InitFailed` |
| 有钩子 | ❌ 不弹 | `false` | 只有 `CppToolsInitialize` |

## 3. 本扩展怎么绕过去：实现细节

判定读的是**线上的数据**，那就改数据。本扩展在扩展宿主进程里装两层钩子：

### 3.1 第一层：模块加载钩子（主用）

```js
Module._extensions['.js'] = function (module, filename) {
    if (/cpptools/i.test(filename) && /[\\/]main\.js$/i.test(filename)) {
        const source = fs.readFileSync(filename, 'utf8');
        const patched = transformBundleSource(source);   // 只改 clientInfo.name 那一处
        if (patched !== source) {
            return module._compile(patched, filename);   // 用改过的源码编译，磁盘文件不动
        }
    }
    return original(module, filename);
};
```

`transformBundleSource` 的目标是打包产物里这一段：

```js
clientInfo: {
    name: vscode_1.env.appName,     // ← "Cursor" / "Windsurf" / ...
    version: vscode_1.version
}
```

正则 `(clientInfo\s*:\s*\{\s*\r?\n\s*name\s*:\s*)([^,\r\n]+)(\s*,\s*\r?\n\s*version\s*:)`
把中间那个表达式换成字符串字面量 `"Visual Studio Code"`，其余字节原样保留。

> 关键点：`module._compile(patched, filename)` 只是**用另一份字符串**编译，
> `require.cache`、相对 `require`、`__dirname` 全部照常，磁盘上的文件哈希不变。

### 3.2 第二层：进程 spawn 钩子（兜底）

模块层依赖「本扩展先于 cpptools 被加载」。如果顺序输了、或者哪天 cpptools 换了打包方式，
就用与源码形态无关的一层：

```js
cp.spawn = function (command, args, options) {
    const child = originalSpawn.apply(this, arguments);
    if (isCpptoolsServer(command)) {      // basename === cpptools.exe / cpptools
        attachRewrite(child);             // 换掉 child.stdin / child.stdout
    }
    return child;
};
```

`attachRewrite` 在 `ChildProcess` 上挂两个 `PassThrough`，做**帧级**改写：

```
客户端写入 → PassThrough(toServer) → [解析 Content-Length 分帧] → 改写第一帧 → 真 stdin
服务器输出 → 真 stdout → PassThrough(fromServer) → 客户端读取（完全透传）
```

改写逻辑只有三个动作：

1. 缓冲到凑齐 `\r\n\r\n` + `Content-Length` 指定的字节数；
2. `JSON.parse` 帧体，若 `method === "initialize"` 就把 `params.clientInfo.name` 换成
   `"Visual Studio Code"`，再 `JSON.stringify` 回去；
3. 重算 `Content-Length`，写回真 stdin；**之后所有帧原样透传**（initialize 永远是客户端发的第一帧）。

同时接管生命周期：`toServer` 的 `finish` → 关真 stdin；真 stdout 的 `end` / 子进程 `exit` → 关 `fromServer`。
整个过程没有第二个代理进程，也没有孤儿进程。

### 3.3 为什么是两层，而不是一层

| | 模块层 | spawn 层 |
| --- | --- | --- |
| 拦截点 | cpptools 的 JS 被 `require` 时 | 语言服务器进程被创建时 |
| 依赖 | 产物里 `clientInfo` 的结构 | 只依赖 LSP 分帧格式（协议级，稳定） |
| 怕什么 | 激活顺序晚、打包结构大改 | 钩子装得比 spawn 晚 |
| 覆盖 | 首次加载 | **服务器重启、崩溃重建、晚到激活** |

两层都命中也不会出问题：第二次改写的值和已经改好的值相同，幂等。

### 3.4 激活顺序（唯一的真实约束）

| 触发点 | 谁先 | 说明 |
| --- | --- | --- |
| `activationEvents: ["*"]` | 本扩展 | 最早期激活，实测比 cpptools 早 **87 秒** |
| `onLanguage:cpp` | cpptools | 打开 `.cpp` 文件才触发 |

保证不输的三重兜底：

1. 只声明 `*` / `onStartupFinished`，**绝不**声明 `extensionDependencies: ["ms-vscode.cpptools"]`
   —— 那会把 cpptools 反过来激活在先，正好输掉顺序；
2. 真后到也没关系：`spawn` 钩子与模块加载顺序无关，照样拦得住新建的服务器进程；
3. 服务器已经在跑且带着错误的名字：`taskkill /IM cpptools.exe`，cpptools 的
   `errorHandler.closed` 会走 `clients.recreateClients()` 重建客户端并重新 spawn，
   新进程就会经过 spawn 钩子；仍失败则弹一次「重载窗口」提示。

`extensionKind: ["workspace"]` 是必须的：cpptools 是 workspace 扩展，Remote-SSH / WSL / Dev Container
场景下它跑在**远端扩展宿主**里，本扩展必须跟过去才能共享同一个 `Module` 和 `child_process`。

### 3.5 真实宿主端到端日志

条件：Cursor 3.33.23，`ms-vscode.cpptools@1.36.0` 的 `dist/src/main.js` 是**官方原文**
（`name: vscode_1.env.appName,` 计 1 处，`name: "Visual Studio Code",` 计 0 处），
只装 `local.cpptools-companion@1.0.0`，打开一个含 `.cpp` 的文件夹工作区。

```
09:44:36  activate v1.0.0 | appName="Cursor"
09:44:36  hooks 就绪 (module=0, spawn=0)
09:46:07  监视结束：module=0, spawn=0
09:48:45  module hook: 已改写 ...\ms-vscode.cpptools-1.36.0\dist\src\main.js   ← 内存里改的
```

`module hook` 命中后，`cpptools.exe` / `cpptools-srv` / `cpptools-srv2` 启动并持续存活
（峰值 `cpptools.exe` ×2、`srv` ×1、`srv2` ×9，随后按空闲回收缩减到 `exe` ×2、`srv` ×1、`srv2` ×2）。

事后复查磁盘：`name: vscode_1.env.appName,` 仍为 1 处，`name: "Visual Studio Code",` 为 0 处 —— 文件从未被改动。

> 日志里 `监视结束` 早于 `module hook` 是正常现象：扩展随工作区打开而激活，cpptools 要等
> `.cpp` 真正在编辑器里打开才激活，中间可能超过默认 90 秒的监视窗口。模块层钩子是常驻的
> `Module._extensions` 改写，不依赖监视逻辑，cpptools 后到同样会命中。想让晚到场景也自动
> 补救，调大 `cpptoolsCompanion.watchSeconds` 即可。

## 4. 安装与使用

### 4.1 安装

在 Cursor 里：`Ctrl+Shift+X` → 扩展面板右上角 `...` → **Install from VSIX…** → 选
`cpptools-companion-1.0.0.vsix`。

命令行安装：

```powershell
# Cursor（Windows 默认路径）
$cli = "$env:LOCALAPPDATA\Programs\cursor\resources\app\bin\cursor.cmd"
cmd /c "`"$cli`" --install-extension `"$PWD\cpptools-companion-1.0.0.vsix`" --force"

# VS Code / VSCodium 同理，把 $cli 换成各自的 bin\code.cmd
```

装完**重载一次窗口**（`Ctrl+Shift+P` → `Developer: Reload Window`）。
之后正常打开 `.cpp` 文件即可，不需要任何额外操作。

### 4.2 前置条件

- 已安装官方 `ms-vscode.cpptools`（原版即可，**不需要**打补丁的 VSIX）；
- 工作区处于**可信模式**（cpptools 声明了 `untrustedWorkspaces.supported: false`，
  受限模式（Restricted Mode）下它根本不会激活，这不属于本扩展能处理的范围）。

### 4.3 卸载 / 回滚

```powershell
cmd /c "`"$cli`" --uninstall-extension local.cpptools-companion"
```

卸载后行为立即回到原样（本扩展不改任何持久化状态）。若你同时装了补丁版 cpptools，
卸掉本扩展也不影响补丁版继续工作。

## 5. 验证是否生效

三种办法，任选：

1. **看进程**：打开一个 `.cpp` 后，任务管理器里应能看到 `cpptools.exe` 常驻（以前是闪退）。
2. **看状态命令**：`Ctrl+Shift+P` → `cpptools companion: 显示状态`，输出窗口会打印
   `module hook 命中: N` / `spawn hook 命中: N`，至少一个不为 0 才算真正接管。
   只命中 module 层时 `spawn` 为 0 属正常：源码已被内存改写，服务器直接以正确名字启动，
   兜底层无需介入。
3. **看日志**：`%TEMP%\cpptools-companion.log`（Linux/macOS：`$TMPDIR/cpptools-companion.log`），
   正常应出现 `module hook: 已改写 ...` 或 `spawn hook: initialize.clientInfo.name 已改写`。

## 6. 设置项与命令

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `cpptoolsCompanion.enabled` | `true` | 总开关。修改后**立即生效，无需重载窗口**：关掉时钩子停止改写（退化为透传），打开时自动恢复 |
| `cpptoolsCompanion.autoRestart` | `true` | cpptools 先激活时，是否自动重启一次语言服务让钩子生效 |
| `cpptoolsCompanion.watchSeconds` | `90` | 激活后监视 cpptools 启动多久（10–600 秒）。超过窗口才打开 `.cpp`，可手动执行「重启语言服务」命令 |

| 命令 | 作用 |
| --- | --- |
| `cpptools companion: 显示状态` | 打印宿主名、开关状态、cpptools 状态、两层钩子命中数、监视窗口 |
| `cpptools companion: 重启 C/C++ 语言服务` | 手动 `taskkill` 语言服务器，触发 cpptools 重建并重新经过钩子 |

> **从旧版升级的用户注意**：配置项前缀已由 `cpptoolsHostUnlock.*` 改为 `cpptoolsCompanion.*`。
> 旧版写在 `settings.json` 里的 `"cpptoolsHostUnlock.enabled"` 等键**不会被读取**，
> 需要手动改名，否则实际生效的是默认值。在新版设置界面里改一次会自动写成新键。

## 7. 常见问题

**装完没反应？**
先重载窗口。若仍不行，看日志：一行都没有说明扩展没激活（检查是否被禁用/是否装在了远端）；
有 `hooks 就绪` 但没有 `module hook`，说明 cpptools 当时还没激活 —— 打开一个 `.cpp` 再看。
若打开 `.cpp` 时已超过 `watchSeconds` 监视窗口，晚到兜底不会自动触发，执行一次
`cpptools companion: 重启 C/C++ 语言服务` 即可。

**弹了「需要重载一次窗口」？**
说明 cpptools 抢在扩展前面加载并且已经进了 failsafe 状态。点「重载窗口」一次即可，之后不会反复出现。

**升级 cpptools 之后要做什么？**
通常什么都不用做：模块层按结构匹配，spawn 层只认协议帧。真失效了看日志定位 —— 这比补丁 VSIX
（每次升级都要重打一遍 `main.js`）省事。

**同时装了打补丁的 cpptools 会冲突吗？**
不会。补丁版已经把源码改成白名单值，模块层此时不会命中；spawn 层改写的也是同一个值。幂等。

**Remote-SSH / WSL / Dev Container 里能用吗？**
能。扩展声明了 `extensionKind: ["workspace"]`，会装到远端扩展宿主里和 cpptools 同侧运行。
注意要在**远端**完成安装（扩展面板里对应条目的 "Install in SSH: xxx"）。

**它会不会修改我的文件 / 联网？**
不。内存里替换字符串 + 改写进程流；不写任何文件（除了自己的日志），不发任何网络请求。
日志在 `%TEMP%\cpptools-companion.log`，超过 1 MB 时自动轮转为 `.log.old`。

## 8. 自己构建与测试

```
vscode-cpptools-companion/
├─ build-vsix.ps1                 # 打包：zip 条目用 / 分隔，PowerShell 5.1 可用
├─ make-icon.py                   # 由 LanguageCCPP_color_128x.png 生成 icon.png
├─ extension/                     # VSIX 里的 extension/ 目录
│  ├─ package.json                # "icon", activationEvents ["*"], extensionKind ["workspace"]
│  ├─ extension.js                # 激活、顺序监视、配置热更新、命令注册
│  ├─ lib/hostpatch.js            # 两层钩子 + LSP 帧改写 + 运行时开关
│  ├─ icon.png
│  └─ README.md                   # 与本文同源
├─ test/
│  ├─ lsp-hook-test.js            # 拿真 cpptools.exe 做 A/B 协议测试
│  ├─ module-hook-test.js         # 模块层测试（自动找本机 cpptools，找不到则降级）
│  └─ settings.json               # 已签入，测试直接使用
├─ ANALYSIS.md                    # 可行性分析 + 证据表
├─ LanguageCCPP_color_128x.png    # 图标源素材
└─ cpptools-companion-1.0.0.vsix
```

```powershell
# 打包
& .\build-vsix.ps1

# 模块层测试：自动在 ~/.cursor、~/.vscode 等目录找本机 cpptools，
# 也可用 OFFICIAL_MAIN_JS 指定 main.js 路径；找不到时降级到假 bundle 用例。
node .\test\module-hook-test.js       # RESULT: PASS

# A/B 协议测试（对照组应被拒绝，钩子组应放行）
$env:USE_HOOK = '0'; node .\test\lsp-hook-test.js     # licenseBlocked: true
$env:USE_HOOK = '1'; node .\test\lsp-hook-test.js     # licenseBlocked: false
```

## 9. 友情链接

- **[LINUX DO](https://linux.do/)** —— 中文技术社区，讨论开发、运维、折腾各种软件的地方。
  本扩展的思路最早就是在社区里被反复问到的「Cursor 里 C++ 插件用不了」话题下整理出来的。

## 10. 免责声明

1. 本扩展是**第三方独立作品**，与 Microsoft、Anysphere（Cursor）、VSCodium 及其关联方
   **没有任何隶属、授权或背书关系**。
2. 本扩展**不包含、不修改、不再分发** `ms-vscode.cpptools` 的任何二进制或源码。
   它只在运行时改写本进程内存中的字符串与管道数据，磁盘上 cpptools 的文件保持原样（哈希不变）。
   cpptools 的著作权与许可条款归 Microsoft 所有。
3. 是否在非微软宿主上使用 cpptools、是否使用本扩展，请**自行判断并承担相应后果**，
   包括但不限于你所在司法辖区法律、所在组织内部政策、以及 cpptools 许可条款可能带来的争议。
   作者不对任何直接或间接后果负责。
4. 软件按 **MIT 许可「原样」提供**，不附带任何明示或默示担保，包括适销性与特定用途适用性。
   使用风险由使用者自负；因使用本扩展导致的任何数据丢失、工作中断、项目损失，作者不承担责任。
5. 本扩展不收集、不上报任何数据，不含遥测、不含更新检查、不含网络请求。
6. 若你是相关权利方并认为本项目存在不妥，请通过项目仓库的 issue 联系，作者会及时处理。
