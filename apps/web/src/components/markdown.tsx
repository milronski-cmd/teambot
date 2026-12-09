import { lazy, Suspense } from "react";
import { cn } from "../lib/cn.ts";

const MarkdownRenderer = lazy(() => import("./markdown-renderer.tsx"));

/** Markdown for chat replies and skill bodies. The renderer loads on first use; until then the text shows as is. */
export function Markdown({ text, streaming = false, className }: { text: string; streaming?: boolean; className?: string }) {
  return (
    <div className={cn("prose-chat text-base text-ink", className)}>
      <Suspense fallback={<p className="whitespace-pre-wrap">{text}</p>}>
        <MarkdownRenderer text={text} streaming={streaming} />
      </Suspense>
    </div>
  );
}
