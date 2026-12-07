import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import "@/styles/globals.css";
import "@/styles/innoscale-demo.css";
import "@/styles/innoscale-refine.css";
import "@/styles/innoscale-rail.css";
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
