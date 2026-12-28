# 备份、恢复与首次导入

**使用本机 Python 版，只需阅读[本机快照](#本机快照)。** 如果自己部署了 Cloudflare Worker，请看[首次导入](#首次导入)、[加密归档](#加密归档)和[恢复到另一个实例](#恢复到另一个实例)。本机与云端的题本互相独立。

准备 Python 3.9 或更新版本，在包含 `server.py` 的项目目录打开 Bash 或 Zsh 终端。分步运行命令，遇到错误先停下。

**备份含密码校验信息、学习记录和图片。** 请使用仓库外的私有加密存储。不要公开快照、密钥、账号清单或命令回执。

## 本机快照

### 1. 选定要备份的题本

选下面一种方式设置 `NOTEBOOK`，然后在同一个终端完成后续步骤。

**备份已有题本时**，在启动会会时使用的环境中运行下面两行。Mac 默认目录是 `~/Library/Application Support/HuihuiOpen/`，Linux 是 `~/.local/share/huihui-open/`。

```bash
NOTEBOOK="$(python3 -B -c 'from accounts import data_directory; print(data_directory())')" &&
printf '将备份 %s/shiti.sqlite3\n' "$NOTEBOOK"
```

如果只在启动命令里指定过 `HUIHUI_OPEN_DATA_DIR`，请把 `NOTEBOOK` 改为当时的绝对路径。按[快速开始](../README.md#快速开始)做过一次性试用，可以在原终端运行 `NOTEBOOK="${DEMO_DIR:?}"`。核对路径后跳到第 2 步。

**从零演练时**，用下面的命令创建临时题本，按提示输入虚构账号和独立密码。密码需要输入两遍，输入时不显示字符。

```bash
NOTEBOOK="$(mktemp -d)" &&
HUIHUI_OPEN_DATA_DIR="${NOTEBOOK:?}" python3 -B accounts.py add
```

看到「账号已更新」后，启动临时题本。

```bash
HUIHUI_OPEN_DATA_DIR="${NOTEBOOK:?}" HUIHUI_OPEN_PROVIDER=offline python3 -B server.py --port 0
```

端口 `0` 让系统选空闲端口。用浏览器无痕窗口打开终端打印的本机地址，登录并提交一道虚构题目，如「2 加 3 等于多少」。离线时会保存问题，暂时没有 AI 解答。确认能找到题目后，按 `Ctrl+C` 停止演练服务，在同一终端继续。

### 2. 建立并检查快照

```bash
umask 077
VAULT="$(mktemp -d "$HOME/huihui-backup.XXXXXXXX")" &&
HUIHUI_OPEN_DATA_DIR="${NOTEBOOK:?}" python3 -B scripts/backup.py create "${VAULT:?}/notebook.sqlite3" &&
python3 -B scripts/backup.py check "$VAULT/notebook.sqlite3"
```

看到「备份完整性检查通过」后，记下输出文件所在的目录。快照可以在服务运行时创建。它是**明文**文件，保留账号、题图、学习记录和回收站，移除副本中的登录会话。原服务的登录不受影响。浏览器草稿、模型配置和云端登录限流库不在快照中。

### 3. 在新目录恢复并登录

继续用同一终端。若换了终端，请先将 `VAULT` 设为刚才记下的目录绝对路径。不要预先创建 `recovered` 目录。工具拒绝覆盖现有文件或恢复目录。

```bash
python3 -B scripts/backup.py restore "${VAULT:?}/notebook.sqlite3" "$VAULT/recovered" &&
HUIHUI_OPEN_DATA_DIR="$VAULT/recovered" python3 -B accounts.py list
```

核对账号及启用状态，随后离线启动副本，避免历史题目和未完成的任务发往模型服务。

```bash
HUIHUI_OPEN_DATA_DIR="${VAULT:?}/recovered" HUIHUI_OPEN_PROVIDER=offline python3 -B server.py --port 0
```

打开新的无痕窗口，访问这次打印的地址。用**备份时的账号和密码**重新登录，核对题目、原图、练习和回收站。按 `Ctrl+C` 停止。

若要继续使用恢复副本，每次启动与[管理账号](../README.md#账号数据与备份)都要指定同一份 `HUIHUI_OPEN_DATA_DIR`。默认启动仍会打开原题本。确认前保留原题本和快照。

## 首次导入

完成[自托管准备](cloudflare.md)，为自己的空实例开启有时限的迁移通道。以下步骤会使用正在运行的 Wrangler 中继。即使本机地址为 `127.0.0.1`，中继也会把操作送到你选择的**远程** Worker。只想离线体验时，请停在本机快照部分。

在第二个终端进入项目根目录，逐一设置并核对下列变量。用 `变量名="值"` 赋值，不要在等号两边加空格。只传私有目录路径，不复制密钥内容。

| 变量 | 值 |
| --- | --- |
| `PRIVATE_DIR` | 上一步创建的私有目录绝对路径，含权限为 `0600` 的 `migration.key` |
| `WORKER_NAME` | 目标 Worker 的 `MIGRATION_SCOPE`，与中继绑定一致 |
| `SITE_HOST` | 自有站点的小写域名，不带协议、端口或路径 |
| `RELEASE` 和 `RUNTIME` | 部署包的版本和构建时输出的完整 64 位运行指纹 |

### 1. 在本地准备一份最小的导入源

双库中的题本保存账号和学习记录，另一个库保存登录限流状态。以下步骤只创建新目录，不会读取机器上已有的题本。先用合成账号演练，交互输入新的独立密码。

```bash
umask 077
SOURCE="${PRIVATE_DIR:?}/initial"
python3 -B scripts/cloud_migrate.py init --target "$SOURCE" &&
HUIHUI_OPEN_DATA_DIR="${SOURCE:?}" python3 -B accounts.py add
```

完成开户后再检查导入源。

```bash
python3 -B scripts/cloud_migrate.py preflight --source "${SOURCE:?}"
```

核对 `integrity` 为 `true`，`accounts` 为预期数量且至少为 1。第一次演练的题目、图片和会话数量应为 0。不要用本机单库快照替代完整的双库目录。

### 2. 核对目标并上传

为本次操作生成独立的 UUID。将其保存在私有位置，网络中断后用同一操作编号、同一来源和同一迁移密钥继续。不要把密钥放入命令行参数。若中继实际端口不同，按本地监听地址更改 `ENDPOINT`。

```bash
ENDPOINT=http://127.0.0.1:8790
TRANSFER="$(python3 -c 'import uuid; print(uuid.uuid4())')"
printf '本次操作编号 %s\n' "${TRANSFER:?}"
relay=(--endpoint "$ENDPOINT" --scope "${WORKER_NAME:?}"
       --key-file "${PRIVATE_DIR:?}/migration.key" --transfer "$TRANSFER")
python3 -B scripts/cloud_migrate.py status "${relay[@]}"
```

新实例应处于维护状态，`active` 为 `false`、`frozen` 为 `true`、`id` 为空。对照 `runtimeVersion`、`runtimeBuild` 与部署包。已有维护操作时应先查明来源。

```bash
python3 -B scripts/cloud_migrate.py upload "${relay[@]}" --source "${SOURCE:?}"
```

仅未启用且为空的目标可以接受首次导入。工具逐表校验行数和内容。只有 `verified` 和 `frozen` 都是 `true` 且行数与源一致时才继续。此刻仍未开放访问。

### 3. 首次开放访问

以下操作会开放目标实例。先核对运行包与域名。工具通过私有中继读取实例标识，再向指定 HTTPS 站点核对相同实例、维护状态、版本和指纹，拒绝重定向。

```bash
python3 -B scripts/cloud_migrate.py resume "${relay[@]}" \
  --release "${RELEASE:?}" --host "${SITE_HOST:?}" --runtime "${RUNTIME:?}" &&
python3 -B scripts/cloud_migrate.py health \
  --release "$RELEASE" --host "$SITE_HOST" --runtime "$RUNTIME"
```

应分别看到 `active` 为 `true` 和 `state` 为 `ready`。用刚创建的账号登录。后续部署新版本时，在已启用的实例上使用 `activate` 替代首次导入的 `resume`，同样传入完整版本、域名、指纹和新操作编号。已绑定运行指纹的版本不能换成另一份构建。

回到第一个终端，[停止中继并收回迁移权限](cloudflare.md#关闭窗口)。

若需**管理云端账号**，用 `ROLE=admin` 单独开启管理窗口，并在第二个终端更新 `PRIVATE_DIR`。管理密钥与迁移密钥必须独立。以下命令会在本机显示私有账号清单。

```bash
python3 -B scripts/cloud_admin.py list --endpoint "${ENDPOINT:?}" \
  --scope "${WORKER_NAME:?}" --key-file "${PRIVATE_DIR:?}/admin.key"
```

完成后回到第一个终端，[停止中继并收回维护权限](cloudflare.md#关闭窗口)。

## 加密归档

在低使用时段执行。导出会短暂停止云端写入。归档在本机用 Node.js 加密，运行中有明文临时文件，请使用空间充足的私有存储。默认冻结预算为 90 秒，恢复写入的确认过程可能额外耗时。

按上文核对站点、版本和维护目录并重启迁移通道，使用**新的**操作编号。以下示例将备份保存到主目录下的独立位置，不依赖临时密钥目录长期存在。

```bash
umask 077
VAULT="$(mktemp -d "$HOME/huihui-vault.XXXXXXXX")"
ARCHIVE="${VAULT:?}/notebook.huihui"
TRANSFER="$(python3 -c 'import uuid; print(uuid.uuid4())')"
printf '本次操作编号 %s\n' "${TRANSFER:?}"
relay=(--endpoint http://127.0.0.1:8790 --scope "${WORKER_NAME:?}"
       --key-file "${PRIVATE_DIR:?}/migration.key" --transfer "$TRANSFER")
python3 -B scripts/encrypted_backup.py create "${relay[@]}" \
  --version "${RELEASE:?}" --archive "${ARCHIVE:?}"
```

输入至少 16 字节的独立备份长口令，并与归档分开保管。无人值守任务可以使用当前用户私有的 `--passphrase-file` 文件，不要复用维护密钥。程序在恢复原实例写入后进行加密，再独立解密并校验一次。随后核对实例状态。

```bash
python3 -B scripts/cloud_migrate.py status "${relay[@]}"
```

确认 `active` 为 `true` 且 `frozen` 为 `false` 后，[关闭维护通道](cloudflare.md#关闭窗口)。

以下检查与恢复完全离线。请分别运行，按提示输入备份口令。恢复目录的父目录应只有当前用户可访问。

```bash
python3 -B scripts/encrypted_backup.py check --scope "${WORKER_NAME:?}" \
  --archive "${ARCHIVE:?}" --max-age-hours 24
```

```bash
python3 -B scripts/encrypted_backup.py restore \
  --archive "$ARCHIVE" --target "${VAULT:?}/rehearsal"
```

`check` 根据经过验证的快照采集时间计算年龄。退出码 0 表示验证通过且在时限内，3 表示可恢复但过期，1 表示缺失或未通过校验。恢复目录含**明文**双库和版本清单，原有登录会话仍在。将恢复演练与正在运行的服务隔离。

## 恢复到另一个实例

使用全新、未启用的目标。核对恢复目录中的版本清单及构建绑定，保留旧实例和原始归档。将 `SOURCE` 指向已验证的恢复目录，例如 `SOURCE="$VAULT/rehearsal"`。使用新实例对应的中继、密钥、域名和部署包信息，从「核对目标并上传」开始。若复用旧版本号，运行指纹必须匹配归档中的绑定。

已有自托管双库也可在停止所有写入和后台任务后通过 `cloud_migrate.py snapshot --source <双库目录> --target <新目录>` 制作离线迁移副本。它保留会话和登录限流状态，只复制两个数据库。云端加密归档恢复后应直接使用包含版本清单的恢复目录。

## 中断与排查

| 现象 | 处理 |
| --- | --- |
| 找不到数据库文件 | 核对 `NOTEBOOK` 所指目录下是否已有 `shiti.sqlite3`。临时设置的目录不会自动带到新终端 |
| 恢复目录已经存在 | 选择另一个全新目录。先验证恢复结果，再决定是否切换到恢复副本 |
| 维护通道返回 403 或 404 | 核对中继绑定、操作角色、密钥、授权截止时间和本机时钟。不要改用公开管理路径 |
| 上传中断 | 以同一编号先查 `status`，保持来源不变并重试 `upload`。如需放弃，`abort` 只适用于从未开放的首次导入，执行会清除本次已导入的数据 |
| 首次开放时校验失败 | 比对域名绑定、实例、版本、运行指纹以及是否仍处于维护状态，保留现场，避免重复创建操作 |
| 导出后无法确认恢复写入 | 使用原操作编号查询 `status`。仅当确认为本次导出且原运行包仍在时，执行 `python3 -B scripts/cloud_migrate.py resume "${relay[@]}" --release "$RELEASE"`，再次核对 `frozen` 为 `false` |
