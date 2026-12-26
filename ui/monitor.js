import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const ACTIVE_STATUSES = new Set(["queued", "running", "cancelling", "cancel_failed"]);
const MAX_CACHED_JOBS = 20;
const TOGGLE_AUX_PANE_RESULT_SCHEMA = z.object({ isError: z.boolean().optional() }).passthrough();

function lruSet(map, key, val, max = MAX_CACHED_JOBS, onEvict = null) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
    if (onEvict) onEvict(oldest);
  }
}

function evictExpandedForJob(jobId) {
  const prefix = `${jobId}:`;
  for (const k of state.expandedEvents) {
    if (k.startsWith(prefix)) state.expandedEvents.delete(k);
  }
}

function toSafeFileUri(absPath) {
  const norm = String(absPath || "").replace(/\\/g, "/");
  const isWindowsDrive = /^[A-Za-z]:\//.test(norm);
  const segments = norm.split("/").map((seg, idx) => {
    if (isWindowsDrive && idx === 0) return seg; // keep C: unencoded
    return encodeURIComponent(seg);
  });
  const encoded = segments.join("/");
  return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

const state = {
  jobs: [],
  groups: new Map(),
  collapsed: new Set(),
  selectedJobId: null,
  manualSelection: false,
  filter: "all",
  tab: "timeline",
  eventsByJob: new Map(),
  nextSeqByJob: new Map(),
  byteOffsetByJob: new Map(),
  expandedEvents: new Set(),
  resultByJob: new Map(),
  diffByJob: new Map(),
  diffDirtyJobs: new Set(),
  lastStatusByJob: new Map(),
  snapshotErrorsByJob: new Map(),
  hasMoreEventsByJob: new Map(),
  showResumeBox: false,
  resumePromptByJob: new Map(),
  resumeTimeoutByJob: new Map(),
  busyAction: false,
  toast: null,
  toastTimer: null,
  connected: false,
  hostCaps: {},
  lastError: null,
  pollTimer: null,
  polling: false,
  pendingPoll: null,
  isComposing: false,
  deferredRender: false,
};

const DEFAULT_RESUME_PROMPT = "请接着上次中断的进度继续完成剩余任务。";

function jobHasWorktree(job) {
  return Boolean(
    job?.hasWorktree ||
      (job?.meta?.worktree?.path && !job?.meta?.worktree?.cleaned)
  );
}

function getResumePromptForJob(jobId) {
  if (!jobId) return DEFAULT_RESUME_PROMPT;
  return state.resumePromptByJob.has(jobId)
    ? state.resumePromptByJob.get(jobId)
    : DEFAULT_RESUME_PROMPT;
}

function getResumeTimeoutForJob(job) {
  if (!job?.jobId) return 600;
  if (state.resumeTimeoutByJob.has(job.jobId)) {
    return state.resumeTimeoutByJob.get(job.jobId);
  }
  const orig = Number(job.paramsSummary?.timeout_sec || 600);
  if (job.status === "timed_out") {
    return Math.min(1800, Math.max(600, orig * 2));
  }
  return Math.max(5, Math.min(1800, orig || 600));
}

function reconcileTabForSelection() {
  const sel = getSelectedJob();
  if (state.tab === "diff" && !jobHasWorktree(sel)) {
    state.tab = "timeline";
  }
}

const app = new App({ name: "Agent Bridge Monitor", version: "1.9.0" }, {});

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtDuration(ms) {
  const n = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (n < 60) return `${n}s`;
  const m = Math.floor(n / 60);
  const s = n % 60;
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function fmtClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toTimeString().slice(0, 8);
}

function fmtTokens(usage) {
  const n = (value) => (value == null ? "未知" : value.toLocaleString());
  if (!usage || usage.source === "unknown") return "Token 未知";
  const { inputTokens, outputTokens, totalTokens } = usage;
  const parts = [];
  if (totalTokens != null) parts.push(`${n(totalTokens)} tok`);
  if (inputTokens != null || outputTokens != null) parts.push(`入 ${n(inputTokens)} / 出 ${n(outputTokens)}`);
  return parts.join(" · ") || "Token 未知";
}

function groupLine(group) {
  const { usage, jobCount, activeCount, completedCount, cumulativeMs, wallClockMs } = group;
  return `${jobCount} 项 · ${activeCount} 活跃 · ${completedCount} 终态 · 墙钟 ${fmtDuration(wallClockMs)} · 累计 ${fmtDuration(cumulativeMs)} · 已知用量 ${fmtTokens(usage.knownTotals)} · 实报 ${usage.reportedJobCount} / 估算 ${usage.estimatedJobCount} / 未知 ${usage.unknownJobCount}`;
}

function jobCard(j, selected) {
  const isSel = selected && selected.jobId === j.jobId;
  const stepPreview =
    j.progress?.lastEventTitle ||
    (j.status === "succeeded"
      ? `输出 ${Number(j.totalChars || 0).toLocaleString()} 字符`
      : statusLabel(j.status));
  return `
    <button class="job-card ${isSel ? "selected" : ""}" data-select-job="${esc(j.jobId)}">
      <div class="job-card-top">
        <span class="job-target">
          <span class="dot dot-${esc(j.status)}"></span>
          <span>${esc(j.target)}</span>
        </span>
        <span class="badge">${esc(fmtDuration(j.elapsedMs))}</span>
      </div>
      <div class="job-meta-row">
        <span>${esc(j.meta?.model || j.paramsSummary?.model || j.origin || "")}</span>
        <span>${Number(j.eventCount || 0) ? `${Number(j.eventCount || 0)} 步` : statusLabel(j.status)}</span>
      </div>
      <div class="job-step-preview" title="${esc(stepPreview)}">${esc(stepPreview)}</div>
    </button>
  `;
}

function renderGroups(jobs, selected) {
  const sections = new Map();
  for (const job of jobs) {
    const id = job.groupId || "";
    if (!sections.has(id)) sections.set(id, []);
    sections.get(id).push(job);
  }
  return [...sections].map(([id, members]) => {
    const group = state.groups.get(id);
    const open = !state.collapsed.has(id);
    return `<section class="job-group">
      <button class="group-toggle" data-group="${esc(id)}" aria-expanded="${open}">
        <strong>${open ? "▾" : "▸"} ${esc(id || "未分组")}</strong>
        <span>${group ? esc(groupLine(group)) : `${members.length} 项`}</span>
      </button>
      ${open ? members.map(j => jobCard(j, selected)).join("") : ""}
    </section>`;
  }).join("");
}

function renderSummary(job) {
  const group = state.groups.get(job.groupId);
  const summary = job.summary;
  const budget = group?.budget;
  const limit = budget?.maxGroupWallClockSec ? ` · 限额 ${budget.maxGroupJobs} 项 / 墙钟 ${budget.maxGroupWallClockSec}s / 累计 ${budget.maxCumulativeExecutionSec}s` : "";
  const warnings = new Set(summary?.warnings || []);
  if (job.baseline?.warning) warnings.add(job.baseline.warning);
  return `<div class="job-summary">
    ${group ? `<div><b>${esc(group.groupId)}</b> · ${esc(groupLine(group) + limit)}</div>` : ""}
    ${summary ? `<div>变更文件 ${summary.changedFiles ?? "未知"} · 验证 ${esc(summary.verification.status)} · 交付 ${esc(summary.delivery.status)} · 下一步 ${esc(summary.nextAction)}</div>` : ""}
    ${job.baseline ? `<div>基线 ${esc(job.baseline.baseCommit?.slice(0, 10) || "未知")} · 主仓库 ${job.baseline.targetDirty === true ? "有未提交改动" : job.baseline.targetDirty === false ? "干净" : "未知"}</div>` : ""}
    ${[...warnings].map(w => `<div class="summary-warning">⚠ ${esc(w)}</div>`).join("")}
  </div>`;
}

function statusLabel(status) {
  const map = {
    queued: "排队中",
    running: "运行中",
    cancelling: "取消中",
    succeeded: "已完成",
    failed: "失败",
    timed_out: "已超时",
    cancelled: "已取消",
    cancel_failed: "取消异常",
    interrupted: "已中断",
  };
  return map[status] || status;
}

function badgeClass(status) {
  if (status === "succeeded") return "badge-ok";
  if (status === "running" || status === "queued") return "badge-run";
  if (status === "timed_out" || status === "cancelling") return "badge-warn";
  if (status === "failed" || status === "cancel_failed" || status === "interrupted") return "badge-err";
  return "";
}

function kindLabel(kind) {
  const map = {
    reasoning: "思考",
    command: "命令",
    tool_call: "工具调用",
    tool_result: "工具返回",
    file_change: "文件变更",
    message: "回复",
    usage: "用量",
    status: "状态",
    error: "错误",
    raw: "事件",
  };
  return map[kind] || kind;
}

function showToast(msg) {
  state.toast = msg;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 2600);
  render();
}

function getSelectedJob() {
  if (!state.selectedJobId) return null;
  return state.jobs.find((j) => j.jobId === state.selectedJobId) || null;
}

function filterJobs(jobs) {
  if (state.filter === "active") return jobs.filter((j) => ACTIVE_STATUSES.has(j.status));
  if (state.filter === "done") return jobs.filter((j) => j.status === "succeeded");
  if (state.filter === "error") {
    return jobs.filter((j) =>
      ["failed", "timed_out", "cancelled", "cancel_failed", "interrupted"].includes(j.status)
    );
  }
  return jobs;
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== "object") return;
  if (Array.isArray(snap.jobs)) {
    for (const j of snap.jobs) {
      const prevStatus = state.lastStatusByJob.get(j.jobId);
      // P1-H05: Invalidate cached diff when a job transitions from active -> terminal
      if (prevStatus && ACTIVE_STATUSES.has(prevStatus) && !ACTIVE_STATUSES.has(j.status)) {
        state.diffDirtyJobs.add(j.jobId);
      }
      lruSet(state.lastStatusByJob, j.jobId, j.status, MAX_CACHED_JOBS * 2);
    }
    state.jobs = snap.jobs;
    state.groups = new Map((snap.groups || []).map(group => [group.groupId, group]));
    if (!state.selectedJobId || !state.jobs.some((j) => j.jobId === state.selectedJobId)) {
      const preferred =
        (snap.selectedJobId && state.jobs.find((j) => j.jobId === snap.selectedJobId)) ||
        state.jobs.find((j) => ACTIVE_STATUSES.has(j.status)) ||
        state.jobs[0];
      state.selectedJobId = preferred ? preferred.jobId : null;
      state.manualSelection = false;
    } else if (!state.manualSelection) {
      // Auto-follow newly spawned active job if user hasn't manually pinned another job
      const running = state.jobs.find((j) => ACTIVE_STATUSES.has(j.status));
      if (running && !ACTIVE_STATUSES.has(getSelectedJob()?.status)) {
        state.selectedJobId = running.jobId;
      }
    }
    reconcileTabForSelection();
  }

  if (snap.events && snap.events.jobId) {
    const jid = snap.events.jobId;
    const prev = snap.switchedJob ? [] : state.eventsByJob.get(jid) || [];
    const seen = new Set(prev.map((e) => e.seq));
    const incoming = Array.isArray(snap.events.events) ? snap.events.events : [];
    const merged = [...prev];
    let sawFileChange = false;
    for (const ev of incoming) {
      if (!seen.has(ev.seq)) {
        merged.push(ev);
        seen.add(ev.seq);
        if (ev.kind === "file_change") sawFileChange = true;
        if (ev.kind === "reasoning" || ev.kind === "error" || ev.kind === "file_change") {
          state.expandedEvents.add(`${jid}:${ev.seq}`);
        }
      }
    }
    if (sawFileChange) {
      state.diffDirtyJobs.add(jid);
    }
    lruSet(state.eventsByJob, jid, merged, MAX_CACHED_JOBS, (evictedId) => {
      evictExpandedForJob(evictedId);
      state.diffDirtyJobs.delete(evictedId);
      state.snapshotErrorsByJob.delete(evictedId);
      state.byteOffsetByJob.delete(evictedId);
      state.hasMoreEventsByJob.delete(evictedId);
    });
    lruSet(state.nextSeqByJob, jid, Number(snap.events.nextSeq || 0));
    if (typeof snap.events.nextByteOffset === "number") {
      lruSet(state.byteOffsetByJob, jid, snap.events.nextByteOffset);
    }
    lruSet(state.hasMoreEventsByJob, jid, Boolean(snap.events.hasMore));
  }
  if (snap.errors && typeof snap.errors === "object" && snap.selectedJobId) {
    lruSet(state.snapshotErrorsByJob, snap.selectedJobId, {
      events: snap.errors.events || null,
      result: snap.errors.result || null,
      diff: snap.errors.diff || null,
    });
  }

  if (snap.result && snap.result.jobId) {
    const jid = snap.result.jobId;
    const prev = state.resultByJob.get(jid);
    const isErrResult =
      snap.result.ok === false ||
      snap.result.resultExpired ||
      snap.result.digestMismatch ||
      snap.result.resultMissing;
    // P2-05: Immediately clear stale content on error/expired; make repeated page-0 and page-N idempotent!
    if (isErrResult || !prev || !prev.content) {
      lruSet(state.resultByJob, jid, snap.result);
    } else if (snap.result.offset === 0) {
      // Only replace if prev hasn't accumulated beyond this page (or totalChars changed)
      const incomingLen = (snap.result.content || "").length;
      if (incomingLen >= prev.content.length || Number(snap.result.totalChars) !== Number(prev.totalChars)) {
        lruSet(state.resultByJob, jid, snap.result);
      }
    } else if (snap.result.offset === prev.content.length) {
      lruSet(state.resultByJob, jid, {
        ...snap.result,
        content: prev.content + (snap.result.content || ""),
      });
    } else if (snap.result.offset > prev.content.length) {
      lruSet(state.resultByJob, jid, snap.result);
    }
    // If offset < prev.content.length (duplicate older page), preserve already-accumulated content!
  }

  if (snap.worktreeDiff && snap.worktreeDiff.jobId) {
    lruSet(state.diffByJob, snap.worktreeDiff.jobId, snap.worktreeDiff);
    if (snap.worktreeDiff.available) {
      state.diffDirtyJobs.delete(snap.worktreeDiff.jobId);
    }
  }
}

async function callServer(name, args) {
  const res = await app.callServerTool({ name, arguments: args });
  const txt = res?.content?.find((c) => c.type === "text")?.text || "";
  let parsed = null;
  if (txt) {
    try {
      parsed = JSON.parse(txt);
    } catch {}
  }
  // P2-05: Always throw on MCP isError:true instead of treating errors as success!
  if (res?.isError) {
    const structErr = res?.structuredContent?.error;
    const msg =
      (typeof structErr === "string" ? structErr : structErr?.message) ||
      (typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message) ||
      txt ||
      `Tool "${name}" returned an error.`;
    throw new Error(String(msg));
  }
  if (res?.structuredContent) return res.structuredContent;
  if (parsed !== null) return parsed;
  return res;
}

async function pollOnce(opts = {}) {
  const { forceResult = false, forceDiff = false, resultOffset = 0 } = opts;
  const targetJobId = opts.jobId ?? state.selectedJobId;
  if (!state.connected) return;
  // P2-R02: Bind pendingPoll to targetJobId so switching jobs never leaks previous job's offset!
  if (state.polling) {
    if (forceResult || forceDiff || resultOffset > 0) {
      const sameJob = state.pendingPoll && state.pendingPoll.jobId === targetJobId;
      state.pendingPoll = {
        jobId: targetJobId,
        forceResult: Boolean((sameJob ? state.pendingPoll.forceResult : false) || forceResult),
        forceDiff: Boolean((sameJob ? state.pendingPoll.forceDiff : false) || forceDiff),
        resultOffset:
          resultOffset > 0 ? resultOffset : sameJob ? state.pendingPoll.resultOffset : 0,
      };
    }
    return;
  }
  state.polling = true;
  try {
    const jid = targetJobId;
    const job = jid ? state.jobs.find((j) => j.jobId === jid) || null : null;
    const afterSeq = jid ? state.nextSeqByJob.get(jid) || 0 : 0;
    const byteOffset = jid ? state.byteOffsetByJob.get(jid) || 0 : 0;
    const cachedResult = jid ? state.resultByJob.get(jid) : null;
    const needResult =
      Boolean(jid) &&
      (forceResult ||
        (state.tab === "output" &&
          (!cachedResult ||
            (job && job.resultState === "committed" && !cachedResult.resultCommitted) ||
            (job &&
              (job.resultState === "expired" || job.resultState === "expiring") &&
              !cachedResult.resultExpired))));
    const needDiff =
      Boolean(jid) &&
      (forceDiff ||
        (state.tab === "diff" &&
          (!state.diffByJob.has(jid) ||
            state.diffDirtyJobs.has(jid) ||
            (job && ACTIVE_STATUSES.has(job.status)))));

    const snap = await callServer("app_monitor_snapshot", {
      ...(jid ? { job_id: jid } : {}),
      after_seq: afterSeq,
      ...(byteOffset > 0 ? { byte_offset: byteOffset } : {}),
      limit: 30,
      include_result: needResult,
      result_offset: resultOffset,
      include_diff: needDiff,
    });
    state.lastError = null;
    applySnapshot(snap);
  } catch (err) {
    state.lastError = err?.message || String(err);
  } finally {
    state.polling = false;
    if (state.isComposing) {
      state.deferredRender = true;
    } else {
      render();
    }
    if (state.pendingPoll) {
      const next = state.pendingPoll;
      state.pendingPoll = null;
      // Only honor queued pagination if user is still on that same job
      if (!next.jobId || next.jobId === state.selectedJobId) {
        pollOnce(next);
      } else {
        pollOnce({ jobId: state.selectedJobId, forceResult: state.tab === "output", forceDiff: state.tab === "diff" });
      }
    } else {
      schedulePoll();
    }
  }
}

function schedulePoll() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  const selHasMore = state.selectedJobId && state.hasMoreEventsByJob.get(state.selectedJobId);
  const anyActive = state.jobs.some((j) => ACTIVE_STATUSES.has(j.status));
  const interval = selHasMore ? 150 : anyActive ? 1200 : 4000;
  state.pollTimer = setTimeout(() => pollOnce(), interval);
}

async function handleCancel(jobId) {
  if (state.busyAction) return;
  state.busyAction = true;
  render();
  try {
    const res = await callServer("app_job_cancel", { job_id: jobId });
    if (!res?.status) {
      throw new Error("服务端未返回取消状态");
    }
    showToast(`取消结果：${statusLabel(res.status)}`);
    await pollOnce({ forceResult: true });
  } catch (err) {
    showToast(`取消失败：${err?.message || err}`);
  } finally {
    state.busyAction = false;
    render();
  }
}

async function handleResume(jobId) {
  if (state.busyAction) return;
  state.busyAction = true;
  render();
  try {
    const job = state.jobs.find((j) => j.jobId === jobId) || null;
    const promptVal = getResumePromptForJob(jobId);
    const timeoutVal = Math.max(5, Math.min(1800, Math.floor(Number(getResumeTimeoutForJob(job)) || 600)));
    const res = await callServer("app_job_resume", {
      job_id: jobId,
      prompt: promptVal || DEFAULT_RESUME_PROMPT,
      timeout_sec: timeoutVal,
    });
    state.showResumeBox = false;
    if (res?.jobId) {
      state.selectedJobId = res.jobId;
      state.manualSelection = true;
      state.tab = "timeline";
      showToast(`已续聊并启动新任务：${res.jobId}`);
    }
    await pollOnce();
  } catch (err) {
    showToast(`续聊失败：${err?.message || err}`);
  } finally {
    state.busyAction = false;
    render();
  }
}

async function handleOpenFile(absPath) {
  try {
    const uri = toSafeFileUri(absPath);
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      TOGGLE_AUX_PANE_RESULT_SCHEMA
    );
    if (res?.isError) {
      showToast("当前视图不支持直接打开文件");
    }
  } catch {
    showToast("无法打开文件预览");
  }
}

async function handleSendToChat(job) {
  const resObj = state.resultByJob.get(job.jobId);
  const preview = (resObj?.content || "").slice(0, 1500);
  const text = [
    `[Agent Bridge 任务汇报] ${job.target} (${job.jobId}) -> ${job.status}`,
    job.sessionId ? `Session ID: ${job.sessionId}` : "",
    job.meta?.worktree?.branch ? `Worktree: ${job.meta.worktree.branch} (${job.meta.worktree.path})` : "",
    preview ? `\n产出摘要：\n${preview}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    if (state.hostCaps?.updateModelContext) {
      await app.updateModelContext({
        content: [
          {
            type: "text",
            text,
            _meta: {
              "com.google.antigravity/ui": {
                label: `Bridge: ${job.target} (${job.status})`,
                description: job.jobId,
              },
            },
          },
        ],
      });
      showToast("已附加到下条对话上下文");
    } else if (state.hostCaps?.message) {
      await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      showToast("已发送到当前对话");
    }
  } catch (err) {
    showToast(`发送失败：${err?.message || err}`);
  }
}

function renderDiffLines(diffText) {
  if (!diffText) return `<div class="empty">工作区暂无未提交的 Diff 改动</div>`;
  const lines = diffText.split(/\r?\n/).map((line) => {
    if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-add">${esc(line)}</span>`;
    if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-del">${esc(line)}</span>`;
    if (line.startsWith("@@")) return `<span class="diff-hunk">${esc(line)}</span>`;
    return esc(line);
  });
  return `<div class="diff-block">${lines.join("\n")}</div>`;
}

function renderTimeline(job) {
  const evErr = state.snapshotErrorsByJob.get(job.jobId)?.events;
  const events = state.eventsByJob.get(job.jobId) || [];
  const errBanner = evErr
    ? `<div class="error-banner"><strong>读取事件流失败：</strong>\n${esc(evErr)}</div>`
    : "";
  if (events.length === 0) {
    return `${errBanner}<div class="empty">${
      ACTIVE_STATUSES.has(job.status)
        ? "任务正在启动，等待子 CLI 输出实时事件…"
        : "该任务暂无过程事件记录（可在「产出结果」查看最终输出）"
    }</div>`;
  }

  return errBanner + events
    .map((ev) => {
      const key = `${job.jobId}:${ev.seq}`;
      const hasDetail = Boolean(ev.text) || (ev.data !== undefined && ev.data !== null);
      const isOpen = state.expandedEvents.has(key);
      let bodyText = "";
      if (isOpen && hasDetail) {
        if (ev.text) bodyText = String(ev.text);
        else bodyText = JSON.stringify(ev.data, null, 2);
      }
      const isProse = ev.kind === "reasoning" || ev.kind === "message";
      return `
        <div class="event-card kind-${esc(ev.kind)}">
          <div class="event-head" data-toggle-ev="${esc(key)}">
            <div class="event-head-left">
              <span class="event-kind">${esc(kindLabel(ev.kind))}</span>
              <span class="event-title" title="${esc(ev.title)}">${esc(ev.title)}</span>
              ${ev.status ? `<span class="badge">${esc(ev.status)}</span>` : ""}
            </div>
            <span class="event-time">${hasDetail ? (isOpen ? "▾ " : "▸ ") : ""}${esc(fmtClock(ev.ts))}</span>
          </div>
          ${isOpen && hasDetail ? `<div class="event-body ${isProse ? "prose" : ""}">${esc(bodyText)}</div>` : ""}
        </div>`;
    })
    .join("");
}

function renderOutput(job) {
  const resErr = state.snapshotErrorsByJob.get(job.jobId)?.result;
  const res = state.resultByJob.get(job.jobId);
  const parts = [];
  if (resErr) {
    parts.push(`<div class="error-banner"><strong>读取结果失败：</strong>\n${esc(resErr)}</div>`);
  }
  if (job.error) {
    parts.push(`<div class="error-banner"><strong>错误信息：</strong>\n${esc(job.error)}</div>`);
  }
  if (!res) {
    parts.push(`<div class="empty">${ACTIVE_STATUSES.has(job.status) ? "任务运行中，完成后将显示完整产出结果…" : "正在加载产出结果…"}</div>`);
    return parts.join("");
  }
  // P2-R03: Surface nested result integrity / missing / expired errors explicitly!
  if (res.ok === false || res.digestMismatch || res.resultMissing || res.resultExpired) {
    const reason = res.digestMismatch
      ? "结果文件 SHA-256 校验失败（文件可能已被篡改）"
      : res.resultExpired
        ? "结果文件已由 GC 过期清理"
        : res.resultMissing
          ? "已提交的结果文件在磁盘上缺失"
          : res.error || "读取结果失败";
    parts.push(`<div class="error-banner"><strong>结果读取异常：</strong>\n${esc(reason)}${res.error && res.error !== reason ? `\n${esc(res.error)}` : ""}</div>`);
    return parts.join("");
  }
  if (!res.resultCommitted) {
    parts.push(`<div class="empty">${ACTIVE_STATUSES.has(job.status) ? "任务仍在运行中，可在「执行过程」实时查看步骤。" : "该任务未提交结果文件。"}</div>`);
    return parts.join("");
  }
  const content = res.content || "(空输出)";
  const loadedChars = content.length;
  const totalChars = Number(res.totalChars || loadedChars);
  parts.push(`
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
      <span class="brand-sub">共 ${totalChars.toLocaleString()} 字符${res.hasMore ? `（当前已加载 ${loadedChars.toLocaleString()}）` : ""}${res.legacyUnverified ? " · 历史未校验" : ""}</span>
      <div style="display:flex;gap:6px;">
        <button class="btn" data-copy-output="1">${res.hasMore ? "复制已加载部分" : "复制结果"}</button>
        ${res.hasMore ? `<button class="btn btn-primary" data-load-more="${Number(res.nextOffset || 0)}">加载更多</button>` : ""}
      </div>
    </div>
    <div class="output-box">${esc(content)}</div>
  `);
  return parts.join("");
}

function renderDiff(job) {
  const diffErr = state.snapshotErrorsByJob.get(job.jobId)?.diff;
  const diff = state.diffByJob.get(job.jobId);
  if (!diff) {
    if (diffErr) {
      return `<div class="error-banner"><strong>读取 Worktree Diff 失败：</strong>\n${esc(diffErr)}</div>`;
    }
    return `<div class="empty">正在读取 Worktree 改动…</div>`;
  }
  if (!diff.available) {
    return `<div class="empty">无可用 Worktree 改动（${esc(diff.reason || "未使用 worktree")}）</div>`;
  }
  const filesHtml = (diff.files || []).length
    ? `<div class="file-list">${diff.files
        .map(
          (f) => `<button class="file-row" data-open-file="${esc(f.absPath)}">
            <span class="badge">${esc(f.code.trim() || "M")}</span>
            <span>${esc(f.relPath)}</span>
          </button>`
        )
        .join("")}</div>`
    : "";
  const truncNotice = diff.filesTruncated
    ? `<div class="brand-sub">文件列表已截断（共 ${Number(diff.totalFileCount || 0)} 个文件，仅展示前 ${(diff.files || []).length} 项）</div>`
    : "";
  const preflightChip = diff.mergePreflight?.checked
    ? `<span class="chip">${
        diff.mergePreflight.canApplyCleanly === true
          ? "✓ 可无冲突应用"
          : diff.mergePreflight.canApplyCleanly === false
            ? "⚠ 存在冲突或目标脏区"
            : "待校验应用"
      }</span>`
    : "";
  const untrackedHtml =
    Array.isArray(diff.untrackedPreviews) && diff.untrackedPreviews.length > 0
      ? diff.untrackedPreviews
          .map(
            (u) => `
              <div class="event-card kind-file_change">
                <div class="event-head">
                  <div class="event-head-left">
                    <span class="event-kind">新增文件</span>
                    <span class="event-title">${esc(u.relPath)}</span>
                  </div>
                  <span class="event-time">${Number(u.sizeBytes || 0)} B${u.binary ? " · 二进制" : u.truncated ? " · 已截断" : ""}</span>
                </div>
                ${u.preview ? `<div class="event-body">${esc(u.preview)}</div>` : ""}
              </div>`
          )
          .join("")
      : "";
  const diffBody =
    diff.diff && diff.diff.trim()
      ? renderDiffLines(diff.diff)
      : untrackedHtml
        ? ""
        : renderDiffLines(diff.diff);
  return `
    ${diffErr ? `<div class="error-banner"><strong>刷新 Diff 警告：</strong>\n${esc(diffErr)}</div>` : ""}
    <div class="meta-chips">
      <span class="chip">分支: ${esc(diff.branch || "-")}</span>
      ${diff.status ? `<span class="chip">状态: ${esc(diff.status)}</span>` : ""}
      ${Number(diff.commitCount || 0) > 0 ? `<span class="chip">新提交: ${Number(diff.commitCount)}</span>` : ""}
      ${preflightChip}
      <span class="chip">路径: ${esc(diff.path || "-")}</span>
    </div>
    ${truncNotice}
    ${filesHtml}
    ${untrackedHtml}
    ${diffBody}
  `;
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;

  // P2-08: Preserve scroll positions, input focus, and cursor selection across polls!
  const prevJobListScroll = root.querySelector(".job-list")?.scrollTop ?? 0;
  const prevContentEl = document.getElementById("content-scroll");
  const prevContentScroll = prevContentEl?.scrollTop ?? 0;
  const wasAtBottom = prevContentEl
    ? prevContentEl.scrollHeight - prevContentEl.scrollTop - prevContentEl.clientHeight < 32
    : false;
  const activeEl = document.activeElement;
  const focusedId = activeEl && (activeEl.id === "resume-input" || activeEl.id === "resume-timeout")
    ? activeEl.id
    : null;
  const resumeSelStart = focusedId === "resume-input" ? activeEl.selectionStart : null;
  const resumeSelEnd = focusedId === "resume-input" ? activeEl.selectionEnd : null;

  const visibleJobs = filterJobs(state.jobs);
  const selected = getSelectedJob();
  const runningCount = state.jobs.filter((j) => ACTIVE_STATUSES.has(j.status)).length;
  const canResume =
    selected?.resumable !== false &&
    Boolean(selected?.sessionId) &&
    !ACTIVE_STATUSES.has(selected?.status);
  const hasWorktree = jobHasWorktree(selected);
  if (state.tab === "diff" && !hasWorktree) {
    state.tab = "timeline";
  }

  const sidebarHtml = `
    <aside class="sidebar">
      <div class="filters">
        ${[
          ["all", `全部(${state.jobs.length})`],
          ["active", `运行(${runningCount})`],
          ["done", "完成"],
          ["error", "异常"],
        ]
          .map(
            ([k, label]) =>
              `<button class="pill ${state.filter === k ? "active" : ""}" data-filter="${k}">${label}</button>`
          )
          .join("")}
      </div>
      <div class="job-list">
        ${
          visibleJobs.length === 0
            ? `<div class="empty">暂无任务</div>`
            : renderGroups(visibleJobs, selected)
        }
      </div>
    </aside>
  `;

  let mainHtml = `<main class="main"><div class="empty">在左侧选择一个任务，或调用 codex_run / dsh_run / agy_run 开始协同开发。</div></main>`;
  if (selected) {
    const usageSource = selected.usage?.source || "unknown";
    const tokens = usageSource === "unknown"
      ? "Token 未知 (unknown)"
      : `${fmtTokens(selected.usage)} · ${usageSource}`;
    const isRunning = ACTIVE_STATUSES.has(selected.status);
    mainHtml = `
      <main class="main">
        <div class="detail-header">
          <div class="detail-title-row">
            <div class="detail-title">
              <span class="dot dot-${esc(selected.status)}"></span>
              <span>${esc(selected.target)}</span>
              <span class="badge ${badgeClass(selected.status)}">${esc(statusLabel(selected.status))}</span>
              <span class="badge">${esc(selected.origin || "async")}</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${
                isRunning
                  ? `<button class="btn btn-danger" data-cancel-job="${esc(selected.jobId)}" ${state.busyAction ? "disabled" : ""}>取消任务</button>`
                  : ""
              }
              ${
                canResume
                  ? `<button class="btn btn-primary" data-toggle-resume="1" ${state.busyAction ? "disabled" : ""}>续聊此会话</button>`
                  : ""
              }
              ${
                state.hostCaps?.updateModelContext || state.hostCaps?.message
                  ? `<button class="btn" data-send-chat="1">引用到对话</button>`
                  : ""
              }
            </div>
          </div>
          <div class="meta-chips">
            <span class="chip" title="Job ID">${esc(selected.jobId)}</span>
            ${Number(selected.attempt || 1) > 1 ? `<span class="chip" title="续聊/重试谱系">第 ${Number(selected.attempt)} 次尝试</span>` : ""}
            <span class="chip">耗时 ${esc(fmtDuration(selected.elapsedMs))}</span>
            ${selected.heartbeatAgeMs !== undefined && selected.heartbeatAgeMs !== null ? `<span class="chip" title="Worker 心跳">心跳 ${Math.floor(selected.heartbeatAgeMs / 1000)}s 前</span>` : ""}
            ${selected.meta?.model || selected.paramsSummary?.model ? `<span class="chip">${esc(selected.meta?.model || selected.paramsSummary?.model)}</span>` : ""}
            ${tokens ? `<span class="chip">${esc(tokens)}</span>` : ""}
            ${selected.sessionId ? `<span class="chip" title="点击复制 Session ID" data-copy-sid="${esc(selected.sessionId)}" style="cursor:pointer;">sid: ${esc(selected.sessionId)}</span>` : ""}
          </div>
          ${renderSummary(selected)}
        </div>
        ${
          state.showResumeBox && canResume
            ? `<div class="resume-bar">
                <input id="resume-input" class="resume-input" value="${esc(getResumePromptForJob(selected.jobId))}" placeholder="输入续聊指令..." />
                <label class="resume-timeout-label" title="本次续聊执行超时预算（5~1800 秒）">
                  <span>超时</span>
                  <input id="resume-timeout" class="resume-timeout-input" type="number" min="5" max="1800" step="1" value="${esc(getResumeTimeoutForJob(selected))}" />
                  <span>秒</span>
                </label>
                <button class="btn btn-primary" data-submit-resume="${esc(selected.jobId)}" ${state.busyAction ? "disabled" : ""}>继续执行</button>
              </div>`
            : ""
        }
        <div class="tabs">
          <button class="tab ${state.tab === "timeline" ? "active" : ""}" data-tab="timeline">执行过程 (${Number(selected.eventCount || 0)})</button>
          <button class="tab ${state.tab === "output" ? "active" : ""}" data-tab="output">产出结果</button>
          ${hasWorktree ? `<button class="tab ${state.tab === "diff" ? "active" : ""}" data-tab="diff">Worktree 改动</button>` : ""}
        </div>
        <div class="content" id="content-scroll">
          ${
            state.tab === "timeline"
              ? renderTimeline(selected)
              : state.tab === "output"
                ? renderOutput(selected)
                : renderDiff(selected)
          }
        </div>
      </main>
    `;
  }

  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <span>Agent Bridge 监视器</span>
        <span class="brand-sub">v1.8 · ${runningCount > 0 ? `${runningCount} 个任务运行中` : "空闲"}${state.lastError ? ` · 错误: ${esc(state.lastError)}` : ""}</span>
      </div>
      <div class="topbar-actions">
        <button class="btn" data-refresh="1">刷新</button>
      </div>
    </header>
    <div class="layout">
      ${sidebarHtml}
      ${mainHtml}
    </div>
    ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ""}
  `;

  bindEvents();

  // P2-08: Restore scroll positions, focus, and cursor selection after DOM update
  const nextJobList = root.querySelector(".job-list");
  if (nextJobList) nextJobList.scrollTop = prevJobListScroll;
  const nextContentEl = document.getElementById("content-scroll");
  if (nextContentEl) {
    if (wasAtBottom && selected && ACTIVE_STATUSES.has(selected.status) && state.tab === "timeline") {
      nextContentEl.scrollTop = nextContentEl.scrollHeight;
    } else {
      nextContentEl.scrollTop = prevContentScroll;
    }
  }
  if (focusedId) {
    const nextInput = document.getElementById(focusedId);
    if (nextInput) {
      nextInput.focus();
      if (focusedId === "resume-input" && resumeSelStart !== null && resumeSelEnd !== null) {
        try {
          nextInput.setSelectionRange(resumeSelStart, resumeSelEnd);
        } catch {}
      }
    }
  }
}

function bindEvents() {
  document.querySelectorAll("[data-group]").forEach(el => {
    el.addEventListener("click", () => {
      const id = el.dataset.group;
      if (!state.collapsed.delete(id)) state.collapsed.add(id);
      render();
    });
  });
  document.querySelectorAll("[data-filter]").forEach((el) => {
    el.addEventListener("click", () => {
      state.filter = el.dataset.filter;
      render();
    });
  });

  document.querySelectorAll("[data-select-job]").forEach((el) => {
    el.addEventListener("click", () => {
      state.selectedJobId = el.dataset.selectJob;
      state.manualSelection = true;
      state.showResumeBox = false;
      reconcileTabForSelection();
      render();
      pollOnce({ forceResult: state.tab === "output", forceDiff: state.tab === "diff" });
    });
  });

  document.querySelectorAll("[data-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      state.tab = el.dataset.tab;
      render();
      pollOnce({ forceResult: state.tab === "output", forceDiff: state.tab === "diff" });
    });
  });

  document.querySelectorAll("[data-toggle-ev]").forEach((el) => {
    el.addEventListener("click", () => {
      const key = el.dataset.toggleEv;
      if (state.expandedEvents.has(key)) state.expandedEvents.delete(key);
      else state.expandedEvents.add(key);
      render();
    });
  });

  const refreshBtn = document.querySelector("[data-refresh]");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      pollOnce({ forceResult: state.tab === "output", forceDiff: state.tab === "diff" });
    });
  }

  const cancelBtn = document.querySelector("[data-cancel-job]");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => handleCancel(cancelBtn.dataset.cancelJob));
  }

  const toggleResumeBtn = document.querySelector("[data-toggle-resume]");
  if (toggleResumeBtn) {
    toggleResumeBtn.addEventListener("click", () => {
      state.showResumeBox = !state.showResumeBox;
      render();
    });
  }

  const resumeInput = document.getElementById("resume-input");
  if (resumeInput) {
    resumeInput.addEventListener("compositionstart", () => {
      state.isComposing = true;
    });
    resumeInput.addEventListener("compositionend", (e) => {
      state.isComposing = false;
      if (state.selectedJobId) {
        lruSet(state.resumePromptByJob, state.selectedJobId, e.target.value);
      }
      if (state.deferredRender) {
        state.deferredRender = false;
        render();
      }
    });
    resumeInput.addEventListener("input", (e) => {
      if (state.selectedJobId) {
        lruSet(state.resumePromptByJob, state.selectedJobId, e.target.value);
      }
    });
  }

  const resumeTimeoutInput = document.getElementById("resume-timeout");
  if (resumeTimeoutInput) {
    resumeTimeoutInput.addEventListener("input", (e) => {
      if (state.selectedJobId) {
        const parsed = Number(e.target.value);
        if (Number.isFinite(parsed) && parsed > 0) {
          lruSet(state.resumeTimeoutByJob, state.selectedJobId, parsed);
        }
      }
    });
  }

  const submitResumeBtn = document.querySelector("[data-submit-resume]");
  if (submitResumeBtn) {
    submitResumeBtn.addEventListener("click", () => handleResume(submitResumeBtn.dataset.submitResume));
  }

  const sendChatBtn = document.querySelector("[data-send-chat]");
  if (sendChatBtn) {
    sendChatBtn.addEventListener("click", () => {
      const job = getSelectedJob();
      if (job) handleSendToChat(job);
    });
  }

  const copySid = document.querySelector("[data-copy-sid]");
  if (copySid) {
    copySid.addEventListener("click", async () => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
        await navigator.clipboard.writeText(copySid.dataset.copySid);
        showToast("已复制 Session ID");
      } catch {
        showToast("复制失败：当前环境限制访问剪贴板");
      }
    });
  }

  const copyOut = document.querySelector("[data-copy-output]");
  if (copyOut) {
    copyOut.addEventListener("click", async () => {
      const j = getSelectedJob();
      const res = j ? state.resultByJob.get(j.jobId) : null;
      if (res?.content) {
        try {
          if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
          await navigator.clipboard.writeText(res.content);
          showToast(res.hasMore ? "已复制当前已加载分页内容" : "已复制完整产出结果");
        } catch {
          showToast("复制失败：当前环境限制访问剪贴板");
        }
      }
    });
  }

  const loadMore = document.querySelector("[data-load-more]");
  if (loadMore) {
    loadMore.addEventListener("click", () => {
      pollOnce({ forceResult: true, resultOffset: Number(loadMore.dataset.loadMore || 0) });
    });
  }

  document.querySelectorAll("[data-open-file]").forEach((el) => {
    el.addEventListener("click", () => handleOpenFile(el.dataset.openFile));
  });
}

// Register MCP Apps lifecycle handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args?.job_id) {
    state.selectedJobId = String(args.job_id);
    state.manualSelection = true;
  }
  render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  state.connected = true;
  state.hostCaps = app.getHostCapabilities() || {};
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await pollOnce({ forceResult: true });
}

init().catch((err) => {
  state.lastError = err?.message || String(err);
  render();
});
