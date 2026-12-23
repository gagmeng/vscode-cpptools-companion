# cpptools companion 实现与历史验证

仓库包含 Windows x64 本地工作区上的两次实机记录。第 2.3 节记录早期 `cpptools-host-unlock`，
第 2.4 节记录改名后的 `local.cpptools-companion@1.0.0`。两次记录均使用 Cursor 3.33.23 和
`ms-vscode.cpptools` 1.36.0。

运行时兼容性处理发生在扩展宿主中。第 2 节保留了当时的协议测试、模块测试及实机日志。

---

## 1. 为什么这件事能成立

整条链路上唯一的判定点是：

```
客户端（vscode-languageclient）
   initialize.params.clientInfo.name = vscode.env.appName      ← "Cursor" / "Windsurf" / ...
        ↓  stdio, LSP 分帧
cpptools.exe  initialize handler
   只接受 {"Visual Studio Code", "Visual Studio Code - Insiders"}
        ↓ 否则
   InitFailed + cpptools/showMessageWindow(stringId 316) + cpptools/initialize → shouldShutdown: true
        ↓
扩展 client.ts 收到 shouldShutdown → 停掉客户端 → IntelliSense 全灭
```

`clientInfo.name` 是**线上数据**，而扩展宿主（extension host）里任何一段 JS 都能碰到这三个位置：

| 可下手的层 | 机制 | 是否采用 |
| --- | --- | --- |
| 模块加载 | `Module._extensions['.js']` 拦 cpptools 的 `dist/src/main.js`，`module._compile` 前替换源码里的 `name:` | ✅ 主用 |
| 进程 spawn | hook `child_process.spawn`，通过 `ChildProcess.stdin` 的流代理改写第一帧 `initialize` 再转发 | ✅ 兜底 |
| API 伪造 | 篡改 `vscode.env.appName` | ❌ 不可行：每个扩展拿到的 `env` 是各自新建的对象，改不到 cpptools 那一份 |
| 依赖注入 | `extensionDependencies: ms-vscode.cpptools` | ❌ 反向：会把 cpptools **先**激活，正好输掉顺序 |

## 2. 四层实测证据

### 2.1 协议层 A/B（真 `cpptools.exe`，客户端自称 Cursor）

同一个握手脚本，只切换「有没有 spawn hook」：

| | license 提示 | `cpptools/initialize.shouldShutdown` | 遥测 |
| --- | --- | --- | --- |
| 无 hook（对照） | ✅ 弹出（`cpptools/showMessageWindow`） | `true` | `CppToolsInitialize`, `InitFailed` |
| 有 hook | ❌ 不弹 | `false` | 只有 `CppToolsInitialize` |

测试入口为 `test/lsp-hook-test.js`，运行方式见 [README_CN 的构建与测试](README_CN.md#8-自己构建与测试)。

### 2.2 模块层测试

`test/module-hook-test.js` 分别检查官方文件的内存转换，以及模拟模块的加载结果和磁盘文件。
脚本会自动在 `~/.cursor`、`~/.vscode` 等目录定位本机 cpptools，也可以用 `OFFICIAL_MAIN_JS`
指定路径；都没找到时降级到内置的假 bundle 用例，不会中断。

历史运行结果：

```
[1] transformBundleSource
  官方 main.js: C:\Users\...\.cursor\extensions\ms-vscode.cpptools-1.36.0\dist\src\main.js
  PASS  源码被改写
  PASS  文件名符合"只改命名"预期 — before=6200231 after=6200231
  PASS  改写后的值是白名单名
  PASS  磁盘文件未被触碰
  PASS  结构不匹配时原样返回
[2] module hook 链路
  PASS  require 后 clientInfo.name 已改名 — {"name":"Visual Studio Code","version":"1.99.0"}
  PASS  磁盘上的假 bundle 保持原样 — vscode_1.env.appName
  PASS  钩子命中计数 > 0 — hits=1

RESULT: PASS
```

### 2.3 真实宿主端到端（关键）

条件：`ms-vscode.cpptools-1.36.0` 的 `dist/src/main.js` 是**官方原文**（`patched 行数 = 0`），
只额外装了本扩展。打开一个 `.cpp` 触发 cpptools 激活：

```
15:52:55  activate v1.0.0 | appName="Cursor"
15:52:55  hooks 就绪 (module=0, spawn=0)
15:54:22  module hook: 已改写 ...\ms-vscode.cpptools-1.36.0\dist\src\main.js
15:54:27  cpptools.exe / cpptools-srv / cpptools-srv2 ×2 启动，并持续存活
```

- `cpptools.exe` 起来后**没有退出**（打补丁前，它在 `initialize` 之后立刻收到 `shouldShutdown` 自行结束）；
- 事后复查磁盘：`name: vscode_1.env.appName,` 仍在，`name: "Visual Studio Code",` 为 0 → **文件从未被改**；
- 日志原样留档：运行时写入 `%TEMP%\cpptools-companion.log`，不随仓库分发（见 `.gitignore` 的 `*.log`）。

顺带确认一件事：你这台机器的窗口标题是 **Grok Build**（Cursor 3.33.23 的产品名），但
`vscode.env.appName` 仍是 `"Cursor"` —— 白名单两个值都不匹配，所以限制照旧触发。

### 2.4 改名后的 `cpptools-companion` 包实机复测

上述 2.3 是早期 `cpptools-host-unlock` 版本的记录。本节保留改名、换图标和修改配置前缀后，
对 `local.cpptools-companion@1.0.0` 进行的本地启动复测。

复测环境为 Windows x64 上的 Cursor 3.33.23 和 `ms-vscode.cpptools@1.36.0`（`dist/src/main.js` 为官方原文，
`name: vscode_1.env.appName,` 计 1 处、`name: "Visual Studio Code",` 计 0 处），
仅安装 `local.cpptools-companion@1.0.0`，打开一个含 `.cpp` 的本地文件夹工作区。

扩展日志（`%TEMP%\cpptools-companion.log` 原文）：

```
09:44:36  activate v1.0.0 | appName="Cursor"
09:44:36  hooks 就绪 (module=0, spawn=0)
09:46:07  监视结束：module=0, spawn=0
09:48:45  module hook: 已改写 ...\ms-vscode.cpptools-1.36.0\dist\src\main.js
```

Cursor 扩展宿主日志（`exthost.log`）记录的激活结果：

```
17:44:36.306 [info] ExtensionService#_doActivateExtension local.cpptools-companion, startup: false, activationEvent: '*'
17:44:36.317 [info] Extension activated success: local.cpptools-companion — 8ms
```

`module hook` 触发后，任务管理器里出现并持续的进程（峰值观察到
`cpptools.exe` ×2、`cpptools-srv.exe` ×1、`cpptools-srv2.exe` ×9；随后 cpptools
按空闲回收策略缩减了 `srv2` 实例，最少时仍有 `cpptools.exe` ×2、`srv.exe` ×1、
`srv2.exe` ×2 常驻）：

事后复查磁盘文件：`name: vscode_1.env.appName,` 仍为 1 处，`name: "Visual Studio Code",`
为 0 处 —— 与 2.3 一致，文件未被改动。

复测中，`09:46:07 监视结束：module=0, spawn=0` 早于 `09:48:45 module hook`。
首次打开 `.cpp` 文件时，默认 90 秒的监视窗口已经结束。模块钩子继续处理随后加载的 cpptools 模块。

### 2.5 激活顺序问题的定位与修复（另一台机器）

在一台 Cursor 版本相同的机器上，曾稳定复现「重载窗口后仍提示无法重启，彻底退出再打开才正常」。
日志显示每次都是本扩展晚于 cpptools：

```
安装钩子时 cpptools: 已安装 1.36.0，已激活（本扩展到得较晚，模块层可能已错过）
module hook: 0, spawn 总次数: 15（最近的命令全是 claude.exe / svn / git.exe，无 cpptools）
```

即 cpptools 先被 `onLanguage:cpp` 唤醒，服务器启动后立刻被 license 拒绝并退出，
之后不会自行重试；本扩展此时才激活，既没有模块可改写，也没有进程可结束。

修复是让两者由同一事件唤醒：本扩展补上 `onLanguage:c` / `cpp` / `cuda-cpp`。
由于本扩展只有数 KB 而 cpptools 约 6 MB，同一起跑线上通常能先完成激活。修复后同一台机器的日志：

```
14:41:49.368  安装钩子时 cpptools: 已安装 1.36.0，尚未激活
14:41:49.369  hooks 就绪 (module=0, spawn=0)
14:41:50.107  spawn hook: 开始跟踪 ...\ms-vscode.cpptools-1.36.0\bin\cpptools.exe
14:41:50.116  spawn hook: initialize.clientInfo.name 已改写
14:41:51.729  当前语言服务器已通过初始化握手，结束监视
```

另外，当本扩展确实晚到时，重启现在会退回按映像名结束 `cpptools*.exe`
（旧版验证过的路径），而不是只结束自己追踪到的进程。

## 3. 激活顺序与恢复

本扩展通过 `*`、`onStartupFinished` 和 `onLanguage:c` / `onLanguage:cpp` / `onLanguage:cuda-cpp` 激活。
后三个事件与 cpptools 完全相同，目的是在「恢复窗口时已有 `.cpp` 打开」这个场景下被同一事件唤醒。
实测表明此时本扩展先完成激活（日志：`安装钩子时 cpptools: … 尚未激活`），随后才轮到 cpptools。

模块钩子要求本扩展先于 cpptools 入口模块加载。若 cpptools 模块已经加载，进程钩子仍可处理此后启动的服务器。
若两者都错过（本扩展晚于 cpptools，且服务器已启动并被拒绝退出），日志会记录
`安装钩子时 cpptools: … 已激活（本扩展到得较晚）`，此时没有可编程的恢复手段，只能重载窗口。

自动恢复监视要求 cpptools 已激活，且打开的 C/C++ 文档启用了 IntelliSense。扩展以存活服务器对
`cpptools/initialize` 的成功响应确认握手。重启优先作用于当前宿主已跟踪的服务器；
一个都追踪不到时退回按映像名结束 `cpptools*.exe`，让 cpptools 重建客户端。
等待超时才会提示重载当前窗口。

本扩展声明 `extensionKind: ["workspace"]`。两个扩展需要运行在同一个 Node.js 扩展宿主中。
Remote-SSH、WSL 和 Dev Container 的端到端兼容性仍待验证。

## 4. 和「补丁 VSIX」怎么选

| | 补丁 VSIX（已交付） | 本扩展（companion） |
| --- | --- | --- |
| 改磁盘文件 | 改 `dist/src/main.js` 一行 | 不改，文件哈希保持官方 |
| cpptools 升级 | 按版本更新 | 需检查入口模块结构、进程启动和初始化协议是否兼容 |
| 生效条件 | 安装与目标版本对应的包 | 两个扩展在同一扩展宿主中运行，且钩子赶上模块加载或服务器启动 |
| 运行时组件 | cpptools 本身 | 模块钩子、进程钩子、启动监视和日志 |

两个可以同时装：补丁已在时模块层不命中（源码已经是目标值），spawn 层改写同样的值，幂等无副作用。

回滚 / 切换命令（把包路径换成你自己保存的位置）：

```powershell
$cli = "$env:LOCALAPPDATA\Programs\cursor\resources\app\bin\cursor.cmd"
# 回到补丁版
cmd /c "`"$cli`" --install-extension `"<补丁版 cpptools 的 vsix 路径>`" --force"
# 或者回到官方版（配合本扩展使用）
cmd /c "`"$cli`" --install-extension `"<官方 cpptools 的 vsix 路径>`" --force"
```

## 5. 文件清单

```
vscode-cpptools-companion/
├─ cpptools-companion-1.0.3.vsix       打包产物
├─ build-vsix.ps1                      重新打包（zip 条目用 / 分隔）
├─ make-icon.py                        由 LanguageCCPP_color_128x.png 生成 icon.png
├─ LanguageCCPP_color_128x.png         图标源素材
├─ extension.vsixmanifest
├─ [Content_Types].xml
├─ README.md                           英文用户向说明（GitHub 默认首页）
├─ README_CN.md                        中文用户向说明
├─ ANALYSIS.md                         本文
├─ LICENSE                             MIT
├─ .gitignore
├─ extension/
│  ├─ package.json                     activationEvents: *, onLanguage:{c,cpp,cuda-cpp}, extensionKind: workspace
│  ├─ icon.png                         256x256 扩展图标
│  ├─ extension.js                     激活、监视、配置热更新、两个命令
│  ├─ README.md                        README_CN.md 的副本（Open VSX 页面展示）
│  └─ lib/hostpatch.js                 模块钩子 + spawn 钩子 + 帧改写 + 运行时开关
└─ test/
   ├─ lsp-hook-test.js                 真 cpptools.exe 的 A/B 协议测试
   ├─ module-hook-test.js              模块层测试（自动定位本机 cpptools）
   └─ settings.json                    已签入，测试直接用
```
