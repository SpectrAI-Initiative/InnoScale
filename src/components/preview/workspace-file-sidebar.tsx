"use client";

import { useEffect, useState } from "react";
import { Code2, Download, Eye, FileText, PanelRightClose, X } from "lucide-react";
import { getFileName } from "@/lib/utils";
import { FilePreviewPanel } from "./file-preview-panel";
import { FileShareDialog } from "./file-share-dialog";
import { WorkspaceMarkdownDocument } from "./workspace-markdown-document";

const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

export function WorkspaceFileSidebar({ activePath, onSelect, workspaceHref }: {
  activePath: string | null;
  onSelect: (path: string | null) => void;
  workspaceHref: string;
}) {
  const [paths, setPaths] = useState<string[]>([]);
  const [edits, setEdits] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (activePath) setPaths(existing => existing.includes(activePath) ? existing : [...existing, activePath]);
  }, [activePath]);

  const tabs = activePath && !paths.includes(activePath) ? [...paths, activePath] : paths;

  function close(path: string) {
    if (dirty[path] && !window.confirm("这个文件有未保存的更改。关闭并放弃更改？")) return;
    const position = tabs.indexOf(path);
    const remaining = tabs.filter(value => value !== path);
    setPaths(remaining);
    setEdits(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== path)));
    setDirty(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== path)));
    if (activePath === path) onSelect(remaining[Math.min(position, remaining.length - 1)] ?? null);
  }

  useEffect(() => {
    if (!Object.values(dirty).some(Boolean)) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const name = activePath ? getFileName(activePath) : "";
  const rawUrl = activePath ? `/api/files/raw?path=${encodeURIComponent(activePath)}` : "";
  return <aside className="cfp-panel file-workbench min-w-0" style={{ display: activePath ? undefined : "none" }} aria-label="文件侧栏">
    {activePath && <div className="cfp-hd">
      <span className="cfp-ic"><FileText /></span>
      <span className="cfp-nm" title={activePath}>{name}</span>
      <div className="cfp-acts">
        {isMarkdown(activePath) && <button type="button" className="cfp-ab" title={edits[activePath] ? "预览 Markdown" : "编辑 Markdown"} aria-label={edits[activePath] ? "预览 Markdown" : "编辑 Markdown"} onClick={() => setEdits(current => ({ ...current, [activePath]: !current[activePath] }))}>
          {edits[activePath] ? <Eye /> : <Code2 />}
        </button>}
        <a className="cfp-ab" href={rawUrl} download={name} title="下载原文件" aria-label="下载原文件"><Download /></a>
        <FileShareDialog key={activePath} name={name} href={rawUrl} workspaceHref={workspaceHref} />
      </div>
      <button type="button" className="cfp-x" title="收起文件栏" aria-label="收起文件栏" onClick={() => onSelect(null)}><PanelRightClose /></button>
    </div>}
    <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border bg-muted/50 px-2 pt-1.5" aria-label="打开的文件">
      {tabs.map(path => <div key={path} className={`flex max-w-52 shrink-0 items-center rounded-t-md border border-b-0 ${path === activePath ? "border-border bg-background text-foreground shadow-[inset_0_2px_0_var(--primary)]" : "border-transparent bg-muted/60 text-muted-foreground hover:bg-muted"}`}>
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left text-xs"
          aria-current={path === activePath ? "true" : undefined}
          title={isMarkdown(path) ? `${path} · 双击切换预览和编辑` : path}
          onClick={() => onSelect(path)}
          onDoubleClick={() => {
            if (isMarkdown(path)) setEdits(current => ({ ...current, [path]: !current[path] }));
          }}
        >{dirty[path] && <span role="img" aria-label="未保存" className="size-[5px] shrink-0 rounded-full bg-primary/70" />}<span className="truncate">{getFileName(path)}</span></button>
        <button type="button" className="mr-1 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label={`关闭 ${getFileName(path)}`} onClick={() => close(path)}><X className="size-3.5" /></button>
      </div>)}
    </div>
    {tabs.filter(isMarkdown).map(path => (
      <div
        key={path}
        hidden={path !== activePath}
        className="min-h-0 flex-1 overflow-hidden"
        onDoubleClick={() => {
          if (!dirty[path]) setEdits(current => ({ ...current, [path]: !current[path] }));
        }}
      >
        <WorkspaceMarkdownDocument filePath={path} editing={Boolean(edits[path])} onDirtyChange={value => setDirty(current => ({ ...current, [path]: value }))} />
      </div>
    ))}
    {activePath && !isMarkdown(activePath) && <div className="min-h-0 flex-1 overflow-hidden">
      <FilePreviewPanel key={activePath} filePath={activePath} renderDocument hideHeader onClose={() => close(activePath)} />
    </div>}
  </aside>;
}
