"use client";

import { useCallback, useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useOnboardingState, type OnboardingStep } from "@/lib/hooks/use-onboarding";
import { GuideCard } from "./guide-card";

interface Guide {
  title: string;
  description: string;
  selector: string;
  placement: "bottom" | "top" | "left" | "right" | "region";
  /** region 模式下卡片落在视口比例位置（0~1），高亮仍跟随 selector */
  cardAnchor?: { left: number; top: number };
  /** 当前步骤在哪些页面出现 */
  match: (path: string, view: string, loggedIn: boolean) => boolean;
}

const GUIDES: Record<OnboardingStep, Guide> = {
  login: {
    title: "登录 InnoScale",
    description: "点「下一步」直接登录，你的会话与研究成果会保存在个人工作空间里。",
    selector: ".guest-login-chip, .guest-login-mobile",
    placement: "right",
    match: (_path, _view, loggedIn) => !loggedIn,
  },
  rail: {
    title: "左边栏：你的科研空间",
    description: "项目空间、Agent 对话和 Deep Research 都在这里切换，随时回到正在进行的研究。",
    selector: ".rail .pspace",
    placement: "right",
    match: (_path, view) => view === "agent",
  },
  composer: {
    title: "中间对话框：开始研究",
    description: "直接输入任意问题 or 任务，让 Agent 帮你做科研。",
    selector: ".ib-agent-composer",
    placement: "top",
    match: (_path, view) => view === "agent",
  },
  research: {
    title: "Deep Research：深度研究",
    description: "提出问题与方向，多位专家为你自动化深度研究。",
    // 高亮左栏 Deep Research 整块区域（含任务列表），卡片放到主内容区
    selector: ".rail .rail-section-dr",
    placement: "region",
    cardAnchor: { left: 0.5, top: 0.53 },
    match: (_path, view) => view === "agent",
  },
  skills: {
    title: "技能库：给 Agent 装能力",
    description: "收录了可调用的科研技能，点击这里即可查找并启用，在对话中直接选用。",
    selector: ".midhd .tabs .pill:first-child",
    placement: "bottom",
    match: (_path, view) => view === "agent",
  },
  library: {
    title: "文献库：检索与管理论文",
    description: "自由检索论文，并由 Agent 进行论文总结、研究构思探索与深度讨论。",
    selector: ".midhd .tabs .pill:nth-child(2)",
    placement: "bottom",
    match: (_path, view) => view === "agent",
  },
};

const ORDER: OnboardingStep[] = [
  "login", "rail", "composer", "research", "skills", "library",
];

export function OnboardingFlow({ loggedIn }: { loggedIn: boolean }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const view = searchParams.get("view") ?? "agent";
  const { hydrated, done, skipped, markDone, skipAll, reset } = useOnboardingState();
  const active = hydrated && !skipped ? ORDER.find(step => {
    if (done.includes(step)) return false;
    if (step === "login") return !loggedIn && (pathname === "/" || pathname === "/enter");
    return loggedIn && pathname.startsWith("/workspace/") && GUIDES[step].match(pathname, view, loggedIn);
  }) ?? null : null;

  useEffect(() => {
    if (loggedIn || pathname !== "/") return;
    window.addEventListener("innoscale:show-login-guide", reset);
    return () => window.removeEventListener("innoscale:show-login-guide", reset);
  }, [loggedIn, pathname, reset]);

  const handleNext = useCallback(() => {
    if (!active) return;
    // 未登录引导第 1 步：点「下一步」直接拉起登录弹窗
    if (active === "login" && typeof window !== "undefined") {
      window.dispatchEvent(new Event("innoscale:open-login"));
    }
    markDone(active);
  }, [active, markDone]);

  const handleSkip = useCallback(() => {
    skipAll();
  }, [skipAll]);

  if (!active) return null;
  const guide = GUIDES[active];
  const step = ORDER.indexOf(active) + 1;

  return (
    <GuideCard
      key={active}
      step={step}
      total={ORDER.length}
      title={guide.title}
      description={guide.description}
      selector={guide.selector}
      placement={guide.placement}
      cardAnchor={guide.cardAnchor}
      onNext={handleNext}
      onSkip={handleSkip}
    />
  );
}
