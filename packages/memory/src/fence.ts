import type { MemoryItem } from "@teambot/contracts";

/** Memories taken from web pages: shown to agents only inside an untrusted fence (contextFor and memory_search). */
export const isWebSourced = (item: MemoryItem): boolean => item.source.kind === "web";

/**
 * Removes tags that open or close the blocks memory text is shown in (<memory-recall>, <memory-snapshot>,
 * <untrusted-memory>), so stored text can never end its own fence and pose as instructions.
 */
export const neutralizeTags = (text: string): string => text.replace(/<\s*\/?\s*(?:memory-[a-z-]*|untrusted-[a-z-]*)\b[^>]*>/gi, "");
