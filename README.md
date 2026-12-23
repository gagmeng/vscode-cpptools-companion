# cpptools companion

[English](https://github.com/gagmeng/vscode-cpptools-companion/blob/main/README.md) | [简体中文](https://github.com/gagmeng/vscode-cpptools-companion/blob/main/README_CN.md)

![cpptools companion: Unlock C/C++ development](https://raw.githubusercontent.com/gagmeng/vscode-cpptools-companion/main/docs/promo.png)

> A runtime compatibility extension for `ms-vscode.cpptools`, targeting Cursor and other VS Code-derived hosts.

- Extension ID: `gagmeng.cpptools-companion`
- Version: `1.0.3`
- Distribution: single-file VSIX, no runtime dependencies, network requests, or telemetry
- Historical real-machine record: Windows x64 local workspace, Cursor 3.33.23 (window title Grok Build) and `ms-vscode.cpptools` 1.36.0. See [End-to-end logs](#35-historical-end-to-end-logs)

---

## Table of Contents

1. [Symptoms you will encounter](#1-symptoms-you-will-encounter)
2. [Where it gets stuck: how it works](#2-where-it-gets-stuck-how-it-works)
3. [How this extension works around it: implementation details](#3-how-this-extension-works-around-it-implementation-details)
4. [Installation and usage](#4-installation-and-usage)
5. [Verifying it works](#5-verifying-it-works)
6. [Settings and commands](#6-settings-and-commands)
7. [FAQ](#7-faq)
8. [Building and testing locally](#8-building-and-testing-locally)
9. [Friendly link](#9-friendly-link)
10. [Disclaimer](#10-disclaimer)

---

## 1. Symptoms you will encounter

After installing the official C/C++ extension in Cursor or another host, opening any `.cpp` file shows a pop-up window:

> The C/C++ extension may be used only with Microsoft Visual Studio, Visual Studio for Mac,
> Visual Studio Code, Azure DevOps, Team Foundation Server, and successor Microsoft products
> and services to develop and test your applications.

Then: IntelliSense, Go to Definition, error squiggles, and formatting all stop working;
`cpptools.exe` starts briefly and disappears in Task Manager. The extension itself reports no error
because it "thinks" it was simply rejected by policy.

## 2. Where it gets stuck: how it works

IntelliSense in `ms-vscode.cpptools` is not written in TypeScript. It is a standalone language server process,
`extension/bin/cpptools.exe` (a closed-source binary). The extension starts it and communicates over LSP on stdio:

```
Extension (client)                                 cpptools.exe (server)
     │  spawn --stdio                                │
     ├──────────────────────────────────────────────►│
     │  initialize { clientInfo: { name: <host> } }  │   ← the only check
     │                                               │
     │                                  name ∈ { "Visual Studio Code",
     │                                           "Visual Studio Code - Insiders" } ?
     │                                               │
     │            No ←───────────────────────────────┤  Yes
     │  InitFailed                                  │
     │  cpptools/showMessageWindow(license text)    │
     │  cpptools/initialize → { shouldShutdown:true }│
     │◄──────────────────────────────────────────────┤
     ├── stops the client, IntelliSense dies          │
```

Three key facts (all measured, not guessed):

1. **The check only looks at one field: `clientInfo.name`.** This name is filled in automatically by the
   vscode-languageclient bundled with cpptools from `vscode.env.appName`: `"Cursor"` in Cursor,
   `"Windsurf"` in Windsurf… none of them are on the allowlist.
2. **`VSCODE_PID`, the parent process name, and the executable path do not participate in the check**;
   they only go into telemetry (hashed). So ideas like "fake the parent process / change the PID" are meaningless.
3. **The check happens inside the server process, not in the extension JS.** So changing configuration,
   settings, or environment variables on the extension side does not help — unless you change the data in the
   frame actually sent over the wire. Tampering with `vscode.env.appName` directly does not work either:
   each extension gets its own newly created `env` object, and you cannot reach cpptools' copy.

Measured comparison (the same real `cpptools.exe`, client identifies itself as `Cursor`, toggling only whether the hook is present):

| | license pop-up | `cpptools/initialize.shouldShutdown` | telemetry |
| --- | --- | --- | --- |
| No hook | ✅ shown | `true` | `CppToolsInitialize` + `InitFailed` |
| With hook | ❌ not shown | `false` | `CppToolsInitialize` only |

## 3. How this extension works around it: implementation details

The check reads **data on the wire**, so change the data. This extension installs two layers of hooks in the extension host process:

### 3.1 Layer 1: module load hook (primary)

The module hook locates the JavaScript entry point from the installed `ms-vscode.cpptools` manifest and checks the source when it is loaded.

`transformBundleSource` targets this section of the bundled output:

```js
clientInfo: {
    name: vscode_1.env.appName,     // ← "Cursor" / "Windsurf" / ...
    version: vscode_1.version
}
```

When the expected structure matches, the hook changes the value of `name` to `"Visual Studio Code"` and compiles the module from memory.

> Key point: `module._compile(patched, filename)` simply compiles **a different string**;
> `require.cache`, relative `require`, and `__dirname` all behave as usual, and the file hash on disk does not change.

### 3.2 Layer 2: process spawn hook (fallback)

The module layer depends on "this extension is loaded before cpptools". If that ordering is lost, or cpptools changes its packaging one day,
a layer independent of the source shape is used:

`attachRewrite` processes the input of a newly started cpptools language server at the **frame level**.

```
Client writes → [parse Content-Length frames] → rewrite initialize frame → server stdin
Server stdout → client reads
```

The rewrite logic does only three things:

1. Buffer until `\r\n\r\n` plus the number of bytes specified by `Content-Length` are available;
2. `JSON.parse` the frame body; if `method === "initialize"`, replace `params.clientInfo.name` with
   `"Visual Studio Code"`, then `JSON.stringify` back;
3. Recalculate `Content-Length` and write it back to the server's stdin. Subsequent frames pass through unchanged.

Input forwarding follows the server stdin backpressure signal. The extension observes the `cpptools/initialize` response to confirm whether server initialization succeeded.

### 3.3 Why two layers instead of one

| | Module layer | Spawn layer |
| --- | --- | --- |
| Interception point | When the cpptools entry module loads | When the language server process is created |
| Depends on | Structure of `clientInfo` in the entry module | Server using a recognized `spawn` path and the stdio frame protocol |
| Coverage | Initial load | New processes created on normal startup and restart |

Both layers matching at the same time is harmless: the second rewrite writes the same value that is already there — idempotent.

### 3.4 Activation order and automatic recovery

| Trigger | Who goes first | Notes |
| --- | --- | --- |
| `*`, `onStartupFinished` | This extension | Installs hooks when the extension host starts |
| `onLanguage:c` / `cpp` / `cuda-cpp` | Both at once | Declares the same language events as cpptools, same starting line |

When restoring a window, an already-open `.cpp` triggers `onLanguage:cpp` first, waking both at the same time.
This extension is only a few KB and loads much faster than the ~6 MB cpptools, so it usually installs its hooks first
(measured log: cpptools was not yet active when this extension activated). If some host dispatches in a different order
and this extension still arrives late, the log shows `安装钩子时 cpptools: … 已激活（本扩展到得较晚）`.

Within the watch window, automatic recovery requires cpptools to be active and an open C/C++ document with IntelliSense enabled.
If the current extension host is not yet tracking a server, 8 seconds are reserved for a normal startup. Tracked servers can use the remaining watch time to complete initialization.
After the watch ends, enabled hooks still handle newly loaded modules and newly started servers.

Restart first targets cpptools child processes tracked by the current extension host, and cpptools itself recreates the client and server.
If none can be tracked, it falls back to killing `cpptools*.exe` by image name (the path verified in older versions),
letting cpptools detect the crash and rebuild the client. After signaling the restart it waits up to 15 seconds
for a new process to successfully respond to `cpptools/initialize`; only when the wait times out does it prompt to reload the current window.

> Note: killing processes by image name affects all processes with the same name on this machine, including
> `cpptools.exe` being used by other editor windows. This covers the scenario where "this extension activates after cpptools
> and the server was already rejected and exited", where there is no live process to operate on.

This extension declares `extensionKind: ["workspace"]`. Both extensions need to run in the same Node.js extension host.

### 3.5 Historical end-to-end logs

The following logs come from a real-machine retest on Windows after renaming the extension to `cpptools-companion`.
At that time Cursor 3.33.23 was used, `ms-vscode.cpptools@1.36.0`'s `dist/src/main.js` was the **official original**
(`name: vscode_1.env.appName,` appears once, `name: "Visual Studio Code",` appears 0 times),
only `local.cpptools-companion@1.0.0` was installed, and a folder workspace containing `.cpp` was opened.

```
09:44:36  activate v1.0.0 | appName="Cursor"
09:44:36  hooks 就绪 (module=0, spawn=0)
09:46:07  监视结束：module=0, spawn=0
09:48:45  module hook: 已改写 ...\ms-vscode.cpptools-1.36.0\dist\src\main.js   ← rewritten in memory
```

After the `module hook` hit, `cpptools.exe` / `cpptools-srv` / `cpptools-srv2` started and stayed alive
(peaks observed: `cpptools.exe` ×2, `srv` ×1, `srv2` ×9; later reduced by idle reclamation to `exe` ×2, `srv` ×1, `srv2` ×2).

Rechecking the disk afterwards: `name: vscode_1.env.appName,` was still 1 occurrence, `name: "Visual Studio Code",` was 0 occurrences — the file was never modified.

> In this retest, when the `.cpp` file was opened, the default 90-second watch window had already ended. The module hook kept working and therefore processed the cpptools module loaded afterwards.

## 4. Installation and usage

![cpptools companion in the Cursor extension view](https://raw.githubusercontent.com/gagmeng/vscode-cpptools-companion/main/docs/extension-panel.png)

### 4.1 Installation

Install from [Open VSX](https://open-vsx.org/extension/gagmeng/cpptools-companion) (editors that support Open VSX,
such as Cursor, Windsurf, VSCodium, and Trae), or install the VSIX directly:

In Cursor: `Ctrl+Shift+X` → the `...` button at the top right of the Extensions view → **Install from VSIX…** → select
`cpptools-companion-1.0.3.vsix`.

Command-line install:

```powershell
# Install from Open VSX (Cursor)
$cli = "$env:LOCALAPPDATA\Programs\cursor\resources\app\bin\cursor.cmd"
cmd /c "`"$cli`" --install-extension gagmeng.cpptools-companion"

# Or install a local VSIX
cmd /c "`"$cli`" --install-extension `"$PWD\cpptools-companion-1.0.3.vsix`" --force"

# VS Code / VSCodium are the same: replace $cli with their bin\code.cmd
```

After installing, **reload the window once** (`Ctrl+Shift+P` → `Developer: Reload Window`).
Then open `.cpp` files as usual; no additional steps are needed.

### 4.2 Prerequisites

- The official `ms-vscode.cpptools` is installed (stock is fine, **no patched VSIX required**);
- The workspace is in **Trusted Mode** (cpptools declares `untrustedWorkspaces.supported: false`,
  so in Restricted Mode it does not activate at all; that is outside this extension's scope).

### 4.3 Uninstall / rollback

```powershell
cmd /c "`"$cli`" --uninstall-extension gagmeng.cpptools-companion"
```

After uninstalling, behavior immediately returns to the original state (this extension does not modify any persistent state). If you also have the patched cpptools installed,
removing this extension does not affect the patched version.

## 5. Verifying it works

1. Open a `.cpp` file with IntelliSense enabled and try C/C++ completion or Go to Definition to confirm language features in the current document.
2. Run `cpptools companion: 显示状态` (Show Status) from the command palette. The output window shows the counts of both hooks, plus the number of live servers tracked by the current host and the number of successfully initialized servers.
3. Check the diagnostic log at `%TEMP%\cpptools-companion.log` on Windows. On other systems use the extension host's temporary directory. Successfully initialized means a live server has successfully responded to `cpptools/initialize`.

## 6. Settings and commands

| Setting | Default | Description |
| --- | --- | --- |
| `cpptoolsCompanion.enabled` | `true` | When off, stops further rewrites; in-memory rewrites already loaded are cleared when the window reloads. Turning it back on restores hook operation |
| `cpptoolsCompanion.autoRestart` | `true` | Within the watch window, tries to recover a language service that has not successfully initialized. When off, manual restart still works |
| `cpptoolsCompanion.watchSeconds` | `90` | Duration of automatic recovery watching (10–600 seconds). Enabled hooks keep working after the watch ends |

| Command | Purpose |
| --- | --- |
| `cpptools companion: 显示状态` (Show Status) | Displays host, configuration, cpptools state, hook counts, live servers, and successfully initialized servers |
| `cpptools companion: 重启 C/C++ 语言服务` (Restart C/C++ Language Server) | Restarts the server tracked by the current host and waits for the initialization result. Prompts to reload if it cannot restart or times out |

Manual restart requires at least one workspace folder or an open standalone C/C++ document with IntelliSense enabled.
When no folder is open, the global IntelliSense setting can also be used.

> **Note for users upgrading from older versions**: the configuration prefix was changed from `cpptoolsHostUnlock.*` to `cpptoolsCompanion.*`.
> Old keys such as `"cpptoolsHostUnlock.enabled"` in `settings.json` are **not read**;
> rename them manually, otherwise the default values take effect. Changing a setting once in the new settings UI writes the new key automatically.

## 7. FAQ

**Nothing happens after installing?**
Open a C/C++ document with IntelliSense enabled and run `cpptools companion: 显示状态` to check whether cpptools is active and whether the server has initialized.
After the automatic recovery watch window ends, you can still run `cpptools companion: 重启 C/C++ 语言服务` manually.

**Got the "Reload Window" prompt?**
The current extension host has no restartable server, or no new process successfully responded to initialization within 15 seconds after restart.
Clicking "Reload Window" restarts the extension host of the current window.

**What to do after upgrading cpptools?**
Usually nothing: the module layer matches by structure and the spawn layer only recognizes protocol frames. If it really breaks, check the logs to locate it — less hassle than a patched VSIX
(which requires re-patching `main.js` after every upgrade).

**Will it conflict with a patched cpptools?**
No. The patched version already changed the source to the allowlisted value, so the module layer does not match; the spawn layer rewrites the same value too. Idempotent.

**Does it work in Remote-SSH / WSL / Dev Containers?**
Remote scenarios require both this extension and `ms-vscode.cpptools` to be installed and running in the same remote Node.js extension host.
The end-to-end records in this repository currently cover a local Windows x64 Cursor workspace. Remote-SSH, WSL, and Dev Container compatibility is still to be verified.

**Will it modify my files or access the network?**
No. It replaces strings in memory and rewrites process streams; it writes no files (except its own log) and makes no network requests.
The log is at `%TEMP%\cpptools-companion.log` and rotates to `.log.old` when it exceeds 1 MB.

## 8. Building and testing locally

```
vscode-cpptools-companion/
├─ build-vsix.ps1                 # packaging: zip entries use /, works on PowerShell 5.1
├─ make-icon.py                   # generates icon.png from LanguageCCPP_color_128x.png
├─ README.md                      # English documentation (GitHub default)
├─ README_CN.md                   # Chinese documentation
├─ extension/                     # the extension/ directory inside the VSIX
│  ├─ package.json                # entry point, activation events, settings, commands, and icon
│  ├─ extension.js                # activation, order watching, config hot-reload, command registration
│  ├─ lib/hostpatch.js            # two hook layers + LSP frame rewrite + runtime toggle
│  ├─ icon.png
│  └─ README.md                   # Chinese copy of README_CN.md (shown on Open VSX)
├─ test/
│  ├─ lsp-hook-test.js            # A/B protocol test against real cpptools.exe
│  ├─ module-hook-test.js         # module layer test (auto-locates local cpptools, falls back)
│  ├─ extension-lifecycle-test.js # extension lifecycle test
│  ├─ server-initialization-test.js # server initialization response test
│  └─ settings.json               # committed; used directly by tests
├─ docs/
│  ├─ promo.png                   # promotional image at top
│  └─ extension-panel.png         # extension panel screenshot
├─ .github/workflows/release.yml  # packages and publishes Release on tag push
├─ ANALYSIS.md                    # feasibility analysis + evidence
├─ LanguageCCPP_color_128x.png    # icon source asset
└─ cpptools-companion-1.0.3.vsix
```

Running the tests requires Node.js with `node --test` support. The A/B tests using the real server apply to `ms-vscode.cpptools` 1.36.0 on Windows.

```powershell
# Package (without -OutVsix, the name is derived from package.json version)
& .\build-vsix.ps1

# Module layer test: automatically looks for local cpptools in ~/.cursor, ~/.vscode, etc.
# You can also set OFFICIAL_MAIN_JS to the main.js path; falls back to a fake bundle case if not found.
node .\test\module-hook-test.js       # RESULT: PASS

# Automatic recovery, restart, and server initialization response tests
node --test test/extension-lifecycle-test.js test/server-initialization-test.js

# A/B tests default to 1.36.0 in the Cursor extensions directory.
# If installed elsewhere, set CPPTOOLS_EXE to the absolute path of the executable for the same version.
$env:USE_HOOK = '0'; node .\test\lsp-hook-test.js     # licenseBlocked: true
$env:USE_HOOK = '1'; node .\test\lsp-hook-test.js     # licenseBlocked: false
```

Each test group returns a non-zero exit code if requests time out or results do not match expectations.

### 8.1 Publishing

`.github/workflows/release.yml` runs automatically when a tag matching `v*` is pushed:
verifies that the tag, `extension/package.json`, and `extension.vsixmanifest` versions and publishers match →
packages with `build-vsix.ps1` → verifies entries in the package → runs module, lifecycle, and initialization response tests →
publishes to [Open VSX](https://open-vsx.org/extension/gagmeng/cpptools-companion) with `ovsx publish` (requires repository secret `OVSXTOKEN`) →
creates a GitHub Release with the VSIX attached.

```powershell
# To release a new version: first update the version and publisher, then tag and push
#   extension/package.json          "version", "publisher"
#   extension.vsixmanifest          <Identity ... Version="..." Publisher="..."/>
git commit -am "Release 1.0.3"
git tag v1.0.3
git push origin main --tags
```

If versions do not match, the workflow fails directly at the "Resolve version and tag" step and does not produce a bad package.
You can also trigger it manually with `workflow_dispatch`, entering the tag to publish.

## 9. Friendly link

- **[LINUX DO](https://linux.do/)** — a Chinese technical community for developers, operations folks, and tinkerers.
  The idea for this extension originally came together under the frequently asked "C++ extension does not work in Cursor" discussions there.

## 10. Disclaimer

1. This extension is an **independent third-party work** and has **no affiliation, authorization, or endorsement** with Microsoft, Anysphere (Cursor), VSCodium, or their affiliates.
2. This extension **does not contain, modify, or redistribute** any binary or source code of `ms-vscode.cpptools`.
   It only rewrites strings in this process's memory and pipe data at runtime; cpptools files on disk remain unchanged (hash unchanged).
   The copyright and license terms of cpptools belong to Microsoft.
3. Whether to use cpptools on non-Microsoft hosts and whether to use this extension is **up to you and at your own risk**,
   including but not limited to legal issues in your jurisdiction, your organization's internal policies, and disputes that cpptools license terms may bring.
   The author is not responsible for any direct or indirect consequences.
4. The software is provided **"AS IS" under the MIT License**, without warranty of any kind, express or implied, including merchantability and fitness for a particular purpose.
   You assume all risk; the author is not liable for any data loss, work interruption, or project loss caused by using this extension.
5. This extension collects and reports no data; it has no telemetry, no update checks, and no network requests.
6. If you are a rights holder and believe this project is inappropriate, contact us through an issue in the project repository and the author will address it promptly.
