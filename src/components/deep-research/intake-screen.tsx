"use client";

import { useState, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Brain,
  Upload,
  FileText,
  X,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { deriveSessionTitle, isDefaultResearchName } from "@/lib/agent/session-title";
import { ACTIVE_MODEL_ROLES } from "@/lib/deep-research/role-registry";
import type { ModelRole } from "@/lib/deep-research/types";

interface IntakeScreenProps {
  workspaceId: string;
  defaultTitle: string;
  /** 左栏「+」已预建的空任务：表单提交时更新它，而不是再创建一个。 */
  presetSessionId?: string | null;
  onCreated: (sessionId: string) => void;
  onCancel: () => void;
}

interface UploadedFile {
  name: string;
  size: number;
  content: string;
}

export const LEAD_ROLE_OPTIONS: Array<{
  value: (typeof ACTIVE_MODEL_ROLES)[number];
  label: string;
  description: string;
}> = [
  { value: "researcher", label: "主编统筹", description: "全局规划、确认关卡与跨角色协调" },
  { value: "literature_intelligence_analyst", label: "文献取证", description: "检索论文、比较范式、抽取证据" },
  { value: "experiment_architecture_designer", label: "实验设计", description: "把问题变成可执行的实验蓝图" },
  { value: "research_software_engineer", label: "代码实现", description: "实现管线、运行与监控" },
  { value: "results_and_evidence_analyst", label: "结果分析", description: "校验结论、误差分析与证据链" },
  { value: "research_asset_reuse_specialist", label: "报告复用", description: "交付中文报告与可复用资产" },
];

export function IntakeScreen({ workspaceId, defaultTitle, presetSessionId, onCreated, onCancel }: IntakeScreenProps) {
  const [mode, setMode] = useState<"text" | "upload">("text");
  const [leadRole, setLeadRole] = useState<ModelRole>("researcher");
  const [title, setTitle] = useState(defaultTitle);
  const [textContent, setTextContent] = useState("");
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [supplementalNotes, setSupplementalNotes] = useState("");
  const [creating, setCreating] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [readingFiles, setReadingFiles] = useState(false);

  const canCreate =
    title.trim().length > 0 &&
    (mode === "text"
      ? textContent.trim().length > 0
      : uploadedFiles.length > 0);

  const readFileAsText = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`));
      reader.readAsText(file);
    });
  };

  const handleFileSelect = useCallback(async (files: FileList) => {
    setReadingFiles(true);
    try {
      const newFiles: UploadedFile[] = [];
      for (const file of Array.from(files)) {
        try {
          const content = await readFileAsText(file);
          newFiles.push({ name: file.name, size: file.size, content });
        } catch {
          toast.error(`无法读取「${file.name}」，仅支持文本文件。`);
        }
      }
      setUploadedFiles((prev) => [...prev, ...newFiles]);
      if (newFiles.length > 0 && !title.trim()) {
        // Auto-suggest title from first file name
        const suggested = newFiles[0].name.replace(/\.[^.]+$/, "").replace(/[-_]/g, " ");
        setTitle(suggested);
      }
    } finally {
      setReadingFiles(false);
    }
  }, [title]);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      if (e.dataTransfer.files.length > 0) {
        handleFileSelect(e.dataTransfer.files);
      }
    },
    [handleFileSelect]
  );

  const removeFile = (index: number) => {
    setUploadedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleCreate = async () => {
    if (!canCreate) return;
    setCreating(true);

    try {
      let content: string;
      let files: { name: string; size: number }[] | undefined;

      if (mode === "text") {
        content = textContent.trim();
      } else {
        // Combine file contents with metadata headers
        const parts = uploadedFiles.map(
          (f) => `--- File: ${f.name} ---\n${f.content}`
        );
        if (supplementalNotes.trim()) {
          parts.push(`--- Additional Notes ---\n${supplementalNotes.trim()}`);
        }
        content = parts.join("\n\n");
        files = uploadedFiles.map((f) => ({ name: f.name, size: f.size }));
      }

      // 初始名仍是「研究N」时，用用户输入的内容首句自动命名。
      const finalTitle = isDefaultResearchName(title)
        ? deriveSessionTitle(content) || title.trim()
        : title.trim();

      let sessionId: string;
      if (presetSessionId) {
        // 左栏「+」已预建空任务：更新标题并补上初始内容，不再重复创建。
        const patch = await fetch(`/api/deep-research/sessions/${presetSessionId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: finalTitle, leadRole }),
        });
        if (!patch.ok) {
          const data = await patch.json().catch(() => ({}));
          throw new Error(data.error || "更新研究任务失败");
        }
        sessionId = presetSessionId;
        if (content.trim()) {
          await fetch(`/api/deep-research/sessions/${sessionId}/message`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              content: content.trim(),
              metadata: files?.length
                ? { sourceFiles: files, intakeMode: "upload" }
                : { intakeMode: "text" },
            }),
          }).catch(() => { /* 初始内容写入失败不阻断进入任务 */ });
        }
      } else {
        const res = await fetch("/api/deep-research/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workspaceId,
            title: finalTitle,
            content,
            files,
            config: { leadRole },
          }),
        });
        if (!res.ok) {
          const data = await res.json();
          throw new Error(data.error || "创建研究任务失败");
        }
        const session = await res.json();
        sessionId = session.id;
      }
      onCreated(sessionId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建研究任务失败，请重试");
    } finally {
      setCreating(false);
    }
  };

  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <div className="flex flex-col h-full">
      {/* Body —— 顶部标题栏由外层 shell 统一提供（< 新建 Deep Research），此处只放表单。 */}
      <div className="flex-1 overflow-auto">
        <div className="max-w-2xl mx-auto px-6 py-6 space-y-6">
          {/* Title */}
          <div className="space-y-2">
            <Label htmlFor="title" className="text-sm font-medium">
              研究标题
            </Label>
            <Input
              id="title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：时间序列 Transformer 架构综述"
              className="text-sm"
              autoFocus
            />
          </div>

          {/* Lead role */}
          <div className="space-y-2">
            <Label className="text-sm font-medium">主导角色</Label>
            <p className="text-[11px] text-muted-foreground">
              选择这次研究的主要视角，研究员会据此制定计划并优先分派对应任务。
            </p>
            <div className="grid grid-cols-2 gap-2">
              {LEAD_ROLE_OPTIONS.map((option) => {
                const active = leadRole === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setLeadRole(option.value)}
                    className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${
                      active
                        ? "border-primary bg-primary/10 ring-1 ring-primary/40"
                        : "border-border/60 bg-muted/20 hover:border-foreground/30"
                    }`}
                  >
                    <div className={`text-xs font-semibold ${active ? "text-primary" : "text-foreground"}`}>
                      {option.label}
                    </div>
                    <div className="mt-0.5 text-[10.5px] leading-snug text-muted-foreground">
                      {option.description}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Mode tabs */}
          <Tabs value={mode} onValueChange={(v) => setMode(v as "text" | "upload")}>
            <TabsList className="w-full">
              <TabsTrigger value="text" className="flex-1 gap-1.5 text-xs">
                <FileText className="h-3.5 w-3.5" />
                直接输入
              </TabsTrigger>
              <TabsTrigger value="upload" className="flex-1 gap-1.5 text-xs">
                <Upload className="h-3.5 w-3.5" />
                上传文件
              </TabsTrigger>
            </TabsList>

            {/* Text mode */}
            <TabsContent value="text" className="mt-4 space-y-2">
              <Label htmlFor="text-content" className="text-xs text-muted-foreground">
                描述你的研究问题、目标或具体要求
              </Label>
              <Textarea
                id="text-content"
                value={textContent}
                onChange={(e) => setTextContent(e.target.value)}
                placeholder="在此输入研究需求，例如：&#10;- 想探索的研究问题&#10;- 需要验证的假设&#10;- 要分析的数据或技术指标&#10;- 期望的交付形式"
                className="text-sm min-h-[240px] resize-none"
                rows={12}
              />
              <p className="text-[11px] text-muted-foreground">
                这些内容会作为研究任务的初始背景，Agent 会据此制定计划、检索证据并推进执行。
              </p>
            </TabsContent>

            {/* Upload mode */}
            <TabsContent value="upload" className="mt-4 space-y-4">
              <div className="space-y-2">
                <Label className="text-xs text-muted-foreground">
                  上传文献、笔记、数据或需求文件
                </Label>

                {/* Drop zone */}
                <div
                  className={`flex min-h-[140px] cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 transition-colors ${
                    isDragging
                      ? "border-primary bg-primary/5"
                      : "border-muted-foreground/25 hover:border-muted-foreground/40"
                  }`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={handleDrop}
                  onClick={() => {
                    const input = document.createElement("input");
                    input.type = "file";
                    input.multiple = true;
                    input.accept = ".txt,.md,.pdf,.doc,.docx,.csv,.json,.yaml,.yml,.tex,.bib,.html,.xml,.py,.js,.ts,.r,.ipynb";
                    input.onchange = () => {
                      if (input.files) handleFileSelect(input.files);
                    };
                    input.click();
                  }}
                >
                  {readingFiles ? (
                    <>
                      <Loader2 className="mb-2 h-6 w-6 text-muted-foreground animate-spin" />
                      <p className="text-sm text-muted-foreground">正在读取文件…</p>
                    </>
                  ) : (
                    <>
                      <Upload className="mb-2 h-6 w-6 text-muted-foreground" />
                      <p className="text-sm text-muted-foreground">
                        拖入文件，或点击选择
                      </p>
                      <p className="text-[11px] text-muted-foreground mt-1">
                        支持常见文本格式：.txt、.md、.csv、.json、.yaml、.tex、.py 等
                      </p>
                    </>
                  )}
                </div>
              </div>

              {/* File list */}
              {uploadedFiles.length > 0 && (
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">
                    已选择 {uploadedFiles.length} 个文件
                  </Label>
                  <div className="space-y-1">
                    {uploadedFiles.map((file, i) => (
                      <div
                        key={`${file.name}-${i}`}
                        className="flex items-center gap-2 px-3 py-1.5 bg-muted/50 rounded-md group"
                      >
                        <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="text-xs flex-1 truncate">{file.name}</span>
                        <span className="text-[10px] text-muted-foreground shrink-0">
                          {formatSize(file.size)}
                        </span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            removeFile(i);
                          }}
                          className="h-5 w-5 rounded flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Supplemental notes */}
              <div className="space-y-2">
                <Label htmlFor="notes" className="text-xs text-muted-foreground">
                  补充说明（可选）
                </Label>
                <Textarea
                  id="notes"
                  value={supplementalNotes}
                  onChange={(e) => setSupplementalNotes(e.target.value)}
                  placeholder="补充背景、关注点或执行要求…"
                  className="text-sm min-h-[80px] resize-none"
                  rows={3}
                />
              </div>
            </TabsContent>
          </Tabs>
        </div>
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between px-6 py-4 border-t border-border/50 bg-muted/20">
        <Button variant="ghost" onClick={onCancel} className="text-xs">
          取消
        </Button>
        <Button
          onClick={handleCreate}
          disabled={!canCreate || creating}
          className="gap-1.5"
        >
          {creating ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span className="text-xs">正在创建…</span>
            </>
          ) : (
            <>
              <Brain className="h-3.5 w-3.5" />
              <span className="text-xs">创建 Deep Research</span>
            </>
          )}
        </Button>
      </div>
    </div>
  );
}
