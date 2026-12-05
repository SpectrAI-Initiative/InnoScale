"use client";

import { useEffect, useState } from "react";
import { Copy, Download, Forward, Share2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

export function FileShareDialog({ name, href, workspaceHref }: {
  name: string;
  href: string;
  workspaceHref: string;
}) {
  const [open, setOpen] = useState(false);
  const [nativeFile, setNativeFile] = useState<File | null>(null);

  useEffect(() => {
    if (!open || !navigator.canShare || typeof navigator.share !== "function") return;
    const controller = new AbortController();
    void fetch(href, { signal: controller.signal }).then(async response => {
      if (!response.ok || Number(response.headers.get("content-length")) > 20 * 1024 * 1024) return;
      const blob = await response.blob();
      const file = new File([blob], name, { type: blob.type });
      if (!controller.signal.aborted && navigator.canShare({ files: [file] })) setNativeFile(file);
    }).catch(() => {});
    return () => controller.abort();
  }, [href, name, open]);

  const shareUrl = () => new URL(workspaceHref, window.location.href).href;

  return <Dialog open={open} onOpenChange={value => { setOpen(value); if (!value) setNativeFile(null); }}>
    <DialogTrigger asChild>
      <button type="button" className="cfp-ab" title="分享文件" aria-label="分享文件"><Share2 /></button>
    </DialogTrigger>
    <DialogContent className="min-w-0">
      <DialogHeader>
        <DialogTitle>分享文件</DialogTitle>
        <DialogDescription className="break-all">{name} · 分享已保存的文件。工作区链接需要接收者有文件访问权限。</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={async () => {
          try {
            await navigator.clipboard.writeText(shareUrl());
            toast.success("已复制工作区链接");
          } catch { toast.error("复制失败，可下载文件后转发"); }
        }}><Copy />复制链接</Button>
        {typeof navigator !== "undefined" && typeof navigator.share === "function" && (
          <Button type="button" variant="outline" onClick={async () => {
            try {
              await navigator.share(nativeFile ? { files: [nativeFile] } : { title: name, url: shareUrl() });
            } catch (error) {
              if (!(error instanceof DOMException && error.name === "AbortError")) toast.error("转发失败，可复制链接或下载文件");
            }
          }}><Forward />{nativeFile ? "转发文件" : "转发链接"}</Button>
        )}
        <Button asChild><a href={href} download={name}><Download />下载文件</a></Button>
      </div>
    </DialogContent>
  </Dialog>;
}
