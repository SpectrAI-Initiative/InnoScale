"use client";

import { Copy, Download, Share2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

export function ReplyShareDialog({ text }: { text: string }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("已复制回答");
    } catch {
      toast.error("复制失败，可以下载 Markdown");
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([text.trimEnd() + "\n"], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "InnoScale-回答.md";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function share() {
    try {
      await navigator.share({ title: "InnoScale 回答", text });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("分享失败，可以复制或下载回答");
    }
  }

  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type="button" className="msg-actionbar-btn" title="分享回答" aria-label="分享回答">
          <Share2 />
        </button>
      </DialogTrigger>
      <DialogContent className="min-w-0">
        <DialogHeader>
          <DialogTitle>分享回答</DialogTitle>
          <DialogDescription>只分享下方这条回答的正文。</DialogDescription>
        </DialogHeader>
        <pre className="max-h-[45dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted p-3 text-sm text-foreground">{text}</pre>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => void copy()}><Copy />复制正文</Button>
          {typeof navigator !== "undefined" && typeof navigator.share === "function" && (
            <Button type="button" variant="outline" onClick={() => void share()}><Share2 />系统分享</Button>
          )}
          <Button type="button" onClick={download}><Download />导出 Markdown</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
