# 一道题在会会里如何流转

[首页](../README.md) · [模型协议](models.md) · [备份与恢复](backup.md)

浏览器把普通学习请求和语音转写录音交给当前题本服务。启用原生实时通话时，浏览器还会通过 WebRTC 与语音服务建立直接媒体连接。部署者选择本机 Python 服务或 Cloudflare Worker。两者共享网页、教学规则与数据结构，分别维护自己的数据库和会话。

```mermaid
flowchart TD
    A[浏览器中的文字和题图] --> B[校验账号与题目归属]
    B --> C[保存原题、附件和事件]
    C --> D{已启用模型}
    D -->|否| E[保留记录，等待后续处理]
    D -->|是| F[解答或批改]
    D -->|是| G[意图识别与归类]
    F --> H[保存讲解、反馈或失败状态]
    G --> I[区分具体题目和一般讨论]
    H --> J[回看、追问、练习与复习]
    I --> J
```

## 从入口追到结果

| 职责 | 本机 | Worker |
| --- | --- | --- |
| 路由和会话 | [server.py](../server.py) · [accounts.py](../accounts.py) | [worker.js](../cloudflare/src/worker.js) · [auth.js](../cloudflare/src/auth.js) |
| 保存和调度 | [jobs.py](../jobs.py) | [notebook.js](../cloudflare/src/notebook.js) · [learning.js](../cloudflare/src/learning.js) |
| 模型和教学 | [tutor.py](../tutor.py) · [compatible.py](../compatible.py) | [learning-model.js](../cloudflare/src/learning-model.js) · [compatible.js](../cloudflare/src/compatible.js) |
| 意图与归类 | [intent.py](../intent.py) · [classification.py](../classification.py) | [learning-labels.js](../cloudflare/src/learning-labels.js) |
| 作业与试卷 | [batch_work.py](../batch_work.py) | [batches.js](../cloudflare/src/batches.js) |

**浏览器。** [入口](../web/entry.js)确认登录和服务能力，[学习区](../web/study.js)负责提问与追问，[批量页面](../web/batches.js)负责作业和试卷。页面使用预生成的 HTML 控件，启动时无需运行前端构建工具。[公开文件清单](../public_assets.py)约束两端能对外提供的静态文件。

**持久化。** 本机使用 SQLite。Worker 将题本放入 SQLite Durable Object。原题与后续作答分别记录，处理结果和失败状态可在重载后回看。练习的参考答案与评分要点只用于后续讲评，不能提前显示给学生。

**模型。** 兼容接口只接收配置选定的模型名和任务相关的输入。它不会把原生密钥作为后备密钥。语音属于单独的原生能力。修改模型适配时，请同时覆盖文字、普通图片和按需读取的批量图片三种路径。

**故障定位。** 先确认记录是否落库，再判断请求是否发出、返回是否完整、格式是否通过检查。排查时优先使用合成记录和固定错误类别。原始模型响应、请求头和学生内容可能包含敏感信息。
