import { useRef, useState } from "react";
import { FileSpreadsheet, Loader2 } from "lucide-react";
import { toast } from "sonner";

/** CSV files live on the workspace mount, independent of a given sandbox. */
export function CsvUpload({ workspaceId, zh }: { workspaceId: string; zh: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const title = zh ? "上传 CSV 到工作区（UTF-8，最大 256 KB）" : "Upload CSV to workspace (UTF-8, up to 256 KB)";

  async function upload(file: File) {
    if (file.size > 256 * 1024) {
      toast.error(zh ? "CSV 文件不能超过 256 KB" : "CSV exceeds 256 KB");
      return;
    }
    setPending(true);
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      const response = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/files/csv`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, content }),
      });
      if (response.status === 409) {
        toast.error(zh ? "工作区已有同名文件，请改名后上传" : "File already exists. Rename it before uploading.");
        return;
      }
      if (!response.ok) throw new Error("Upload failed");
      toast.success(zh ? `已保存到工作区：${file.name}` : `Saved to workspace: ${file.name}`);
    } catch {
      toast.error(zh ? "CSV 上传失败，请检查文件名和 UTF-8 编码后重试" : "Upload failed. Check the file name and UTF-8 encoding.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <input
        ref={input} type="file" hidden accept=".csv" data-testid="workspace-csv"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
      <button type="button" className="oc-chat-tool" title={title} aria-label={title}
        disabled={pending} onClick={() => input.current?.click()}>
        {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
      </button>
    </>
  );
}
