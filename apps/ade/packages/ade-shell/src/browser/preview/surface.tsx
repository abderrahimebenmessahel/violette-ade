/**
 * WebContentsView host region for the Browser tab.
 *
 * Measures the host element's DOM rect in app-renderer CSS pixels relative to
 * the window content area and reports it to main via `showSurface` (hide via
 * `hideSurface` when the tab/panel is hidden, the window blurs, the document
 * is hidden, or the task switches). The view is native and floats above the
 * renderer, so it is only shown while this region is actually visible.
 */
import * as React from "react";
import type { PreviewRect } from "../../common/preview-attachment";
import type { PreviewUiController } from "./controller";

export interface SurfaceLike {
  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

export interface SurfaceViewport {
  width: number;
  height: number;
}

/** Clamp a DOM rect to the window viewport; null when it has no visible area. */
export function measureSurfaceBounds(
  element: SurfaceLike,
  viewport?: SurfaceViewport,
): PreviewRect | null {
  const rect = element.getBoundingClientRect();
  const viewportWidth =
    viewport?.width ??
    (typeof window !== "undefined" && Number.isFinite(window.innerWidth)
      ? window.innerWidth
      : rect.right);
  const viewportHeight =
    viewport?.height ??
    (typeof window !== "undefined" && Number.isFinite(window.innerHeight)
      ? window.innerHeight
      : rect.bottom);
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.right) ||
    !Number.isFinite(rect.bottom)
  ) {
    return null;
  }
  const left = Math.max(0, Math.floor(Math.min(rect.left, viewportWidth)));
  const top = Math.max(0, Math.floor(Math.min(rect.top, viewportHeight)));
  const right = Math.max(0, Math.floor(Math.min(rect.right, viewportWidth)));
  const bottom = Math.max(0, Math.floor(Math.min(rect.bottom, viewportHeight)));
  const width = right - left;
  const height = bottom - top;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 1 ||
    height < 1 ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth < 1 ||
    viewportHeight < 1
  ) {
    return null;
  }
  return { x: left, y: top, width, height };
}

export interface PreviewSurfaceHostProps {
  controller: PreviewUiController;
  taskId: string;
  visible: boolean;
}

export const PreviewSurfaceHost: React.FC<PreviewSurfaceHostProps> = ({
  controller,
  taskId,
  visible,
}) => {
  const ref = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!visible) return undefined;
    let disposed = false;
    let frame: number | null = null;
    const report = (): void => {
      if (disposed) return;
      const node = ref.current;
      if (node !== null && typeof window !== "undefined") {
        const bounds = measureSurfaceBounds(node);
        controller.reportSurface(taskId, {
          visible: bounds !== null,
          bounds,
        });
      }
      frame = requestAnimationFrame(report);
    };
    frame = requestAnimationFrame(report);
    const onResize = (): void => {
      if (disposed) return;
      const node = ref.current;
      if (node === null || typeof window === "undefined") return;
      const bounds = measureSurfaceBounds(node);
      controller.reportSurface(taskId, { visible: bounds !== null, bounds });
    };
    window.addEventListener("resize", onResize);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && ref.current !== null) {
      observer = new ResizeObserver(onResize);
      observer.observe(ref.current);
    }
    onResize();
    return () => {
      disposed = true;
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
      controller.reportSurface(taskId, { visible: false });
    };
  }, [controller, taskId, visible]);

  React.useEffect(() => {
    if (!visible) return undefined;
    const onFocusChange = (): void => {
      controller.setWindowFocused(
        typeof document === "undefined" ? true : document.hasFocus(),
      );
    };
    const onVisibilityChange = (): void => {
      controller.setDocumentHidden(
        typeof document !== "undefined" && document.visibilityState === "hidden",
      );
    };
    window.addEventListener("focus", onFocusChange);
    window.addEventListener("blur", onFocusChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    onFocusChange();
    onVisibilityChange();
    return () => {
      window.removeEventListener("focus", onFocusChange);
      window.removeEventListener("blur", onFocusChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      controller.setWindowFocused(true);
      controller.setDocumentHidden(false);
    };
  }, [controller, taskId, visible]);

  return (
    <div
      ref={ref}
      data-testid="preview-surface"
      data-task-id={taskId}
      style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
    />
  );
};
