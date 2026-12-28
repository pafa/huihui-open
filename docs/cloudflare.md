# 在 Cloudflare 上运行会会

先选一种用法。

| 你想做什么 | 从哪里开始 | 题目保存在哪里 |
| --- | --- | --- |
| 在自己电脑上长期用 | [本机 Python 版](../README.md#快速开始) | 本机题本，可备份 |
| 体验云端版的登录和提问 | [共同准备](#共同准备) → [本机演练](#本机演练) | 模拟器临时题本，重启清空 |
| 给自己的用户提供在线服务 | [共同准备](#共同准备) → [创建自托管配置](#创建自托管配置) | 自己账户下的 Cloudflare 存储 |

本机演练无需 Cloudflare 账号或模型密钥。自托管需要单独部署、导入首个账号和开放访问。两者都不会自动读取本机 Python 版的题本。

## 共同准备

在 macOS 或 Linux 上准备 Node.js 24、npm 和 Python 3.9 或更新版本。使用 Bash 或 Zsh，在包含 `server.py` 的目录打开终端。首次安装依赖需要访问 npm。除非另有说明，后续命令都在同一终端的 `cloudflare/` 目录运行。

```bash
cd cloudflare
npm ci --ignore-scripts --no-audit --no-fund
```

## 本机演练

```bash
npm run dev
```

已经按 README 在项目根目录运行 `npm --prefix cloudflare run dev` 的读者可以直接从第 1 步开始。

1. 保持终端运行。用这台电脑的浏览器无痕窗口打开终端显示的地址，默认是 `https://127.0.0.1:8787`。端口占用时，在 `cloudflare/` 里改用 `npm run dev -- --port 8788`。
2. 首页可以先看例题演示。点「登录」，输入账号 `demo` 和终端显示的本次密码。
3. 在解题台输入「小松有 12 支铅笔，送出 3 支，还剩几支？」并发送。默认处于离线模式，能看到刚才的问题和离线提示，没有 AI 解答。
4. 刷新页面，在「最近对话」中找回刚才的题目。退出账号后，用同一密码可以再次登录。

**刷新页面会保留题目，重启模拟器会换掉密码并清空题本。** 演示结束后按 `Ctrl+C`，关闭无痕窗口，避免浏览器保留本地草稿。切换模型也需要重启。如果想用同一道题试 AI，请在停止前复制题目，再用新密码登录并重新发送。

Miniflare 使用开发证书，浏览器可能提示证书不受信任。仅在确认地址是本机 `127.0.0.1` 且端口与终端一致时继续。不要把开发证书安装为系统信任根。模拟器仅监听本机，无法用另一台手机打开这个地址。Cloudflare Access、Slack、定时任务和远程维护请在自己的测试实例中核对。

### 可选的模型演练

启动程序不会把环境中的密钥、Wrangler 登录信息或 `.dev.vars` 传给模拟 Worker。启用模型前请先阅读[模型配置](models.md)。兼容接口必须使用可达的 HTTPS 地址和专用密钥。需要连接电脑上的 Ollama 时，请用[本机 Python 版](../README.md#快速开始)。

先结束离线演示，确认当前目录为 `cloudflare/`。运行向导，选择兼容服务，填写地址、模型 ID 和对应密钥，核对后确认保存。

```bash
python3 -B ../scripts/configure.py --worker-profile
```

向导在仓库外生成 `~/.config/huihui-open/worker.private.json`，权限为 `0600`。文件含明文密钥，请勿上传。向导不修改 Python 版的设置，也不验证密钥能否使用。`configure.py --status` 和 `--test` 只检查本机 Python 版的配置。要让模拟器读取 Worker 配置，请显式指定文件。

```bash
npm run dev -- --model-file "$HOME/.config/huihui-open/worker.private.json"
```

核对终端显示的模型名和接收站点。用本次密码登录后，解题台应不再显示离线提示。提交的文字、图片或录音可能发送给所选服务并产生费用。请只用虚构材料完成[五步验收](models.md#五步验收)。下次直接运行 `npm run dev` 会恢复离线模式。

原生模式也可用 `--model-file` 指向仓库外自己的 `0600` 文件，按 `KEY=value` 每行一项填写 `HUIHUI_OPEN_PROVIDER=openai` 与 `OPENAI_API_KEY`。切勿把真实文件附在问题报告中。

### 本地自动化检查

本地检查使用临时账号、模拟响应和回环端口，先构建再运行测试。

```bash
npm run build
npm test
```

## 创建自托管配置

公开 Worker 负责页面、登录和学习接口。同一实例的账号、题图、作业和会话保存在一个使用 SQLite 的 Durable Object 中，适合小规模部署。网页没有开放注册入口，需要通过独立的维护中继导入第一个账号。

准备自己管理的 Cloudflare 账户、可用于 Workers 自定义域名的独立子域名，以及能运行 SQLite Durable Objects 的环境。登录和模型处理可能超过较低的 CPU 或资源配额，先用合成数据评估。请核对 Worker、存储、定时任务与模型各自的费用和容量。

先确认新 Worker 名、带 `-maintenance` 后缀的维护中继名和域名都没有承载其他服务。Worker 名为 2 到 45 个小写字母、数字或连字符，以字母开头，末尾不能是连字符。测试与正式环境分别使用独立检出目录、Worker 名、域名和密钥。下面的命令交互读取目标，**只生成本地文件**。

```bash
{
  umask 077
  printf '新 Worker 名称 > '
  read -r WORKER_NAME
  printf '自有小写子域名（不带 https:// 或路径）> '
  read -r SITE_HOST
  python3 -B scripts/configure.py --worker "$WORKER_NAME" --host "$SITE_HOST"
}
```

生成器遇到已有私有配置会停止。提交到 Git 的示例文件没有真实目标。请核对以下两份被忽略的本地配置。

| 文件 | 需要核对的内容 |
| --- | --- |
| `wrangler.private.jsonc` | `name` 和 `vars.MIGRATION_SCOPE` 均为新 Worker 名。自定义域名与 `vars.PUBLIC_HOST` 一致，使用小写域名。只绑定自身的 `HuihuiNotebook`。 |
| `wrangler.migrate.private.jsonc` | 维护中继名带 `-maintenance` 后缀，`script_name` 精确指向上面的 Worker。中继不配置公开路由。 |

两个配置都关闭了 `workers.dev` 和预览网址。公开 Worker 仅接受与配置域名匹配的 HTTPS 请求，写操作还检查同源。模板每分钟执行一次活动清理和可选的通知调度。不要将数据库、私钥、账号信息、模型密钥、Webhook 地址写入配置或放进 `web/`、`build/`。

## 构建并核对目标

```bash
npm run build
python3 -B build.py --check
WRANGLER=./node_modules/.bin/wrangler
"$WRANGLER" deploy --dry-run --config wrangler.private.jsonc
"$WRANGLER" deploy --dry-run --config wrangler.migrate.private.jsonc
```

两次 `--dry-run` 都通过后，从刚生成的模块读取版本和完整 64 位运行指纹，与 `npm run build` 的输出核对。后续[首次导入](backup.md#首次导入)会用到这两个变量。只想检查配置的读者完成本节即可停下。

```bash
RELEASE="$(node --input-type=module -e 'import {version} from "./build/release.js"; console.log(version)')"
RUNTIME="$(node --input-type=module -e 'import {release} from "./build/release.js"; console.log(release)')"
printf '%s %s\n' "$RELEASE" "$RUNTIME"
```

模板通过 `build.command` 在部署前运行 `python3 -B build.py --check`。旧配置需手动补上该命令。若源码、首页规则或资源与构建产物不一致，先核对改动，再重新构建并检查。运行指纹用于核对代码和静态资源。目标账户、域名、实际配置及密钥须另外核对。更新静态资源时维护 [公开文件清单](../public_assets.py)。构建脚本会重建 `build/assets/`，请勿向其中手工添加文件。

## 部署到自己的账户

**从这里开始会操作远端。** 按自己的认证方式授权仓库锁定的 Wrangler。使用浏览器授权时可先运行 `"$WRANGLER" login`。使用多个账户时显式选择所需的 `CLOUDFLARE_ACCOUNT_ID`。

```bash
"$WRANGLER" whoami
```

核对授权账户、域名、Worker 名和两个配置文件。确认可以创建这个自定义域名与定时任务后，只部署公开 Worker。

```bash
"$WRANGLER" deploy --config wrangler.private.jsonc
curl -i "https://${SITE_HOST:?}/api/health"
```

全新数据库应返回 HTTP 503，响应包含 `state: maintenance`、版本和运行指纹。若已返回 200，先核对是否指到了已有环境。若为 403，检查域名、HTTPS、访问策略和 `PUBLIC_HOST`。不要关闭 Host 或 Origin 检查来绕过错误。

模板把 `vars.HUIHUI_OPEN_PROVIDER` 设为 `offline`，即使存在旧密钥也不会启用模型。请先完成下文开户和离线检查，再按需[接入模型](#启用云端模型)。

## 首次开户与维护

维护中继仅用于短时远程操作。公网应用不会把 HTTP 请求转发给维护接口。密钥和授权截止时刻都设在**目标应用 Worker** 上，中继只转发已签名的请求。请在自己控制的终端运行，避免把密钥、账号清单或题本回执写入公开日志。

### 开启一个短期窗口

以下示例开启 30 分钟迁移权限。程序要求有效截止时间在未来 24 小时内。仅需管理已启用的账号时，将第一行换为 `ROLE=admin`，在独立窗口重新生成管理员凭据。不要复用迁移密钥。

```bash
ROLE=migration
umask 077
PRIVATE_DIR="$(mktemp -d)"
KEY_NAME=MIGRATION_KEY
UNTIL_NAME=MIGRATION_UNTIL
if [ "$ROLE" = admin ]; then
  KEY_NAME=ADMIN_KEY
  UNTIL_NAME=ADMIN_UNTIL
fi
python3 -c 'import secrets; print(secrets.token_urlsafe(32), end="")' > "${PRIVATE_DIR:?}/$ROLE.key"
DEADLINE="$(python3 -c 'from datetime import datetime, timedelta, timezone; print((datetime.now(timezone.utc)+timedelta(minutes=30)).isoformat(timespec="seconds"))')"
"$WRANGLER" secret put "$KEY_NAME" --config wrangler.private.jsonc < "$PRIVATE_DIR/$ROLE.key"
printf '%s' "$DEADLINE" | "$WRANGLER" secret put "$UNTIL_NAME" --config wrangler.private.jsonc
```

确认两次 `secret put` 均成功。准备第二个终端，进入项目根目录。在第一个终端打印下列五个变量的赋值语句，核对后把输出的五行复制到第二个终端执行。这里仅传递私有目录路径，不复制密钥内容。

```bash
python3 - "${PRIVATE_DIR:?}" "${WORKER_NAME:?}" "${SITE_HOST:?}" "${RELEASE:?}" "${RUNTIME:?}" <<'PY'
import shlex, sys
names = ["PRIVATE_DIR", "WORKER_NAME", "SITE_HOST", "RELEASE", "RUNTIME"]
for name, value in zip(names, sys.argv[1:]):
    print(f"{name}={shlex.quote(value)}")
PY
```

回到第一个终端的 `cloudflare/` 目录，启动维护中继。**即使监听地址在本机，`--remote` 仍可读写远程数据。** 不要将中继部署为常驻服务或为其配置外部路由。

```bash
"$WRANGLER" dev --remote --config wrangler.migrate.private.jsonc --ip 127.0.0.1 --port 8790
```

保持中继运行。首次部署时，在第二个终端按[首次导入](backup.md#首次导入)创建首个账号、检查实例、上传、验证并启用。完成后回到本页关闭窗口。

### 关闭窗口

在确认上传或恢复流程结束、目标状态正常后，回到第一个终端按 Ctrl+C 停止中继。沿用开启窗口时的变量，先收回授权时限，再移除对应密钥。

```bash
"$WRANGLER" secret delete "${UNTIL_NAME:?}" --config wrangler.private.jsonc
"$WRANGLER" secret delete "${KEY_NAME:?}" --config wrangler.private.jsonc
curl -i "https://${SITE_HOST:?}/api/health"
```

已启用服务应返回 200。用刚创建的账号登录，检查题本归属，测试登出和重新登录。维护私有目录可能还含有初始账号数据库。按自己的保留要求分别处置数据库、回执和已撤销的密钥。未完成的迁移应先核实状态，避免丢失续传所需的凭据。

## 启用云端模型

完成开户、关闭维护窗口并用新账号登录后，可按需在公开 Worker 上接入模型。

| 选择 | `vars.HUIHUI_OPEN_PROVIDER` | Worker Secret |
| --- | --- | --- |
| 离线 | `offline` | 无需配置 |
| 兼容接口 | `compatible` | `HUIHUI_CHAT_CONFIG`，完整的 Worker 专用 JSON |
| 原生接口 | `openai` | `OPENAI_API_KEY`，仅适用于原生服务 |

**切换兼容接口**时先将提供方设为 `offline` 并重新部署，检查待处理历史任务的授权范围。按[可选的模型演练](#可选的模型演练)生成独立配置，核对终端所示的目标站点和模型名。每次更换服务都要同时换掉模型名、地址与密钥。不要把三者拆成多个绑定，也不要把密钥放进 `vars`。

下方命令会更新远端。[Cloudflare 的 Secret 文档](https://developers.cloudflare.com/workers/configuration/secrets/)说明 `secret put` 会立即部署新版本。确认账户、Worker 和配置文件均正确后才执行。

```bash
"$WRANGLER" secret put HUIHUI_CHAT_CONFIG --config wrangler.private.jsonc < "$HOME/.config/huihui-open/worker.private.json"
```

设置完毕，在 `wrangler.private.jsonc` 中把 `vars.HUIHUI_OPEN_PROVIDER` 改为 `compatible`，重复上面的公开 Worker 部署和健康检查。已启用实例应返回 HTTP 200。重新登录，用合成账号完成[五步验收](models.md#五步验收)。未提供完整兼容配置时不会改用原生密钥。

原生模式使用对应的 `OPENAI_API_KEY` Secret，并把提供方设为 `openai`。停用后在服务商处撤销不用的密钥，妥善保管或清理配置副本。

## 可选运维功能

- **运维页**使用独立的 Cloudflare Access 应用和指定审核邮箱。为 `/ops/activity` 及其子路径设置限制访问的策略，并配置 `HUIHUI_ACCESS_ISSUER`、`HUIHUI_ACCESS_AUD` 和 `HUIHUI_ACTIVITY_REVIEWER`。分别填写 Access 签发者的 HTTPS 来源地址、应用受众标识、授权审核邮箱。建议通过 Worker Secret 写入。检查普通学生无法访问页面和图片详情。审核者可能看到学习内容及题图，请严格限制授权。
- **Slack 通知**默认不发送。仅在确认接收范围后通过 Secret 设置 `HUIHUI_ACTIVITY_SLACK_WEBHOOK`。摘要会包含短账号标识、学习主题、操作结果、时间统计和本站运维链接。启用或恢复后可能补发历史事件。使用独立测试频道和合成账号先核对内容。
- **升级与恢复**前先完成[加密备份和还原演练](backup.md#加密归档)。已绑定的版本不能在激活时改用另一份运行指纹。保留原版本的源码、构建结果和对应私有配置。部署新代码会立即改变请求处理逻辑，回退代码不会自动回退数据。
