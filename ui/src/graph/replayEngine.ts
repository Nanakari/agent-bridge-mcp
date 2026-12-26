import type { GraphTimelinePayload, ReplayEvent } from "../contracts/replay.ts";

export interface ReplayFrameState {
  position: number;
  total: number;
  currentEvent: ReplayEvent | null;
  seenJobStatus: Map<string, string>;
  activeAgentIds: Set<string>;
  activeCountByAgent: Map<string, number>;
  broadcastCounts: Map<string, number>;
  edgeCounts: Map<string, number>;
  pulseEdge: { from: string; to: string; kind: string } | null;
}

interface ReplayCheckpoint {
  index: number;
  seenJobStatus: Map<string, string>;
  jobAgentMap: Map<string, string>;
  broadcastCounts: Map<string, number>;
  edgeCounts: Map<string, number>;
}

const CHECKPOINT_STEP = 50;
const KNOWN_TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
]);
const ACTIVE_REPLAY_STATUSES = new Set(["queued", "running", "cancelling", "cancel_failed"]);

function applyEventMut(
  ev: ReplayEvent,
  seenJobStatus: Map<string, string>,
  jobAgentMap: Map<string, string>,
  broadcastCounts: Map<string, number>,
  edgeCounts: Map<string, number>
): void {
  if (ev.source === "job" && ev.jobId) {
    if (ev.kind === "submitted" || ev.kind === "resumed") {
      seenJobStatus.set(ev.jobId, ev.status || "queued");
      if (ev.to) jobAgentMap.set(ev.jobId, ev.to);
      if (ev.from && ev.to && ev.from !== ev.to) {
        const k = `delegate:${ev.from}->${ev.to}`;
        edgeCounts.set(k, (edgeCounts.get(k) || 0) + 1);
      }
    } else if (ev.kind === "started") {
      seenJobStatus.set(ev.jobId, ev.status || "running");
      if (ev.from) jobAgentMap.set(ev.jobId, ev.from);
    } else if (ev.kind === "finished") {
      if (ev.status) {
        seenJobStatus.set(ev.jobId, ev.status);
      } else {
        // P1-13: Only accept explicit known terminal statuses in legacy label suffix; never misparse arbitrary parentheses!
        const m = /[（(]([^）)]+)[）)]$/.exec(ev.label || "");
        const candidate = m ? m[1].trim() : "";
        seenJobStatus.set(ev.jobId, KNOWN_TERMINAL_STATUSES.has(candidate) ? candidate : "unknown");
      }
      if (ev.from) jobAgentMap.set(ev.jobId, ev.from);
    }
  } else if (ev.source === "board") {
    if (ev.kind === "posted" || ev.kind === "reassigned" || ev.kind === "snapshot") {
      if (ev.to === "all") {
        if ((ev.kind === "posted" || ev.kind === "snapshot") && ev.from) {
          broadcastCounts.set(ev.from, (broadcastCounts.get(ev.from) || 0) + 1);
        }
      } else if (ev.from && ev.to && ev.from !== ev.to) {
        const k = `board_handoff:${ev.from}->${ev.to}`;
        edgeCounts.set(k, (edgeCounts.get(k) || 0) + 1);
      }
    }
  }
}

export class ReplayIndex {
  private events: ReplayEvent[];
  private checkpoints: ReplayCheckpoint[] = [];

  constructor(events: ReplayEvent[]) {
    this.events = events;
    const seenJobStatus = new Map<string, string>();
    const jobAgentMap = new Map<string, string>();
    const broadcastCounts = new Map<string, number>();
    const edgeCounts = new Map<string, number>();
    for (let i = 0; i < events.length; i++) {
      applyEventMut(events[i], seenJobStatus, jobAgentMap, broadcastCounts, edgeCounts);
      if ((i + 1) % CHECKPOINT_STEP === 0) {
        this.checkpoints.push({
          index: i + 1,
          seenJobStatus: new Map(seenJobStatus),
          jobAgentMap: new Map(jobAgentMap),
          broadcastCounts: new Map(broadcastCounts),
          edgeCounts: new Map(edgeCounts),
        });
      }
    }
  }

  at(position: number): ReplayFrameState {
    const total = this.events.length;
    const clamped = Math.max(0, Math.min(total, Math.floor(position)));
    let startIdx = 0;
    let seenJobStatus = new Map<string, string>();
    let jobAgentMap = new Map<string, string>();
    let broadcastCounts = new Map<string, number>();
    let edgeCounts = new Map<string, number>();

    for (let c = this.checkpoints.length - 1; c >= 0; c--) {
      if (this.checkpoints[c].index <= clamped) {
        startIdx = this.checkpoints[c].index;
        seenJobStatus = new Map(this.checkpoints[c].seenJobStatus);
        jobAgentMap = new Map(this.checkpoints[c].jobAgentMap);
        broadcastCounts = new Map(this.checkpoints[c].broadcastCounts);
        edgeCounts = new Map(this.checkpoints[c].edgeCounts);
        break;
      }
    }
    for (let i = startIdx; i < clamped; i++) {
      applyEventMut(this.events[i], seenJobStatus, jobAgentMap, broadcastCounts, edgeCounts);
    }

    // P2-N12: Compute agent active counts strictly from events seen up to `clamped` (never leak future active state!)
    const activeCountByAgent = new Map<string, number>();
    for (const [jid, st] of seenJobStatus.entries()) {
      if (ACTIVE_REPLAY_STATUSES.has(st)) {
        const ag = jobAgentMap.get(jid);
        if (ag) activeCountByAgent.set(ag, (activeCountByAgent.get(ag) || 0) + 1);
      }
    }

    const currentEvent = clamped > 0 ? this.events[clamped - 1] : null;
    const activeAgentIds = new Set<string>();
    if (currentEvent?.from) activeAgentIds.add(currentEvent.from);
    if (currentEvent?.to && currentEvent.to !== "all") activeAgentIds.add(currentEvent.to);

    // P2-N11: Only trigger edge pulse for events that actually generate a factual edge!
    let pulseEdge: { from: string; to: string; kind: string } | null = null;
    if (
      currentEvent?.from &&
      currentEvent?.to &&
      currentEvent.to !== "all" &&
      currentEvent.from !== currentEvent.to
    ) {
      if (currentEvent.source === "job" && (currentEvent.kind === "submitted" || currentEvent.kind === "resumed")) {
        pulseEdge = { from: currentEvent.from, to: currentEvent.to, kind: "delegate" };
      } else if (
        currentEvent.source === "board" &&
        (currentEvent.kind === "posted" || currentEvent.kind === "reassigned" || currentEvent.kind === "snapshot")
      ) {
        pulseEdge = { from: currentEvent.from, to: currentEvent.to, kind: "board_handoff" };
      }
    }

    return {
      position: clamped,
      total,
      currentEvent,
      seenJobStatus,
      activeAgentIds,
      activeCountByAgent,
      broadcastCounts,
      edgeCounts,
      pulseEdge,
    };
  }
}

export function findEventIndexForBoardItem(payload: GraphTimelinePayload | null, boardItemId: string): number | null {
  if (!payload) return null;
  for (let i = payload.events.length - 1; i >= 0; i--) {
    if (payload.events[i].boardItemId === boardItemId) return i + 1;
  }
  return null;
}

export function findEventIndexForJob(payload: GraphTimelinePayload | null, jobId: string): number | null {
  if (!payload) return null;
  for (let i = payload.events.length - 1; i >= 0; i--) {
    if (payload.events[i].jobId === jobId) return i + 1;
  }
  return null;
}

export function computeAgentLayout(agentIds: string[], width: number, height: number): Map<string, { x: number; y: number }> {
  const sorted = [...agentIds].sort();
  const pos = new Map<string, { x: number; y: number }>();
  const n = sorted.length;
  if (n === 0) return pos;
  const cx = width / 2;
  const cy = height / 2;
  if (n === 1) {
    pos.set(sorted[0], { x: cx, y: cy });
    return pos;
  }
  // Place coordinator/antigravity near top center if present for intuitive hierarchy
  const agyIdx = sorted.indexOf("antigravity");
  if (agyIdx > 0) {
    sorted.splice(agyIdx, 1);
    sorted.unshift("antigravity");
  }
  const rx = Math.max(80, width * 0.34);
  const ry = Math.max(68, height * 0.34);
  for (let i = 0; i < n; i++) {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / n;
    pos.set(sorted[i], {
      x: Math.round(cx + rx * Math.cos(angle)),
      y: Math.round(cy + ry * Math.sin(angle)),
    });
  }
  return pos;
}
