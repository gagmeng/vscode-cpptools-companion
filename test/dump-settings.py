"""（可选，平时不需要跑）重新生成 settings.json 的辅助脚本。

test/settings.json 已经签入仓库，lsp-hook-test.js 直接使用它，开箱即可运行。
只有当你需要按新版 cpptools 的 settings 结构重新生成时，才用这个脚本：

    set CPPTOOLS_PATCH_DIR=E:\\path\\to\\cpptools-patch
    python test/dump-settings.py

脚本依赖该目录下的 lsp_probe2.py（提供 build_settings()）。目录不存在时
不会改动 settings.json，只打印说明并正常退出。
"""
import json
import os
import sys

PATCH_DIR = os.environ.get("CPPTOOLS_PATCH_DIR", "")
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "settings.json")


def main():
    if not PATCH_DIR:
        print("未设置 CPPTOOLS_PATCH_DIR，保持现有 settings.json 不变。")
        print("test/settings.json 已签入仓库，测试可直接运行，通常无需重新生成。")
        return 0
    if not os.path.isdir(PATCH_DIR):
        print(f"目录不存在：{PATCH_DIR}")
        print("保持现有 settings.json 不变。")
        return 0

    sys.path.insert(0, PATCH_DIR)
    try:
        import lsp_probe2  # noqa: E402
    except ImportError as exc:
        print(f"无法导入 lsp_probe2：{exc}")
        print("保持现有 settings.json 不变。")
        return 0

    settings = lsp_probe2.build_settings()
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=1)
    print("wrote", OUT, "keys:", len(settings))
    return 0


if __name__ == "__main__":
    sys.exit(main())
