# 能不能用「新写一个 VSIX」代替「打补丁 cpptools」？—— 能，已实现并实测

结论先说：**可以。早期 `cpptools-host-unlock` 版本已在 Cursor 3.33.23 上实机验证通过**，
本文记录的就是那次验证的结论与证据。
思路不是去改 `ms-vscode.cpptools` 的任何文件，而是在**运行时**把客户端发出去的那一帧 LSP 数据里的
`clientInfo.name` 改成微软白名单里的名字。判定完全发生在数据上，改数据就行，不必改代码文件。

产物：`cpptools-companion-1.0.0.vsix`（约 51 KB）。下文证据均来自早期 `cpptools-host-unlock`
版本的实机运行；改名后的 `cpptools-companion` 包尚未实机安装，其行为与前者相同（仅改了名称、
图标与命令文案）。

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
| 进程 spawn | hook `child_process.spawn`，换掉 `ChildProcess.stdin/stdout`，改写第一帧 `initialize` 再转发 | ✅ 兜底 |
| API 伪造 | 篡改 `vscode.env.appName` | ❌ 不可行：每个扩展拿到的 `env` 是各自新建的对象，改不到 cpptools 那一份 |
| 依赖注入 | `extensionDependencies: ms-vscode.cpptools` | ❌ 反向：会把 cpptools **先**激活，正好输掉顺序 |

## 2. 三层实测证据

### 2.1 协议层 A/B（真 `cpptools.exe`，客户端自称 Cursor）

同一个握手脚本，只切换「有没有 spawn hook」：

| | license 提示 | `cpptools/initialize.shouldShutdown` | 遥测 |
| --- | --- | --- | --- |
| 无 hook（对照） | ✅ 弹出（`cpptools/showMessageWindow`） | `true` | `CppToolsInitialize`, `InitFailed` |
| 有 hook | ❌ 不弹 | `false` | 只有 `CppToolsInitialize` |

命令：`node test/lsp-hook-test.js` / `USE_HOOK=0 node test/lsp-hook-test.js`

### 2.2 模块层测试

`node test/module-hook-test.js`：把官方的 `main.js` 通过钩子编译后，导出的
`clientInfo.name` 变成 `"Visual Studio Code"`，而磁盘上的文件保持 `name: vscode_1.env.appName,` 原样。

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
- 日志原样留档：运行时写入 `%TEMP%\cpptools-companion.log`；归类存档的实测日志
  以 `evidence-hostunlock.log` 命名，但不随仓库分发（见 `.gitignore` 的 `*.log`）。
  该归档名沿用早期代号，仅为与旧证据文件对应。

顺带确认一件事：你这台机器的窗口标题是 **Grok Build**（Cursor 3.33.23 的产品名），但
`vscode.env.appName` 仍是 `"Cursor"` —— 白名单两个值都不匹配，所以限制照旧触发。

## 3. 唯一的真实约束：激活顺序

模块层要求「本扩展先于 cpptools 被 require」。实测 `activationEvents: ["*"]` 比
`onLanguage:cpp` 早 **87 秒**，正常稳赢。仍然做了三重兜底：

1. `*` + `onStartupFinished` 双事件，最早阶段激活；
2. 严格**不**声明 `extensionDependencies`（否则 cpptools 抢先激活）；
3. 万一真的后到：spawn hook 与模块加载无关，照样拦得住；再不行就 `taskkill /IM cpptools.exe`，
   cpptools 的 `errorHandler.closed` 会 `recreateClients()` 重启客户端 → 新进程走 spawn hook；
   仍不成就提示「重载窗口」一次。

`extensionKind: ["workspace"]` 是必须的：cpptools 跑在 workspace 扩展宿主里，
Remote-SSH / WSL / Dev Container 场景下本扩展也要跟到远端去，才能共享同一个 `Module` / `child_process`。

## 4. 和「补丁 VSIX」怎么选

| | 补丁 VSIX（已交付） | 本扩展（companion） |
| --- | --- | --- |
| 改磁盘文件 | 改 `dist/src/main.js` 一行 | 不改，文件哈希保持官方 |
| cpptools 升级 | 要重打一次 | 一般免维护（模块层按结构匹配，spawn 层与版本无关） |
| 生效确定性 | 100% | 依赖激活顺序（已实测稳赢 + 三重兜底） |
| 附加复杂度 | 0 | 一个常驻的内存钩子 + 一条日志 |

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
├─ cpptools-companion-1.0.0.vsix       打包产物
├─ build-vsix.ps1                      重新打包（zip 条目用 / 分隔）
├─ make-icon.py                        由 LanguageCCPP_color_128x.png 生成 icon.png 与预览图
├─ icon-preview.png                    多尺寸预览（256/128/64/48/32/16）
├─ LanguageCCPP_color_128x.png         图标源素材
├─ extension.vsixmanifest
├─ [Content_Types].xml
├─ README.md                           用户向说明
├─ ANALYSIS.md                         本文
├─ LICENSE                             MIT
├─ .gitignore
├─ extension/
│  ├─ package.json                     activationEvents: *, extensionKind: workspace, icon
│  ├─ icon.png                         256x256 扩展图标
│  ├─ extension.js                     激活、监视、配置热更新、两个命令
│  ├─ README.md                        与根 README 同源
│  └─ lib/hostpatch.js                 模块钩子 + spawn 钩子 + 帧改写 + 运行时开关
└─ test/
   ├─ lsp-hook-test.js                 真 cpptools.exe 的 A/B 协议测试
   ├─ module-hook-test.js              模块层测试（自动定位本机 cpptools）
   ├─ dump-settings.py                 可选：重新生成 settings.json
   └─ settings.json                    已签入，测试直接用
```
