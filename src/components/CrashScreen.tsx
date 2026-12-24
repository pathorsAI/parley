import { Component, type ErrorInfo, type ReactNode } from "react";
import { translate } from "../i18n/messages";
import { log } from "../lib/log";
import { useStore } from "../lib/store";
import { Button } from "@/components/ui/button";

/**
 * The last resort for a render error. Without a boundary React unmounts the
 * whole window, which on the transparent main window is a black, dead rectangle
 * with nothing in the log. This keeps a message and a way back on screen, and
 * records what threw.
 */
export class CrashScreen extends Component<Readonly<{ children: ReactNode }>, { crashed: boolean }> {
  override state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    log.error("ui: render crashed", {
      error: String(error),
      component: info.componentStack?.trim().split("\n").slice(0, 3).join(" < "),
    });
  }

  override render() {
    if (!this.state.crashed) return this.props.children;
    const { language } = useStore.getState().settings;
    return (
      <div
        data-tauri-drag-region
        className="flex h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center text-foreground"
      >
        <p className="text-sm font-semibold">{translate(language, "crash.title")}</p>
        <p className="text-xs text-muted-foreground">{translate(language, "crash.body")}</p>
        <Button size="sm" onClick={() => globalThis.location.reload()}>
          {translate(language, "crash.reload")}
        </Button>
      </div>
    );
  }
}
