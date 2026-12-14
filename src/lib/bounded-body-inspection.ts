import { createParser } from "eventsource-parser";

// Limits apply to inspection, not forwarding. Reuse storage and skip an oversized
// SSE frame until its next blank line so later usage/terminal frames still count.
const INSPECTION_LIMIT = 2 * 1024 * 1024;

export class InspectionBuffer {
  private bytes = new Uint8Array(0);
  private length = 0;
  private overflow = false;

  append(chunk: Uint8Array): void {
    if (this.overflow || chunk.length === 0) return;
    const needed = this.length + chunk.length;
    if (needed > INSPECTION_LIMIT) {
      this.overflow = true;
      this.bytes = new Uint8Array(0);
      this.length = 0;
      return;
    }
    if (needed > this.bytes.length) {
      const bytes = new Uint8Array(Math.min(INSPECTION_LIMIT, Math.max(1024, needed, 2 * this.bytes.length)));
      bytes.set(this.bytes.subarray(0, this.length));
      this.bytes = bytes;
    }
    this.bytes.set(chunk, this.length);
    this.length = needed;
  }

  text(decoder: TextDecoder): string | undefined {
    return this.overflow ? undefined : decoder.decode(this.bytes.subarray(0, this.length));
  }

  reset(): void {
    this.length = 0;
    this.overflow = false;
  }
}

/** Frame SSE before parsing, bounding complete single-chunk and fragmented frames alike. */
export function boundedEvents(onEvent: (event: string, data: string) => void, onDiscard: () => void) {
  const buffer = new InspectionBuffer();
  const parser = createParser({ onEvent: ({ event, data }) => onEvent(event ?? "", data) });
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const lf = Uint8Array.of(10);
  let lineHasBytes = false;
  let afterCR = false;
  let firstFrame = true;
  return (chunk: Uint8Array) => {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (afterCR) {
        afterCR = false;
        if (byte === 10) {
          start = i + 1;
          continue;
        }
      }
      if (byte !== 10 && byte !== 13) continue;
      if (i > start || lineHasBytes) {
        buffer.append(chunk.subarray(start, i));
        buffer.append(lf);
      } else {
        const frame = buffer.text(decoder);
        if (frame === undefined) onDiscard();
        // A UTF-8 BOM is special only at the start of the original stream.
        else parser.feed((firstFrame ? frame.replace(/^\uFEFF/, "") : frame) + "\n");
        buffer.reset();
        firstFrame = false;
      }
      lineHasBytes = false;
      afterCR = byte === 13;
      start = i + 1;
    }
    if (start < chunk.length) {
      buffer.append(chunk.subarray(start));
      lineHasBytes = true;
    }
    // As in EventSource, EOF without a blank line does not dispatch an event.
  };
}
