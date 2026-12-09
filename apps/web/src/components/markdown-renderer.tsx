import { memo, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { openFence, splitMarkdownBlocks } from "../lib/markdown-stream-blocks.ts";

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
 * While a reply streams, it is cut into blocks so finished blocks keep their rendering (memoised by source) and only
 * the last block is parsed again; an unfinished code fence is drawn as plain code.
 */
export default function MarkdownRenderer({ text, streaming }: { text: string; streaming: boolean }) {
  const blocks = useMemo(() => (streaming ? (splitMarkdownBlocks(text) ?? [text]) : [text]), [text, streaming]);
  return (
    <>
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
    </>
  );
}
