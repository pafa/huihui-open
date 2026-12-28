"""Interactive setup and status are offline. Only an explicit --test contacts the provider."""
import argparse
import getpass
import os
from pathlib import Path
import sys
import warnings

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_settings import PROVIDER, config_path, endpoint, load_settings, save_settings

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
        print("启用后，待处理的历史题目、图片及上下文也可能发送给所选服务并产生费用。")
    print("保存位置", config_path(worker=worker))
    print("将替换此文件。密钥以明文保存在当前用户专用文件中，权限 0600。")
    if input("确认保存？[y/N] ").lower().strip() != "y":
        print("已取消。")
        return
    save_settings(settings, worker=worker)
    if worker:
        print("已生成独立配置。文件含密钥，请勿提交。使用方法见 docs/cloudflare.md。")
        return
    print(f"已保存至 {config_path()}。本次没有发出网络请求。")
    if PROVIDER in os.environ:
        print("注意，当前终端已设置 HUIHUI_OPEN_PROVIDER。启动和测试都会优先使用环境变量。")
        print("要启用刚保存的配置，请先在当前终端运行 unset HUIHUI_OPEN_PROVIDER。")
    print("先用 python3 -B scripts/configure.py --status 核对下次启动的模式。")
    if settings[PROVIDER] != "offline":
        print("可选测试：python3 -B scripts/configure.py --test 会发出最多两次合成请求，可能产生费用。")
    print("停止旧服务后，沿用原来的题本目录和端口重启，再刷新浏览器。")
    print("临时试用请按 README 指定 DEMO_DIR。只有日常默认题本才直接运行 python3 -B scripts/launch.py local。")


def diagnose(*, test=False):
    """Probe fixed examples using the same provider as a fresh server. Never open a notebook."""
    import tutor

    explicit = PROVIDER in os.environ
    load_settings()
    source = "进程环境（优先于向导）" if explicit else ("向导文件" if PROVIDER in os.environ else "默认设置")
    print(f"配置来源：{source}")
    try:
        provider = tutor.validate_provider()
    except tutor.TutorError as exc:
        raise ValueError(str(exc)) from None
    print(f"启动模式：{provider}")
    if provider == "offline":
        message = "当前为离线模式。需要 AI 时请运行 python3 -B scripts/configure.py。"
        if test:
            raise ValueError(message)
        print(message)
        return
    if provider == "compatible":
        address = endpoint(os.environ["HUIHUI_BASE_URL"])
        print(f"兼容服务：{address.scheme}://{address.netloc}")
    if not test:
        print("只检查了当前终端下次启动时使用的配置。未请求模型，未检查已运行的服务。")
        return

    print("将用虚构题目检查文字回答和练习格式，不读取题本。最多两次模型请求，可能产生费用。", flush=True)
    stage = "文字回答"
    try:
        text = tutor.model_output("只回答一个阿拉伯数字，不要解释。", {"question": "2 加 3 等于多少？"}, [])
        if text.strip() != "5":
            raise ValueError("模型已回应，但没有按要求只返回数字 5。请检查模型的指令遵循能力。")
        print("文字回答通过。", flush=True)
        stage = "练习格式"
        example = {"mode": "practice", "question": "一盒有 6 支笔，4 盒一共有几支？", "history": []}
        raw = tutor.model_output(tutor.tutor_instruction(example), example, [], tutor.PRACTICE_SCHEMA)
        packet = tutor.practice_packet(raw)
        if packet["question"] == example["question"]:
            raise ValueError("模型复述了原题。请改用能按要求设计同类题的模型。")
    except tutor.TutorError as exc:
        # Model content, headers and upstream errors never belong in diagnostic output.
        hint = {
            "access": "核对密钥、模型权限和服务地址是否属于同一服务。",
            "region_restricted": "核对服务可用地区和账号权限。",
            "rate_limit": "服务限流，请稍后再试。",
            "quota": "检查服务配额和账户余额。",
            "request_rejected": "核对模型 ID、接口协议和 Base URL 的版本路径。",
            "invalid_output": "模型未按要求返回内容。练习需要完整、有效的 JSON。",
        }.get(exc.model_category, "检查网络、模型服务和登录状态。详见 docs/models.md。")
        raise ValueError(f"{stage}未通过。{hint}") from None
    print("练习格式通过。尚未验证题目质量、识图、批改或语音。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="交互配置模型服务，密钥通过隐藏输入保存。")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--status", action="store_true", help="只读检查本机下次启动的配置来源和模式，不调用模型")
    mode.add_argument("--test", action="store_true", help="通过本机设置向模型发出最多两次合成请求，可能产生费用")
    mode.add_argument("--worker-profile", action="store_true", help="生成独立的 Worker 兼容配置文件，不修改本机配置")
    args = parser.parse_args()
    warnings.simplefilter("error", getpass.GetPassWarning)
    try:
        if args.status or args.test:
            diagnose(test=args.test)
        else:
            configure(worker=args.worker_profile)
    except KeyboardInterrupt:
        sys.exit('已中止。')
    except (EOFError, getpass.GetPassWarning):
        sys.exit("配置已中止。请在支持隐藏输入的交互终端中运行。")
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
