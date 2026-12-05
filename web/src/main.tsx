import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { BrowserRouter } from "react-router"

import "./index.css"

import { ErrorBoundary } from "@/components/error-boundary"
import { ConfirmHost } from "@/components/shared"
import { Toaster } from "@/components/ui/toaster"
import { TooltipProvider } from "@/components/ui/tooltip"
import App from "./App.tsx"

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider delayDuration={300}>
      <ErrorBoundary>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </ErrorBoundary>
      <ConfirmHost />
      <Toaster />
    </TooltipProvider>
  </StrictMode>,
)
