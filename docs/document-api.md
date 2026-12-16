# Shuming 如何上传、阅读和下载 PDF

用户在聊天框附带一次 PDF，Shuming 分别处理本地入库和模型问答。以一篇本地编号为 `42` 的论文为例。

| 阶段 | Shuming 执行的操作 | 发给模型的内容 |
| --- | --- | --- |
| 首次入库 | 查重，保存原始 PDF，使用 Poppler 提取并缓存逐页正文 | 摘要模型收到按页组织的 Markdown，默认最多 100,000 字符 |
| 首次提问（Files 模式） | 按 `doc_id=42` 校验权限。没有有效引用时，将原始 PDF 上传到 DeepSeek 的 `POST /files` | 在 `POST /chat/completions` 的用户消息里放入返回的 `file_id` 和问题 |
| 继续追问 | 重新校验文档权限，复用有效引用，过期后按需重新上传 | 首次提问的位置保留文件引用，后续消息只追加问题 |
| 下载全文 | 读取本地逐页缓存，缺失时本地提取 | 无模型调用 |

在 [DeepSeek 文档解析接口](https://api-docs.deepseek.com/zh-cn/guides/document_parsing/) 中，原始 PDF 只传给文件上传接口。聊天接口通过引用取得解析后的文字和成功裁出的图片。自动裁图可能遗漏图表。单独把一页渲染成 PNG 发给模型属于另一种图片输入方式，当前整篇阅读流程不做这一步。

### 三个容易混淆的概念

- `doc_id` 是 Shuming 文档编号。网页和读取论文工具都使用它。
- `file_id` 是供应商返回的临时文件引用。复用它能减少重复上传和解析，文档内容仍占用模型上下文，引用时仍按输入 Token 计费。
- Context Caching 由模型服务自动管理。复用文件引用不保证命中上下文缓存。

## 选择问答输入方式

登录后调用 `POST /api/chat/stream`。附件只接受有权访问的本地文档编号。网页通过 `/api/chat/attachments` 在本地预检查附件，再将返回的 `chat_mode` 作为 `attachment_mode` 发送。已有文档编号的 API 客户端也可直接调用流式接口，包括没有可提取文字层的扫描件。

```json
{"session_id":"existing-session","message":"解释式 2","attachments":[42],"attachment_mode":"files"}
```

| attachment_mode | 后端选择 | 正文去向 |
| --- | --- | --- |
| 省略 | 自动选择 | 优先 Files，其次已启用的 OCR，最后为本地正文 |
| local | 显式指定 | Poppler 提取文本，发给当前问答模型 |
| files | SHUMING_FILES_PROVIDER=deepseek | 上传整份 PDF，使用返回的 file_id 请求 DeepSeek 问答 |
| ocr | SHUMING_OCR_PROVIDER=deepseek | 上传整份 PDF，按页整理识别文本后发给当前问答模型 |

两个开关独立，默认关闭。向本地 Compose 后端提供相应开关和 DEEPSEEK_API_KEY。Files 还要求远端生成服务使用 https://api.deepseek.com 或其 /v1 路径、deepseek-flash 模型及相同密钥。OCR 可以搭配另一推理引擎。启用后有附件访问权限的聊天用户可触发付费调用。文件解析和 OCR 费用不在现有聊天 token 结算中。

模式应用于本轮新增附件。续问只发送 session_id 和 message 即可。历史附件沿用首次选择，切换到不支持 Files 的模型且已启用 OCR 时，原 Files 附件按相同 PDF 哈希改读 OCR 全文。每轮重新检查读取权限和文件版本，缓存过期后可能重新上传。更换同一篇论文的模式请新建会话。服务不支持所选模式或处理失败时返回错误，不自动换用其他供应商。

## 聊天工具读取整篇论文

启用 Files 或 OCR 的聊天模型只向 fetch_knowledge 传 doc_id。已在上下文里的论文直接复用。新论文沿用当前用户权限检查，按模型能力加载原始 PDF 引用或 OCR 全文。首次读取或文件引用过期可能触发整份 PDF 外发和计费。工具响应只返回文档信息，正文或文件引用通过用户消息进入上下文，不受工具输出截断限制。超出模型上下文限制时会报错。工具日志保存本地引用，追问时重新鉴权。

未启用外部文档服务的本地部署保留原有读取方式。独立 MCP 接口不变。

## 追问和历史回放

用户消息只持久化问题和本地附件引用。重建远端请求时，最初提问的内容依次为附件、问题。后续问题不会再追加同一附件。文件 ID 仅用于当前服务请求，回放前按权限获取有效引用。新日志从 user 事件的附件和 tool 事件的 paper_ref 读取，旧消息从用户的 rag_references 读取。

远端请求裁剪上下文时优先保留已加载历史中包含论文的整轮消息，再从近到远补充普通轮次。必要轮次超过本地预算时会拒绝请求。此规则受已有历史读取范围限制，最多读取最近 100 个 Agent 请求和 200 条旧消息。本地生成由独立的 OpenAI 兼容服务提供。

## 缓存与文件生命周期

已有 OCR 正文且只需文本时可选 ocr。需要模型直接看到原图时可选 files，即使已有 OCR 缓存，也会在文件引用缺失或到期时直接上传原始 PDF。两条路径独立，files 不调用独立 OCR 接口。

[Files 协议](https://api-docs.deepseek.com/guides/files_api/) 中，原 PDF 使用 rich_layout_recognition，设置一小时自动过期。文件引用在上传开始后最多复用 55 分钟。上传、查询和删除封装在 scripts/document_api.py，聊天使用自动过期，不提供任意远端 ID 的公开删除接口。模型请求记录对文件 ID 脱敏。文件进入模型后仍占上下文，本地预算无法预先计量服务端解析出的 token。实际用量以模型返回为准。

[OCR 协议](https://api-docs.deepseek.com/guides/ocr/) 使用 rich_layout_recognition。聊天按用户、租户、文件哈希、服务版本和账号隔离缓存。OCR 文本保存在 PDF 文本缓存的 providers 子目录，按本地数据保留策略管理。正文可能进入现有推理日志。图像区域标记不会转为图像理解结果。

生成论文卡片时可独立给 scripts/pdf_to_markdown.py 传 --ocr，需要运行该脚本的环境显式提供 OCR 开关和密钥。它会向 OCR 服务发送整份 PDF，再由现有模型生成卡片。--dry-run 禁止与 --ocr 同用。没有自动重建历史索引，也没有更改默认导入流程。

[离线评测和小样本结果](../tests/datasets/ocr-v1/README.md)

## 文档管理下载

有源 PDF 的论文提供「原始 PDF」「全文 MD」「摘要 MD」。全文接口 `GET /api/documents/{id}/download/full` 通过登录身份和本地文档权限校验后读取 Poppler 逐页缓存。缺少缓存时在本地从原 PDF 提取，按页导出 `论文名.full.md`。全文不受摘要输入字数限制。无文字层时提示无法提取，下载操作不会向外部服务发送文件。摘要保留原有 `/download/md` 及 `论文名.md`。纯 Markdown 文档仍提供「下载 MD」。

## 独立 OCR 接口

保留显式 OCR API，文档管理下载按钮不调用该接口。下载的 `论文名.ocr.md` 包含带页码标记的识别正文，与「摘要 MD」独立。普通上传和聊天附件预检查仍使用本地解析。

登录后请求 `GET /api/documents/{id}/download/ocr` 只查询当前用户的 OCR 缓存。未命中时返回 409 和 `OCR_NOT_AVAILABLE`。如需独立识别，调用方应明确确认上传整份 PDF 至 DeepSeek 和可能的费用，再向同一路径发送带 `X-Generate-OCR: 1` 的 POST。生成结果与 OCR 聊天模式共用缓存。取消不会触发识别。服务未配置或识别失败时显示错误，不用摘要或本地提取结果替代。
