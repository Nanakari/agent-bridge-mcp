import { ACTIVE_STATUSES, type DetailTab } from "../contracts/monitor.ts";
import type { BoardListItem, BoardListResult } from "../contracts/board.ts";
import { TransportError, type Transport } from "../transport/types.ts";
import type { MonitorStore } from "./store.ts";

export interface SchedulerOptions {
  activeOverviewMs?: number;
  idleOverviewMs?: number;
  activeTimelineMs?: number;
  catchupTimelineMs?: number;
  maxBackoffMs?: number;
  maxParallelReads?: number;
}

const MAX_QUEUED_WAITERS = 16;
const MAX_DELTA_DRAIN_PAGES = 10;

export class QueryScheduler {
  private transport: Transport;
  private store: MonitorStore;
  private opts: Required<SchedulerOptions>;
  private inFlight = new Map<string, Promise<unknown>>();
  private activeReads = 0;
  private activeGitReads = 0;
  private readWaiters: Array<{ grant: () => void; abort: (err: Error) => void }> = [];
  private gitWaiters: Array<{ grant: () => void; abort: (err: Error) => void }> = [];
  private timelineErrors = 0;
  private boardErrors = 0;
  private deliveryErrors = 0;
  private overviewTimer: ReturnType<typeof setTimeout> | null = null;
  private timelineTimer: ReturnType<typeof setTimeout> | null = null;
  private boardTimer: ReturnType<typeof setTimeout> | null = null;
  private deliveryTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private hidden = false;
  private lastGroupDirFetch = 0;

  constructor(transport: Transport, store: MonitorStore, opts: SchedulerOptions = {}) {
    this.transport = transport;
    this.store = store;
    this.opts = {
      activeOverviewMs: opts.activeOverviewMs ?? 1500,
      idleOverviewMs: opts.idleOverviewMs ?? 6000,
      activeTimelineMs: opts.activeTimelineMs ?? 1200,
      catchupTimelineMs: opts.catchupTimelineMs ?? 250,
      maxBackoffMs: opts.maxBackoffMs ?? 30_000,
      maxParallelReads: opts.maxParallelReads ?? 2,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.pollOverview();
  }

  stop(): void {
    this.running = false;
    if (this.overviewTimer) clearTimeout(this.overviewTimer);
    if (this.timelineTimer) clearTimeout(this.timelineTimer);
    if (this.boardTimer) clearTimeout(this.boardTimer);
    if (this.deliveryTimer) clearTimeout(this.deliveryTimer);
    this.overviewTimer = null;
    this.timelineTimer = null;
    this.boardTimer = null;
    this.deliveryTimer = null;
    // P2-N07: Reject and drain queued waiters when scheduler stops so stale queued reads never run post-stop!
    const stopErr = new TransportError("ABORTED", "调度器已停止");
    while (this.readWaiters.length > 0) {
      this.readWaiters.shift()?.abort(stopErr);
    }
    while (this.gitWaiters.length > 0) {
      this.gitWaiters.shift()?.abort(stopErr);
    }
  }

  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    if (hidden) {
      if (this.overviewTimer) clearTimeout(this.overviewTimer);
      if (this.timelineTimer) clearTimeout(this.timelineTimer);
      if (this.boardTimer) clearTimeout(this.boardTimer);
      if (this.deliveryTimer) clearTimeout(this.deliveryTimer);
      this.overviewTimer = null;
      this.timelineTimer = null;
      this.boardTimer = null;
      this.deliveryTimer = null;
      this.store.dispatch({ type: "SET_CONNECTION", patch: { syncStatus: "paused" } });
    } else if (this.running) {
      void this.pollOverview();
      this.scheduleTimeline(0);
      if (this.store.getState().navigation.tab === "board") this.scheduleBoard(0);
      if (this.store.getState().navigation.tab === "delivery") this.scheduleDelivery(0);
    }
  }

  private backoffDelay(baseMs: number, errorCount: number): number {
    if (errorCount <= 0) return baseMs;
    return Math.min(this.opts.maxBackoffMs, baseMs * Math.pow(2, Math.min(errorCount, 4)));
  }

  private releaseSlot(isGit: boolean): void {
    if (isGit) this.activeGitReads = Math.max(0, this.activeGitReads - 1);
    else this.activeReads = Math.max(0, this.activeReads - 1);
    const queue = isGit ? this.gitWaiters : this.readWaiters;
    const next = queue.shift();
    if (next) next.grant();
  }

  private runDedup<T>(
    key: string,
    fn: () => Promise<T>,
    { isGit = false, interactive = false } = {}
  ): Promise<T | null> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;

    const busy = isGit ? this.activeGitReads >= 1 : this.activeReads >= this.opts.maxParallelReads;
    if (!busy) {
      if (isGit) this.activeGitReads++;
      else this.activeReads++;
      const p = fn().finally(() => {
        this.inFlight.delete(key);
        this.releaseSlot(isGit);
      });
      this.inFlight.set(key, p);
      return p;
    }

    if (!interactive) return Promise.resolve(null);
    const queue = isGit ? this.gitWaiters : this.readWaiters;
    // P2-N06: Never silently drop interactive user requests when queue is full — fail explicitly with QUEUE_FULL!
    if (queue.length >= MAX_QUEUED_WAITERS) {
      return Promise.reject(
        new TransportError("QUEUE_FULL", "当前并发请求队列已满，请稍后重试", { retryable: true })
      );
    }

    let acquired = false;
    const p = new Promise<void>((resolve, reject) => {
      queue.push({
        grant: () => {
          acquired = true;
          if (isGit) this.activeGitReads++;
          else this.activeReads++;
          resolve();
        },
        abort: (err) => reject(err),
      });
    })
      .then(() => fn())
      .finally(() => {
        this.inFlight.delete(key);
        if (acquired) this.releaseSlot(isGit);
      });

    this.inFlight.set(key, p);
    return p;
  }

  private hasActiveJobs(): boolean {
    const st = this.store.getState();
    for (const id of st.jobOrder) {
      const j = st.jobsById.get(id);
      if (j && ACTIVE_STATUSES.has(j.status)) return true;
    }
    return false;
  }

  private scheduleOverview(): void {
    if (!this.running || this.hidden) return;
    if (this.overviewTimer) clearTimeout(this.overviewTimer);
    const st = this.store.getState();
    const base = this.hasActiveJobs() ? this.opts.activeOverviewMs : this.opts.idleOverviewMs;
    const delay = this.backoffDelay(base, st.connection.errorCount);
    this.overviewTimer = setTimeout(() => {
      void this.pollOverview();
    }, delay);
  }

  async pollOverview({
    append = false,
    cursor,
    interactive = false,
  }: { append?: boolean; cursor?: string; interactive?: boolean } = {}): Promise<void> {
    const st = this.store.getState();
    const scope = st.navigation.scope;
    const scopeEpoch = st.scopeEpoch;
    const key = `overview:${scopeEpoch}:${append ? cursor || "next" : "head"}`;
    const headLimit = append ? 30 : Math.min(100, Math.max(30, st.jobOrder.length));

    try {
      const snap = await this.runDedup(
        key,
        () =>
          this.transport.request("overview", {
            mode: "overview",
            ...(scope.kind === "group" && scope.groupId ? { group_id: scope.groupId } : {}),
            ...(scope.kind === "ungrouped" ? { ungrouped: true } : {}),
            ...(cursor ? { cursor } : {}),
            limit: headLimit,
          }),
        { interactive: interactive || append }
      );
      if (snap) {
        this.store.dispatch({ type: "APPLY_OVERVIEW", snapshot: snap, scopeEpoch, append });
      }
    } catch (err) {
      const curErr = this.store.getState().connection.errorCount + 1;
      this.store.dispatch({
        type: "SET_CONNECTION",
        patch: {
          syncStatus: curErr >= 2 ? "error" : "delayed",
          errorCount: curErr,
          lastError: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      if (!append) this.scheduleOverview();
    }
  }

  async fetchGroupDirectory({ force = false, query }: { force?: boolean; query?: string } = {}): Promise<void> {
    const now = Date.now();
    if (!force && !query && now - this.lastGroupDirFetch < 15_000 && this.store.getState().groupDirectory) {
      return;
    }
    const key = `groups:${query || ""}`;
    try {
      const res = await this.runDedup(
        key,
        () => this.transport.request("groups", { limit: 50, ...(query ? { query } : {}) }),
        { interactive: true }
      );
      if (res) {
        this.lastGroupDirFetch = Date.now();
        this.store.dispatch({ type: "APPLY_GROUP_DIRECTORY", directory: res });
      }
    } catch {}
  }

  scheduleTimeline(delayMs?: number): void {
    if (!this.running || this.hidden) return;
    if (this.timelineTimer) clearTimeout(this.timelineTimer);
    const st = this.store.getState();
    if (!st.navigation.drawerOpen || !st.navigation.selectedJobId || st.navigation.drawerTab !== "timeline") {
      return;
    }
    const jobId = st.navigation.selectedJobId;
    const job = st.jobsById.get(jobId);
    const evState = st.eventsByJob.get(jobId);
    const isActive = !job || ACTIVE_STATUSES.has(job.status);
    const hasMore = Boolean(evState?.hasMore);
    if (!isActive && !hasMore && evState) return;

    const baseWait =
      delayMs !== undefined
        ? delayMs
        : hasMore
          ? this.opts.catchupTimelineMs
          : this.opts.activeTimelineMs;
    const wait = this.backoffDelay(baseWait, this.timelineErrors);
    this.timelineTimer = setTimeout(() => {
      void this.fetchJobDetail(jobId, "timeline", { interactive: false });
    }, wait);
  }

  async fetchJobDetail(
    jobId: string,
    part: DetailTab,
    extra: { offset?: number; appendOutput?: boolean; force?: boolean; interactive?: boolean } = {}
  ): Promise<void> {
    const st = this.store.getState();
    const selectionEpoch = st.selectionEpoch;
    const interactive = extra.interactive !== false;

    if (part === "summary") {
      // P1-N09: Include selectionEpoch in dedup key so A->B->A never reuses a stale promise from epoch A1!
      const key = `detail:summary:${selectionEpoch}:${jobId}`;
      try {
        const res = await this.runDedup(
          key,
          () => this.transport.request("jobDetail", { job_id: jobId, part: "summary" }),
          { interactive }
        );
        if (res && res.part === "summary") {
          this.store.dispatch({
            type: "APPLY_JOB_SUMMARY",
            jobId,
            selectionEpoch,
            job: res.job,
            chain: res.chain,
            budgetUsage: res.budgetUsage,
          });
        }
      } catch (err) {
        // P2-R06: Surface interactive Summary errors (such as QUEUE_FULL) instead of silently swallowing them!
        if (interactive) {
          this.store.dispatch({
            type: "SET_CONNECTION",
            patch: { lastError: err instanceof Error ? err.message : String(err) },
          });
        }
      }
      return;
    }

    if (part === "timeline") {
      const prev = st.eventsByJob.get(jobId);
      const afterSeq = prev?.nextSeq || 0;
      const byteOffset = prev?.nextByteOffset || 0;
      const key = `detail:timeline:${selectionEpoch}:${jobId}:${afterSeq}`;
      try {
        const res = await this.runDedup(
          key,
          () =>
            this.transport.request("jobDetail", {
              job_id: jobId,
              part: "timeline",
              after_seq: afterSeq,
              ...(byteOffset > 0 ? { byte_offset: byteOffset } : {}),
              limit: 200,
            }),
          { interactive }
        );
        if (res && res.part === "timeline") {
          this.timelineErrors = 0;
          this.store.dispatch({
            type: "APPLY_JOB_EVENTS",
            jobId,
            selectionEpoch,
            events: res.events.events || [],
            nextSeq: res.events.nextSeq,
            nextByteOffset: res.events.nextByteOffset,
            hasMore: res.events.hasMore,
            eventsExpired: res.events.eventsExpired,
            overflowed: res.events.overflowed,
            droppedEventCount: res.events.droppedEventCount,
            error: null,
          });
        }
      } catch (err) {
        this.timelineErrors++;
        this.store.dispatch({
          type: "APPLY_JOB_EVENTS",
          jobId,
          selectionEpoch,
          events: [],
          nextSeq: afterSeq,
          nextByteOffset: byteOffset,
          hasMore: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.scheduleTimeline();
      }
      return;
    }

    if (part === "output") {
      const existing = st.resultsByJob.get(jobId);
      if (!extra.force && !extra.appendOutput && existing?.payload?.resultCommitted) {
        return;
      }
      const offset = extra.offset ?? 0;
      const key = `detail:output:${selectionEpoch}:${jobId}:${offset}`;
      try {
        const res = await this.runDedup(
          key,
          () => this.transport.request("jobDetail", { job_id: jobId, part: "output", offset, limit: 24000 }),
          { interactive }
        );
        if (res && res.part === "output") {
          this.store.dispatch({
            type: "APPLY_JOB_RESULT",
            jobId,
            selectionEpoch,
            payload: res.result,
            append: Boolean(extra.appendOutput),
            error: null,
          });
        }
      } catch (err) {
        this.store.dispatch({
          type: "APPLY_JOB_RESULT",
          jobId,
          selectionEpoch,
          payload: existing?.payload || null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (part === "diff") {
      const existing = st.diffsByJob.get(jobId);
      if (!extra.force && existing && Date.now() - existing.fetchedAt < 30_000) {
        return;
      }
      const key = `detail:diff:${selectionEpoch}:${jobId}`;
      try {
        const res = await this.runDedup(
          key,
          () => this.transport.request("jobDetail", { job_id: jobId, part: "diff" }),
          { isGit: true, interactive }
        );
        if (res && res.part === "diff") {
          this.store.dispatch({
            type: "APPLY_JOB_DIFF",
            jobId,
            selectionEpoch,
            payload: res.worktreeDiff,
            error: null,
          });
        }
      } catch (err) {
        this.store.dispatch({
          type: "APPLY_JOB_DIFF",
          jobId,
          selectionEpoch,
          payload: existing?.payload || null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  scheduleBoard(delayMs = 2600): void {
    if (!this.running || this.hidden) return;
    if (this.boardTimer) clearTimeout(this.boardTimer);
    if (this.store.getState().navigation.tab !== "board") return;
    const wait = this.backoffDelay(delayMs, this.boardErrors);
    this.boardTimer = setTimeout(() => {
      void this.pollBoard({
        mode: this.store.getState().board.watermark > 0 ? "delta" : "replace",
        interactive: false,
      });
    }, wait);
  }

  async pollBoard({
    mode = "replace",
    cursor,
    interactive = true,
  }: { mode?: "replace" | "append" | "delta"; cursor?: string; interactive?: boolean } = {}): Promise<void> {
    const st = this.store.getState();
    const scopeEpoch = st.scopeEpoch;
    const filterEpoch = st.boardFilterEpoch;
    const scope = st.navigation.scope;
    const f = st.board.filters;
    const baseReq = {
      ...(scope.kind === "group" && scope.groupId ? { group_id: scope.groupId } : {}),
      ...(f.from ? { from: f.from } : {}),
      ...(f.to ? { to: f.to } : {}),
      ...(f.status ? { status: f.status } : {}),
      ...(f.kind ? { kind: f.kind } : {}),
      ...(f.query ? { query: f.query } : {}),
      ...(f.includeArchived ? { include_archived: true } : {}),
    };
    const key = `board:${scopeEpoch}:${filterEpoch}:${mode}:${cursor || "head"}`;

    try {
      if (mode === "delta" && st.board.watermark > 0) {
        const afterSeq = st.board.watermark;
        const deltaResult = await this.runDedup(
          key,
          async () => {
            const itemsById = new Map<string, BoardListItem>();
            const removedSet = new Set<string>();
            let curCursor: string | undefined = undefined;
            let frozenWatermark = afterSeq;
            let pages = 0;
            let overflowed = false;

            while (pages < MAX_DELTA_DRAIN_PAGES) {
              const res: BoardListResult = await this.transport.request("boardList", {
                ...baseReq,
                after_seq: afterSeq,
                ...(pages > 0 && frozenWatermark > afterSeq ? { through_seq: frozenWatermark } : {}),
                ...(curCursor ? { cursor: curCursor } : {}),
                limit: 30,
              });
              if (pages === 0) {
                frozenWatermark = res.watermark;
              }
              for (const item of res.items || []) itemsById.set(item.id, item);
              for (const rid of res.removedIds || []) removedSet.add(rid);
              pages++;
              if (!res.hasMore || !res.nextCursor) {
                return {
                  overflowed: false,
                  items: [...itemsById.values()],
                  removedIds: [...removedSet],
                  watermark: frozenWatermark,
                };
              }
              curCursor = res.nextCursor;
            }
            overflowed = true;
            return { overflowed, items: [], removedIds: [], watermark: afterSeq };
          },
          { interactive }
        );

        if (deltaResult) {
          this.boardErrors = 0;
          if (deltaResult.overflowed) {
            await this.pollBoard({ mode: "replace", interactive });
            return;
          }
          const prevExpanded = this.store.getState().board.expandedIds;
          const prevDetails = this.store.getState().board.detailsById;
          const staleExpandedIds = deltaResult.items
            .filter((it) => {
              if (!prevExpanded.has(it.id)) return false;
              const cached = prevDetails.get(it.id);
              return cached && cached.item.revision !== it.revision;
            })
            .map((it) => it.id);

          this.store.dispatch({
            type: "APPLY_BOARD_LIST",
            items: deltaResult.items,
            removedIds: deltaResult.removedIds,
            watermark: deltaResult.watermark,
            nextCursor: null,
            hasMore: false,
            totalMatched: deltaResult.items.length,
            mode: "delta",
            scopeEpoch,
            filterEpoch,
          });
          for (const id of staleExpandedIds) {
            void this.fetchBoardDetail(id);
          }
        }
      } else {
        const baseWatermark = st.board.watermark;
        const mutationEpoch = st.board.listMutationEpoch;
        const res = await this.runDedup(
          key,
          () =>
            this.transport.request("boardList", {
              ...baseReq,
              ...(mode === "append" && cursor ? { cursor } : {}),
              limit: 30,
            }),
          { interactive: interactive || mode === "append" }
        );
        if (res) {
          this.boardErrors = 0;
          const prevExpanded = this.store.getState().board.expandedIds;
          const prevDetails = this.store.getState().board.detailsById;
          const staleExpandedIds = res.items
            .filter((it) => {
              if (!prevExpanded.has(it.id)) return false;
              const cached = prevDetails.get(it.id);
              return cached && cached.item.revision !== it.revision;
            })
            .map((it) => it.id);

          this.store.dispatch({
            type: "APPLY_BOARD_LIST",
            items: res.items,
            removedIds: res.removedIds,
            watermark: res.watermark,
            nextCursor: res.nextCursor,
            hasMore: res.hasMore,
            totalMatched: res.totalMatched,
            mode,
            scopeEpoch,
            filterEpoch,
            baseWatermark,
            mutationEpoch,
          });
          for (const id of staleExpandedIds) {
            void this.fetchBoardDetail(id);
          }
        }
      }
    } catch (err) {
      this.boardErrors++;
      this.store.dispatch({
        type: "SET_BOARD_ERROR",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (mode !== "append" && this.store.getState().navigation.tab === "board") {
        this.scheduleBoard(2600);
      }
    }
  }

  async fetchBoardDetail(id: string): Promise<void> {
    const st = this.store.getState();
    const scopeEpoch = st.scopeEpoch;
    const filterEpoch = st.boardFilterEpoch;
    const mutationEpoch = st.board.listMutationEpoch;
    const key = `boardRead:${scopeEpoch}:${filterEpoch}:${mutationEpoch}:${id}`;
    try {
      const res = await this.runDedup(
        key,
        () => this.transport.request("boardRead", { id }),
        { interactive: true }
      );
      if (res) {
        this.store.dispatch({
          type: "APPLY_BOARD_DETAIL",
          detail: res,
          scopeEpoch,
          filterEpoch,
          mutationEpoch,
        });
      }
    } catch (err) {
      this.store.dispatch({
        type: "SET_BOARD_ERROR",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async fetchGraphTimeline(extra: { rootJobId?: string; jobId?: string; forceLive?: boolean } = {}): Promise<void> {
    const st = this.store.getState();
    const scopeEpoch = st.scopeEpoch;
    const scope = st.navigation.scope;
    const key = `graph:${scopeEpoch}:${extra.rootJobId || ""}:${extra.jobId || ""}`;
    try {
      const res = await this.runDedup(
        key,
        () =>
          this.transport.request("graphTimeline", {
            ...(scope.kind === "group" && scope.groupId ? { group_id: scope.groupId } : {}),
            ...(extra.rootJobId ? { root_job_id: extra.rootJobId } : {}),
            ...(extra.jobId ? { job_id: extra.jobId } : {}),
            limit: 400,
          }),
        { interactive: true }
      );
      if (res) {
        if (extra.forceLive) {
          this.store.dispatch({
            type: "SET_REPLAY_STATE",
            patch: { replayMode: "live", frozenTotal: null, pendingNewCount: 0 },
          });
        }
        this.store.dispatch({ type: "APPLY_GRAPH_TIMELINE", payload: res, scopeEpoch });
      }
    } catch (err) {
      this.store.dispatch({
        type: "SET_GRAPH_ERROR",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  scheduleDelivery(delayMs = 5000): void {
    if (!this.running || this.hidden) return;
    if (this.deliveryTimer) clearTimeout(this.deliveryTimer);
    if (this.store.getState().navigation.tab !== "delivery") return;
    const wait = this.backoffDelay(delayMs, this.deliveryErrors);
    this.deliveryTimer = setTimeout(() => {
      void this.pollDelivery({ interactive: false });
    }, wait);
  }

  async pollDelivery({
    append = false,
    cursor,
    interactive = true,
  }: { append?: boolean; cursor?: string; interactive?: boolean } = {}): Promise<void> {
    const st = this.store.getState();
    const scopeEpoch = st.scopeEpoch;
    const filterEpoch = st.deliveryFilterEpoch;
    const scope = st.navigation.scope;
    const sf = st.delivery.statusFilter;
    const key = `delivery:${scopeEpoch}:${filterEpoch}:${sf}:${append ? cursor || "next" : "head"}`;
    try {
      const res = await this.runDedup(
        key,
        () =>
          this.transport.request("worktreeList", {
            ...(scope.kind === "group" && scope.groupId ? { group_id: scope.groupId } : {}),
            ...(scope.kind === "ungrouped" ? { ungrouped: true } : {}),
            ...(sf ? { status: sf } : {}),
            ...(append && cursor ? { cursor } : {}),
            limit: 50,
          }),
        { interactive: interactive || append }
      );
      if (res) {
        this.deliveryErrors = 0;
        this.store.dispatch({
          type: "APPLY_DELIVERY_LIST",
          items: res.items,
          counts: res.counts,
          policy: res.policy,
          nextCursor: res.nextCursor,
          hasMore: res.hasMore,
          append,
          scopeEpoch,
          filterEpoch,
        });
      }
    } catch (err) {
      this.deliveryErrors++;
      this.store.dispatch({
        type: "SET_DELIVERY_ERROR",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (!append && this.store.getState().navigation.tab === "delivery") {
        this.scheduleDelivery(5000);
      }
    }
  }
}
