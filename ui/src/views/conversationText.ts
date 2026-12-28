import type { JobEventItem } from "../contracts/monitor.ts";

export function conversationEvents(events: JobEventItem[]) {
  const byItem = new Map<string, number>();
  const visible: JobEventItem[] = [];
  for (const event of events) {
    const action = event.kind === "command" || event.kind === "tool_call" || event.kind === "tool_result";
    if (action && event.itemId) {
      const index = byItem.get(event.itemId);
      if (index !== undefined) {
        const start = visible[index];
        visible[index] = { ...event, title: start.title, kind: start.kind };
        continue;
      }
      byItem.set(event.itemId, visible.length);
    }
    // Antigravity can send an adjacent start/result pair without a tool-call ID.
    const previous = visible.at(-1);
    if (event.source === "antigravity" && event.kind === "tool_result" && !event.itemId &&
      previous?.source === event.source && previous.kind === "tool_call" && !previous.itemId &&
      previous.title === event.title && previous.status === "ACTIVE" && event.status === "DONE" &&
      event.seq === previous.seq + 1) {
      visible[visible.length - 1] = { ...event, kind: previous.kind };
      continue;
    }
    visible.push(event);
  }
  return visible;
}

export function commandLabel(title: string) {
  // Keep the full event in the workbench, but omit the local CLI installation path here.
  return title.replace(/^(\$\s+)"[^"\r\n]*[\\/]([^"\\/\r\n]+\.exe)"/i, "$1$2");
}

export function replyParts(text: string) {
  const parts: { kind: "text" | "code" | "strong" | "file"; value: string }[] = [];
  const inline = /\x60([^\x60\r\n]{1,256})\x60|\*\*([^*\r\n]{1,200})\*\*|\[([^\]\r\n]{1,160})\]\(file:\/\/[^)\r\n]{1,1024}\)/g;
  let offset = 0;
  for (const match of text.matchAll(inline)) {
    const index = match.index ?? 0;
    if (index > offset) parts.push({ kind: "text", value: text.slice(offset, index) });
    if (match[1]) parts.push({ kind: "code", value: match[1] });
    else if (match[2]) parts.push({ kind: "strong", value: match[2] });
    else parts.push({ kind: "file", value: match[3] });
    offset = index + match[0].length;
  }
  if (offset < text.length) parts.push({ kind: "text", value: text.slice(offset) });
  return parts;
}
