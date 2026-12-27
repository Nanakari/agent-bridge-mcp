export type BoardStatus = "open" | "in_progress" | "blocked" | "done";
export type BoardKind = "task" | "handoff" | "review" | "report" | "note";

export interface BoardComment {
  author: string;
  text: string;
  createdAt: string;
}

export interface BoardEventRecord {
  seq: number;
  itemId: string;
  itemRevision: number;
  eventKind: string;
  actor: string | null;
  recipient: string | null;
  itemStatus: string | null;
  linkedJobId: string | null;
  commentIndex: number | null;
  createdAt: string;
  historical: boolean;
}

export interface BoardListItem {
  id: string;
  revision: number;
  firstSeq: number;
  latestSeq: number;
  historicalOnly: boolean;
  title: string;
  kind: BoardKind;
  status: BoardStatus;
  from: string;
  to: string;
  workspace: string;
  worktreePath?: string;
  linkedJobId?: string;
  claimedBy?: string;
  claimedAt?: string | null;
  tags: string[];
  commentCount: number;
  preview: string;
  linkedGroups: string[];
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
}

export interface BoardFullItem extends Omit<BoardListItem, "commentCount" | "preview" | "linkedGroups"> {
  content: string;
  comments: BoardComment[];
}

export interface BoardListRequest {
  group_id?: string;
  ungrouped?: boolean;
  project_key?: string;
  from?: string;
  to?: string;
  status?: BoardStatus;
  kind?: BoardKind;
  workspace?: string;
  query?: string;
  include_archived?: boolean;
  after_seq?: number;
  through_seq?: number;
  scope_signature?: string;
  cursor?: string;
  limit?: number;
}

export interface BoardListResult {
  items: BoardListItem[];
  removedIds?: string[];
  nextCursor: string | null;
  hasMore: boolean;
  watermark: number;
  totalMatched: number;
  scopeSignature?: string;
  scopeChanged?: boolean;
}

export interface BoardReadResult {
  item: BoardFullItem;
  events: BoardEventRecord[];
  linkedJobs: Array<{
    jobId: string;
    groupId: string | null;
    target: string;
    status: string;
    attempt: number;
    createdAt: string;
  }>;
}

export interface BoardPostRequest {
  title: string;
  content: string;
  to?: string;
  kind?: BoardKind;
  tags?: string[];
  workspace?: string;
  job_id?: string;
  request_key: string;
}

export interface BoardPostResult {
  ok: true;
  deduplicated: boolean;
  item: BoardFullItem;
}

export interface BoardUpdateRequest {
  id: string;
  expected_revision: number;
  comment?: string;
  status?: BoardStatus;
  to?: string;
  claim?: boolean;
  release_claim?: boolean;
}

export interface BoardUpdateResult {
  ok: true;
  item: BoardFullItem;
}

export function boardKindLabel(kind: string): string {
  const map: Record<string, string> = {
    task: "任务",
    handoff: "交接",
    review: "评审",
    report: "报告",
    note: "笔记",
  };
  return map[kind] || kind;
}

export function boardStatusLabel(status: string): string {
  const map: Record<string, string> = {
    open: "待处理",
    in_progress: "进行中",
    blocked: "受阻",
    done: "已验收",
  };
  return map[status] || status;
}
