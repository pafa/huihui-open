"""Interactive setup. Keys are never accepted on the command line or sent to a service."""
import argparse
import getpass
import os
from pathlib import Path
import sys
import warnings

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_settings import PROVIDER, config_path, endpoint, save_settings

PRESETS = {
    "1": ("自定义兼容接口（含千问、代理网关等）", ""),
    "2": ("DeepSeek", "https://api.deepseek.com"),
    "3": ("Gemini", "https://generativelanguage.googleapis.com/v1beta/openai"),
    "4": ("OpenAI Chat Completions", "https://api.openai.com/v1"),
    "5": ("本机 Ollama", "http://127.0.0.1:11434/v1"),
    "6": ("Claude 兼容接口", "https://api.anthropic.com/v1"),
}


def configure(*, worker=False):
    if worker:
        print("会会 · 生成 Worker 兼容配置，不修改本机模型设置，不连接云端。")
    else:
        print("会会 · 模型配置\n0  离线浏览，不使用模型")
    for number, (title, _) in PRESETS.items():
        if not worker or number != "5":
            print(number, " ", title)
    if not worker:
        print("7  OpenAI 原生高级接口（需专项模型权限）\n8  本机已登录的 Codex CLI")
    choice = input("选择编号 " if worker else "选择编号 [0] ").strip() or "0"
    if worker and (choice not in PRESETS or choice == "5"):
        raise ValueError("请选择可在 Worker 使用的兼容接口。")
    if choice in PRESETS:
        base = PRESETS[choice][1] or input("Base URL（不含 /chat/completions） ").strip()
        url = endpoint(base)
        print(f"题目和图片将发送给 {url.netloc}，请确认这是你信任的服务。")
        model = input("模型 ID ").strip()
        key = getpass.getpass("API Key（不回显） " if worker else "API Key（不回显，免密本机服务可留空） ")
        settings = {PROVIDER:"compatible", "HUIHUI_BASE_URL":base, "HUIHUI_MODEL":model, "HUIHUI_API_KEY":key}
    elif choice == "7":
        settings = {PROVIDER:"openai", "HUIHUI_OPENAI_MODEL":input("模型 ID ").strip(),
                    "OPENAI_API_KEY":getpass.getpass("OpenAI API Key（不回显） ")}
    elif choice in ("0", "8"):
        settings = {PROVIDER:"offline" if choice == "0" else "codex"}
    else:
        raise ValueError("无此编号。")
    if settings[PROVIDER] != "offline":
        print("重启后，待处理的历史题目、图片及上下文也可能发送给所选服务并产生费用。")
    print("保存位置", config_path(worker=worker))
    print("将替换此文件。密钥以明文保存在当前用户专用文件中，权限 0600。")
    if input("确认保存？[y/N] ").lower().strip() != "y":
        print("已取消。")
        return
    save_settings(settings, worker=worker)
    if worker:
        print("已生成独立配置。文件含密钥，请勿提交。使用方法见 docs/cloudflare.md。")
        return
    print("已保存至", config_path(), "。重启会会后生效，本次没有发出网络请求。")
    if PROVIDER in os.environ:
        print("注意，环境变量 HUIHUI_OPEN_PROVIDER 已设置，启动时将优先使用环境变量。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="交互配置模型服务，密钥通过隐藏输入保存。")
    parser.add_argument("--worker-profile", action="store_true", help="生成独立的 Worker 兼容配置文件，不修改本机配置")
    args = parser.parse_args()
    warnings.simplefilter("error", getpass.GetPassWarning)
    try:
        configure(worker=args.worker_profile)
    except (KeyboardInterrupt, EOFError, getpass.GetPassWarning):
        sys.exit("配置已中止。请在支持隐藏输入的交互终端中运行。")
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
