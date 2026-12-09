import type { Frame } from "@teambot/contracts";

export const MJPEG_BOUNDARY = "tbframe";

/**
 * multipart/x-mixed-replace response of JPEG frames, usable directly as <img src>. The source gets a signal that
 * aborts when the client goes away, the engine shuts down or the response is cancelled; watching never starts a
 * computer (that is the ComputerService's rule), so an idle source simply ends.
 */
export function mjpegResponse(
  source: (signal: AbortSignal) => AsyncIterable<Frame>,
  opts: { signals?: (AbortSignal | undefined)[]; onClose?: () => void } = {},
): Response {
  const abort = new AbortController();
  const stops = (opts.signals ?? []).filter((s): s is AbortSignal => s !== undefined);
  const onStop = () => abort.abort();
  for (const s of stops) {
    if (s.aborted) abort.abort();
    else s.addEventListener("abort", onStop, { once: true });
  }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    abort.abort();
    for (const s of stops) s.removeEventListener("abort", onStop);
    opts.onClose?.();
  };
  const encoder = new TextEncoder();
  // Asked before the response starts, so a refusal (unknown agent or login, no station) is an HTTP error, not a
  // 200 that breaks off.
  let frames: AsyncIterable<Frame>;
  try {
    frames = source(abort.signal);
  } catch (err) {
    close();
    throw err;
  }
  let iterator: AsyncIterator<Frame> | undefined;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        iterator ??= frames[Symbol.asyncIterator]();
        const next = abort.signal.aborted ? { done: true as const, value: undefined } : await iterator.next();
        if (next.done || abort.signal.aborted) {
          close();
          controller.close();
          return;
        }
        const f = next.value;
        controller.enqueue(encoder.encode(`--${MJPEG_BOUNDARY}\r\nContent-Type: ${f.mime}\r\nContent-Length: ${f.data.byteLength}\r\n\r\n`));
        controller.enqueue(f.data);
        controller.enqueue(encoder.encode("\r\n"));
      } catch (err) {
        close();
        if (abort.signal.aborted) controller.close();
        else controller.error(err);
      }
    },
    async cancel() {
      close();
      await iterator?.return?.();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
