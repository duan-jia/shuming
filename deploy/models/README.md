# 本地生成服务 Strata

[返回 Shuming](../../README.md) · [本地 Docker 指南](../local/README.md)

Shuming 通过 Strata 的 OpenAI 兼容接口生成答案和论文卡片。Strata 单独加载 Qwen4-35B-A3B，Shuming 的知识库继续使用 BGE-small-zh-v1.5。

原生启动网页后端时，通过 `--embedding-model` 加载 BGE。Shuming 不直接加载生成模型；生成模型的启动、量化和 GPU 配置由独立推理服务管理。llama.cpp 仅用于应用内的 BGE 嵌入。

## 启动与检查

在模型主机启动 Strata。已有本机安装可在模型目录执行 `./qwen4-chat --context 32k`，让服务保持运行。用 Docker Desktop 时，启动命令改为 `STRATA_ALLOWED_HOSTS=host.docker.internal ./qwen4-chat --context 32k`，配置 Strata 接受容器访问使用的 Host 名。其他安装参见 [Strata API 文档](https://github.com/Niko1221/Strata/blob/main/docs/AI_REFERENCE.md#apis-and-coding-tools)。

```bash
curl --noproxy '*' http://127.0.0.1:18088/v1/models
node deploy/models/local-model.mjs plan
```

默认使用 `qwen4-35b-a3b-ud-iq4_xs`、32,768 token 上下文和纯文本输入。若模型 ID 或窗口发生变化，以运行实例的模型列表为准，更新 Shuming 的 `remote_engine`。新建本地配置的 Agent 单轮输出上限为 2,048 tokens。

## 配置 Shuming

宿主机原生运行时，使用 `config.example.json` 中的模型配置。已有配置可生成单独的 Strata 版本：

```bash
mkdir -p .tmp
node deploy/models/local-model.mjs config config.json .tmp/strata-config.json
```

脚本保留原配置和凭据，在新文件里替换生成配置、关闭查询改写。输出文件使用 0600 权限，并拒绝覆盖已有文件。Docker 的配置入口见[本地 Docker 指南](../local/README.md)。

C++ 聊天和 Python 论文卡片共用 `remote_engine`，可通过 `REMOTE_ENGINE_ENDPOINT`、`REMOTE_ENGINE_MODEL`、`REMOTE_ENGINE_API_KEY` 覆盖。端点填到 `/v1`。回环且未启用认证的实例可用 `local-no-auth` 占位，启用认证的实例使用实际密钥。网页搜索可单独设置 `DEEPSEEK_SEARCH_API_KEY`。
