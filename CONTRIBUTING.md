# 参与开发

最有用的反馈是一道能稳定复现问题的合成题、一组最少的操作和明确的预期结果。请先检查是否涉及学生隐私、付费凭据或安全问题，有此风险时按[安全说明](SECURITY.md)处理。

## 准备隔离环境

使用 Python 3.12、Node.js 24、npm 和 Git。用单独的工作目录开发，每次变更聚焦一个问题。下列命令从仓库根目录运行。

```bash
npm --prefix ui ci --ignore-scripts --no-audit --no-fund
npm --prefix cloudflare ci --ignore-scripts --no-audit --no-fund
git config --local core.hooksPath .githooks
```

单独试用时，以下命令使用临时题本和独立端口。选择一个尚未占用的端口，在全新浏览器配置下打开。首次启动输入虚构账号。关闭程序后，临时目录仍在，请自行保管或清理。

```bash
HUIHUI_OPEN_PROVIDER=offline HUIHUI_OPEN_DATA_DIR="$(mktemp -d)" python3 -B scripts/launch.py local --port 8756
```

## 修改与验证

按影响选择针对性测试，提交前运行完整检查。使用单独的测试系统用户或干净环境，移除云平台、模型和告警密钥。需要本机临时回环端口，测试不会请求真实模型。不要在真实学生题本上跑夹具。

```bash
python3 -B scripts/check.py --source-only
python3 -B -m unittest discover -s tests -p test_compatible.py
node --test cloudflare/tests/compatible.test.mjs
python3 -B scripts/check.py
```

| 修改位置 | 需要一起核对的内容 |
| --- | --- |
| 页面与组件 | 参照 [UI 构建说明](ui/README.md)，修改 `ui/` 后执行 `npm --prefix ui run build`。提交生成的控件，检查桌面和窄屏、键盘焦点、离线状态。 |
| 公开静态资源 | 同步 [静态清单](public_assets.py) 和运行指纹。未经列举的资源不应出现在公开服务。 |
| 账号与表结构 | 运行 `python3 -B scripts/cloud_schema.py` 重建云端结构。测试新库、旧库升级、跨账号拒绝和备份恢复。 |
| 教学提示词 | 运行 `python3 -B cloudflare/scripts/export_learning.py` 生成共享策略，修改批改策略时另运行 `python3 -B scripts/batch_policy.py`。 |
| 模型适配 | 本机和云端分别覆盖文字、多图、结构化任务、凭据隔离和失败响应。避免记录请求体、供应商原始报错和推理内容。 |

`scripts/learning_quality.py` 和 `scripts/learning_matrix.py` 的实测模式会主动调用已登录的 Codex，可能产生费用。默认检查不需要运行实测模式。

## 提交前

- 在 `changelog/notes/` 增加一个以小写英文和连字符命名的 JSON 片段。面向学生的变化写成能直接显示在产品里的短句。内部维护用 `internal`，可填 `impact` 说明可见影响。
- 更新已有的测试或增加回归用例。对照暂存区逐项审查新文件、锁文件、生成物和截图。保留第三方声明。
- 在变更说明中列出复现步骤、实际运行的检查、环境以及没有覆盖的部分。请勿附真实账号、题图、密钥或原始日志。
- 项目钩子会检查待推送的提交，阻止直接推送 `main`。已安装钩子不代表可以跳过人工审查。

示例片段如下。

```json
{
  "audience": "student",
  "text": "重新打开题目时，可以继续上次没有写完的追问。"
}
```

发布维护者可用 `python3 -B scripts/changelog.py pending` 查看未归集的片段。版本索引维护在 `changelog/releases.json`，运行 `python3 -B scripts/changelog.py build` 生成页面数据。候选版本的日期保留为空。
