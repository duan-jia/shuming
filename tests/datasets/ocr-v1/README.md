# RDMACell OCR 小样本

使用 [冻结清单](../recent-papers-v1/corpus/manifest.jsonl) 中的 rdmacell 版本，按原 PDF 的页码从 1 开始计数。只保存人工核对的五个局部检查点，不提交论文、生成图片、密钥或服务返回。题目是根据已知失败案例选择的，不能用于估计整体准确率。

| 原页 | 检查 | Poppler | DeepSeek OCR |
| --- | --- | --- | --- |
| 1 | 摘要第一句连续，无右栏插入 | 未通过 | 通过 |
| 4 | 式 1 的加法与系数 | 通过 | 通过 |
| 4 | 式 2 的绝对值范围 | 未通过 | 通过 |
| 6 | 图例文字 CONGA | 未通过 | 未通过 |
| 6 | 正文两组方法和数值配对 | 通过 | 通过 |

初次样本用原 PDF 的 Poppler layout 文本和 200 DPI PNG 的 DeepSeek rich_layout_recognition 输出。离线复跑得到 2/5 和 4/5。两边输入形式不同，结果只比较这两条处理流程。图例检查只检测页内字符串，不能判断位置或曲线理解。数值检查允许左栏换行断词，阅读顺序检查不做分栏修复。数学式仅做有限的符号和排版归一化。

在仓库根目录执行，PDF 路径由本机提供。离线目录每页放 page-1.txt、page-4.txt、page-6.txt，或对应的 .json 文件。JSON 格式为 {"seconds": 1.2, "result": {...}}，result 是单页 OCR 响应。每页优先读取 JSON。缺页报错。

```bash
python3 tests/ocr_eval.py --pdf "$PDF"
python3 tests/ocr_eval.py --predictions "$SAVED"
python3 -m unittest discover -s tests -p 'test_document_api.py'
```

仅在明确允许上传和付费时运行下列命令。需要 DEEPSEEK_API_KEY、pdftoppm 和未占用的输出目录。脚本先校验 PDF SHA-256，只发送第 1、4、6 页的 PNG，不发送整份论文。CI 跑模拟测试，无需密钥。

```bash
python3 tests/ocr_eval.py --pdf "$PDF" --live-output .tmp/ocr-run-1
```

后续扩大样本时，应单独纳入表格、扫描件和未参与挑选的论文。用相同分块、索引及查询重新测 RAG，单独报告检索和问答结果。

## 两种附件方式的离线回放

准备只含 RDMACell 第 1、4、6 页的合并 PDF 和上述三个单页 OCR 响应。合并文件大小会随 PDF 工具变化。以下命令用模拟上传和文件 ID 调用实际缓存代码，不联网。

```bash
python3 tests/document_input_eval.py --pdf "$THREE_PAGE_PDF" --predictions "$SAVED"
```

分别测试 ocr 和 files。回放中 OCR 正文为 12,077 个 UTF-8 字节，每轮作为上下文发送。files 首次上传整个三页 PDF，在聊天消息里使用一个文件 ID。两种模式立即追问均无需再次上传附件。

统计仅覆盖原始附件字节和引用次数，不包含 JSON 封装、消息历史、协议开销。它不能评估远端解析效果、回答质量、时延、token 费用或 KV 缓存命中率。
