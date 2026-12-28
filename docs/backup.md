# 备份、恢复与首次导入

本页命令从项目根目录运行，适用于 macOS 和 Linux 上的 Bash 或 Zsh。只在自己控制的设备和实例上操作。开始前确认目标目录和环境，任一步失败就停在该步。

| 要做的事 | 工具 | 数据范围 |
| --- | --- | --- |
| 给本机题本留一份可恢复的副本 | [本机快照](#本机快照) | 单个 SQLite 文件，清除登录会话，保留账号和学习资料 |
| 第一次启用自己的 Worker | [首次导入](#首次导入) | 新建空题本和登录限流库，交互添加自己的首个账号 |
| 保存云端实例，演练离线恢复 | [加密归档](#加密归档) | 两个数据库和版本清单，包括会话、私有题图及回收站 |
| 从归档恢复到全新 Worker | [恢复到另一个实例](#恢复到另一个实例) | 保留原有版本日期与构建绑定 |

**所有快照都属于私有数据。** 清除登录会话后仍有密码校验信息、学习记录和图片。不要把快照、口令文件、修复计划、命令回执或账号清单附到公开问题中。工具拒绝将备份与恢复结果写到源码树内，已忽略的 `.local/` 目录除外。建议选用仓库外的私有加密存储，并把恢复口令分开保管。

## 本机快照

确认当前终端的 `HUIHUI_OPEN_DATA_DIR` 与应用相同。未设置时沿用[应用的默认数据目录](../accounts.py)。以下命令新建一个私有保存目录，使用 SQLite 备份接口得到一致性快照，再检查数据库完整性和外键。

```bash
umask 077
VAULT="$(mktemp -d "$HOME/huihui-backup.XXXXXXXX")"
python3 -B scripts/backup.py create "$VAULT/notebook.sqlite3"
python3 -B scripts/backup.py check "$VAULT/notebook.sqlite3"
```

请记下保存目录。单库快照是**明文**文件，创建时只删除副本里的登录会话，原题本上的浏览器仍然保持登录。文件不含浏览器中的草稿、外部密钥或云端登录限流库。

将快照还原到尚不存在的目录，再用独立的数据目录和端口验证。若要启动恢复的副本，请显式设置 <code>HUIHUI_OPEN_PROVIDER=offline</code>，避免已有配置把历史题图或待处理任务发往模型服务。

```bash
python3 -B scripts/backup.py restore "$VAULT/notebook.sqlite3" "$VAULT/recovered"
HUIHUI_OPEN_DATA_DIR="$VAULT/recovered" python3 -B accounts.py list
```

选择一个未占用的本机端口，用全新的浏览器配置登录恢复副本。核对账号、一个有图片的题目、练习和回收站。恢复出的副本可能包含待处理任务，演练时不要提供真实模型密钥。单库恢复后需要重新登录。重复指定同一个输出文件或恢复目录会失败。

## 首次导入

完成[自托管准备](cloudflare.md)，为自己的空实例开启有时限的迁移通道。以下步骤会使用正在运行的 Wrangler 中继。即使本机地址为 `127.0.0.1`，中继也会把操作送到你选择的**远程** Worker。只想离线体验时，请停在本机快照部分。

在第二个终端进入项目根目录，核对下列值。不同终端通常不共享新设置的变量。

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
python3 -B scripts/cloud_migrate.py init --target "$SOURCE"
HUIHUI_OPEN_DATA_DIR="$SOURCE" python3 -B accounts.py add
python3 -B scripts/cloud_migrate.py preflight --source "$SOURCE"
```

核对 `integrity` 为 `true`，`accounts` 为预期数量且至少为 1。第一次演练的题目、图片和会话数量应为 0。不要用本机单库快照替代完整的双库目录。

### 2. 核对目标并上传

为本次操作生成独立的 UUID。将其保存在私有位置，网络中断后用同一操作编号、同一来源和同一迁移密钥继续。不要把密钥放入命令行参数。若中继实际端口不同，按本地监听地址更改 `ENDPOINT`。

```bash
ENDPOINT=http://127.0.0.1:8790
TRANSFER="$(python3 -c 'import uuid; print(uuid.uuid4())')"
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
  --release "${RELEASE:?}" --host "${SITE_HOST:?}" --runtime "${RUNTIME:?}"
python3 -B scripts/cloud_migrate.py health \
  --release "$RELEASE" --host "$SITE_HOST" --runtime "$RUNTIME"
```

应分别看到 `active` 为 `true` 和 `state` 为 `ready`。用刚创建的账号登录。后续部署新版本时，在已启用的实例上使用 `activate` 替代首次导入的 `resume`，同样传入完整版本、域名、指纹和新操作编号。已绑定运行指纹的版本不能换成另一份构建。

只有确实需要管理账号时才单独开启管理窗口。管理凭据必须与迁移凭据独立。以下命令会在本机显示私有账号清单。

```bash
python3 -B scripts/cloud_admin.py list --endpoint "$ENDPOINT" \
  --scope "$WORKER_NAME" --key-file "${PRIVATE_DIR:?}/admin.key"
```

完成后关闭中继，并按[自托管说明](cloudflare.md)收回维护权限。

## 加密归档

在低使用时段执行。导出会短暂停止云端写入。归档在本机用 Node.js 加密，运行中有明文临时文件，请使用空间充足的私有存储。默认冻结预算为 90 秒，恢复写入的确认过程可能额外耗时。

按上文核对站点、版本和维护目录并重启迁移通道，使用**新的**操作编号。以下示例将备份保存到主目录下的独立位置，不依赖临时密钥目录长期存在。

```bash
umask 077
VAULT="$(mktemp -d "$HOME/huihui-vault.XXXXXXXX")"
ARCHIVE="$VAULT/notebook.huihui"
TRANSFER="$(python3 -c 'import uuid; print(uuid.uuid4())')"
relay=(--endpoint http://127.0.0.1:8790 --scope "${WORKER_NAME:?}"
       --key-file "${PRIVATE_DIR:?}/migration.key" --transfer "$TRANSFER")
python3 -B scripts/encrypted_backup.py create "${relay[@]}" \
  --version "${RELEASE:?}" --archive "$ARCHIVE"
python3 -B scripts/cloud_migrate.py status "${relay[@]}"
```

交互输入至少 16 字节的独立备份长口令。无人值守任务可以使用当前用户私有的 `--passphrase-file` 文件，不要复用维护密钥。程序在恢复原实例写入后进行加密，再独立解密并校验一次。检查状态中 `active` 为 `true`，`frozen` 为 `false`，确认后关闭维护通道。

以下检查与恢复完全离线。恢复目录的父目录应只有当前用户可访问。

```bash
python3 -B scripts/encrypted_backup.py check --scope "${WORKER_NAME:?}" \
  --archive "${ARCHIVE:?}" --max-age-hours 24
python3 -B scripts/encrypted_backup.py restore \
  --archive "$ARCHIVE" --target "${VAULT:?}/rehearsal"
```

`check` 根据经过验证的快照采集时间计算年龄。退出码 0 表示验证通过且在时限内，3 表示可恢复但过期，1 表示缺失或未通过校验。恢复目录含**明文**双库和版本清单，原有登录会话仍在。将恢复演练与正在运行的服务隔离。

## 恢复到另一个实例

使用全新、未启用的目标。核对恢复目录中的版本清单及构建绑定，保留旧实例和原始归档。将 `SOURCE` 指向已验证的恢复目录，例如 `SOURCE="$VAULT/rehearsal"`。使用新实例对应的中继、密钥、域名和部署包信息，从上文第 2 步开始。若复用旧版本号，运行指纹必须匹配归档中的绑定。

已有自托管双库也可在停止所有写入和后台任务后通过 `cloud_migrate.py snapshot --source <双库目录> --target <新目录>` 制作离线迁移副本。它保留会话和登录限流状态，只复制两个数据库。云端加密归档恢复后应直接使用包含版本清单的恢复目录。

## 中断与排查

| 现象 | 处理 |
| --- | --- |
| 维护通道返回 403 或 404 | 核对中继绑定、操作角色、密钥、授权截止时间和本机时钟。不要改用公开管理路径 |
| 上传中断 | 以同一编号先查 `status`，保持来源不变并重试 `upload`。如需放弃，`abort` 只适用于从未开放的首次导入，执行会清除本次已导入的数据 |
| 首次开放时校验失败 | 比对域名绑定、实例、版本、运行指纹以及是否仍处于维护状态，保留现场，避免重复创建操作 |
| 导出后无法确认恢复写入 | 使用原操作编号查询 `status`。仅当确认为本次导出且原运行包仍在时，执行 `python3 -B scripts/cloud_migrate.py resume "${relay[@]}" --release "$RELEASE"`，再次核对 `frozen` 为 `false` |
| 恢复目录已经存在 | 选择另一个全新目录。先验证恢复结果，再决定是否切换到恢复副本 |
