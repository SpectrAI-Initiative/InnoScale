import { lazy, Suspense, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import { useTranslations } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Eye, X, FileDown, AlertCircle, Loader2, GraduationCap } from "lucide-react";
import { PAPER_ELIGIBLE_EXTENSIONS, PLAIN_TEXT_EXTS, CODE_EXTS, MOL_EXTS, CAD_EXTS, IMAGE_EXTS } from "@/lib/constants";
import { getFileName } from "@/lib/utils";
import { PdfViewer } from "@/components/files/pdf-viewer";
import { MolViewer } from "@/components/files/mol-viewer";
import { useFileContent } from "@/lib/hooks/use-file-content";
import { SaveStatus } from "@/components/preview/save-status";

// Lazy-load CadViewer so Three.js is only fetched when a CAD file is opened
const CadViewer = lazy(() =>
  import("@/components/files/cad-viewer").then((mod) => ({ default: mod.CadViewer })),
);

// Lazy-load CodePreview so CodeMirror is only fetched when a code file is opened
const CodePreview = lazy(() =>
  import("@/components/preview/code-preview").then((mod) => ({ default: mod.CodePreview })),
);

function LazyViewerFallback() {
  return (
    <div className="flex h-full items-center justify-center">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  );
}

interface FilePreviewPanelProps {
  filePath: string | null;
  onClose: () => void;
  onStudyPaper?: (filePath: string) => void;
}

function getFileType(filePath: string) {
  const filename = getFileName(filePath).toLowerCase();
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  // Special filenames without extensions
  if (filename === "dockerfile" || filename === "makefile") return "code" as const;
  if (ext === "pdf") return "pdf" as const;
  if (ext === "pptx" || ext === "ppt") return "pptx" as const;
  if (ext === "md" || ext === "markdown") return "markdown" as const;
  if ((MOL_EXTS as readonly string[]).includes(ext)) return "mol" as const;
  if ((CAD_EXTS as readonly string[]).includes(ext)) return "cad" as const;
  if ((IMAGE_EXTS as readonly string[]).includes(ext)) return "image" as const;
  if ((CODE_EXTS as readonly string[]).includes(ext)) return "code" as const;
  if ((PLAIN_TEXT_EXTS as readonly string[]).includes(ext)) return "text" as const;
  return "unknown" as const;
}

function ImagePreview({ filePath }: { filePath: string }) {
  const rawUrl = `/api/files/raw?path=${encodeURIComponent(filePath)}`;
  const fileName = getFileName(filePath);

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-1 items-center justify-center overflow-auto p-4">
        <img
          src={rawUrl}
          alt={fileName}
          className="max-h-full max-w-full object-contain"
        />
      </div>
    </div>
  );
}

function TextPreview({ filePath, markdown = false }: { filePath: string; markdown?: boolean }) {
  const { content, loading, saving, modified, handleSave, updateContent } =
    useFileContent({ filePath });
  // Markdown files open as a readable, rendered document by default; users can
  // still switch to the raw source to edit. Plain text always opens as source.
  const [mode, setMode] = useState<"preview" | "source">(markdown ? "preview" : "source");

  // Reset to preview when navigating to a different markdown file.
  useEffect(() => {
    setMode(markdown ? "preview" : "source");
  }, [filePath, markdown]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        Loading...
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5">
        {markdown ? (
          <div className="flex items-center gap-1 rounded-md bg-muted p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setMode("preview")}
              className={`rounded px-2 py-0.5 ${mode === "preview" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
            >预览</button>
            <button
              type="button"
              onClick={() => setMode("source")}
              className={`rounded px-2 py-0.5 ${mode === "source" ? "bg-background font-medium shadow-sm" : "text-muted-foreground"}`}
            >源码</button>
          </div>
        ) : <span />}
        <SaveStatus saving={saving} modified={modified} />
      </div>
      {markdown && mode === "preview" ? (
        <div className="fp-md-preview flex-1 overflow-auto px-6 py-4">
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkMath]}
            rehypePlugins={[rehypeKatex, rehypeHighlight]}
          >{content}</ReactMarkdown>
        </div>
      ) : (
        <Textarea
          className="flex-1 resize-none rounded-none border-0 font-mono text-sm focus-visible:ring-0"
          value={content}
          onChange={(e) => updateContent(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "s") {
              e.preventDefault();
              handleSave();
            }
          }}
        />
      )}
    </div>
  );
}

function UnsupportedPreview({ filePath }: { filePath: string }) {
  const t = useTranslations("files");
  const tPreview = useTranslations("preview");
  const rawUrl = `/api/files/raw?path=${encodeURIComponent(filePath)}`;
  const fileName = getFileName(filePath);

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 text-muted-foreground">
      <AlertCircle className="h-8 w-8" />
      <p className="text-sm">{tPreview("unsupported")}</p>
      <a href={rawUrl} download={fileName}>
        <Button variant="outline" size="sm">
          <FileDown className="mr-2 h-4 w-4" />
          {t("downloadFile")}
        </Button>
      </a>
    </div>
  );
}

function PptxPreview({ filePath }: { filePath: string }) {
  const t = useTranslations("files");
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const fileName = getFileName(filePath);
  const rawUrl = `/api/files/raw?path=${encodeURIComponent(filePath)}`;
  const previewUrl = `/api/files/pdf-preview?path=${encodeURIComponent(filePath)}`;

  // Fetch the converted PDF ourselves so the loading state tracks the actual
  // conversion (LibreOffice can take a few seconds), not the iframe's onLoad,
  // which fires inconsistently for PDF documents across browsers.
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setLoading(true);
    setError(false);
    fetch(previewUrl)
      .then(async (res) => {
        if (!res.ok) throw new Error(`convert failed: ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setPdfUrl(objectUrl);
        setLoading(false);
      })
      .catch(() => { if (!cancelled) { setError(true); setLoading(false); } });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [previewUrl]);

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 text-muted-foreground">
        <AlertCircle className="h-8 w-8" />
        <p className="text-sm">{t("pdfPreviewFailed")}</p>
        <a href={rawUrl} download={fileName}>
          <Button variant="outline" size="sm">
            <FileDown className="mr-2 h-4 w-4" />
            {t("downloadFile")}
          </Button>
        </a>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-2 pt-4">
      {loading && (
        <div className="flex items-center justify-end gap-2">
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("convertingPreview")}
          </span>
        </div>
      )}
      <div className="relative flex-1">
        {loading && (
          <div className="absolute inset-0 z-10 flex items-center justify-center rounded border bg-background/80">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}
        {pdfUrl && (
          <iframe
            src={pdfUrl}
            className="h-full w-full rounded border"
            title={fileName}
          />
        )}
      </div>
    </div>
  );
}

function isPaperEligible(filePath: string): boolean {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return (PAPER_ELIGIBLE_EXTENSIONS as readonly string[]).includes(ext);
}

export function FilePreviewPanel({ filePath, onClose, onStudyPaper }: FilePreviewPanelProps) {
  const t = useTranslations("preview");
  const fileName = filePath ? getFileName(filePath) : "";
  const fileType = filePath ? getFileType(filePath) : null;

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <Eye className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-medium">{t("title")}</span>
        {filePath && (
          <>
            <span className="text-xs text-muted-foreground truncate ml-1">
              — {fileName}
            </span>
            <div className="ml-auto flex items-center gap-1">
              {onStudyPaper && isPaperEligible(filePath) && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 gap-1 text-xs"
                  onClick={() => onStudyPaper(filePath)}
                >
                  <GraduationCap className="h-3.5 w-3.5" />
                  {t("studyPaper")}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                onClick={onClose}
                className="h-6 w-6 p-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          </>
        )}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-hidden">
        {!filePath ? (
          <div className="flex h-full items-center justify-center">
            <p className="text-sm text-muted-foreground">{t("emptyState")}</p>
          </div>
        ) : fileType === "pdf" ? (
          <PdfViewer filePath={filePath} />
        ) : fileType === "pptx" ? (
          <PptxPreview filePath={filePath} />
        ) : fileType === "mol" ? (
          <MolViewer filePath={filePath} />
        ) : fileType === "cad" ? (
          <Suspense fallback={<LazyViewerFallback />}>
            <CadViewer filePath={filePath} />
          </Suspense>
        ) : fileType === "image" ? (
          <ImagePreview filePath={filePath} />
        ) : fileType === "code" ? (
          <Suspense fallback={<LazyViewerFallback />}>
            <CodePreview filePath={filePath} />
          </Suspense>
        ) : fileType === "markdown" ? (
          <TextPreview filePath={filePath} markdown />
        ) : fileType === "text" ? (
          <TextPreview filePath={filePath} />
        ) : (
          <UnsupportedPreview filePath={filePath} />
        )}
      </div>
    </div>
  );
}
