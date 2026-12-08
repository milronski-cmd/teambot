import { memo, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openFence, splitMarkdownBlocks } from "../lib/markdown-stream-blocks.ts";
import { cn } from "../lib/cn.ts";

const Block = memo(function Block({ source }: { source: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" /> }}
    >
      {source}
    </ReactMarkdown>
  );
});

/**
 * Markdown for chat replies. While a reply streams, it is cut into blocks so finished blocks keep their rendering
 * (memoised by source) and only the last block is parsed again; an unfinished code fence is drawn as plain code.
 */
export function Markdown({ text, streaming = false, className }: { text: string; streaming?: boolean; className?: string }) {
  const blocks = useMemo(() => (streaming ? (splitMarkdownBlocks(text) ?? [text]) : [text]), [text, streaming]);
  return (
    <div className={cn("prose-chat text-sm text-ink", className)}>
      {blocks.map((block, i) => {
        const last = i === blocks.length - 1;
        const fence = streaming && last ? openFence(block) : null;
        if (fence) {
          return (
            <pre key={i}>
              <code>{fence.code}</code>
            </pre>
          );
        }
        return <Block key={i} source={block} />;
      })}
    </div>
  );
}
