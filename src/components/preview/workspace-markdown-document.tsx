"use client";

import { useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { MarkdownFilePreview } from "./file-preview-panel";

export function WorkspaceMarkdownDocument({ filePath, editing, onDirtyChange }: {
  filePath: string;
  editing: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { data: content, mutate, error } = useSWR(
    `/api/files/read?path=${encodeURIComponent(filePath)}`,
    async url => {
      const response = await fetch(url);
      if (!response.ok) throw new Error("无法读取 Markdown 文件");
      return (await response.json() as { content: string }).content;
    },
    { shouldRetryOnError: false },
  );
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save() {
    if (draft === null || saving) return;
    setSaving(true);
    try {
      const response = await fetch("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: filePath, content: draft }),
      });
      if (!response.ok) throw new Error("Save failed");
      await mutate(draft, { revalidate: false });
      setDraft(null);
      onDirtyChange(false);
      toast.success("已保存文件");
    } catch {
      toast.error("保存失败，编辑内容仍保留");
    } finally {
      setSaving(false);
    }
  }

  if (error && content === undefined) return <p className="p-4 text-sm text-destructive" role="alert">{error.message}</p>;
  if (content === undefined) return <p className="p-4 text-sm text-muted-foreground" role="status">正在加载文件…</p>;
  if (!editing) return <MarkdownFilePreview content={draft ?? content} />;

  return <div className="flex h-full min-h-0 flex-col">
    <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
      <span className="text-xs text-muted-foreground">{draft === null ? "Markdown 源码" : "有未保存更改"}</span>
      <Button type="button" size="sm" variant="outline" disabled={draft === null || saving} onClick={() => void save()}>
        {saving ? "正在保存…" : "保存"}
      </Button>
    </div>
    <textarea
      aria-label="Markdown 源码"
      className="min-h-0 flex-1 resize-none bg-background p-4 font-mono text-sm text-foreground outline-none"
      spellCheck={false}
      readOnly={saving}
      value={draft ?? content}
      onChange={event => {
        const nextDraft = event.target.value === content ? null : event.target.value;
        setDraft(nextDraft);
        onDirtyChange(nextDraft !== null);
      }}
      onKeyDown={event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void save();
        }
      }}
    />
  </div>;
}
