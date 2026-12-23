# cpptools companion

[English](https://github.com/gagmeng/vscode-cpptools-companion/blob/main/README.md) | [简体中文](https://github.com/gagmeng/vscode-cpptools-companion/blob/main/README_CN.md)

![cpptools companion：让 C/C++ 开发不再受限](https://raw.githubusercontent.com/gagmeng/vscode-cpptools-companion/main/docs/promo.png)

> `ms-vscode.cpptools` 的运行时兼容扩展，面向 Cursor 等 VS Code 衍生宿主。

- 扩展 ID：`gagmeng.cpptools-companion`
- 版本：`1.0.4`
- 分发格式：单文件 VSIX，无运行时依赖、网络请求或遥测
- 历史实机记录：Windows x64 本地工作区，Cursor 3.33.23（窗口名称为 Grok Build）与 `ms-vscode.cpptools` 1.36.0。见 [端到端日志](#35-历史端到端日志)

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

模块钩子依据已安装的 `ms-vscode.cpptools` 清单定位 JavaScript 入口，并在加载时检查源码。

`transformBundleSource` 的目标是打包产物里这一段：

```js
clientInfo: {
    name: vscode_1.env.appName,     // ← "Cursor" / "Windsurf" / ...
    version: vscode_1.version
}
```

匹配到预期结构时，钩子把 `name` 的值改为 `"Visual Studio Code"`，再从内存编译模块。

> 关键点：`module._compile(patched, filename)` 只是**用另一份字符串**编译，
> `require.cache`、相对 `require`、`__dirname` 全部照常，磁盘上的文件哈希不变。

### 3.2 第二层：进程 spawn 钩子（兜底）

模块层依赖「本扩展先于 cpptools 被加载」。如果顺序输了、或者哪天 cpptools 换了打包方式，
就用与源码形态无关的一层：

`attachRewrite` 对新启动的 cpptools 语言服务器输入做**帧级**处理。

```
客户端写入 → [解析 Content-Length 分帧] → 改写初始化帧 → 服务器 stdin
服务器 stdout → 客户端读取
```

改写逻辑只有三个动作：

1. 缓冲到凑齐 `\r\n\r\n` + `Content-Length` 指定的字节数；
2. `JSON.parse` 帧体，若 `method === "initialize"` 就把 `params.clientInfo.name` 换成
   `"Visual Studio Code"`，再 `JSON.stringify` 回去；
3. 重算 `Content-Length`，写回服务器 stdin。后续帧原样透传。

输入转发遵循服务器 stdin 的背压信号。扩展观察 `cpptools/initialize` 的响应，用于确认服务器初始化是否成功。

### 3.3 为什么是两层，而不是一层

| | 模块层 | spawn 层 |
| --- | --- | --- |
| 拦截点 | cpptools 的入口模块加载时 | 语言服务器进程创建时 |
| 依赖 | 入口模块中 `clientInfo` 的结构 | 服务器使用已识别的 `spawn` 路径和 stdio 帧协议 |
| 覆盖 | 首次加载 | 正常启动和重启后创建的新进程 |

两层都命中也不会出问题：第二次改写的值和已经改好的值相同，幂等。

### 3.4 激活顺序与自动恢复

| 触发点 | 谁先 | 说明 |
| --- | --- | --- |
| `*`、`onStartupFinished` | 本扩展 | 在扩展宿主启动时安装钩子 |
| `onLanguage:c` / `cpp` / `cuda-cpp` | 两者同时 | 声明了与 cpptools 相同的语言事件，同一起跑线 |

恢复窗口时，已打开的 `.cpp` 会先触发 `onLanguage:cpp`，此时两者同时被唤醒。
本扩展只有几 KB，加载远快于 6 MB 的 cpptools，因此通常能先装好钩子
（实测日志：本扩展激活时 cpptools 尚未激活）。若某些宿主派发顺序不同、
本扩展仍然晚到，日志里会看到 `安装钩子时 cpptools: … 已激活（本扩展到得较晚）`。

在监视窗口内，自动恢复要求 cpptools 已激活，且有打开的 C/C++ 文档启用了 IntelliSense。
如果当前扩展宿主尚未跟踪到服务器，会预留 8 秒供正常启动。已跟踪的服务器可以使用剩余监视时间完成初始化。
监视结束后，启用的钩子仍会处理新加载的模块和新启动的服务器。

重启优先作用于当前扩展宿主已跟踪的 cpptools 子进程，由 cpptools 自身重新创建客户端和服务器。
若一个都追踪不到，会退回按映像名结束 `cpptools*.exe`（旧版验证过的路径），
让 cpptools 判定崩溃后重建客户端。发出重启信号后最多等待 15 秒，
直到新进程成功响应 `cpptools/initialize`；等待超时才会提示重载当前窗口。

> 注意：按映像名结束进程会作用于本机所有同名进程，包括其它编辑器窗口正在使用的
> `cpptools.exe`。这是为了覆盖「本扩展晚于 cpptools 激活、服务器早已被拒绝退出」
> 这类没有活进程可操作的场景。

本扩展声明 `extensionKind: ["workspace"]`。两个扩展需要运行在同一个 Node.js 扩展宿主中。

### 3.5 历史端到端日志

以下日志来自改名为 `cpptools-companion` 后的 Windows 本地实机复测。
当时使用 Cursor 3.33.23，`ms-vscode.cpptools@1.36.0` 的 `dist/src/main.js` 是**官方原文**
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

> 这次复测打开 `.cpp` 文件时，默认 90 秒的监视窗口已经结束。模块钩子仍在工作，因此处理了随后加载的 cpptools 模块。

## 4. 安装与使用

![Cursor 扩展面板中的 cpptools companion](https://raw.githubusercontent.com/gagmeng/vscode-cpptools-companion/main/docs/extension-panel.png)

### 4.1 安装

从 [Open VSX](https://open-vsx.org/extension/gagmeng/cpptools-companion) 安装（支持 Open VSX 的编辑器，
如 Cursor、Windsurf、VSCodium、Trae），或直接安装 VSIX：

在 Cursor 里：`Ctrl+Shift+X` → 扩展面板右上角 `...` → **Install from VSIX…** → 选
`cpptools-companion-1.0.4.vsix`。

命令行安装：

```powershell
# 从 Open VSX 安装（Cursor）
$cli = "$env:LOCALAPPDATA\Programs\cursor\resources\app\bin\cursor.cmd"
cmd /c "`"$cli`" --install-extension gagmeng.cpptools-companion"

# 或安装本地 VSIX
cmd /c "`"$cli`" --install-extension `"$PWD\cpptools-companion-1.0.4.vsix`" --force"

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
cmd /c "`"$cli`" --uninstall-extension gagmeng.cpptools-companion"
```

卸载后行为立即回到原样（本扩展不改任何持久化状态）。若你同时装了补丁版 cpptools，
卸掉本扩展也不影响补丁版继续工作。

## 5. 验证是否生效

1. 打开启用了 IntelliSense 的 `.cpp` 文件，尝试 C/C++ 补全或跳转定义，确认当前文档的语言功能。
2. 在命令面板运行 `cpptools companion: 显示状态`。输出窗口会显示两个钩子的计数，以及当前宿主跟踪的存活服务器和初始化成功的服务器数量。
3. 在 Windows 的 `%TEMP%\cpptools-companion.log` 查看诊断日志。其他系统使用扩展宿主的临时目录。初始化成功表示存活服务器已成功响应 `cpptools/initialize`。

## 6. 设置项与命令

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `cpptoolsCompanion.enabled` | `true` | 关闭后停止后续改写，已加载的内存改写在重载窗口时清除。重新打开后钩子恢复工作 |
| `cpptoolsCompanion.autoRestart` | `true` | 监视窗口内尝试恢复尚未成功初始化的语言服务。关闭后仍可手动重启 |
| `cpptoolsCompanion.watchSeconds` | `90` | 自动恢复的监视时长（10–600 秒）。启用的钩子在监视结束后继续工作 |

| 命令 | 作用 |
| --- | --- |
| `cpptools companion: 显示状态` | 显示宿主、配置、cpptools 状态、钩子计数、存活服务器和初始化成功的服务器数量 |
| `cpptools companion: 重启 C/C++ 语言服务` | 重启当前宿主已跟踪的服务器并等待初始化结果。无法重启或等待超时时提示重载 |

手动重启要求至少一个工作区文件夹或已打开的独立 C/C++ 文档启用了 IntelliSense。
未打开文件夹时，也可以使用全局 IntelliSense 设置。

> **从旧版升级的用户注意**：配置项前缀已由 `cpptoolsHostUnlock.*` 改为 `cpptoolsCompanion.*`。
> 旧版写在 `settings.json` 里的 `"cpptoolsHostUnlock.enabled"` 等键**不会被读取**，
> 需要手动改名，否则实际生效的是默认值。在新版设置界面里改一次会自动写成新键。

## 7. 常见问题

**装完没反应？**
打开启用了 IntelliSense 的 C/C++ 文档，运行 `cpptools companion: 显示状态`，查看 cpptools 是否已激活及服务器是否已初始化。
自动恢复的监视窗口结束后，仍可手动运行 `cpptools companion: 重启 C/C++ 语言服务`。

**收到「重载窗口」提示？**
当前扩展宿主没有可重启的服务器，或重启后 15 秒内未收到新进程成功初始化的响应。
点击「重载窗口」会重新启动当前窗口的扩展宿主。

**升级 cpptools 之后要做什么？**
通常什么都不用做：模块层按结构匹配，spawn 层只认协议帧。真失效了看日志定位 —— 这比补丁 VSIX
（每次升级都要重打一遍 `main.js`）省事。

**同时装了打补丁的 cpptools 会冲突吗？**
不会。补丁版已经把源码改成白名单值，模块层此时不会命中；spawn 层改写的也是同一个值。幂等。

**Remote-SSH / WSL / Dev Container 里能用吗？**
远端场景要求本扩展和 `ms-vscode.cpptools` 都安装并运行在同一个远端 Node.js 扩展宿主中。
仓库内的端到端记录目前覆盖 Windows x64 上的 Cursor 本地工作区。Remote-SSH、WSL 和 Dev Container 的兼容性仍待验证。

**它会不会修改我的文件 / 联网？**
不。内存里替换字符串 + 改写进程流；不写任何文件（除了自己的日志），不发任何网络请求。
日志在 `%TEMP%\cpptools-companion.log`，超过 1 MB 时自动轮转为 `.log.old`。

## 8. 自己构建与测试

```
vscode-cpptools-companion/
├─ build-vsix.ps1                 # 打包：zip 条目用 / 分隔，PowerShell 5.1 可用
├─ make-icon.py                   # 由 LanguageCCPP_color_128x.png 生成 icon.png
├─ README.md                      # 英文说明（GitHub 默认首页）
├─ README_CN.md                   # 中文说明
├─ extension/                     # VSIX 里的 extension/ 目录
│  ├─ package.json                # 扩展入口、激活事件、设置、命令和图标
│  ├─ extension.js                # 激活、顺序监视、配置热更新、命令注册
│  ├─ lib/hostpatch.js            # 两层钩子 + LSP 帧改写 + 运行时开关
│  ├─ icon.png
│  └─ README.md                   # README_CN.md 的副本（Open VSX 页面展示）
├─ test/
│  ├─ lsp-hook-test.js            # 拿真 cpptools.exe 做 A/B 协议测试
│  ├─ module-hook-test.js         # 模块层测试（自动找本机 cpptools，找不到则降级）
│  ├─ extension-lifecycle-test.js # 扩展生命周期测试
│  ├─ server-initialization-test.js # 服务器初始化响应测试
│  └─ settings.json               # 已签入，测试直接使用
├─ docs/
│  ├─ promo.png                   # 顶部宣传图
│  └─ extension-panel.png         # 扩展面板截图
├─ .github/workflows/release.yml  # push tag 时自动打包并发布 Release
├─ ANALYSIS.md                    # 可行性分析 + 证据表
├─ LanguageCCPP_color_128x.png    # 图标源素材
└─ cpptools-companion-1.0.4.vsix
```

运行测试需要支持 `node --test` 的 Node.js。使用真实服务器的 A/B 用例适用于 Windows 上的 `ms-vscode.cpptools` 1.36.0。

```powershell
# 打包（省略 -OutVsix 时按 package.json 的版本自动命名）
& .\build-vsix.ps1

# 模块层测试：自动在 ~/.cursor、~/.vscode 等目录找本机 cpptools，
# 也可用 OFFICIAL_MAIN_JS 指定 main.js 路径；找不到时降级到假 bundle 用例。
node .\test\module-hook-test.js       # RESULT: PASS

# 自动恢复、重启和服务器初始化响应的测试
node --test test/extension-lifecycle-test.js test/server-initialization-test.js

# A/B 用例默认使用 Cursor 扩展目录里的 1.36.0。
# 如果安装在别处，用 CPPTOOLS_EXE 指定同一版本可执行文件的绝对路径。
$env:USE_HOOK = '0'; node .\test\lsp-hook-test.js     # licenseBlocked: true
$env:USE_HOOK = '1'; node .\test\lsp-hook-test.js     # licenseBlocked: false
```

任一组出现请求超时或结果与预期不符时，脚本返回非零退出码。

### 8.1 发布

`.github/workflows/release.yml` 在推送 `v*` 形式的 tag 时自动执行：
校验 tag、`extension/package.json`、`extension.vsixmanifest` 三处版本和发布者一致 →
用 `build-vsix.ps1` 打包 → 校验包内条目 → 运行模块、生命周期和初始化响应测试 →
用 `ovsx publish` 发布到 [Open VSX](https://open-vsx.org/extension/gagmeng/cpptools-companion)（需要仓库 secret `OVSXTOKEN`）→
创建 GitHub Release 并附上 VSIX。

```powershell
# 发布新版本：先改版本号和发布者，再打 tag 推送
#   extension/package.json          "version"、"publisher"
#   extension.vsixmanifest          <Identity ... Version="..." Publisher="..."/>
git commit -am "Release 1.0.4"
git tag v1.0.4
git push origin main --tags
```

版本号不一致时工作流会在「Resolve version and tag」这一步直接失败，不会产出错误的包。
也可以用 `workflow_dispatch` 手动触发，填入要发布的 tag。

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
