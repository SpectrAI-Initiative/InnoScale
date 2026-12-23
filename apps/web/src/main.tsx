import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";

// 本地分支特有的适配层，先加载；线上权威样式在后面覆盖，保证与 innoscale.cn 视觉一致。
import "@/styles/innoscale-rail.css";
import "@/styles/skills-view.css";
import "@/styles/account-settings.css";
import "@/styles/layout-align.css";
import "@/styles/settings-replica.css";

// 以下 7 个样式文件与线上 main 分支逐字节一致，加载顺序也保持一致。
import "@/styles/globals.css";
import "@/styles/innoscale-demo.css";
import "@/styles/innoscale-refine.css";
import "@/styles/innoscale-product.css";
import "@/styles/innoscale-design.css";
import "@/styles/innoscale-entry.css";
import "@/styles/innoscale-account.css";

// 本地组件特有的少量类名适配（st-on 选中态、oc-chat 对话流），不影响线上权威样式。
import "@/styles/local-compat.css";

// 首页样式优化集中覆盖层：配色统一/字号层级/任务模板卡/侧栏层级等。
// 置于最后加载，依赖级联顺序覆盖上方权威样式；删除本行即可整体回退。
import "@/styles/local-home-polish.css";

import { App } from "./app/app";

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

createRoot(container).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
