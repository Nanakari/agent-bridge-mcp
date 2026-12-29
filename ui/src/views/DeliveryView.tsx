import { AcceptancePanel } from "./AcceptancePanel.tsx";
import { useEffect, useRef, useState } from "preact/hooks";
import type {
  DeliveryStatusFilter,
  DeliveryStrategy,
  DeliveryWorktreeItem,
  WorktreeApplyResult,
  WorktreeInspectResult,
  WorktreeIntegrateResult,
} from "../contracts/delivery.ts";
import { deliveryLabel, type DetailTab } from "../contracts/monitor.ts";
import type { MonitorState } from "../state/store.ts";
import { TransportError, type Transport } from "../transport/types.ts";

export interface DeliveryViewProps {
  state: MonitorState;
  transport: Transport;
  observeOnly?: boolean;
  onChangeFilter: (sf: DeliveryStatusFilter) => void;
  onRefreshDelivery: () => void;
  onLoadMoreDelivery?: () => void;
  onOpenJob: (jobId: string, tab?: DetailTab) => void;
  onOpenFile: (absPath: string) => void;
  onShowToast: (msg: string) => void;
}

function makeReturnKey(jobId: string): string {
  return `ui-return-${jobId.slice(-6)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function DeliveryView({
  state,
  transport,
  observeOnly = false,
  onChangeFilter,
  onRefreshDelivery,
  onLoadMoreDelivery,
  onOpenJob,
  onOpenFile,
  onShowToast,
}: DeliveryViewProps) {
  const { delivery, policy, scopeEpoch } = state;
  const mountedRef = useRef(true);
  const scopeEpochRef = useRef(scopeEpoch);
  scopeEpochRef.current = scopeEpoch;
  const policyApprovalRef = useRef(policy.applyApproval);
  policyApprovalRef.current = policy.applyApproval;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isContextValid = (reqEpoch: number) => mountedRef.current && scopeEpochRef.current === reqEpoch;

  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [strategy, setStrategy] = useState<DeliveryStrategy>("auto");
  // P1-R02: Strictly separate full-diff manual review cache (`inspectedByPath`) from cleanup review tokens (`cleanupReviewByPath`)!
  const [inspectedByPath, setInspectedByPath] = useState<Record<string, WorktreeInspectResult>>({});
  const [cleanupReviewByPath, setCleanupReviewByPath] = useState<Record<string, string>>({});
  const [preflightByPath, setPreflightByPath] = useState<Record<string, WorktreeApplyResult>>({});
  const [lastApplyResult, setLastApplyResult] = useState<Record<string, WorktreeApplyResult>>({});
  const [verifiedAckReviewId, setVerifiedAckReviewId] = useState<string | null>(null);
  const [returnOpenFor, setReturnOpenFor] = useState<string | null>(null);
  const [returnDraftsByPath, setReturnDraftsByPath] = useState<Record<string, { comment: string; key: string }>>({});
  const [discardGuideFor, setDiscardGuideFor] = useState<string | null>(null);
  const [integrateStrategy, setIntegrateStrategy] = useState<DeliveryStrategy>("auto");
  const [integrateResult, setIntegrateResult] = useState<WorktreeIntegrateResult | null>(null);
  const [opBusy, setOpBusy] = useState(false);
  const [opError, setOpError] = useState<string | null>(null);

  // Ephemeral isolated DOM input for CLI approval token — NEVER saved in Store or localStorage!
  const tokenInputRef = useRef<HTMLInputElement | null>(null);

  const clearEphemeralToken = () => {
    if (tokenInputRef.current) tokenInputRef.current.value = "";
  };

  // Wipe ephemeral token & ack immediately whenever target, strategy, scope, or approval policy changes!
  useEffect(() => {
    clearEphemeralToken();
    setVerifiedAckReviewId(null);
    setOpError(null);
    return () => clearEphemeralToken();
  }, [activePath, strategy]);

  // P1-02 / P1-N12: Reset preflight & ack whenever approval policy hot-changes or scope changes
  useEffect(() => {
    clearEphemeralToken();
    setPreflightByPath({});
    setVerifiedAckReviewId(null);
    setIntegrateResult(null);
  }, [policy.applyApproval, scopeEpoch]);

  // P1-N12: Prune selectedPaths to only worktrees still visible in current delivery scope
  useEffect(() => {
    const visible = new Set(delivery.items.map((x) => x.path));
    setSelectedPaths((prev) => {
      const next = prev.filter((p) => visible.has(p));
      return next.length === prev.length ? prev : next;
    });
  }, [delivery.items]);

  const handleChangeStrategy = (nextStrategy: DeliveryStrategy) => {
    clearEphemeralToken();
    setStrategy(nextStrategy);
    setPreflightByPath({});
    setVerifiedAckReviewId(null);
    setOpError(null);
  };

  const handleChangeIntegrateStrategy = (nextStrategy: DeliveryStrategy) => {
    setIntegrateStrategy(nextStrategy);
    setIntegrateResult(null);
  };

  const toggleSelect = (p: string) => {
    setSelectedPaths((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
    setIntegrateResult(null);
  };

  const handleInspect = async (item: DeliveryWorktreeItem) => {
    if (opBusy) return;
    const reqEpoch = scopeEpochRef.current;
    setOpBusy(true);
    setOpError(null);
    setActivePath(item.path);
    try {
      const res = await transport.request("worktreeInspect", {
        worktree_path: item.path,
        include_patch: true,
        include_untracked: true,
      });
      if (!isContextValid(reqEpoch)) return;
      if (res.cleanupReviewId) {
        setCleanupReviewByPath((prev) => ({ ...prev, [item.path]: res.cleanupReviewId! }));
      }
      // P1-R02: Only populate formal review cache when inspect actually fetched reviewable non-observe snapshot!
      if (res.reviewable === true && res.observeOnly !== true && res.snapshotComplete !== false) {
        setInspectedByPath((prev) => ({ ...prev, [item.path]: res }));
      } else {
        setInspectedByPath((prev) => {
          const next = { ...prev };
          delete next[item.path];
          return next;
        });
      }
      // If existing preflight fingerprint no longer matches freshly inspected snapshot, clear stale preflight & ack
      setPreflightByPath((prev) => {
        const pf = prev[item.path];
        if (pf && pf.snapshotFingerprint && res.snapshotFingerprint && pf.snapshotFingerprint !== res.snapshotFingerprint) {
          const next = { ...prev };
          delete next[item.path];
          setVerifiedAckReviewId(null);
          return next;
        }
        return prev;
      });
      onRefreshDelivery();
    } catch (err) {
      if (!isContextValid(reqEpoch)) return;
      setOpError(err instanceof TransportError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      if (mountedRef.current) setOpBusy(false);
    }
  };

  const handlePreflight = async (item: DeliveryWorktreeItem) => {
    if (opBusy) return;
    const reqEpoch = scopeEpochRef.current;
    const reqPolicy = policyApprovalRef.current;
    setOpBusy(true);
    setOpError(null);
    setActivePath(item.path);
    clearEphemeralToken();
    setVerifiedAckReviewId(null);
    setPreflightByPath((prev) => {
      const next = { ...prev };
      delete next[item.path];
      return next;
    });
    try {
      const res = await transport.request("worktreeApply", {
        worktree_path: item.path,
        strategy: item.acceptance ? "patch" : strategy,
        dry_run: true,
      });
      if (!isContextValid(reqEpoch) || policyApprovalRef.current !== reqPolicy) return;
      setPreflightByPath((prev) => ({ ...prev, [item.path]: res }));
      // P1-N02: If cached inspected diff has a DIFFERENT snapshotFingerprint than this preflight, invalidate stale diff!
      const prevInsp = inspectedByPath[item.path];
      if (
        prevInsp &&
        res.snapshotFingerprint &&
        prevInsp.snapshotFingerprint &&
        prevInsp.snapshotFingerprint !== res.snapshotFingerprint
      ) {
        setInspectedByPath((prev) => {
          const next = { ...prev };
          delete next[item.path];
          return next;
        });
        onShowToast("工作区或目标仓库自上次审阅后已变更，旧 Diff 已清除，请重新点击「审阅改动」确认最新快照");
      } else {
        onShowToast(res.canApplyCleanly === false ? "预检存在冲突或目标不干净" : "预检通过，已生成审阅快照");
      }
    } catch (err) {
      if (!isContextValid(reqEpoch)) return;
      setOpError(err instanceof TransportError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      if (mountedRef.current) setOpBusy(false);
    }
  };

  const handleFormalApply = async (item: DeliveryWorktreeItem) => {
    const pf = preflightByPath[item.path];
    const insp = inspectedByPath[item.path];
    const snapshotBound = Boolean(
      insp?.reviewable === true &&
        insp.observeOnly !== true &&
        insp.snapshotComplete !== false &&
        pf?.snapshotFingerprint &&
        insp.snapshotFingerprint === pf.snapshotFingerprint
    );
    if (opBusy || !pf?.reviewId || !snapshotBound || verifiedAckReviewId !== pf.reviewId) return;
    const reqEpoch = scopeEpochRef.current;
    const tokenVal = tokenInputRef.current?.value?.trim() || "";
    clearEphemeralToken();
    setOpBusy(true);
    setOpError(null);
    try {
      const res = await transport.request("worktreeApply", {
        worktree_path: item.path,
        strategy: pf.requestedStrategy || strategy,
        dry_run: false,
        review_id: pf.reviewId,
        ...(tokenVal ? { approval_token: tokenVal } : {}),
      });
      if (!isContextValid(reqEpoch)) return;
      setLastApplyResult((prev) => ({ ...prev, [item.path]: res }));
      // Review consumed -> clear old preflight
      setPreflightByPath((prev) => {
        const next = { ...prev };
        delete next[item.path];
        return next;
      });
      setVerifiedAckReviewId(null);
      onShowToast(res.noOp ? "工作区无改动 (noOp)" : "已正式应用到目标仓库");
      onRefreshDelivery();
    } catch (err) {
      if (!isContextValid(reqEpoch)) return;
      const te = err instanceof TransportError ? err : null;
      setOpError(te ? `${te.code}: ${te.message}` : String(err));
      if (te && (te.code === "APPROVAL_STALE" || te.code === "REVIEW_STALE" || te.code === "REVIEW_INVALID")) {
        setPreflightByPath((prev) => {
          const next = { ...prev };
          delete next[item.path];
          return next;
        });
        setVerifiedAckReviewId(null);
      }
    } finally {
      clearEphemeralToken();
      if (mountedRef.current) setOpBusy(false);
    }
  };

  const handleReturnSubmit = async (item: DeliveryWorktreeItem) => {
    const targetJobId = item.currentJobId || item.ownerJobId;
    const draft = returnDraftsByPath[item.path];
    const commentText = (draft?.comment || "").trim();
    if (opBusy || !targetJobId || !commentText) return;
    const reqEpoch = scopeEpochRef.current;
    setOpBusy(true);
    setOpError(null);
    try {
      const boardTarget = item.returnableBoard !== undefined ? item.returnableBoard : item.linkedBoard;
      const res = await transport.request("worktreeReturn", {
        job_id: targetJobId,
        comment: commentText,
        request_key: draft?.key || makeReturnKey(targetJobId),
        ...(boardTarget ? { expected_revision: boardTarget.revision } : {}),
      });
      if (!isContextValid(reqEpoch)) return;
      onShowToast(res.boardNote || "已提交附批注打回续聊任务");
      setReturnOpenFor(null);
      setReturnDraftsByPath((prev) => {
        const next = { ...prev };
        delete next[item.path];
        return next;
      });
      if (res.jobId) onOpenJob(res.jobId, "timeline");
      onRefreshDelivery();
    } catch (err) {
      if (!isContextValid(reqEpoch)) return;
      setOpError(err instanceof TransportError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      if (mountedRef.current) setOpBusy(false);
    }
  };

  const handleSafeCleanup = async (item: DeliveryWorktreeItem) => {
    if (opBusy) return;
    const reqEpoch = scopeEpochRef.current;
    setOpBusy(true);
    setOpError(null);
    try {
      let revId = cleanupReviewByPath[item.path] || null;
      if (!revId) {
        // P1-R02: Cleanup-only inspect (include_patch=false) NEVER writes into `inspectedByPath`!
        const insp = await transport.request("worktreeInspect", {
          worktree_path: item.path,
          include_patch: false,
          include_untracked: false,
        });
        // P1-R06A: Abort BEFORE firing second write RPC if component unmounted or scope switched!
        if (!isContextValid(reqEpoch)) return;
        revId = insp.cleanupReviewId || null;
        if (revId) {
          setCleanupReviewByPath((prev) => ({ ...prev, [item.path]: revId! }));
        }
      }
      if (!revId) throw new Error("未能生成安全清理审阅快照");
      const res = await transport.request("worktreeCleanup", {
        worktree_path: item.path,
        review_id: revId,
      });
      if (!isContextValid(reqEpoch)) return;
      setCleanupReviewByPath((prev) => {
        const next = { ...prev };
        delete next[item.path];
        return next;
      });
      onShowToast(res.cleaned ? `已安全清理 ${item.branch}` : "清理未执行");
      onRefreshDelivery();
    } catch (err) {
      if (!isContextValid(reqEpoch)) return;
      setCleanupReviewByPath((prev) => {
        const next = { ...prev };
        delete next[item.path];
        return next;
      });
      setOpError(err instanceof TransportError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      if (mountedRef.current) setOpBusy(false);
    }
  };

  const handleIntegrate = async (dryRun: boolean) => {
    const visibleSet = new Set(delivery.items.map((x) => x.path));
    const scopedPaths = selectedPaths.filter((p) => visibleSet.has(p));
    if (opBusy || scopedPaths.length < 1) return;
    const reqEpoch = scopeEpochRef.current;
    setOpBusy(true);
    setOpError(null);
    try {
      const res = await transport.request("worktreeIntegrate", {
        worktree_paths: scopedPaths,
        strategy: integrateStrategy,
        dry_run: dryRun,
        ...(!dryRun && integrateResult?.reviewId ? { review_id: integrateResult.reviewId } : {}),
      });
      if (!isContextValid(reqEpoch)) return;
      setIntegrateResult(res);
      if (!dryRun && res.ok !== false) {
        onShowToast(`已组装集成工作区：${res.branch || res.path}（尚未应用到主仓库）`);
        setSelectedPaths([]);
        onRefreshDelivery();
      } else {
        onShowToast(res.canApplyCleanly === false ? "集成预演发现冲突" : "集成预演通过");
      }
    } catch (err) {
      if (!isContextValid(reqEpoch)) return;
      setOpError(err instanceof TransportError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      if (mountedRef.current) setOpBusy(false);
    }
  };

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      onShowToast("已复制 CLI 审批命令");
    } catch {
      onShowToast("复制失败，请手动选中命令");
    }
  };

  const counts = delivery.counts;
  const filters: Array<{ id: DeliveryStatusFilter; label: string; count: number }> = [
    { id: "", label: "全部未清理", count: counts.total - counts.cleaned },
    { id: "review_pending", label: "待审阅", count: counts.reviewPending },
    { id: "applied", label: "已应用", count: counts.applied },
    { id: "cleanup_required", label: "异常", count: counts.cleanupRequired },
  ];

  return (
    <div class="view-stack">
      {/* Policy & Filter Header */}
      <section class="panel-card">
        <div class="section-head">
          <h2>成果验收与交付</h2>
          <span class={`mini-tag ${policy.applyApproval === "require_human" ? "warn" : ""}`}>
            {policy.applyApproval === "require_human"
              ? "策略：需本机 CLI 人工审批"
              : "策略：确认后交付"}
          </span>
        </div>

        {policy.corruptConfig || policy.invalidApplyApproval ? (
          <div class="banner danger">配置或审批策略异常（CONFIG_CORRUPT），正式交付操作已被锁定。</div>
        ) : null}

        <div class="filter-chips-row">
          {filters.map((flt) => (
            <button
              key={flt.id || "all"}
              type="button"
              class={`chip-toggle ${delivery.statusFilter === flt.id ? "on" : ""}`}
              onClick={() => onChangeFilter(flt.id)}
            >
              {flt.label} ({flt.count})
            </button>
          ))}
        </div>

        {/* Ordered multi-worktree integration bar */}
        {selectedPaths.length > 0 ? (
          <div class="integration-bar">
            <div class="integration-bar-top">
              <strong>已按序选择 {selectedPaths.length} 个工作区</strong>
              <div class="inline-form-btns">
                <select
                  class="scope-select sm"
                  value={integrateStrategy}
                  onChange={(e) => handleChangeIntegrateStrategy((e.currentTarget as HTMLSelectElement).value as DeliveryStrategy)}
                >
                  <option value="auto">策略：auto</option>
                  <option value="merge">策略：merge</option>
                  <option value="patch">策略：patch</option>
                </select>
                <button
                  type="button"
                  class="btn sm btn-primary"
                  disabled={opBusy}
                  onClick={() => void handleIntegrate(true)}
                >
                  预演集成
                </button>
                {integrateResult?.dryRun && integrateResult?.reviewId && integrateResult?.canApplyCleanly !== false ? (
                  <button
                    type="button"
                    class="btn sm btn-primary"
                    disabled={opBusy}
                    onClick={() => void handleIntegrate(false)}
                  >
                    组装集成工作区
                  </button>
                ) : null}
                <button type="button" class="btn sm" onClick={() => { setSelectedPaths([]); setIntegrateResult(null); }}>
                  清空选择
                </button>
              </div>
            </div>
            {integrateResult ? (
              <div class={`banner ${integrateResult.ok === false || integrateResult.canApplyCleanly === false ? "danger" : "warn"}`}>
                <div>
                  <strong>{integrateResult.dryRun ? "集成预演结果" : "集成区已组装（尚未应用主仓库）"}</strong>
                  {integrateResult.branch ? ` · 分支 ${integrateResult.branch}` : ""}
                  {integrateResult.completed ? ` · 已纳入 ${integrateResult.completed.length} 项` : ""}
                  {integrateResult.failedSource ? ` · 冲突来源：${integrateResult.failedSource}` : ""}
                </div>
                {integrateResult.note ? <small>{integrateResult.note}</small> : null}
                {integrateResult.recovery ? <small>{integrateResult.recovery}</small> : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {delivery.error ? <div class="banner danger">加载交付列表失败：{delivery.error}</div> : null}
      {opError ? <div class="banner danger">{opError}</div> : null}

      {delivery.items.length === 0 ? (
        <section class="panel-card empty-state">
          <strong>当前筛选条件下暂无托管 Worktree</strong>
          <p>通过 `sandbox="workspace-write"` + `worktree=true` 派发写任务后，成果会自动出现在此交付台。</p>
        </section>
      ) : (
        delivery.items.map((item) => {
          const isChecked = selectedPaths.includes(item.path);
          const orderIdx = selectedPaths.indexOf(item.path);
          const insp = inspectedByPath[item.path];
          const pf = preflightByPath[item.path];
          const rolledBack = item.acceptance?.state === "rolled_back";
          const appliedRes = rolledBack ? undefined : lastApplyResult[item.path];
          const isActive = activePath === item.path;
          const canSelectForIntegrate = !item.acceptance && !observeOnly && (item.status === "preserved" || item.status === "reviewing");
          const targetJobId = item.currentJobId || item.ownerJobId;
          const boardTarget = item.returnableBoard !== undefined ? item.returnableBoard : item.linkedBoard;
          const returnDraft = returnDraftsByPath[item.path] || { comment: "", key: "" };
          const snapshotBound = Boolean(
            insp?.reviewable === true &&
              insp.observeOnly !== true &&
              insp.snapshotComplete !== false &&
              pf?.snapshotFingerprint &&
              insp.snapshotFingerprint === pf.snapshotFingerprint
          );
          const isVerifiedAck = Boolean(pf?.reviewId && snapshotBound && verifiedAckReviewId === pf.reviewId);

          return (
            <section key={item.path} class={`panel-card delivery-card ${isActive ? "focused" : ""}`}>
              <div class="delivery-card-head">
                {canSelectForIntegrate ? (
                  <label class="wt-check" title="勾选参与有序联合集成">
                    <input type="checkbox" checked={isChecked} onChange={() => toggleSelect(item.path)} />
                    {isChecked ? <span class="seq-pill">#{orderIdx + 1}</span> : null}
                  </label>
                ) : null}
                <div class="delivery-card-info">
                  <div class="board-meta-line">
                    <strong class="mono truncate">{item.branch}</strong>
                    <span class="mini-tag">{item.kind === "integration" ? "集成区" : "任务区"}</span>
                    <span class={`status-pill dst-${item.status}`}>{rolledBack && item.status !== "cleaned" ? "保留工作树" : deliveryLabel(item.status)}</span>
                    {!item.acceptance && <span class="mini-tag warn" title="Agent 执行成功不代表 Bridge 已自动运行测试">
                      未经 Bridge 自动验证
                    </span>}
                  </div>
                  <div class="member-inst-meta">
                    {item.groupId ? <span class="mono">组：{item.groupId}</span> : <span>未分组</span>}
                    {item.changedFileCount != null ? <span>{item.changedFileCount} 个改动文件</span> : null}
                    {item.sourceCount > 0 ? <span>整合 {item.sourceCount} 份来源</span> : null}
                    {item.appliedTargetHead ? <span class="mono">目标 HEAD {item.appliedTargetHead.slice(0, 10)}</span> : null}
                    {item.linkedBoard ? (
                      <span>
                        板卡：{item.linkedBoard.title} (rev {item.linkedBoard.revision}
                        {item.linkedBoard.superseded ? " · 已被新任务接管" : ""})
                      </span>
                    ) : null}
                  </div>
                  {item.baseline?.warning ? (
                    <div class="banner warn">基线提示：{item.baseline.warning}</div>
                  ) : null}
                </div>
              </div>

              {item.acceptance && <AcceptancePanel key={scopeEpoch + item.acceptance.runId + item.acceptance.state}
                info={item.acceptance} transport={transport} observeOnly={observeOnly}
                busy={opBusy} refresh={onRefreshDelivery} toast={onShowToast} />}
              <div class="board-actions-bar">
                <button type="button" class="btn sm" disabled={opBusy} onClick={() => void handleInspect(item)}>
                  {observeOnly ? "只读审阅改动" : "审阅改动"}
                </button>
                {!observeOnly && (!item.acceptance || item.acceptance.gate==="ready") && item.status !== "applied" && item.status !== "cleaned" ? (
                  <>
                    {!item.acceptance && <select
                      class="scope-select sm speed-select"
                      value={strategy}
                      onChange={(e) => handleChangeStrategy((e.currentTarget as HTMLSelectElement).value as DeliveryStrategy)}
                    >
                      <option value="auto">auto</option>
                      <option value="merge">merge</option>
                      <option value="patch">patch</option>
                    </select>}
                    <button
                      type="button"
                      class="btn sm btn-primary"
                      disabled={opBusy}
                      onClick={() => void handlePreflight(item)}
                    >
                      预检交付
                    </button>
                  </>
                ) : null}
                {targetJobId ? (
                  <>
                    <button type="button" class="btn sm" onClick={() => onOpenJob(targetJobId, "diff")}>
                      查看任务{item.currentAttempt && item.currentAttempt > 1 ? ` #${item.currentAttempt}` : ""}
                    </button>
                    {!item.acceptance && !observeOnly && item.status !== "applied" && item.status !== "cleaned" ? (
                      <button
                        type="button"
                        class="btn sm"
                        onClick={() => {
                          const opening = returnOpenFor !== item.path;
                          setReturnOpenFor(opening ? item.path : null);
                          if (opening) {
                            setReturnDraftsByPath((prev) => ({
                              ...prev,
                              [item.path]: {
                                comment: prev[item.path]?.comment || "",
                                key: prev[item.path]?.key || makeReturnKey(targetJobId),
                              },
                            }));
                          }
                        }}
                      >
                        附批注打回
                      </button>
                    ) : null}
                  </>
                ) : null}
                {!observeOnly ? (
                  <button type="button" class="btn sm" disabled={opBusy} onClick={() => void handleSafeCleanup(item)}>
                    安全清理
                  </button>
                ) : null}
                {item.status !== "applied" && item.status !== "cleaned" ? (
                  <button
                    type="button"
                    class="link-btn"
                    onClick={() => setDiscardGuideFor(discardGuideFor === item.path ? null : item.path)}
                  >
                    废弃说明
                  </button>
                ) : null}
              </div>

              {/* Discard risk guidance (strictly read-only — NO force=true in UI) */}
              {discardGuideFor === item.path ? (
                <div class="banner warn">
                  <strong>⚠ 未交付成果废弃说明</strong>
                  <div>{item.discardGuidance.hint}</div>
                  <div class="mono">受管分支：{item.branch} · 目录：{item.path}</div>
                </div>
              ) : null}

              {/* Atomic return with review comment */}
              {returnOpenFor === item.path && targetJobId ? (
                <div class="inline-form">
                  <label class="form-label">
                    附批注打回（基于 {targetJobId.slice(-8)} 在原 Worktree 续聊；
                    {boardTarget
                      ? `同事务写入协同板 ${boardTarget.id} rev ${boardTarget.revision}`
                      : item.linkedBoard?.superseded
                        ? "关联板卡已被更新任务接管，请先刷新列表"
                        : "无关联板卡，仅写入续聊指令"}
                    ）
                  </label>
                  <textarea
                    class="form-textarea"
                    rows={3}
                    placeholder="填写打回理由与需要修改的具体要求…"
                    value={returnDraft.comment}
                    onInput={(e) => {
                      const val = (e.currentTarget as HTMLTextAreaElement).value;
                      setReturnDraftsByPath((prev) => ({
                        ...prev,
                        [item.path]: {
                          comment: val,
                          key: prev[item.path]?.key || makeReturnKey(targetJobId),
                        },
                      }));
                    }}
                  />
                  <div class="inline-form-foot">
                    <span class="mono muted">{returnDraft.key}</span>
                    <div class="inline-form-btns">
                      <button type="button" class="btn sm" onClick={() => setReturnOpenFor(null)}>
                        取消
                      </button>
                      <button
                        type="button"
                        class="btn sm btn-primary"
                        disabled={opBusy || !returnDraft.comment.trim() || Boolean(item.linkedBoard?.superseded)}
                        onClick={() => void handleReturnSubmit(item)}
                      >
                        确认打回并续聊
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Preflight & Formal Apply / CLI Human Approval Panel */}
              {pf && isActive && (!item.acceptance || item.acceptance.gate==="ready") ? (
                <div class="inline-form">
                  <div class="section-head">
                    <strong>预检结果（{pf.requestedStrategy || strategy}）</strong>
                    <span class="mono muted">快照 {pf.reviewId?.slice(0, 14)}</span>
                  </div>
                  <div class="banner warn">
                    {item.acceptance ? "评审与登记检查已通过。确认后将应用补丁到当前工作区，保留 Git 提交历史。" :
                      <><strong>未经 Bridge 自动验证：</strong>Agent 执行完成不代表已运行测试或通过校验；正式应用前请确认您已完成必要人工验证。</>}
                  </div>

                  {!snapshotBound ? (
                    <div class="banner danger">
                      <strong>⚠ 尚未审阅当前预检对应的最新 Diff 快照</strong>
                      <div>
                        为防止“审阅 A 却交付 B”，请先点击上方「审阅改动」核对与本次预检完全一致的快照指纹（
                        <code>{pf.snapshotFingerprint?.slice(0, 12) || "-"}</code>）后再确认应用。
                      </div>
                    </div>
                  ) : null}

                  {pf.requiresHumanApproval && pf.cliApproveCommand ? (
                    <div class="approval-box">
                      <div class="form-label">
                        当前策略为 <code>require_human</code>，请在本机独立终端签发一次性快照审批令牌：
                      </div>
                      <div class="cli-cmd-row">
                        <code class="cli-cmd-code">{pf.cliApproveCommand}</code>
                        <button type="button" class="btn sm" onClick={() => void copyCommand(pf.cliApproveCommand!)}>
                          复制命令
                        </button>
                      </div>
                      <label class="form-label">粘贴一次性 approval_token（提交/关闭后立即销毁，绝不持久化）</label>
                      <input
                        ref={tokenInputRef}
                        type="password"
                        autocomplete="off"
                        class="search-input"
                        placeholder="粘贴本机 CLI 签发的 approval_token…"
                      />
                    </div>
                  ) : null}

                  <label class="follow-check">
                    <input
                      type="checkbox"
                      disabled={!snapshotBound}
                      checked={isVerifiedAck}
                      onChange={(e) =>
                        setVerifiedAckReviewId(
                          snapshotBound && (e.currentTarget as HTMLInputElement).checked ? pf.reviewId || null : null
                        )
                      }
                    />
                    <span>我已审阅与本次预检指纹一致的改动并确认完成必要验证（记录为人工确认）</span>
                  </label>

                  <div class="inline-form-foot">
                    <span class="muted">
                      {pf.canApplyCleanly === false
                        ? "⚠ 存在冲突，禁止应用"
                        : !snapshotBound
                          ? "⚠ 请先审阅当前最新快照"
                          : "✓ 目标仓库干净且审阅指纹一致，可正式应用"}
                    </span>
                    <div class="inline-form-btns">
                      <button
                        type="button"
                        class="btn sm"
                        onClick={() => {
                          clearEphemeralToken();
                          setVerifiedAckReviewId(null);
                          setPreflightByPath((prev) => {
                            const next = { ...prev };
                            delete next[item.path];
                            return next;
                          });
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        class="btn sm btn-primary"
                        disabled={opBusy || !snapshotBound || !isVerifiedAck || pf.canApplyCleanly === false}
                        onClick={() => void handleFormalApply(item)}
                      >
                        确认正式应用
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Formal Apply Result & Integration sourceProofs */}
              {appliedRes ? (
                <div class="banner">
                  <strong>{appliedRes.noOp ? "无变更 (noOp)" : "交付完成"}</strong>
                  {!item.acceptance && appliedRes.targetHeadAfter ? ` · 新 HEAD ${appliedRes.targetHeadAfter.slice(0, 10)}` : ""}
                  {Array.isArray(appliedRes.sourceProofs) && appliedRes.sourceProofs.length > 0 ? (
                    <div class="source-proofs">
                      {appliedRes.sourceProofs.map((sp) => (
                        <div key={sp.path} class="mono">
                          {sp.applied ? "✓" : "⚠"} {sp.path} {sp.reason ? `(${sp.reason})` : ""}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Explicit Inspect Details */}
              {insp && isActive ? (
                <div class="board-detail-body">
                  <div class="diff-meta-strip">
                    <span class="mini-tag mono">{insp.commitCount || 0} 个提交</span>
                    <span class="mini-tag mono">{insp.totalFileCount ?? (insp.files || []).length} 个文件</span>
                    {insp.untrackedCount ? <span class="mini-tag mono">{insp.untrackedCount} 个未跟踪</span> : null}
                    {!rolledBack && insp.mergePreflight?.checked ? (
                      <span class="mini-tag">
                        {insp.mergePreflight.canApplyCleanly ? "✓ 可干净合入" : "⚠ 存在冲突/脏区"}
                      </span>
                    ) : null}
                  </div>
                  {(insp.files || []).length > 0 ? (
                    <div class="file-list">
                      {(insp.files || []).map((f) => {
                        const canOpen = f.openable === true && Boolean(f.absPath);
                        return (
                          <button
                            key={f.relPath}
                            type="button"
                            class="file-row"
                            disabled={!canOpen}
                            title={canOpen ? f.absPath! : "非受管常规文件或已删除，不可预览"}
                            onClick={() => canOpen && f.absPath && onOpenFile(f.absPath)}
                          >
                            <span class="mini-tag mono">{f.code.trim() || "M"}</span>
                            <span class="truncate mono">{f.relPath}</span>
                            {!canOpen ? <span class="mini-tag muted-tag">不可预览</span> : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {insp.diff ? (
                    <pre class="diff-pre">
                      {insp.diff.split(/\r?\n/).slice(0, 400).map((line, idx) => {
                        const cls =
                          line.startsWith("+") && !line.startsWith("+++")
                            ? "diff-add"
                            : line.startsWith("-") && !line.startsWith("---")
                              ? "diff-del"
                              : line.startsWith("@@")
                                ? "diff-hunk"
                                : "";
                        return (
                          <div key={idx} class={cls}>
                            {line || " "}
                          </div>
                        );
                      })}
                    </pre>
                  ) : null}
                </div>
              ) : null}
            </section>
          );
        })
      )}

      {delivery.hasMore && delivery.nextCursor && onLoadMoreDelivery ? (
        <div class="load-more-row">
          <button type="button" class="btn" disabled={opBusy} onClick={onLoadMoreDelivery}>
            加载更多 Worktree
          </button>
        </div>
      ) : null}
    </div>
  );
}
