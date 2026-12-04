"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Atom,
  BookOpen,
  Code2,
  Cpu,
  Dna,
  FlaskConical,
  Globe2,
  HeartPulse,
  Microscope,
  Pill,
  Presentation,
  Search,
  Sigma,
  Sparkles,
  Users,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { SkillCommunityImportDialog } from "@/components/skills/skill-community-import-dialog";
import { SkillClawHubImportDialog } from "@/components/skills/skill-clawhub-import-dialog";
import { useSkills } from "@/lib/hooks/use-skills";
import zhTranslations from "@/lib/skills/generated-zh-translations.json";
import {
  classifySkill,
  getCategoryLabel,
  SKILL_GROUPS,
  type SkillGroupId,
  type SkillPlacement,
} from "@/lib/skills/skill-library";
import type { Skill } from "@/types";

const PAGE_SIZE = 12;
const ZH_MAP = zhTranslations as Record<string, string>;

const CATEGORY_ICONS: Record<string, LucideIcon> = {
  methods: Microscope,
  medicine: HeartPulse,
  pharmacy: Pill,
  biology: Dna,
  chemistry: FlaskConical,
  physics: Atom,
  computer: Cpu,
  math: Sigma,
  earth: Globe2,
  social: Users,
  humanities: BookOpen,
  "research-other": Microscope,
  docs: Presentation,
  dev: Code2,
  "general-other": Wrench,
};

// DJB2 哈希与生成脚本一致，用于精确匹配技能描述对应的中文译文。
function zhHash(text: string) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) & 0xffffffff;
  return (h >>> 0).toString(16);
}

function skillZh(skill: Skill): string {
  const desc = skill.description ?? "";
  const exact = ZH_MAP[`${skill.id}:${zhHash(desc)}`];
  if (exact) return exact;
  const prefix = `${skill.id}:`;
  const fallbackKey = Object.keys(ZH_MAP).find((key) => key.startsWith(prefix));
  return fallbackKey ? ZH_MAP[fallbackKey] : desc;
}

export function SkillsView({ workspaceId }: { workspaceId: string }) {
  const { skills, isLoading, mutate } = useSkills(workspaceId);
  const [query, setQuery] = useState("");
  const [communityOpen, setCommunityOpen] = useState(false);
  const [clawHubOpen, setClawHubOpen] = useState(false);
  const [group, setGroup] = useState<SkillGroupId>("research");
  const [category, setCategory] = useState("all");
  const [enabledOnly, setEnabledOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  // 每张卡片的 AI 翻译状态：true=显示中文，false/absent=显示英文原文（默认）。
  const [translated, setTranslated] = useState<Record<string, boolean>>({});
  const [zhTexts, setZhTexts] = useState<Record<string, string>>({});
  const [translatingId, setTranslatingId] = useState<string | null>(null);

  const placements = useMemo(() => {
    const map: Record<string, SkillPlacement> = {};
    for (const skill of skills) map[skill.id] = classifySkill(skill);
    return map;
  }, [skills]);

  const counts = useMemo(() => {
    const result: Record<SkillGroupId, Record<string, number>> = {
      research: { all: 0, enabled: 0 },
      general: { all: 0, enabled: 0 },
    };
    for (const skill of skills) {
      const placement = placements[skill.id];
      if (!placement) continue;
      result[placement.group].all += 1;
      result[placement.group][placement.category] = (result[placement.group][placement.category] ?? 0) + 1;
      if (skill.isEnabled) result[placement.group].enabled += 1;
    }
    return result;
  }, [skills, placements]);

  const filtered = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return skills.filter((skill) => {
      const placement = placements[skill.id];
      if (!placement || placement.group !== group) return false;
      if (category !== "all" && placement.category !== category) return false;
      if (enabledOnly && !skill.isEnabled) return false;
      if (words.length === 0) return true;
      const haystack = `${skill.name} ${skill.slug} ${skill.description ?? ""} ${skillZh(skill)}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    });
  }, [skills, placements, group, category, enabledOnly, query]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const paged = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const activeGroup = SKILL_GROUPS.find((item) => item.id === group) ?? SKILL_GROUPS[0];
  const visibleCategories = activeGroup.categories.filter(
    (item) => item.id === "all" || (counts[group][item.id] ?? 0) > 0
  );
  const currentLabel = category === "all"
    ? (enabledOnly ? "已启用" : activeGroup.categories[0].label)
    : getCategoryLabel({ group, category });

  useEffect(() => { setPage(1); }, [group, category, enabledOnly, query]);

  function selectGroup(next: SkillGroupId) {
    setGroup(next);
    setCategory("all");
    setEnabledOnly(false);
  }

  // 默认展示英文原文；点击 AI 翻译后切换为中文（优先用已生成的译文，缺失时调翻译接口）。
  function cardText(skill: Skill) {
    if (!translated[skill.id]) return skill.description ?? "";
    return zhTexts[skill.id] || skillZh(skill);
  }

  async function toggleTranslate(skill: Skill) {
    const id = skill.id;
    if (translated[id]) {
      setTranslated((prev) => ({ ...prev, [id]: false }));
      return;
    }
    setTranslatingId(id);
    try {
      if (!ZH_MAP[`${id}:${zhHash(skill.description ?? "")}`] && !zhTexts[id]) {
        const res = await fetch("/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ texts: [skill.description ?? ""], targetLanguage: "简体中文" }),
        });
        if (res.ok) {
          const data = (await res.json()) as { translations?: string[] };
          const zh = data.translations?.[0];
          if (zh) setZhTexts((prev) => ({ ...prev, [id]: zh }));
        }
      }
      setTranslated((prev) => ({ ...prev, [id]: true }));
    } finally {
      setTranslatingId(null);
    }
  }

  async function toggleEnabled(skill: Skill) {
    setTogglingId(skill.id);
    try {
      const res = await fetch(`/api/skills/${skill.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled: !skill.isEnabled }),
      });
      if (!res.ok) throw new Error("toggle failed");
      await mutate();
    } catch {
      toast.error("切换技能状态失败，请重试");
    } finally {
      setTogglingId(null);
    }
  }

  return (
    <div className="sklib">
      <div className="sklib-top">
        <div className="sklib-tabs" role="tablist" aria-label="技能类型">
          {SKILL_GROUPS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={group === item.id}
              className={`sklib-tab${group === item.id ? " on" : ""}`}
              onClick={() => selectGroup(item.id)}
            >
              {item.label}
              <span>{counts[item.id].all}</span>
            </button>
          ))}
        </div>
        <label className="sklib-search">
          <Search />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索技能名称或功能"
            aria-label="搜索技能"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs hover:bg-accent" onClick={() => setCommunityOpen(true)}>社区导入</button>
          <button type="button" className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs hover:bg-accent" onClick={() => setClawHubOpen(true)}>ClawHub 导入</button>
        </div>
      </div>

      <div className="sklib-body">
        <aside className="sklib-side" aria-label="技能分类">
          <div className="sklib-side-title">分类</div>
          <button
            type="button"
            className={`sklib-side-item${category === "all" && !enabledOnly ? " on" : ""}`}
            aria-pressed={category === "all" && !enabledOnly}
            onClick={() => { setCategory("all"); setEnabledOnly(false); }}
          >
            <span>{activeGroup.categories[0].label}</span>
            <b>{counts[group].all}</b>
          </button>
          <button
            type="button"
            className={`sklib-side-item${enabledOnly ? " on" : ""}`}
            aria-pressed={enabledOnly}
            onClick={() => { setEnabledOnly((value) => !value); setCategory("all"); }}
          >
            <span>已启用</span>
            <b>{counts[group].enabled}</b>
          </button>
          <div className="sklib-side-divider" />
          <div className="sklib-side-title">{group === "research" ? "学科" : "用途"}</div>
          {visibleCategories.filter((item) => item.id !== "all").map((item) => {
            const Icon = CATEGORY_ICONS[item.id] ?? Wrench;
            return (
              <button
                key={item.id}
                type="button"
                className={`sklib-side-item${category === item.id && !enabledOnly ? " on" : ""}`}
                aria-pressed={category === item.id && !enabledOnly}
                onClick={() => { setCategory(item.id); setEnabledOnly(false); }}
              >
                <Icon />
                <span>{item.label}</span>
                <b>{counts[group][item.id] ?? 0}</b>
              </button>
            );
          })}
        </aside>

        <section className="sklib-content">
          <div className="sklib-crumb">
            <span>{activeGroup.label}</span>
            <i>/</i>
            <strong>{currentLabel}</strong>
            <span className="sklib-count">共 {filtered.length} 个技能</span>
          </div>

          {isLoading ? (
            <div className="sklib-empty">正在加载技能…</div>
          ) : filtered.length === 0 ? (
            <div className="sklib-empty">
              没有匹配的技能
              <span>换个关键词或分类试试</span>
            </div>
          ) : (
            <div className="sklib-grid">
              {paged.map((skill) => {
                const placement = placements[skill.id];
                const Icon = CATEGORY_ICONS[placement?.category ?? ""] ?? Wrench;
                const description = cardText(skill) || "暂无描述";
                return (
                  <article key={skill.id} className={`sklib-card${skill.isEnabled ? "" : " off"}`}>
                    <div className="sklib-cardhd">
                      <span className="sklib-cardico"><Icon /></span>
                      <span className="sklib-cardname" title={skill.name}>{skill.name}</span>
                    </div>
                    <div className="sklib-carddesc" title={description} tabIndex={0}>
                      {description}
                    </div>
                    <div className="sklib-cardft">
                      <span className="sklib-cat">{getCategoryLabel(placement)}</span>
                      <button
                        type="button"
                        className="sklib-aibtn"
                        disabled={translatingId === skill.id}
                        onClick={() => void toggleTranslate(skill)}
                        title={translated[skill.id] ? "查看英文原文" : "将描述翻译成中文"}
                      >
                        <Sparkles />
                        {translatingId === skill.id ? "翻译中…" : translated[skill.id] ? "查看原文" : "AI翻译"}
                      </button>
                      <button
                        type="button"
                        className={`sklib-toggle${skill.isEnabled ? " on" : ""}`}
                        disabled={togglingId === skill.id}
                        onClick={() => void toggleEnabled(skill)}
                      >
                        {skill.isEnabled ? "已启用" : "已停用"}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <div className="sklib-foot">
            <span>
              {filtered.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1}–
              {Math.min(safePage * PAGE_SIZE, filtered.length)} / {filtered.length}
            </span>
            <div className="sklib-pager">
              <button type="button" disabled={safePage === 1} onClick={() => setPage(safePage - 1)} aria-label="上一页">‹</button>
              {Array.from({ length: pageCount }, (_, index) => index + 1)
                .filter((n) => n === 1 || n === pageCount || Math.abs(n - safePage) <= 1)
                .map((n, index, list) => (
                  <span key={n} className="sklib-page-slot">
                    {index > 0 && n - list[index - 1] > 1 ? <i>…</i> : null}
                    <button type="button" className={n === safePage ? "on" : ""} onClick={() => setPage(n)}>{n}</button>
                  </span>
                ))}
              <button type="button" disabled={safePage === pageCount} onClick={() => setPage(safePage + 1)} aria-label="下一页">›</button>
            </div>
          </div>
        </section>
      </div>
      <SkillCommunityImportDialog open={communityOpen} onOpenChange={setCommunityOpen} onImported={mutate} />
      <SkillClawHubImportDialog open={clawHubOpen} onOpenChange={setClawHubOpen} onImported={mutate} />
    </div>
  );
}
