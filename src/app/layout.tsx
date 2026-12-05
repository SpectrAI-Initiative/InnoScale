import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { ThemeProvider } from "next-themes";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { OnboardingRoot } from "@/components/onboarding/onboarding-root";
import { buildFontInitScript } from "@/lib/font-constants";
import "./globals.css";
import "./innoscale-demo.css";
import "./innoscale-refine.css";
import "./innoscale-product.css";
import "./innoscale-design.css";
import "./innoscale-entry.css";
import "./innoscale-account.css";

export const metadata: Metadata = {
  title: "InnoScale — 长程科研任务，端到端自主完成",
  description: "面向科研的 AI Agent：检索文献、验证数据、写下结论，过程与产物留在你的工作空间。",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = await getLocale();
  const messages = await getMessages();

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        {/*
          主题必须在首帧绘制前确定：next-themes 的脚本在 <body> 内流式输出，
          首帧 HTML 的 <html> 没有 dark 类，暗色用户会看到一帧白屏再变暗。
          这里用阻塞式内联脚本（与 next-themes 相同的 localStorage key）提前落 class。
        */}
        <script
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem('theme')||'system';if(t==='dark-new'){t='dark';localStorage.setItem('theme',t)}var d=t==='dark'||(t==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);var h=document.documentElement;h.classList.remove('light','dark');h.classList.add(d?'dark':'light');h.style.colorScheme=d?'dark':'light';var s=localStorage.getItem('style-theme');if(s&&s!=='default')h.dataset.style=s}catch(e){}`,
          }}
        />
        <script
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: buildFontInitScript(),
          }}
        />
      </head>
      <body
        className="antialiased"
        style={{ fontFamily: "var(--font-override, var(--font-geist-sans, sans-serif))" }}
        suppressHydrationWarning
      >
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          <NextIntlClientProvider messages={messages}>
            <TooltipProvider>
              {children}
              <OnboardingRoot />
              <Toaster />
            </TooltipProvider>
          </NextIntlClientProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
