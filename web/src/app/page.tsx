"use client";

import { memo, useState, useCallback, useRef, useEffect, useLayoutEffect } from "react";
import Image from "next/image";
import { createSseParser } from "../lib/sse";
import { sessionTitle } from "../lib/session-title";
import ReactMarkdown from "react-markdown";
import { markdownPlugins, markdownRehypePlugins } from "../lib/markdown";
import { UserManagement } from "../components/user-quotas";
import { SettingsMenu } from "../components/settings-menu";
import { PasswordSettings } from "../components/password-settings";
import { authFetch as fetch, acceptAuth, subscribeAuth, refreshAuth, logoutAuth } from "../lib/auth-client";
import { SourceFiles } from "../components/source-files";
import { downloadDocumentFile, normalizeSourceFiles, type SourceFile } from "../lib/source-files";
import { type PaperClassification } from "../lib/paper-library";
import { PaperClassificationEditor } from "../components/paper-classification";
import { AgentProgress, toolLabel, type ToolProgress } from "../components/agent-progress";

interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  isStreaming: boolean;
  isReasoning?: boolean;
  reasoning?: string;
  toolStatus?: string;
  agentTurn?: number;
  tools?: ToolProgress[];
  notice?: string;
  sourceFiles?: SourceFile[];
  attachments?: SourceFile[];
}

interface Session {
  id: string;
  title: string;
  model: string;
  created_at: string;
  updated_at: string;
}

interface DocumentItem extends Partial<PaperClassification> {
  title?: string | null;
  id: number;
  tenant_id: number;
  filename: string;
  source_filename: string | null;
  review_reason: string | null;
  source_size_bytes: number;
  markdown_size_bytes: number;
  chunk_count: number;
  visibility: "group" | "public";
  status: "processing" | "pending" | "ready" | "failed";
  uploaded_by: number;
  uploader_username: string;
  has_pdf: boolean;
  can_delete: boolean;
  created_at: string;
  updated_at: string;
}

function paperTitle(doc: DocumentItem) {
  return doc.title?.trim() || (doc.source_filename || doc.filename).replace(/\.(pdf|md)$/i, "");
}

function BrandMark() {
  return (
    <span className="brand-mark">
      <Image src="/shuming-icon.png" alt="" width={64} height={64} className="brand-icon" unoptimized />
      <span className="brand-type">
        <span className="brand-title"><span className="brand-name">EMOS</span>{" "}<span className="brand-caption">chatbot</span></span>
        <span className="brand-platform">shuming</span>
      </span>
    </span>
  );
}

function SupportCredit({ className = "" }: { className?: string }) {
  return (
    <span className={`support-credit ${className}`}>
      <span>Supported by</span>
      <a className="support-brand" href="https://github.com/duan-jia/shuming" target="_blank" rel="noopener noreferrer" aria-label="查看 shuming GitHub 项目（在新标签页打开）" title="查看 GitHub 项目（在新标签页打开）">
        <span>shuming</span>
        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 .7a11.6 11.6 0 0 0-3.67 22.61c.58.11.79-.25.79-.56v-2.16c-3.23.7-3.91-1.37-3.91-1.37-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.71.08-.71 1.17.08 1.78 1.2 1.78 1.2 1.04 1.78 2.73 1.27 3.39.97.11-.75.41-1.27.74-1.56-2.58-.29-5.29-1.29-5.29-5.74 0-1.27.45-2.31 1.19-3.12-.12-.29-.51-1.47.12-3.07 0 0 .97-.31 3.19 1.19a11.02 11.02 0 0 1 5.8 0c2.21-1.5 3.18-1.19 3.18-1.19.64 1.6.24 2.78.12 3.07.74.81 1.19 1.85 1.19 3.12 0 4.46-2.72 5.44-5.31 5.73.42.36.79 1.07.79 2.16v3.18c0 .31.21.68.8.56A11.6 11.6 0 0 0 12 .7Z" />
        </svg>
      </a>
    </span>
  );
}

function formatBytes(bytes: number) {
  if (!bytes) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value: string) {
  if (!value) return "—";
  const date = new Date(value.replace(" ", "T"));
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN");
}

function createRequestId() {
  try {
    if (globalThis.isSecureContext && typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {}
  return `web-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const documentStatus: Record<DocumentItem["status"], { label: string; className: string }> = {
  processing: { label: "处理中", className: "bg-blue-400/10 text-blue-300" },
  pending: { label: "待审核", className: "bg-amber-400/10 text-amber-300" },
  ready: { label: "可用", className: "bg-emerald-400/10 text-emerald-300" },
  failed: { label: "失败", className: "bg-rose-400/10 text-rose-300" },
};

const API_BASE = "";
const EMPTY_MESSAGES: Message[] = [];
// Keep completed answers out of the Markdown parser while another reply streams.
const MarkdownContent = memo(function MarkdownContent({ content }: { content: string }) {
  return <div className="prose max-w-none prose-slate"><ReactMarkdown remarkPlugins={markdownPlugins} rehypePlugins={markdownRehypePlugins}>{content}</ReactMarkdown></div>;
});

function CopyMessageButton({ content, role }: { content: string; role: Message["role"] }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (status === "idle") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <div className="message-actions">
      <button className="copy-message" type="button" onClick={copy}
        aria-label={role === "user" ? "Copy question" : "Copy answer"}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {status === "copied" ? <path d="m5 12 4 4L19 6" /> : <>
            <rect x="8" y="8" width="12" height="12" rx="2" />
            <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
          </>}
        </svg>
        <span>Copy</span>
      </button>
      <span className={status === "failed" ? "copy-error" : "sr-only"} role="status">
        {status === "copied" ? "Copied to clipboard" : status === "failed" ? "Copy failed. Please select and copy the text." : ""}
      </span>
    </div>
  );
}

export default function Home() {
  const [sessionMessages, setSessionMessages] = useState<Record<string, Message[]>>({});
  const [input, setInput] = useState("");
  const [generating, setGenerating] = useState<Record<string, boolean>>({});
  const [token, setToken] = useState("");
  const [loggedIn, setLoggedIn] = useState(false);
  const [currentUserId, setCurrentUserId] = useState(0);
  const [showProgress, setShowProgress] = useState(true);
  const progressKey = useRef("");
  function toggleProgress() {
    const next = !showProgress;
    setShowProgress(next);
    try {
      localStorage.setItem(progressKey.current, String(next));
    } catch { /* The switch still works when browser storage is disabled. */ }
  }
  const [userRole, setUserRole] = useState<"admin" | "user" | "guest">("user");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [guestEnabled, setGuestEnabled] = useState(false);
  const [loginPending, setLoginPending] = useState(false);
  const [loginCooldown, setLoginCooldown] = useState(0);
  const loginInFlight = useRef(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSession, setActiveSession] = useState<string>("");
  const messages = sessionMessages[activeSession] || EMPTY_MESSAGES;
  const loading = !!generating[activeSession];
  const requests = useRef(new Map<string, AbortController>());
  const requestIds = useRef(new Map<string, string>());
  const historyVersions = useRef(new Map<string, number>());
  const navigationVersion = useRef(0);
  const historySequence = useRef(0);
  const activeSessionRef = useRef(activeSession);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [activeView, setActiveView] = useState<"chat" | "documents" | "quotas" | "password">("chat");
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [uploadLibrary, setUploadLibrary] = useState<"public" | "group">("group");
  const [activeLibrary, setActiveLibrary] = useState<"all" | "public" | "group">("all");
  const [paperYear, setPaperYear] = useState("");
  const [paperName, setPaperName] = useState("");
  const [paperVenue, setPaperVenue] = useState("");
  const [documentsLoading, setDocumentsLoading] = useState(false);
  const [documentsError, setDocumentsError] = useState("");
  const [expandedDocument, setExpandedDocument] = useState<number | null>(null);
  const [deletingDocument, setDeletingDocument] = useState<number | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);
  const followOutput = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const messagePaneRef = useRef<HTMLElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const chatPdfInputRef = useRef<HTMLInputElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const attachmentController = useRef<AbortController | null>(null);
  const [attachments, setAttachments] = useState<SourceFile[]>([]);
  const [attachmentMode, setAttachmentMode] = useState<"local" | "files" | "ocr">("local");
  const [attaching, setAttaching] = useState(false);
  const [attachmentError, setAttachmentError] = useState("");
  const libraryDocuments = documents.filter(document => activeLibrary === "all" || document.visibility === activeLibrary);
  const paperYears = [...new Set(libraryDocuments.flatMap(document => document.publication_year ? [document.publication_year] : []))].sort((a, b) => b - a);
  const paperVenues = [...new Set(libraryDocuments.flatMap(document => document.publication_venue ? [document.publication_venue] : []))].sort((a, b) => a.localeCompare(b));
  const visibleDocuments = libraryDocuments.filter(document => paperTitle(document).toLocaleLowerCase().includes(paperName.trim().toLocaleLowerCase()) && (!paperYear || (paperYear === "unknown" ? !document.publication_year : String(document.publication_year) === paperYear))
    && (!paperVenue || (paperVenue === "unknown" ? !document.publication_venue : document.publication_venue === paperVenue)));
  const hasPaperFilters = Boolean(paperName || paperYear || paperVenue);
  const uploadTarget = userRole === "admin" ? uploadLibrary : "group";
  const libraryLabels = { all: "All", public: "EMOS group", group: userRole === "guest" ? "测试实验组库" : "RDMA group" };

  useEffect(() => {
    const unsubscribe = subscribeAuth(auth => {
      if (auth) {
        const key = `shuming.showProgress:${auth.user.tenant_id}:${auth.user.id}`;
        if (progressKey.current !== key) {
          progressKey.current = key;
          try {
            setShowProgress(localStorage.getItem(key) !== "false");
          } catch { setShowProgress(true); }
        }
        setToken(auth.token); setLoggedIn(true); setUserRole(auth.user.role); setCurrentUserId(auth.user.id); setPassword("");
      } else {
        progressKey.current = "";
        ++navigationVersion.current;
        for (const controller of requests.current.values()) controller.abort();
        requests.current.clear(); attachmentController.current?.abort();
        historyVersions.current.clear(); activeSessionRef.current = "";
        setToken(""); setLoggedIn(false); setUserRole("user"); setCurrentUserId(0);
        setActiveSession(""); setSessionMessages({}); setSessions([]); setGenerating({}); setInput("");
        setDocuments([]); setDocumentsError(""); setUploadNotice(null); setActiveLibrary("all"); setUploadLibrary("group"); setPassword("");
        setAttachments([]); setAttaching(false); setAttachmentError(""); setActiveView("chat"); setSidebarOpen(false);
      }
    });
    void refreshAuth().catch(() => {});
    return unsubscribe;
  }, []);

  useLayoutEffect(() => {
    const field = composerInputRef.current;
    if (!field) return;
    field.style.height = "0px";
    field.style.height = `${Math.min(field.scrollHeight, 160)}px`;
  }, [input, activeView, loggedIn]);

  useLayoutEffect(() => {
    const pane = messagePaneRef.current;
    // Scroll only the message pane, before paint. scrollIntoView also moves
    // ancestor scroll containers and can pull the composer out of the viewport.
    if (activeView === "chat" && followOutput.current && pane) pane.scrollTop = pane.scrollHeight;
  }, [messages, activeView, showProgress]);

  useEffect(() => {
    const pending = requests.current;
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
      attachmentController.current?.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/auth/config", { cache: "no-store", signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(data => setGuestEnabled(data?.guest_enabled === true))
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (loginCooldown <= 0) return;
    const timer = window.setTimeout(() => setLoginCooldown(value => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [loginCooldown]);

  const fetchSessions = useCallback(async () => {
    if (!token) return;
    try {
      const res = await fetch(`${API_BASE}/api/sessions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      setSessions(data.sessions || []);
    } catch {}
  }, [token]);

  const fetchDocuments = useCallback(async (showLoading = false) => {
    if (!token) return;
    if (showLoading) setDocumentsLoading(true);
    try {
      const res = await fetch("/api/library/documents", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "无法加载文档列表。");
      setDocuments(data.documents || []);
      setDocumentsError("");
    } catch (error) {
      setDocumentsError(error instanceof Error ? error.message : "无法加载文档列表。");
    } finally {
      if (showLoading) setDocumentsLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!loggedIn || !token) return;

    let cancelled = false;
    const loadSessions = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/sessions`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json();
        if (!cancelled) setSessions(data.sessions || []);
      } catch {}
    };

    void loadSessions();
    return () => {
      cancelled = true;
    };
  }, [loggedIn, token]);

  useEffect(() => {
    if (activeView !== "documents" || !documents.some((doc) => doc.status === "processing")) {
      return;
    }
    const timer = window.setInterval(() => void fetchDocuments(), 3000);
    return () => window.clearInterval(timer);
  }, [activeView, documents, fetchDocuments]);

  const startNewChat = useCallback(() => {
    ++navigationVersion.current;
    attachmentController.current?.abort();
    setAttachments([]); setAttaching(false); setAttachmentError("");
    // A new chat is a local draft until the first question is submitted.
    // Keep replies in existing sessions running in the background.
    requests.current.get("")?.abort();
    requests.current.delete("");
    setGenerating((prev) => ({ ...prev, "": false }));
    activeSessionRef.current = "";
    setActiveSession("");
    setActiveView("chat");
    setInput("");
    followOutput.current = true;
    setShowJumpToLatest(false);
  }, []);

  const switchSession = useCallback(async (id: string) => {
    ++navigationVersion.current;
    attachmentController.current?.abort();
    setAttachments([]); setAttaching(false); setAttachmentError("");
    activeSessionRef.current = id;
    setActiveView("chat");
    setActiveSession(id);
    followOutput.current = true;
    // In-flight replies are authoritative; do not replace them with DB history.
    if (requests.current.has(id)) return;
    const version = ++historySequence.current;
    historyVersions.current.set(id, version);

    try {
      const res = await fetch(`${API_BASE}/api/sessions/${id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (data.messages && historyVersions.current.get(id) === version && !requests.current.has(id)) {
        const loaded: Message[] = data.messages.map(
          (m: { id: number; role: string; content: string; reasoning?: string; source_files?: unknown; attachments?: unknown }) => ({
            id: String(m.id),
            role: m.role as "user" | "assistant",
            content: m.content || "",
            sourceFiles: normalizeSourceFiles(m.source_files),
            attachments: normalizeSourceFiles(m.attachments),
            reasoning: m.reasoning || "",
            isStreaming: false,
          })
        );
        setSessionMessages((prev) => ({ ...prev, [id]: loaded }));
      }
    } catch {}
  }, [token]);

  const deleteSession = useCallback(
    async (id: string, e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        await fetch(`${API_BASE}/api/sessions/${id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        });
        historyVersions.current.set(id, ++historySequence.current);
        requests.current.get(id)?.abort();
        requests.current.delete(id);
        setGenerating((prev) => ({ ...prev, [id]: false }));
        setSessionMessages((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        if (activeSessionRef.current === id) {
          ++navigationVersion.current;
          activeSessionRef.current = "";
          setActiveSession("");
        }
        fetchSessions();
      } catch {}
    },
    [token, fetchSessions]
  );

  const login = useCallback(async (mode: "password" | "guest" = "password") => {
    if (loginInFlight.current || loginCooldown > 0) return;
    loginInFlight.current = true;
    setLoginPending(true);
    setLoginError("");
    try {
      const res = await fetch(`${API_BASE}/api/auth/${mode === "guest" ? "guest" : "login"}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "guest" ? {} : { username, password }),
      });
      const data = await res.json();
      if (res.ok && typeof data.token === "string" && data.token) {
        acceptAuth({ token: data.token, user: data.user });
        setToken(data.token);
        setUserRole(data.user?.role === "admin" ? "admin" : data.user?.role === "guest" ? "guest" : "user");
        setActiveView("chat");
        setPassword("");
        setLoggedIn(true);
      } else if (res.status === 429) {
        const delay = Number(res.headers.get("Retry-After"));
        setLoginCooldown(Number.isFinite(delay) && delay > 0 ? Math.min(Math.ceil(delay), 3600) : 60);
        setLoginError("尝试过于频繁，请稍后再试。");
      } else {
        setLoginError(res.status === 401 ? "用户名或密码不正确，或账号暂不可用。" : mode === "guest" ? "游客体验暂不可用，请使用账号登录。" : "暂时无法登录，请稍后再试。");
      }
    } catch {
      setLoginError("暂时无法登录，请稍后再试。");
    } finally {
      loginInFlight.current = false;
      setLoginPending(false);
    }
  }, [username, password, loginCooldown]);

  const uploadPdf = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file || uploading) return;

      if (!file.name.toLowerCase().endsWith(".pdf") || file.size === 0 || file.size > 100 * 1024 * 1024) {
        setUploadNotice({ type: "error", message: "请选择一个非空且不超过 100 MB 的 PDF 文件。" });
        return;
      }

      setUploading(true);
      setUploadNotice(null);

      try {
        const formData = new FormData();
        formData.append("file", file);
        formData.append("visibility", uploadTarget);
        const response = await fetch("/api/papers/upload", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: formData,
        });
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || "PDF 上传失败。");
        }
        setUploadNotice({
          type: "success",
          message: data.status === "pending"
            ? `${data.filename} 已转换为 Markdown，并进入待审核队列（文档 #${data.document_id}）。`
            : `${data.filename} 已压缩为 Markdown，并已提交 RAG（文档 #${data.document_id}，状态：${data.status}）。`,
        });
        await fetchDocuments();
      } catch (error) {
        setUploadNotice({
          type: "error",
          message: error instanceof Error ? error.message : "PDF 上传失败。",
        });
      } finally {
        setUploading(false);
      }
    },
    [token, uploading, fetchDocuments, uploadTarget]
  );

  const uploadChatPdf = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || attaching || loading) return;
    if (attachments.length >= 4) { setAttachmentError("每条消息最多附加 4 个 PDF。"); return; }
    if (!file.name.toLowerCase().endsWith(".pdf") || file.size === 0 || file.size > 100 * 1024 * 1024) {
      setAttachmentError("请选择一个非空且不超过 100 MB 的 PDF 文件。"); return;
    }
    const controller = new AbortController();
    attachmentController.current = controller;
    setAttaching(true); setAttachmentError("");
    try {
      const form = new FormData(); form.append("file", file); form.append("visibility", "group");
      const response = await fetch("/api/papers/upload", {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form, signal: controller.signal,
      });
      const uploaded = await response.json();
      if ((!response.ok && response.status !== 409) || !Number.isSafeInteger(uploaded.document_id))
        throw new Error(uploaded.error || "PDF 上传失败。");
      const ready = await fetch("/api/chat/attachments", {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ doc_id: uploaded.document_id }), signal: controller.signal,
      });
      const data = await ready.json();
      if (!ready.ok) throw new Error(data.error || "无法提取 PDF 正文。扫描件需要先进行 OCR。");
      const files = normalizeSourceFiles([data]);
      if (!files.length) throw new Error("无法读取 PDF 附件。");
      if (controller.signal.aborted) return;
      const mode = data.chat_mode === "files" ? "files" : data.chat_mode === "ocr" ? "ocr" : "local";
      if (attachments.length && mode !== attachmentMode) throw new Error("模型配置已变化，请移除附件后重新添加。");
      setAttachmentMode(mode);
      setAttachments(previous => normalizeSourceFiles([...previous, ...files]).slice(0, 4));
    } catch (error) {
      if (!controller.signal.aborted) setAttachmentError(error instanceof Error ? error.message : "PDF 附件处理失败。");
    } finally {
      if (attachmentController.current === controller) { setAttaching(false); attachmentController.current = null; }
    }
  };

  const [fullTextDownloadId, setFullTextDownloadId] = useState<number | null>(null);
  const downloadDocument = useCallback(async (document: DocumentItem, format: "pdf" | "md" | "full") => {
    if (format === "full") setFullTextDownloadId(document.id);
    try {
      await downloadDocumentFile(document.id, format !== "md"
        ? document.source_filename || `document-${document.id}.pdf` : document.filename, format, token);
    } catch (error) {
      setUploadNotice({
        type: "error",
        message: error instanceof Error ? error.message : "下载失败。",
      });
    } finally {
      if (format === "full") setFullTextDownloadId(null);
    }
  }, [token]);

  const approveDocument = useCallback(async (document: DocumentItem) => {
    try {
      const response = await fetch(`${API_BASE}/api/documents/${document.id}/approve`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "审核通过失败。");
      setUploadNotice({ type: "success", message: `${paperTitle(document)} 已通过审核并提交 RAG。` });
      await fetchDocuments();
    } catch (error) {
      setUploadNotice({
        type: "error",
        message: error instanceof Error ? error.message : "审核通过失败。",
      });
    }
  }, [token, fetchDocuments]);

  const deleteDocument = useCallback(async (document: DocumentItem) => {
    const displayName = paperTitle(document);
    if (!window.confirm(`确定永久删除“${displayName}”及其磁盘文件吗？此操作无法恢复。`)) {
      return;
    }
    setDeletingDocument(document.id);
    setUploadNotice(null);
    try {
      const response = await fetch(`/api/documents/${document.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "删除文档失败。");
      setDocuments((current) => current.filter((item) => item.id !== document.id));
      setUploadNotice({
        type: data.cleanup_warning ? "error" : "success",
        message: data.cleanup_warning || `“${displayName}”已删除。`,
      });
    } catch (error) {
      setUploadNotice({
        type: "error",
        message: error instanceof Error ? error.message : "删除文档失败。",
      });
    } finally {
      setDeletingDocument(null);
    }
  }, [token]);

  const sendMessage = useCallback(async () => {
    if ((!input.trim() && !attachments.length) || attaching || requests.current.has(activeSession)) return;
    const sentAttachments = attachments;
    const userContent = input.trim() ? input : "请分析附加的 PDF 文档。";
    const controller = new AbortController();
    const navigation = navigationVersion.current;
    requests.current.set(activeSession, controller);
    setGenerating((prev) => ({ ...prev, [activeSession]: true }));

    let sid = activeSession;
    if (!sid) {
      try {
        const res = await fetch(`${API_BASE}/api/sessions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ title: sessionTitle(input.trim() || attachments[0]?.filename || "PDF 分析") }),
          signal: controller.signal,
        });
        const data = await res.json();
        if (requests.current.get("") !== controller) return;
        if (!res.ok || !data.id) throw new Error(res.status === 429 ? "体验次数已达上限，请稍后再试或登录账号。" : res.status === 401 ? "登录已过期，请退出后重新登录。" : "无法创建会话，请稍后重试。");
        if (data.id) {
          sid = data.id;
          requests.current.delete("");
          requests.current.set(sid, controller);
          setGenerating((prev) => ({ ...prev, "": false, [sid]: true }));
          if (navigation === navigationVersion.current) {
            activeSessionRef.current = sid;
            setActiveSession(sid);
          }
          fetchSessions();
        }
      } catch (error) {
        if (!controller.signal.aborted) setUploadNotice({ type: "error", message: error instanceof Error ? error.message : "无法创建会话。" });
        if (requests.current.get("") === controller) {
          requests.current.delete("");
          setGenerating((prev) => ({ ...prev, "": false }));
        }
        return;
      }
    }

    historyVersions.current.set(sid, ++historySequence.current);
    let pendingUpdates: ((messages: Message[]) => Message[])[] = [];
    let updateTimer: ReturnType<typeof setTimeout> | undefined;
    const flushMessages = () => {
      clearTimeout(updateTimer);
      updateTimer = undefined;
      const updates = pendingUpdates;
      pendingUpdates = [];
      if (!updates.length || requests.current.get(sid) !== controller) return;
      setSessionMessages((prev) => ({ ...prev, [sid]: updates.reduce((value, update) => update(value), prev[sid] || []) }));
    };
    const setMessages = (update: (messages: Message[]) => Message[]) => {
      if (requests.current.get(sid) !== controller) return;
      pendingUpdates.push(update);
      // Network chunks can arrive much faster than the UI can parse Markdown.
      if (updateTimer === undefined) updateTimer = setTimeout(flushMessages, 50);
    };
    const userMsg: Message = {
      id: Date.now().toString(),
      role: "user",
      content: userContent,
      attachments: sentAttachments,
      isStreaming: false,
    };
    setMessages((prev) => [...prev, userMsg]);

    const msgId = (Date.now() + 1).toString();
    const assistantMsg: Message = {
      id: msgId,
      role: "assistant",
      content: "",
      isStreaming: true,
    };
    setMessages((prev) => [...prev, assistantMsg]);
    if (navigation === navigationVersion.current) { setInput(""); setAttachments([]); }

    followOutput.current = true;
    setShowJumpToLatest(false);
    const requestId = createRequestId();
    requestIds.current.set(sid, requestId);
    try {
      const res = await fetch(`${API_BASE}/api/chat/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-Request-Id": requestId,
        },
        body: JSON.stringify({
          message: userMsg.content, session_id: sid,
          attachments: sentAttachments.map(file => file.doc_id),
          ...(sentAttachments.length ? { attachment_mode: attachmentMode } : {}),
        }),
        signal: controller.signal,
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("No reader");

      const decoder = new TextDecoder();
      let finished = false;
      const parse = createSseParser(({ event, data }) => {
        if (finished) return;
        if (data === "[DONE]") { finished = true; return; }
        const parsed = JSON.parse(data);
        if (event === "error" || parsed.type === "error" || parsed.error) {
          if (parsed.error === "Unauthorized") acceptAuth(null);
          finished = true;
          setMessages((prev) =>
            prev.map((message) =>
              message.id === msgId
                ? {
                    ...message,
                    content: message.content,
                    sourceFiles: normalizeSourceFiles(parsed.source_files),
                    notice: parsed.stop_reason === "cancelled" ? "已停止生成" : parsed.stop_reason === "output_limit" ? "本轮推理达到长度上限，请缩短问题或联系管理员调整输出上限。" : parsed.error || "生成失败",
                    toolStatus: undefined,
                    isStreaming: false,
                    isReasoning: false,
                  }
                : message
            )
          );
        } else if (parsed.type === "answer") {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === msgId
                ? {
                    ...message,
                    content: message.content + parsed.content,
                    toolStatus: undefined,
                    isReasoning: false,
                  }
                : message
            )
          );
        } else if (parsed.type === "agent_turn") {
          setMessages((prev) => prev.map((message) => message.id === msgId
            ? { ...message, agentTurn: parsed.turn, isReasoning: false, toolStatus: `第 ${parsed.turn} 轮 · 正在分析…` }
            : message));
        } else if (parsed.type === "tool_start" || parsed.type === "tool_end") {
          const name = toolLabel(parsed.name);
          setMessages((prev) => prev.map((message) => {
            if (message.id !== msgId) return message;
            const tools = [...(message.tools || [])];
            const turn = message.agentTurn || 1;
            const index = tools.findIndex(tool => tool.id === parsed.tool_call_id && tool.turn === turn);
            const tool: ToolProgress = {
              id: parsed.tool_call_id,
              name: parsed.name,
              turn,
              status: parsed.type === "tool_start" ? "running" : parsed.is_error ? "failed" : "completed",
            };
            if (index < 0) tools.push(tool);
            else tools[index] = { ...tools[index], status: tool.status };
            return { ...message, tools, isReasoning: false, toolStatus: parsed.type === "tool_start" ? `正在${name}…` : parsed.is_error ? `${name}未完成，正在继续处理…` : `${name}完成，正在整理…` };
          }));
        } else if (parsed.type === "reasoning") {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === msgId ? { ...message, isReasoning: true, toolStatus: undefined, reasoning: (message.reasoning || "") + (parsed.content || "") } : message
            )
          );
        } else if (parsed.type === "done") {
          finished = true;
          setMessages((prev) =>
            prev.map((message) =>
              message.id === msgId
                ? { ...message, sourceFiles: normalizeSourceFiles(parsed.source_files), isStreaming: false, isReasoning: false, toolStatus: undefined, notice: parsed.truncated ? "回答已达到长度上限，可发送“继续”接着生成。" : message.notice }
                : message
            )
          );
        }
      });
      try {
        while (!finished) {
          const { done, value } = await reader.read();
          if (done) { parse(decoder.decode()); break; }
          parse(decoder.decode(value, { stream: true }));
        }
        if (!finished) throw new Error("连接中断，请重试");
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } catch (error) {
      if (controller.signal.aborted) {
        setMessages((prev) => prev.map((message) => message.id === msgId ? { ...message, notice: "已停止生成" } : message));
        return;
      }
      const errorMessage =
        error instanceof Error && error.message
          ? `请求失败：${error.message}`
          : "暂时无法生成答案，请稍后再试。";
      setMessages((prev) =>
        prev.map((message) =>
          message.id === msgId
            ? {
                ...message,
                notice: errorMessage,
                isStreaming: false,
              }
            : message
        )
      );
    } finally {
      setMessages((prev) => prev.map((message) =>
        message.id === msgId ? { ...message, isStreaming: false, isReasoning: false, toolStatus: undefined } : message
      ));
      // Publish the tail and terminal state before releasing this request.
      flushMessages();
      if (requests.current.get(sid) === controller) {
        requests.current.delete(sid);
        requestIds.current.delete(sid);
        setGenerating((prev) => ({ ...prev, [sid]: false }));
      }
    }
  }, [input, token, activeSession, fetchSessions, attachments, attaching, attachmentMode]);

  const stopGeneration = useCallback(async () => {
    const controller = requests.current.get(activeSession);
    const requestId = requestIds.current.get(activeSession);
    if (!controller) return;
    controller.abort();
    if (requestId) {
      await fetch(`${API_BASE}/api/chat/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ session_id: activeSession, request_id: requestId }),
      }).catch(() => {});
    }
  }, [activeSession, token]);

  if (!loggedIn) {
    return (
      <main className="login-page">
        <section className="login-panel" aria-label="登录 EMOS Chatbot">
          <h1 className="wordmark login-wordmark" aria-label="EMOS chatbot"><BrandMark /></h1>
          <form onSubmit={(event) => { event.preventDefault(); void login(); }}>
            {loginError && <div role="alert" className="mb-5 rounded-lg bg-amber-400/10 px-3 py-2 text-sm text-amber-300">{loginError}</div>}
            <label className="login-label">
              用户名
              <input className="login-input" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
            </label>
            <label className="login-label">
              密码
              <input className="login-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </label>
            <button className="primary-button mt-8 w-full disabled:opacity-50" type="submit" disabled={loginPending || loginCooldown > 0}>{loginPending ? "正在登录…" : loginCooldown > 0 ? `请等待 ${loginCooldown} 秒` : "登录"}</button>
          </form>
          {guestEnabled && <div className="guest-entry">
            <button type="button" className="guest-button" disabled={loginPending || loginCooldown > 0} onClick={() => void login("guest")}>游客体验</button>
          </div>}
          <SupportCredit className="login-support" />
        </section>
      </main>
    );
  }

  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      {sidebarOpen && <button aria-label="关闭导航" className="fixed inset-0 z-20 bg-black/60 backdrop-blur-sm md:hidden" onClick={() => setSidebarOpen(false)} />}
      <aside className={`sidebar fixed inset-y-0 left-0 z-30 flex min-h-0 w-64 shrink-0 flex-col border-r border-line bg-sidebar text-foreground transition-transform md:static md:translate-x-0 ${sidebarOpen ? "translate-x-0" : "-translate-x-full"}`}>
        <button className="absolute right-3 top-3 rounded-lg p-2 text-neutral-400 md:hidden" aria-label="关闭导航" onClick={() => setSidebarOpen(false)}>×</button>
        <div className="shrink-0 border-b border-line p-5">
          <div className="wordmark sidebar-wordmark" aria-label="EMOS chatbot"><BrandMark /></div>
          <button
            className="mt-7 w-full rounded-lg border border-line px-3 py-2.5 text-sm text-neutral-300 transition hover:bg-white/5"
            onClick={() => { startNewChat(); setSidebarOpen(false); }}
          >
            新建对话
          </button>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              className={`rounded-lg px-3 py-2 text-sm transition ${
                activeView === "chat" ? "bg-white/10 text-foreground" : "text-neutral-500 hover:bg-white/5 hover:text-foreground"
              }`}
              onClick={() => {
                setActiveView("chat");
                setSidebarOpen(false);
                setUploadNotice(null);
              }}
            >
              对话
            </button>
            <button
              className={`rounded-lg px-3 py-2 text-sm transition ${
                activeView === "documents" ? "bg-white/10 text-foreground" : "text-neutral-500 hover:bg-white/5 hover:text-foreground"
              }`}
              onClick={() => {
                setActiveView("documents");
                setSidebarOpen(false);
                setUploadNotice(null);
                void fetchDocuments(true);
              }}
            >
              文档管理
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-3">
          {activeView === "chat" ? (
            <>
              {sessions.map((s) => (
                <div
                  key={s.id}
                  className={`group flex cursor-pointer items-center rounded-md px-3 py-2 hover:bg-white/5 ${
                    activeSession === s.id ? "bg-white/10" : ""
                  }`}
                  onClick={() => { void switchSession(s.id); setSidebarOpen(false); }}
                >
                  <span className="min-w-0 flex-1 truncate text-sm" title={s.title}>{s.title}</span>
                  <button
                    aria-label={`删除会话 ${s.title}`} className="text-sm text-neutral-500 hover:text-red-300 md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100"
                    onClick={(e) => deleteSession(s.id, e)}
                  >
                    x
                  </button>
                </div>
              ))}
            </>
          ) : null}
        </div>
        <div className="shrink-0 border-t border-line p-4">
          {userRole === "guest" && <p className="mb-3 text-sm text-neutral-400">游客体验 · 15 分钟有效</p>}
          <SettingsMenu role={userRole} showProgress={showProgress} onToggleProgress={toggleProgress}
            onNavigate={view => { setActiveView(view); setSidebarOpen(false); setUploadNotice(null); }}
            onLogout={async () => {
              try { await logoutAuth(); }
              catch (err) { setUploadNotice({ type: "error", message: err instanceof Error ? err.message : "退出登录失败。" }); }
            }} />
          <SupportCredit className="sidebar-support" />
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className={`flex shrink-0 items-center justify-between bg-background px-5 py-4 ${activeView === "chat" ? "chat-navigation md:hidden" : "chat-header"}`}>
          <div className="flex items-center gap-3">
            <button className="rounded-lg border border-line px-2.5 py-1.5 text-neutral-300 md:hidden" aria-label="打开导航" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16" /></svg></button>
            {activeView === "documents" && <h1 className="text-base font-medium">文档管理</h1>}
            {activeView === "quotas" && <h1 className="text-base font-medium">用户管理</h1>}
            {activeView === "password" && <h1 className="text-base font-medium">修改密码</h1>}
          </div>
          {activeView === "documents" && (
            <div className="flex items-center gap-2">
              {userRole === "admin" ? <select aria-label="上传到文档库" value={uploadLibrary} onChange={event => setUploadLibrary(event.target.value as "public" | "group")} disabled={uploading} className="max-w-36 rounded-lg border border-line bg-surface px-2 py-2 text-xs text-foreground">
                <option value="group">RDMA group</option>
                <option value="public">EMOS group</option>
              </select> : <span className="text-xs text-neutral-400">{libraryLabels.group}</span>}
              <input
                ref={pdfInputRef}
                className="hidden"
                type="file"
                accept="application/pdf,.pdf"
                onChange={uploadPdf}
              />
              <button
                className="rounded-lg bg-foreground px-4 py-2 text-sm font-medium text-background transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
                type="button"
                onClick={() => pdfInputRef.current?.click()}
                disabled={uploading}
              >
                {uploading ? "上传并处理中" : "上传 PDF"}
              </button>
            </div>
          )}
        </header>

        <main ref={messagePaneRef} onScroll={(event) => { if (activeView !== "chat") return; const el = event.currentTarget; followOutput.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100; setShowJumpToLatest(!followOutput.current); }} className={`message-pane relative mx-auto min-h-0 w-full flex-1 overflow-y-auto overscroll-y-contain px-5 py-5 ${activeView === "chat" ? "chat-content" : "max-w-7xl"}`}>
          {activeView === "chat" && <h1 className="sr-only">知识对话</h1>}
          {uploadNotice && (
            <div
              className={`mb-5 rounded-lg border px-4 py-3 text-sm ${
                uploadNotice.type === "success"
                  ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-300"
                  : "border-amber-400/20 bg-amber-400/10 text-amber-300"
              }`}
              role="status"
            >
              {uploadNotice.message}
            </div>
          )}
          {activeView === "password" ? <PasswordSettings onChanged={() => setLoginError("密码已修改，请使用新密码登录。")} /> : activeView === "quotas" && userRole === "admin" ? <UserManagement token={token} currentUserId={currentUserId} /> : activeView === "chat" ? (
            <>
              {messages.length === 0 && (
                <div className="chat-welcome">
                  <div className="welcome-content">
                    <h2 className="wordmark" aria-label="EMOS chatbot"><BrandMark /></h2>
                    <p>What would you like to explore?</p>
                    <div className="welcome-prompts" aria-label="Suggested questions">
                      {[
                        "What makes a good research question?",
                        "How do I compare two approaches?",
                        "How can I turn an idea into a plan?",
                      ].map((question) => (
                        <button key={question} type="button" onClick={() => {
                          setInput(question);
                          document.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入问题"]')?.focus();
                        }}>{question}</button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
              {messages.map((msg) => (
                <article key={msg.id} className={`message-row ${msg.role}`} aria-label={msg.role === "user" ? "你的问题" : "EMOS Chatbot 的回答"}>
                  <div className="message-body" aria-busy={msg.isStreaming}>
                    {msg.role === "assistant" ? <>
                      {showProgress && msg.reasoning && <details className="reasoning-panel" open={msg.isStreaming}><summary>{msg.isReasoning ? "正在思考…" : "思考过程"}</summary><div>{msg.reasoning}</div></details>}
                      {showProgress && <AgentProgress turn={msg.agentTurn || 0} tools={msg.tools || []} streaming={msg.isStreaming} />}
                      <MarkdownContent content={msg.content} />
                      {!msg.isStreaming && <SourceFiles files={msg.sourceFiles || []} token={token} />}
                      {msg.isStreaming && <div className="generation-status" role="status"><span className="stream-dot" aria-hidden="true" /><span>{(showProgress && msg.toolStatus) || (showProgress && msg.isReasoning ? "正在思考…" : "正在生成回答…")}</span></div>}
                      {msg.notice && <p role="status" className="message-notice">{msg.notice}</p>}
                    </> : <><p className="user-content">{msg.content}</p>
                      {!!msg.attachments?.length && <SourceFiles files={msg.attachments} token={token} label="附件" />}</>}
                    {!msg.isStreaming && msg.content && <CopyMessageButton content={msg.content} role={msg.role} />}
                  </div>
                </article>
              ))}
            </>
          ) : (
            <section>
              <div role="tablist" aria-label="文档库" className="mb-4 flex gap-2">
                {(["all", "public", "group"] as const).map(library => (
                  <button key={library} type="button" role="tab" aria-selected={activeLibrary === library}
                    disabled={uploading} onClick={() => { setActiveLibrary(library); if (library !== "all") setUploadLibrary(library); setUploadNotice(null); setPaperYear(""); setPaperName(""); setPaperVenue(""); }}
                    className={`rounded-lg px-4 py-2 text-sm transition ${activeLibrary === library ? "bg-white/10 text-foreground" : "text-neutral-500 hover:bg-white/5 hover:text-foreground"}`}>
                    {libraryLabels[library]}
                  </button>
                ))}
              </div>
              <div className="mb-3 grid grid-cols-2 gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1.3fr)]" role="group" aria-label="文档分类">
                <label className="col-span-2 min-w-0 text-xs text-neutral-400 lg:col-span-1">论文名称<input type="search" aria-label="论文名字" value={paperName} onChange={event => setPaperName(event.target.value)} placeholder="按论文名称筛选" className="mt-1 w-full min-w-0 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-foreground" /></label>
                <label className="text-xs text-neutral-400">发表年份
                  <select aria-label="发表年份" value={paperYear} onChange={event => setPaperYear(event.target.value)} className="mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-foreground">
                    <option value="">全部年份</option>{paperYears.map(year => <option key={year} value={year}>{year}</option>)}<option value="unknown">年份未知</option>
                  </select>
                </label>
                <label className="text-xs text-neutral-400">会议/期刊
                  <select aria-label="会议或期刊" value={paperVenue} onChange={event => setPaperVenue(event.target.value)} className="mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-foreground">
                    <option value="">全部会议与期刊</option>{paperVenues.map(venue => <option key={venue} value={venue}>{venue}</option>)}<option value="unknown">名称未知</option>
                  </select>
                </label>
              </div>
              <div className="mb-3 flex items-center justify-between gap-3">
                <p className="text-sm text-neutral-400" role="status">
                  {hasPaperFilters
                    ? `找到 ${visibleDocuments.length} 篇，共 ${libraryDocuments.length} 篇`
                    : `共 ${libraryDocuments.length} 篇论文`}
                </p>
                {hasPaperFilters && <button type="button" className="text-sm text-neutral-300 hover:text-foreground" onClick={() => { setPaperYear(""); setPaperName(""); setPaperVenue(""); }}>清除筛选</button>}
                <button
                  className="text-sm font-medium text-neutral-400 transition hover:text-foreground disabled:opacity-50"
                  onClick={() => void fetchDocuments(true)}
                  disabled={documentsLoading}
                >
                  {documentsLoading ? "刷新中" : "刷新"}
                </button>
              </div>

              {documentsError && (
                <div className="mb-4 rounded-lg border border-amber-400/20 bg-amber-400/10 px-4 py-3 text-sm text-amber-300">
                  {documentsError}
                </div>
              )}

              {documentsLoading && visibleDocuments.length === 0 ? (
                <div className="py-20 text-center text-sm text-neutral-500">
                  正在加载文档…
                </div>
              ) : visibleDocuments.length === 0 ? (
                <div className="py-20 text-center text-sm text-neutral-500">{hasPaperFilters ? "该分类下暂无文档，请调整分类筛选。" : "暂无文档"}</div>
              ) : (
                <div className="overflow-hidden rounded-xl border border-line bg-surface divide-y divide-line">
                  {visibleDocuments.map(doc => (
                    <article key={doc.id} className="px-4 py-3 transition hover:bg-white/[0.02]" onKeyDown={event => {
                      if (event.key === "Escape" && expandedDocument === doc.id) {
                        setExpandedDocument(null);
                        event.currentTarget.querySelector<HTMLButtonElement>('[data-document-more]')?.focus();
                      }
                    }}>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1">
                          <h3 className="whitespace-normal text-base font-medium leading-6 [overflow-wrap:anywhere]">{paperTitle(doc)}</h3>
                          <p className="mt-1 text-xs leading-5 text-neutral-400">
                            {[doc.publication_year, doc.publication_venue].filter(Boolean).join(" · ") || "暂无分类信息"}
                          </p>
                          {doc.status !== "ready" && (
                            <div className="mt-3 text-xs leading-5">
                              <span className={`inline-flex rounded-full px-2 py-1 ${documentStatus[doc.status].className}`}>{documentStatus[doc.status].label}</span>
                              {doc.review_reason && <p className="mt-1 text-neutral-400">{doc.review_reason}</p>}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1 text-xs">
                          {doc.status === "pending" && userRole === "admin" && (
                            <button className="rounded-md border border-emerald-400/20 px-3 py-2 text-emerald-300" onClick={() => void approveDocument(doc)}>审核通过</button>
                          )}
                          {doc.has_pdf && <button className="rounded-md border border-line px-3 py-2 text-neutral-300 transition hover:bg-white/5 hover:text-foreground" onClick={() => void downloadDocument(doc, "pdf")}>原始 PDF</button>}
                          {doc.has_pdf && <button
                            className="rounded-md px-2 py-2 text-neutral-300 transition hover:bg-white/5 hover:text-foreground disabled:opacity-50"
                            title="下载本地提取的逐页正文，不上传至外部服务"
                            disabled={fullTextDownloadId !== null}
                            onClick={() => void downloadDocument(doc, "full")}
                          >{fullTextDownloadId === doc.id ? "提取中…" : "全文 MD"}</button>}
                          <button className="rounded-md px-2 py-2 text-neutral-300 transition hover:bg-white/5 hover:text-foreground" onClick={() => void downloadDocument(doc, "md")}>{doc.has_pdf ? "摘要 MD" : "下载 MD"}</button>
                          <button type="button" data-document-more aria-expanded={expandedDocument === doc.id} aria-controls={`document-info-${doc.id}`} onClick={() => setExpandedDocument(expandedDocument === doc.id ? null : doc.id)} className="rounded-md px-2 py-2 text-neutral-500 transition hover:bg-white/5 hover:text-foreground">
                            更多 <span aria-hidden="true">{expandedDocument === doc.id ? "⌃" : "⌄"}</span>
                          </button>
                        </div>
                      </div>
                      <div id={`document-info-${doc.id}`} hidden={expandedDocument !== doc.id} className="mt-3 rounded-lg border border-line bg-white/[0.02] p-4">
                          <dl className="grid gap-x-8 gap-y-2 text-xs leading-5 text-neutral-400 sm:grid-cols-2 [overflow-wrap:anywhere]">
                            <div><dt className="inline text-neutral-500">上传者：</dt><dd className="inline">{doc.uploader_username || "未知"}</dd></div>
                            <div><dt className="inline text-neutral-500">创建时间：</dt><dd className="inline">{formatDate(doc.created_at)}</dd></div>
                            <div><dt className="inline text-neutral-500">所属文档库：</dt><dd className="inline">{libraryLabels[doc.visibility]}</dd></div>
                            <div><dt className="inline text-neutral-500">文件大小：</dt><dd className="inline">{doc.has_pdf ? `PDF ${formatBytes(doc.source_size_bytes)} · ` : ""}MD {formatBytes(doc.markdown_size_bytes)}</dd></div>
                          </dl>
                          {!doc.has_pdf && <p className="mt-2 text-xs text-neutral-500">此记录未保留源 PDF，可下载 MD。</p>}
                          <div className="mt-3 border-t border-line pt-2">
                            <PaperClassificationEditor document={doc} token={token} onSaved={fetchDocuments} />
                          </div>
                          {doc.can_delete && <div className="mt-3 border-t border-line pt-3">
                            <button className="rounded px-2 py-1 text-xs text-rose-300 hover:bg-rose-400/10 disabled:opacity-50" disabled={deletingDocument === doc.id} onClick={() => void deleteDocument(doc)}>{deletingDocument === doc.id ? "删除中" : "删除文档"}</button>
                          </div>}
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}
        </main>

        {activeView === "chat" && (
          <div className="composer-area shrink-0 px-4 pb-4 pt-2">
            {showJumpToLatest && messages.length > 0 && <button className="jump-to-latest" aria-label="查看最新回答" onClick={() => { followOutput.current = true; const pane = messagePaneRef.current; if (pane) pane.scrollTop = pane.scrollHeight; setShowJumpToLatest(false); }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14m-7-7 7 7 7-7" /></svg></button>}
            <div className="composer mx-auto">
              {(attachments.length > 0 || attaching) && <div className="composer-attachments" aria-label="待发送的 PDF 附件">
                {attachments.map(file => <div key={file.doc_id} className="composer-attachment">
                  <span className="min-w-0 truncate" title={file.filename}>{file.filename}</span>
                  <button type="button" className="composer-attachment-remove" aria-label={`移除附件 ${file.filename}`} disabled={loading || attaching}
                    onClick={() => setAttachments(previous => previous.filter(item => item.doc_id !== file.doc_id))}>×</button>
                </div>)}
                {attaching && <p role="status" className="composer-upload-status">正在上传并准备 PDF 正文…</p>}
              </div>}
              {attachments.length > 0 && attachmentMode === "ocr" && (
                <p className="mb-2 text-xs text-neutral-400">发送时将使用 OCR 全文。没有缓存时会上传原始 PDF 至 DeepSeek 识别，可能产生费用。</p>
              )}
              {attachmentError && <p role="alert" className="composer-error">{attachmentError}</p>}
              <div className="composer-row">
                <input ref={chatPdfInputRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={uploadChatPdf} />
                <button type="button" aria-label="添加 PDF 附件" title="添加 PDF 附件，保存到组库并用于对话"
                  className="attachment-add disabled:opacity-40"
                  disabled={loading || attaching || attachments.length >= 4} onClick={() => chatPdfInputRef.current?.click()}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
                </button>
                <textarea
                  ref={composerInputRef}
                  rows={1}
                  aria-label="输入问题"
                  placeholder="Ask anything…"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendMessage(); } }}
                />
                <button
                  className="composer-send disabled:opacity-50"
                  onClick={loading ? stopGeneration : sendMessage}
                  disabled={!loading && (attaching || (!input.trim() && !attachments.length))}
                >
                  {loading ? "停止生成" : "发送"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
