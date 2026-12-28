# 给会会接入模型

[返回首页](../README.md) · [Worker 自托管](cloudflare.md) · [数据与隐私](../SECURITY.md)

选择模型前，先确定要处理的材料。只做文字问答时，能接收聊天消息的模型就可以起步。要拍题，需要视觉输入。要整理试卷，还要验证模型能否同时读多张图片、返回结构完整的 JSON，并在处理长内容时给出完整答案。

## 先选一种接法

| 你已经有 | 怎么填 | 先验证什么 |
| --- | --- | --- |
| 服务商发的 API 密钥 | 兼容接口的预设或自定义，选择提供这把密钥的服务商 | 对应项目的模型 ID、调用权限与预算 |
| 本机运行的模型 | Ollama 选 5。其他服务选 1，填本机的兼容地址 | 确认服务在运行，模型已加载，监听的是本机回环地址 |
| 本机已用 ChatGPT 登录的 Codex CLI | 选 8，无需在向导内粘贴密钥 | 在同一系统用户下运行 `codex login status` 检查登录状态 |
| 只有浏览器聊天账号 | 先选 0 离线，或准备上面任一种服务 | 不要把网页登录密码、Cookie 或会话令牌粘进 API Key 栏 |

## 用向导配置本机服务

从项目根目录运行 `python3 -B scripts/configure.py`，或在 Mac 上双击「配置模型.command」。只有部署者能更改设置。向导不会替你开通服务或试用真实密钥。

1. 选择接口。通常先试兼容接口。
2. 选择预设或填写 Base URL。核对终端显示的接收方。使用网关时，网关也会接触学生内容。
3. 填写账号实际有权使用的模型 ID，保留服务商要求的前缀、斜线、冒号和版本名。
4. 在隐藏输入处粘贴对应服务商的密钥，确认后保存。要保持原配置，按回车取消。
5. 先按下文自检，再沿用原来的数据目录和端口重启服务并刷新浏览器。临时试用请按[选择模型](../README.md#选择模型)里的 `DEMO_DIR` 命令重启。

向导生成 `~/.config/huihui-open/models.json`，目录和文件权限分别为 `0700` 与 `0600`。这是当前系统用户下本机服务的共享配置，**不随题本切换**。文件里有明文密钥。配置离线模式会替换当前文件，并不会吊销服务商发放的密钥。

**切换前检查旧任务。** 启用模型可能恢复上次中断的处理或后台归类，包括此前存入题本的文字、图片和对话片段。需要检查旧题本时，请显式用 `HUIHUI_OPEN_PROVIDER=offline` 启动，先不要配置外部服务。

### 自定义接口示例

先在服务商控制台找到 **Chat Completions** 请求示例。假设它给出的 URL 是 `https://api.example.invalid/region/v1/chat/completions`，模型 ID 为 `org/math-demo`。在终端执行 `python3 -B scripts/configure.py` 后，逐项输入以下内容。地址和模型名是示意值，无法直接连接。

| 向导提示 | 输入 |
| --- | --- |
| 选择编号 | `1` |
| Base URL | `https://api.example.invalid/region/v1`，删掉末尾的 `/chat/completions`，保留地区和版本路径 |
| 模型 ID | `org/math-demo`，别填聊天页面的显示名称 |
| API Key | 只输入密钥本身，不带 `Bearer ` 前缀、引号或空格 |
| 确认保存 | 核对目标站点后输入 `y`。直接按回车会取消 |

使用 [Ollama](https://docs.ollama.com/openai) 时先在终端用 `ollama list` 查看本机模型，向导选 5，模型名照抄列表里的完整名称，包括冒号和标签。如果列表为空，按[官方入门说明](https://docs.ollama.com/quickstart)准备模型，留意所需磁盘和内存。使用本机 [llama.cpp 服务](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) 时选 1，例如已在 8080 端口运行的服务可填 `http://127.0.0.1:8080/v1`，填写实际加载的模型名或别名。服务若已开启鉴权，仍须输入它的密钥。

## 检查连接与练习能力

下面两条命令用于**本机 Python 版**。Worker 本机演示请按[专用向导](cloudflare.md#可选的模型演练)操作。如果当前版本的 `python3 -B scripts/configure.py --help` 没有这些选项（如 v0.14.0），请用[五步验收](#五步验收)手动测试。

先在将来启动会会的终端检查来源，不发送题目，不读取题本。

```bash
python3 -B scripts/configure.py --status
```

核对模式是否符合预期。显示「进程环境」时，向导文件不会生效。显示「兼容服务」时，核对协议、主机名和端口。状态检查不显示密钥或完整路径，也无法替已经启动的进程换配置。

确定可以调用该服务后，再选择是否运行下一条命令。**它会发送最多两次固定的虚构请求，可能计费。** 第一条要求只返回 2 加 3 的结果，第二条以「一盒 6 支笔，4 盒共几支」为例，要求返回练习题面、参考答案和评分标准。命令不打印模型的原始输出。

```bash
python3 -B scripts/configure.py --test
```

| 看到的结果 | 该怎么做 |
| --- | --- |
| 离线或配置无法读取 | 用 `--status` 查配置来源。必要时重跑向导，检查操作系统用户、目录和文件权限。 |
| 文字回答未通过 | 检查服务是否启动、密钥与地址是否匹配、模型是否可用。收到内容但未按要求只答 5，也会停止测试。 |
| 文字通过，练习格式未通过 | 先用于文字问答。练习、归类和批改需要更可靠的结构化输出，换模型后再测。反复重试可能产生费用。 |
| 两项都通过 | 重启服务，在浏览器里继续检验多图、批改和数学正确性。格式正确不保证答案正确。 |

一次实测中，本机 Qwen2.5 0.5B 的 4 位量化版通过了带密钥的兼容接口文字问答，但没有按要求返回完整练习。另一条已登录的 Codex CLI 路径通过了这两项检查。这只是两个具体配置的结果，不能据此推断整个模型系列的能力。

## 服务商与地址

下列链接指向服务商的接口说明。预设仅提供协议和地址，实际可用的模型、地区、权限、价格及限制请以你的账号为准。

| 选项 | Base URL | 选择时注意 |
| --- | --- | --- |
| [DeepSeek](https://api-docs.deepseek.com/) | `https://api.deepseek.com` | 从文字提问开始，确认具体模型的输入类型。 |
| [Google Gemini](https://ai.google.dev/gemini-api/docs/openai) | `https://generativelanguage.googleapis.com/v1beta/openai` | 需使用兼容路径，保留 `v1beta/openai`。 |
| [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat/create) | `https://api.openai.com/v1` | 填写支持 Chat Completions 的模型 ID。普通问答优先试此选项。 |
| [Anthropic Claude](https://platform.claude.com/docs/en/api/openai-sdk) | `https://api.anthropic.com/v1` | 走厂商提供的 OpenAI 兼容层。原生 Messages 协议不在此适配器范围内。 |
| [本机 Ollama](https://docs.ollama.com/openai) | `http://127.0.0.1:11434/v1` | 先启动服务，填写本机已有模型名。如本机服务免密，可直接回车。 |
| [通义千问 / 百炼](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) | 在自定义选项中填写工作空间对应的兼容地址 | 不同地区和工作空间可能不同。请保留服务商给出的完整路径前缀。 |
| 自建网关或其他服务商 | 自行指定 | 需支持下方请求格式。仅支持专有签名、不同认证头或其他原生协议时，需要额外适配。 |

服务端在根地址后拼接 `/chat/completions`，请勿重复填写。地址中不能包含账号、密钥、查询参数或片段。远程服务要求 HTTPS 和独立的 Bearer 密钥。本机 Python 服务允许 `127.0.0.1`、`localhost` 和 `[::1]` 的 HTTP 接口。Worker 的本机回环不指向你的电脑，它需要可达的 HTTPS 模型服务。

## 配置方式与优先级

| `HUIHUI_OPEN_PROVIDER` | 适用端 | 行为 |
| --- | --- | --- |
| `offline` | 本机和 Worker | 关闭模型。未设置提供方且无本机向导配置时默认如此。 |
| `compatible` | 本机和 Worker | 使用 `HUIHUI_BASE_URL`、`HUIHUI_MODEL`、`HUIHUI_API_KEY`。本机可用向导或环境变量，Worker 将这三项和提供方一起存入一个 `HUIHUI_CHAT_CONFIG` Secret。 |
| `openai` | 本机和 Worker | 使用 `OPENAI_API_KEY`，走原生 Responses 及专项接口。原生配置不会跟随自定义 Base URL。 |
| `codex` | 仅本机 Python | 使用本机已登录的 CLI。需自行确认可用模型与登录权限，内容可能发往远程服务。 |

本机一旦显式设置 `HUIHUI_OPEN_PROVIDER`，会跳过整个向导文件，避免把某个服务的密钥拼到另一个服务的地址上。只设 `OPENAI_API_KEY` 不会自动启用 AI。向导保存后如果环境变量仍然优先，可在当前终端执行 `unset HUIHUI_OPEN_PROVIDER` 再重启。手动配置时请在干净的终端中同时更换地址、模型和密钥，避免复用上个服务商的环境变量。一个终端跑多个实例时，须使用不同的数据目录和端口。离线模式只约束当前进程。

本机免密示例，先替换模型名。下面用子 Shell 限定配置的作用范围，手动在无痕窗口中打开 `http://127.0.0.1:8756/`。停止服务后临时题本仍可能留在磁盘上。

```bash
(
  DEMO_DIR="$(mktemp -d)" || exit 1
  export HUIHUI_OPEN_DATA_DIR="$DEMO_DIR"
  export HUIHUI_OPEN_PROVIDER=compatible
  export HUIHUI_BASE_URL=http://127.0.0.1:11434/v1
  export HUIHUI_MODEL='your-installed-model'
  export HUIHUI_API_KEY=''
  python3 -B scripts/launch.py local --port 8756 --no-browser
)
```

远程服务建议使用向导或部署环境的密钥存储。不要在公共终端、命令行参数或共享配置里写入实际密钥。仓库中的 [配置示例](../.env.example) 只列变量，Python 端不会自动读取项目中的 `.env` 文件。Worker 请按[启用云端模型](cloudflare.md#启用云端模型)配置绑定及 Secret，真实密钥不进入 Wrangler 配置文件。

## 请求与输出约定

兼容适配器使用 `POST`，把教学指令放进 `system` 消息，把学生材料放进 `user` 消息。文字使用字符串。图片按顺序发送为 `image_url` 数据地址，图片内容为 Base64 JPEG。兼容模式只读取完整回答的 `choices[0].message.content`，不展示单独的推理字段。原生语音入口在兼容模式下关闭。

需要结构化输出的任务在指令中携带 JSON Schema，模型必须按约定返回对应的对象。会会校验必需字段、类型、枚举以及嵌套数组，随后执行学科、练习和批改规则。截断、拒答或结构错误会提示失败。服务端不会自动换到另一个模型供应商，不跟随重定向。

原生模式对接口和模型权限的要求更高。解答、意图识别和语音使用不同的请求，分别见 [tutor.py](../tutor.py)、[intent.py](../intent.py) 和 [voice.py](../voice.py)。本机 `HUIHUI_OPENAI_MODEL` 控制主解答模型，`HUIHUI_OPENAI_REASONING` 可设为 `high`、`xhigh` 或 `max`，特定任务另有要求。专项接口可能不对所有账号开放。只具备通用聊天权限时请选择兼容模式。

## 五步验收

| 步骤 | 用什么验证 | 看什么结果 |
| --- | --- | --- |
| 1. 文字 | 问「一盒有 6 支笔，4 盒一共有几支？」 | 能回答 24 支，重载后记录仍在。 |
| 2. 追问 | 问「为什么用乘法？」 | 回答能联系到 4 组、每组 6 支。 |
| 3. 题图 | 用 [合成题面](../cloudflare/tests/fixtures/geometry/question.jpg) 和 [配图](../cloudflare/tests/fixtures/geometry/diagram.jpg) | 核对字母、数值和单位，确认两张图都被读取。 |
| 4. 练习 | 生成一道同类题，再故意写错一步 | 新题有独立题面，讲评对应新题和你的作答。 |
| 5. 隐私 | 停止服务，强制离线重启 | 能回看记录，界面提示离线，不继续请求模型。 |

一条操作可能触发解题、意图识别、归类、复核或重试等多次请求。请在服务商侧设预算和用量限制。仓库自动化测试默认使用本机桩服务和模拟响应，不代表每家服务都经过付费实测。

## 排查问题

| 现象 | 建议 |
| --- | --- |
| 提示离线或未配置 | 检查提供方、当前系统账号、配置权限与启动环境。保存后需重启。 |
| 401 或 403 | 核对密钥和模型是否属于同一账号、工作空间和允许的地区。不要将报错原文或请求头贴到公开问题。 |
| 404 或请求被拒绝 | 核对 Base URL 是否缺少版本路径、重复添加请求路径，或选错协议。 |
| 429 或长时间等待 | 先检查限流、并发和余额。长卷可分批上传，避免反复提交。 |
| 图片失败 | 先用小图测试，确认服务端能校验 JPEG、服务商接收数据地址且模型支持视觉。 |
| 批改失败或归类不完整 | 用短文本测试结构化输出。检查截断、网关改写、输出长度、模型是否把解释混进了 JSON。 |
| 看不到语音按钮 | 离线、兼容、Codex 模式默认隐藏语音。原生模式还需要模型权限、可用的麦克风和浏览器支持。 |
