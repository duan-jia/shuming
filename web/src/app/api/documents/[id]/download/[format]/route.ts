import { isPaperStorageName, safePaperStem } from "../../../../../../lib/paper-filenames.ts";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isPaperSummary } from "../../../../../../lib/paper-summary.ts";

export const runtime = "nodejs";



type DocumentDetail = {
  error?: string;
  filename?: string;
  source_filename?: string | null;
  source_storage_name?: string | null;
  content?: string;
};

function repositoryRoot() {
  return process.env.PROJECT_ROOT
    ? path.resolve(/* turbopackIgnore: true */ process.env.PROJECT_ROOT)
    : path.resolve(/* turbopackIgnore: true */ process.cwd(), "..");
}

function pdfDirectory() {
  return process.env.PDF_SOURCE_DIR
    ? path.resolve(/* turbopackIgnore: true */ process.env.PDF_SOURCE_DIR)
    : path.join(/* turbopackIgnore: true */ repositoryRoot(), "data", "pdfs");
}

function processedDirectory() {
  return process.env.PDF_PROCESSED_DIR
    ? path.resolve(/* turbopackIgnore: true */ process.env.PDF_PROCESSED_DIR)
    : path.join(/* turbopackIgnore: true */ repositoryRoot(), "data", "processed");
}

function backendUrl(route: string) {
  const base = process.env.BACKEND_API_BASE || "http://127.0.0.1:9006";
  return `${base.replace(/\/$/, "")}${route}`;
}

function contentDisposition(filename: string) {
  const fallback = filename.replace(/[^A-Za-z0-9._-]/g, "_") || "document";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

type DownloadContext = { params: Promise<{ id: string; format: string }> };

async function downloadFullText(id: string, authorization: string) {
  try {
    const response = await fetch(backendUrl("/api/chat/attachments"), {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ doc_id: Number(id), local_full_text: true }),
      cache: "no-store",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const error = response.status === 429 ? "操作频繁，请稍后重试。"
        : response.status === 422 ? "无法在本地提取全文，请检查原始 PDF 是否可访问、是否包含文字层。"
        : "无法读取本地论文全文。";
      return Response.json({ error }, { status: response.status });
    }
    const result = await response.json();
    if (typeof result.content !== "string" || !result.content.trim() ||
        !result.extractor_version?.startsWith("poppler-")) {
      return Response.json({ error: "没有可用的本地全文。" }, { status: 422 });
    }
    const stem = safePaperStem(result.filename || `document-${id}`);
    const markdown = result.content.replace(/^\[PDF page (\d+)\]$/gm, "## Page $1\n");
    return new Response(markdown, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": contentDisposition(`${stem}.full.md`),
        "Cache-Control": "private, no-store",
      },
    });
  } catch {
    return Response.json({ error: "本地全文提取服务暂时不可用。" }, { status: 502 });
  }
}

async function downloadOcr(id: string, authorization: string, generate: boolean) {
  try {
    const response = await fetch(backendUrl("/api/chat/attachments"), {
      method: "POST",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ doc_id: Number(id), ocr_action: generate ? "generate" : "read" }),
      cache: "no-store",
      signal: AbortSignal.timeout(110_000),
    });
    if (!generate && response.status === 409) {
      return Response.json({ code: "OCR_NOT_AVAILABLE", error: "尚未生成 OCR 全文。" }, { status: 409 });
    }
    if (!response.ok) {
      const error = response.status === 429 ? "操作频繁，请稍后重试。" : "无法获取 OCR 全文，请检查文档权限及 OCR 服务配置。";
      return Response.json({ error }, { status: response.status });
    }
    const result = await response.json();
    if (typeof result.content !== "string" || !result.content.trim()) {
      return Response.json({ error: "OCR 未返回可用的正文。" }, { status: 502 });
    }
    const stem = safePaperStem(result.filename || `document-${id}`);
    return new Response(result.content, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": contentDisposition(`${stem}.ocr.md`),
        "Cache-Control": "private, no-store",
      },
    });
  } catch {
    return Response.json({ error: "OCR 服务超时或暂时不可用，请稍后重试。" }, { status: 502 });
  }
}

export async function POST(request: Request, { params }: DownloadContext) {
  const { id, format } = await params;
  if (format !== "ocr" || request.headers.get("X-Generate-OCR") !== "1") {
    return Response.json({ error: "需要确认生成 OCR 全文。" }, { status: 400 });
  }
  return download(request, id, format, true);
}

export async function GET(request: Request, { params }: DownloadContext) {
  const { id, format } = await params;
  return download(request, id, format, false);
}

async function download(request: Request, id: string, format: string, generate: boolean) {
  const authorization = request.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return Response.json({ error: "登录状态无效，请重新登录。" }, { status: 401 });
  }

  if (!/^[1-9]\d*$/.test(id) || Number(id) > 2147483647 || !["pdf", "md", "full", "ocr"].includes(format)) {
    return Response.json({ error: "下载参数无效。" }, { status: 400 });
  }

  if (format === "full") return downloadFullText(id, authorization);
  if (format === "ocr") return downloadOcr(id, authorization, generate);

  let backendResponse: Response;
  try {
    backendResponse = await fetch(backendUrl(`/api/documents/${id}`), {
      headers: { Authorization: authorization },
      cache: "no-store",
    });
  } catch {
    return Response.json({ error: "后端文档服务暂时不可用。" }, { status: 502 });
  }
  const detail = (await backendResponse.json().catch(() => ({}))) as DocumentDetail;
  if (!backendResponse.ok) {
    return Response.json(
      { error: detail.error || "无法读取文档信息。" },
      { status: backendResponse.status }
    );
  }

  const downloadStem = safePaperStem(detail.source_filename || detail.filename || `document-${id}`);
  if (format === "md") {
    const filename = `${downloadStem}.md`;
    let markdown = detail.content || "";
    if (detail.source_filename || detail.source_storage_name) {
      // Older corpus imports put extracted PDF text in documents.content.
      // The generated paper card is a separate artifact; never download the
      // source-text cache as a substitute for a missing summary.
      const storageName = detail.source_storage_name || "";
      if (isPaperStorageName(storageName)) {
        try {
          const generated = await readFile(
            path.join(processedDirectory(), `${path.parse(storageName).name}.md`),
            "utf8"
          );
          if (isPaperSummary(generated)) markdown = generated;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            console.error("Failed to read paper summary", storageName, error);
            return Response.json({ error: "读取论文摘要失败。" }, { status: 500 });
          }
        }
      }
      if (!isPaperSummary(markdown)) {
        return Response.json({
          error: "该论文尚无可用的总结 MD，请先生成论文摘要。",
          code: "SUMMARY_NOT_AVAILABLE",
        }, { status: 409 });
      }
    }
    const content = new TextEncoder().encode(markdown);
    return new Response(content, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": contentDisposition(filename),
        "Content-Length": String(content.byteLength),
        "Cache-Control": "private, no-store",
      },
    });
  }

  const storageName = detail.source_storage_name || "";
  if (!isPaperStorageName(storageName) || !detail.source_filename) {
    return Response.json({ error: "该文档没有可下载的源 PDF。" }, { status: 404 });
  }

  try {
    const bytes = await readFile(path.join(pdfDirectory(), storageName));
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": contentDisposition(`${downloadStem}.pdf`),
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return Response.json({ error: "源 PDF 文件不存在。" }, { status: 404 });
    }
    console.error("Failed to read source PDF", storageName, error);
    return Response.json({ error: "读取源 PDF 失败。" }, { status: 500 });
  }
}
