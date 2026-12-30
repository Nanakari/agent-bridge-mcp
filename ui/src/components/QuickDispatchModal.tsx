import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { quotaText } from "../contracts/monitor.ts";
import type {
  DispatchPreviewResult,
  ModelCatalogEntry,
  ModelPresetEntry,
  MonitorModelsSnapshot,
} from "../contracts/monitor.ts";
import type { Transport } from "../transport/types.ts";
import { TransportError } from "../transport/types.ts";

export type StudioTab = "dispatch" | "models";

export interface QuickDispatchModalProps {
  open: boolean;
  initialTab: StudioTab;
  observeOnly?: boolean;
  scopeEpoch: number;
  defaultCwd: string;
  defaultGroupId: string;
  transport: Transport;
  onClose: () => void;
  onDispatched: (jobId: string, originScopeEpoch: number) => void;
  onShowToast: (msg: string) => void;
}

const INTENSITY_OPTIONS: Array<{ id: string; label: string; hint: string }> = [
  { id: "", label: "跟随选择器/预设", hint: "未覆盖，尊重 spec 后缀或预设默认" },
  { id: "fast", label: "快速", hint: "low" },
  { id: "normal", label: "标准", hint: "medium" },
  { id: "deep", label: "深度", hint: "high" },
  { id: "max", label: "极限", hint: "xhigh / max" },
];

const RUNNER_SHORTCUTS: Array<{ id: string; label: string; target: string }> = [
  { id: "codex", label: "Codex", target: "codex_run" },
  { id: "dsh", label: "DSH", target: "dsh_run" },
  { id: "agy", label: "Antigravity", target: "agy_run" },
  { id: "claude", label: "Claude", target: "claude_run" },
  { id: "llm", label: "LLM", target: "llm_run" },
];

const TRUST_LABEL: Record<string, string> = {
  verified: "已实测",
  catalog: "目录探测",
  configured: "配置声明",
  unverified: "未验证",
};

function makeRequestKey(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `ui-${prefix}-${Date.now().toString(36)}-${rand}`.slice(0, 120);
}

export function QuickDispatchModal({
  open,
  initialTab,
  observeOnly = false,
  scopeEpoch,
  defaultCwd,
  defaultGroupId,
  transport,
  onClose,
  onDispatched,
  onShowToast,
}: QuickDispatchModalProps) {
  const [tab, setTab] = useState<StudioTab>(observeOnly ? "models" : initialTab);
  const [catalog, setCatalog] = useState<MonitorModelsSnapshot | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [modelSearch, setModelSearch] = useState("");
  const [showUnavailable, setShowUnavailable] = useState(false);

  // Quick Dispatch state (P1-11: strictly reset on open/scopeEpoch; P1-13: "" = unset!)
  const [spec, setSpec] = useState("codex");
  const [explicitTarget, setExplicitTarget] = useState("");
  const [explicitModel, setExplicitModel] = useState("");
  const [explicitProvider, setExplicitProvider] = useState("");
  const [intensity, setIntensity] = useState("");
  const [allowDefaultFallback, setAllowDefaultFallback] = useState(false);
  const [writeMode, setWriteMode] = useState(false);
  const [cwd, setCwd] = useState(defaultCwd);
  const [groupId, setGroupId] = useState(defaultGroupId);
  const [jobTitle, setJobTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [preview, setPreview] = useState<DispatchPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewRevision, setPreviewRevision] = useState(0);
  const [previewedDraft, setPreviewedDraft] = useState<object | null>(null);
  const draft = useMemo(() => ({
    ...(spec.trim() ? { spec: spec.trim() } : {}),
    ...(explicitTarget.trim() ? { target: explicitTarget.trim() } : {}),
    ...(explicitModel.trim() ? { model: explicitModel.trim() } : {}),
    ...(explicitProvider.trim() ? { provider: explicitProvider.trim() } : {}),
    ...(intensity ? { intensity } : {}),
    write: writeMode,
    ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
    ...(groupId.trim() ? { group_id: groupId.trim() } : {}),
    ...(jobTitle.trim() ? { job_title: jobTitle.trim() } : {}),
    allow_default_intensity: allowDefaultFallback,
  }), [spec, explicitTarget, explicitModel, explicitProvider, intensity, writeMode, cwd,
    groupId, jobTitle, allowDefaultFallback, scopeEpoch, previewRevision]);
  const previewStale = previewedDraft !== draft;
  const [submitting, setSubmitting] = useState(false);

  const requestKeyRef = useRef<string>(makeRequestKey("dispatch"));
  const modalSessionRef = useRef(0);
  const catalogSeqRef = useRef(0);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const composingRef = useRef(false);

  // Preset editor state
  const [presetName, setPresetName] = useState("");
  const [presetTarget, setPresetTarget] = useState("codex_run");
  const [presetProvider, setPresetProvider] = useState("");
  const [presetModel, setPresetModel] = useState("");
  const [presetIntensity, setPresetIntensity] = useState("auto");
  const [presetLabel, setPresetLabel] = useState("");
  const [presetFavorite, setPresetFavorite] = useState(false);
  const [presetBusy, setPresetBusy] = useState(false);

  // P1-11 / R2-P1-11: Increment modalSessionRef AND fully reset ALL draft fields whenever modal opens, closes,
  // or project/group scopeEpoch changes so stale responses from a prior project/session NEVER touch a new form!
  useEffect(() => {
    modalSessionRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    catalogAbortRef.current?.abort();
    catalogAbortRef.current = null;
    if (!open) {
      setSubmitting(false);
      return;
    }
    setTab(observeOnly ? "models" : initialTab);
    setSpec("codex");
    setExplicitTarget("");
    setExplicitModel("");
    setExplicitProvider("");
    setPrompt("");
    setJobTitle("");
    setCwd(defaultCwd);
    setGroupId(defaultGroupId);
    setWriteMode(false);
    setAllowDefaultFallback(false);
    setIntensity("");
    setPreview(null);
    setPreviewedDraft(null);
    setSubmitting(false);
    requestKeyRef.current = makeRequestKey("dispatch");
    void loadCatalog(false);
  }, [open, initialTab, observeOnly, scopeEpoch, defaultCwd, defaultGroupId]);

  const loadCatalog = async (refresh: boolean, refreshQuota = false) => {
    catalogAbortRef.current?.abort();
    const ctrl = new AbortController();
    catalogAbortRef.current = ctrl;
    const seq = ++catalogSeqRef.current;
    const session = modalSessionRef.current;
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = await transport.request(
        "models",
        {
          mode: "models",
          refresh,
          ...(refreshQuota ? { refresh_quota: true } : {}),
          include_unavailable: true,
        },
        { signal: ctrl.signal }
      );
      if (catalogSeqRef.current !== seq || modalSessionRef.current !== session) return;
      setCatalog(res);
    } catch (err) {
      if (catalogSeqRef.current !== seq || modalSessionRef.current !== session) return;
      if (err instanceof TransportError && err.code === "ABORTED") return;
      setCatalogError(err instanceof TransportError ? err.message : String(err));
    } finally {
      if (catalogSeqRef.current === seq && modalSessionRef.current === session) {
        setCatalogLoading(false);
      }
    }
  };

  // P1-12: Sequence-guarded + AbortController-backed preview; invalidates stale preview IMMEDIATELY on input change!
  useEffect(() => {
    if (!open || observeOnly || tab !== "dispatch") return;
    setPreviewedDraft(null);
    previewAbortRef.current?.abort();
    const seq = ++previewSeqRef.current;

    const timer = setTimeout(() => {
      const ctrl = new AbortController();
      previewAbortRef.current = ctrl;
      setPreviewLoading(true);
      void transport
        .request(
          "dispatchPreview",
          { mode: "dispatch_preview", ...draft, prompt: prompt.trim() },
          { signal: ctrl.signal }
        )
        .then((res) => {
          if (previewSeqRef.current !== seq) return;
          setPreview(res);
          setPreviewedDraft(draft);
        })
        .catch((err) => {
          if (previewSeqRef.current !== seq) return;
          if (err instanceof TransportError && err.code === "ABORTED") return;
          setPreview({
            ok: false,
            errorCode: err instanceof TransportError ? err.code : "PREVIEW_ERROR",
            reason: err instanceof Error ? err.message : String(err),
          });
          setPreviewedDraft(draft);
        })
        .finally(() => {
          if (previewSeqRef.current === seq) {
            setPreviewLoading(false);
          }
        });
    }, 180);

    return () => {
      clearTimeout(timer);
      previewAbortRef.current?.abort();
    };
  }, [
    open,
    observeOnly,
    tab,
    draft,
  ]);

  if (!open) return null;

  const selectShortcut = (value: string) => {
    setSpec(value);
    setExplicitTarget("");
    setExplicitModel("");
    setExplicitProvider("");
  };

  const handleSelectPreset = (p: ModelPresetEntry) => {
    if (observeOnly) return;
    selectShortcut(p.alias);
    setIntensity("");
    setAllowDefaultFallback(false);
    setTab("dispatch");
  };

  const handleSelectModel = (m: ModelCatalogEntry) => {
    if (observeOnly) return;
    setSpec(m.target);
    setExplicitTarget(m.target);
    setExplicitModel(m.model || "");
    setExplicitProvider(m.provider && (m.target === "dsh_run" || m.target === "llm_run") ? m.provider : "");
    setIntensity("");
    setAllowDefaultFallback(false);
    if (m.target === "llm_run" || m.target === "codex_review") setWriteMode(false);
    setTab("dispatch");
  };

  const handleDispatch = async () => {
    if (observeOnly || submitting || composingRef.current || previewLoading || previewStale || !preview?.ok) return;
    if (!prompt.trim()) {
      onShowToast("请先输入任务描述");
      return;
    }
    if (writeMode && !cwd.trim()) {
      onShowToast("隔离写入模式必须明确指定目标工作目录 cwd");
      return;
    }
    const submitEpoch = scopeEpoch;
    const submitSession = modalSessionRef.current;
    setSubmitting(true);
    try {
      const res = await transport.request("quickDispatch", {
        ...draft,
        prompt: prompt.trim(),
        ...(preview.configRawHash ? { expected_raw_hash: preview.configRawHash } : {}),
        ...(preview.planDigest ? { expected_plan_digest: preview.planDigest } : {}),
        request_key: requestKeyRef.current,
      });
      onShowToast(`${res.deduplicated ? "已复用原任务" : "已派发任务"} ${res.jobId} (${res.target})`);
      onDispatched(res.jobId, submitEpoch);
      // R2-P1-11: Only reset form / close modal if user is STILL in the exact same modal session!
      if (modalSessionRef.current === submitSession) {
        requestKeyRef.current = makeRequestKey("dispatch");
        setPrompt("");
        setJobTitle("");
        onClose();
      }
    } catch (err) {
      const msg = err instanceof TransportError ? err.message : String(err);
      if (modalSessionRef.current === submitSession) {
        if (err instanceof TransportError && (err.code === "CONFIG_CONFLICT" || err.code === "DISPATCH_PLAN_CHANGED")) {
          setPreviewRevision((revision) => revision + 1);
          void loadCatalog(false);
        }
      }
      onShowToast(`派发失败：${msg}`);
    } finally {
      if (modalSessionRef.current === submitSession) {
        setSubmitting(false);
      }
    }
  };

  const handleToggleFavorite = async (
    entry: string,
    currentlyFav: boolean,
    inheritedPresets: string[] = []
  ) => {
    if (observeOnly || presetBusy || !catalog) return;
    setPresetBusy(true);
    try {
      await transport.request("presetManage", {
        action: "favorite",
        entry,
        enabled: !currentlyFav,
        ...(!currentlyFav === false && inheritedPresets.length > 0
          ? { clear_inherited_presets: inheritedPresets }
          : {}),
        expected_raw_hash: catalog.rawHash,
      });
      onShowToast(
        !currentlyFav
          ? `已收藏 ${entry}`
          : inheritedPresets.length > 0
            ? `已取消收藏 ${entry}（含关联预设 ${inheritedPresets.join(", ")}）`
            : `已取消收藏 ${entry}`
      );
      await loadCatalog(false);
    } catch (err) {
      onShowToast(`收藏更新失败：${err instanceof TransportError ? err.message : String(err)}`);
    } finally {
      setPresetBusy(false);
    }
  };

  const handleSavePreset = async () => {
    if (observeOnly || presetBusy || !catalog) return;
    const cleanName = presetName.trim().replace(/^@/, "");
    if (!cleanName) {
      onShowToast("请输入预设名称（如 codex-deep）");
      return;
    }
    setPresetBusy(true);
    try {
      await transport.request("presetManage", {
        action: "upsert",
        name: cleanName,
        spec: {
          target: presetTarget,
          ...(presetProvider.trim() ? { provider: presetProvider.trim() } : {}),
          ...(presetModel.trim() ? { model: presetModel.trim() } : {}),
          ...(presetIntensity !== "auto" ? { intensity: presetIntensity } : {}),
          ...(presetLabel.trim() ? { label: presetLabel.trim() } : {}),
          ...(presetFavorite ? { favorite: true } : {}),
        },
        expected_raw_hash: catalog.rawHash,
      });
      onShowToast(`已保存预设 @${cleanName}`);
      setPresetName("");
      setPresetProvider("");
      setPresetModel("");
      setPresetLabel("");
      setPresetIntensity("auto");
      setPresetFavorite(false);
      await loadCatalog(false);
    } catch (err) {
      onShowToast(`保存预设失败：${err instanceof TransportError ? err.message : String(err)}`);
    } finally {
      setPresetBusy(false);
    }
  };

  const handleDeletePreset = async (name: string) => {
    if (observeOnly || presetBusy || !catalog) return;
    setPresetBusy(true);
    try {
      await transport.request("presetManage", {
        action: "delete",
        name,
        expected_raw_hash: catalog.rawHash,
      });
      onShowToast(`已删除预设 @${name}`);
      await loadCatalog(false);
    } catch (err) {
      onShowToast(`删除预设失败：${err instanceof TransportError ? err.message : String(err)}`);
    } finally {
      setPresetBusy(false);
    }
  };

  const q = modelSearch.trim().toLowerCase();
  const visibleModels = (catalog?.models || []).filter((m) => {
    if (!showUnavailable && !m.callable) return false;
    if (!q) return true;
    return (
      m.canonicalId.toLowerCase().includes(q) ||
      m.displayName.toLowerCase().includes(q) ||
      (m.provider || "").toLowerCase().includes(q) ||
      m.target.toLowerCase().includes(q)
    );
  });

  const unsupportedIntensity = preview?.ok === false && preview.errorCode === "UNSUPPORTED_REASONING_CONTROL";
  const previewTarget = preview?.preview?.target || explicitTarget || "";
  const writeDisallowed = previewTarget === "llm_run" || previewTarget === "codex_review";
  const canSubmit =
    !observeOnly &&
    !submitting &&
    !previewLoading &&
    !previewStale &&
    Boolean(prompt.trim()) &&
    Boolean(preview?.ok) &&
    preview?.callable !== false &&
    (!writeMode || Boolean(cwd.trim()));

  return (
    <div class="modal-backdrop" role="dialog" aria-modal="true" aria-label="快捷派单与模型预设">
      <div class="modal-sheet">
        <div class="modal-head">
          <div class="modal-tabs">
            {!observeOnly ? (
              <button
                type="button"
                class={`btn sm ${tab === "dispatch" ? "btn-primary" : ""}`}
                onClick={() => setTab("dispatch")}
              >
                快捷派单
              </button>
            ) : null}
            <button
              type="button"
              class={`btn sm ${tab === "models" || observeOnly ? "btn-primary" : ""}`}
              onClick={() => setTab("models")}
            >
              模型与预设{catalog ? ` (${catalog.presets.length} 预设 / ${catalog.returnedCount} 模型)` : ""}
            </button>
            {observeOnly ? <span class="mini-tag warn">只读浏览模式</span> : null}
          </div>
          <button type="button" class="icon-btn" onClick={onClose} title="关闭">
            ✕
          </button>
        </div>

        {!observeOnly && tab === "dispatch" ? (
          <div class="modal-body">
            <div class="studio-section">
              <div class="studio-label">选择执行器或 @preset</div>
              <div class="pill-wrap">
                {(catalog?.presets || []).map((p) => (
                  <button
                    key={p.alias}
                    type="button"
                    class={`btn sm ${spec === p.alias ? "btn-primary" : ""}`}
                    disabled={!p.callable}
                    title={p.callable ? `${p.target} · ${p.model || "默认"}` : p.reason || "不可调用"}
                    onClick={() => handleSelectPreset(p)}
                  >
                    {p.favorite ? "★ " : ""}
                    {p.alias}
                  </button>
                ))}
                {RUNNER_SHORTCUTS.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    class={`btn sm ${spec === r.id && !explicitModel ? "btn-primary" : ""}`}
                    onClick={() => {
                      selectShortcut(r.id);
                      setAllowDefaultFallback(false);
                      if (r.target === "llm_run") setWriteMode(false);
                    }}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
              <div class="inline-grid-2">
                <label class="field-col">
                  <span>快捷选择器（@preset[:强度] / runner[:强度] / model）</span>
                  <input
                    class="text-input"
                    value={spec}
                    onInput={(e) => selectShortcut(e.currentTarget.value)}
                    placeholder="如 @codex-deep、codex:deep、dsh、agy"
                  />
                </label>
                <label class="field-col">
                  <span>任务标题（可选）</span>
                  <input
                    class="text-input"
                    value={jobTitle}
                    onInput={(e) => setJobTitle((e.currentTarget as HTMLInputElement).value)}
                    placeholder="如：核查登录态刷新边界"
                  />
                </label>
              </div>
              {explicitModel ? (
                <div class="muted" style={{ fontSize: "12px" }}>
                  已选模型：<span class="mono">{explicitModel}</span>
                  {explicitProvider ? ` · provider=${explicitProvider}` : ""}
                </div>
              ) : null}
            </div>

            <div class="studio-section">
              <div class="studio-label">思考强度覆盖（诚实能力控制）</div>
              <div class="pill-wrap">
                {INTENSITY_OPTIONS.map((opt) => (
                  <button
                    key={opt.id || "unset"}
                    type="button"
                    class={`btn sm ${intensity === opt.id ? "btn-primary" : ""}`}
                    onClick={() => {
                      setIntensity(opt.id);
                      if (!opt.id) setAllowDefaultFallback(false);
                    }}
                    title={opt.hint}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {unsupportedIntensity ? (
                <div class="banner warn">
                  <div>{preview?.reason}</div>
                  <label class="check-inline">
                    <input
                      type="checkbox"
                      checked={allowDefaultFallback}
                      onChange={(e) => setAllowDefaultFallback((e.currentTarget as HTMLInputElement).checked)}
                    />
                    <span>明确知晓：仍按该执行器默认强度执行（不伪造强度参数）</span>
                  </label>
                </div>
              ) : null}
            </div>

            <div class="studio-section">
              <div class="inline-grid-2">
                <div class="field-col">
                  <span>权限边界（预设永不提权）</span>
                  <div class="pill-wrap">
                    <button
                      type="button"
                      class={`btn sm ${!writeMode ? "btn-primary" : ""}`}
                      onClick={() => setWriteMode(false)}
                    >
                      只读分析（默认）
                    </button>
                    <button
                      type="button"
                      class={`btn sm ${writeMode ? "btn-danger" : ""}`}
                      disabled={writeDisallowed}
                      title={writeDisallowed ? "该目标不支持 Worktree 写入" : "创建独立 Git Worktree 隔离写入"}
                      onClick={() => setWriteMode(true)}
                    >
                      隔离写入（Worktree）
                    </button>
                  </div>
                </div>
                <label class="field-col">
                  <span>任务组 group_id（可选）</span>
                  <input
                    class="text-input mono"
                    value={groupId}
                    onInput={(e) => setGroupId((e.currentTarget as HTMLInputElement).value)}
                    placeholder="留空则单任务"
                  />
                </label>
              </div>
              <label class="field-col">
                <span>工作目录 cwd{writeMode ? "（隔离写入必填）" : "（可选）"}</span>
                <input
                  class="text-input mono"
                  value={cwd}
                  onInput={(e) => setCwd((e.currentTarget as HTMLInputElement).value)}
                  placeholder={writeMode ? "请明确输入 Git 仓库根目录路径" : "留空使用服务端当前工作区"}
                />
              </label>
            </div>

            <div class="studio-section">
              <label class="field-col">
                <span>任务指令</span>
                <textarea
                  class="textarea-input"
                  rows={4}
                  value={prompt}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  onInput={(e) => setPrompt((e.currentTarget as HTMLTextAreaElement).value)}
                  placeholder="描述要委派的具体任务、检查范围或目标文件..."
                />
              </label>
            </div>

            <div class="preview-box">
              <div class="section-head">
                <strong>派单前预览</strong>
                <span class="mono muted">
                  {previewLoading || previewStale ? "校验中…" : preview?.ok ? "已锁定计划" : "需调整"}
                </span>
              </div>
              {preview?.ok && preview.preview ? (
                <>
                  <div class="preview-grid">
                    <span>目标：<b class="mono">{preview.preview.target}</b></span>
                    {preview.preview.provider && (
                      <span>供应商：<b class="mono">{preview.preview.provider}</b></span>
                    )}
                    <span>模型：<b class="mono">{preview.preview.model}</b></span>
                    <span>
                      强度：<b>
                        {preview.preview.intensity.applied
                          ? `${preview.preview.intensity.parameter}=${preview.preview.intensity.value}`
                          : preview.preview.intensity.supported
                            ? "默认"
                            : "默认（不支持单次调节）"}
                      </b>
                    </span>
                    <span>
                      沙箱：<b>{preview.preview.sandbox}{preview.preview.worktree ? " + Worktree" : ""}</b>
                    </span>
                  </div>
                  {preview.callable === false ? (
                    <div class="banner danger">当前不可调用：{preview.unavailableReason}</div>
                  ) : null}
                  {preview.warnings?.map((w, idx) => (
                    <div key={idx} class="banner warn">
                      {w}
                    </div>
                  ))}
                </>
              ) : preview && !preview.ok ? (
                <div class="banner danger">{preview.reason || preview.errorCode}</div>
              ) : null}
            </div>

            <div class="modal-foot">
              <button type="button" class="btn" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                class="btn btn-primary"
                disabled={!canSubmit}
                onClick={() => void handleDispatch()}
              >
                {submitting ? "派发中…" : writeMode ? "隔离 Worktree 派发" : "只读派发任务"}
              </button>
            </div>
          </div>
        ) : (
          <div class="modal-body">
            <div class="section-head">
              <div class="inline-form-btns">
                <input
                  class="text-input"
                  style={{ width: "200px" }}
                  value={modelSearch}
                  onInput={(e) => setModelSearch((e.currentTarget as HTMLInputElement).value)}
                  placeholder="筛选模型 / provider / target"
                />
                <label class="check-inline">
                  <input
                    type="checkbox"
                    checked={showUnavailable}
                    onChange={(e) => setShowUnavailable((e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span>显示不可用</span>
                </label>
              </div>
              <button
                type="button"
                class="btn sm"
                disabled={catalogLoading}
                onClick={() => void loadCatalog(true)}
              >
                {catalogLoading ? "探测中…" : "实时探测刷新"}
              </button>
            </div>

            {catalogError ? <div class="banner danger">{catalogError}</div> : null}
            {catalog?.corruptConfig ? (
              <div class="banner danger">配置文件损坏（Fail-Closed），预设编辑已自动禁用。</div>
            ) : null}

            {catalog?.quotas && (
              <div class="studio-section">
                <div class="section-head">
                  <div class="studio-label">账户额度
                    {catalog.orchestration && <span class="muted"> · 派单 {catalog.orchestration.dispatchMode} · 深度 {catalog.orchestration.defaultDepth}</span>}
                  </div>
                  {!observeOnly && <button type="button" class="btn sm" disabled={catalogLoading || catalog.corruptConfig || catalog.quotas.codex?.reason === "disabled"}
                    onClick={() => void loadCatalog(false, true)}>查询 Codex 额度</button>}
                </div>
                {Object.entries(catalog.quotas).map(([id, q]) => (
                  <div class="quota-row" key={id}>
                    <strong>{id}</strong>
                    <span>{q.status === "exhausted" ? "已用尽 · " : ""}{quotaText(q)}</span>
                    {q.checkedAt && <small class="muted">{q.cached ? "缓存" : "查询"}于 {new Date(q.checkedAt).toLocaleTimeString()}</small>}
                  </div>
                ))}
                <small class="muted">额度仅供参考，不影响派单。查询使用本机 Codex 登录账户。</small>
              </div>
            )}

            <div class="studio-section">
              <div class="studio-label">
                已配置 @preset（{catalog?.presets.length || 0}）
                {catalog?.rawHash ? <span class="mono muted"> · hash {catalog.rawHash}</span> : null}
              </div>
              {catalog && catalog.presets.length > 0 ? (
                <div class="task-list">
                  {catalog.presets.map((p) => (
                    <div key={p.alias} class="resource-proc-row">
                      <div class="truncate">
                        <strong>{p.favorite ? "★ " : ""}{p.alias}</strong>{" "}
                        <span class="mini-tag mono">{p.target}</span>{" "}
                        <span class="mono muted">{p.model || "默认"}</span>{" "}
                        <span class="mini-tag">
                          {p.reasoningControl.supported
                            ? `强度:${p.reasoning_effort || p.effort || "默认"}`
                            : "仅默认强度"}
                        </span>
                      </div>
                      {!observeOnly ? (
                        <div class="inline-form-btns">
                          <button
                            type="button"
                            class="btn sm"
                            disabled={presetBusy}
                            onClick={() => void handleToggleFavorite(p.alias, p.favorite)}
                          >
                            {p.favorite ? "★" : "☆"}
                          </button>
                          <button
                            type="button"
                            class="btn sm btn-primary"
                            disabled={!p.callable}
                            onClick={() => handleSelectPreset(p)}
                          >
                            派单
                          </button>
                          <button
                            type="button"
                            class="btn sm btn-danger"
                            disabled={presetBusy || Boolean(catalog.corruptConfig)}
                            onClick={() => void handleDeletePreset(p.name)}
                          >
                            删
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div class="muted">暂无 @preset{observeOnly ? "。" : "，可在下方快速创建常用组合。"}</div>
              )}
            </div>

            {!observeOnly ? (
              <div class="studio-section preview-box">
                <div class="studio-label">新增 / 更新 @preset（仅允许目标、模型、思考强度与标签）</div>
                <div class="inline-grid-2">
                  <input
                    class="text-input"
                    value={presetName}
                    onInput={(e) => setPresetName((e.currentTarget as HTMLInputElement).value)}
                    placeholder="预设名，如 codex-deep"
                  />
                  <select
                    class="scope-select"
                    value={presetTarget}
                    onChange={(e) => setPresetTarget((e.currentTarget as HTMLSelectElement).value)}
                  >
                    <option value="codex_run">codex_run（支持思考强度）</option>
                    <option value="codex_review">codex_review（支持思考强度）</option>
                    <option value="agy_run">agy_run（支持思考强度）</option>
                    <option value="dsh_run">dsh_run（仅默认强度）</option>
                    <option value="claude_run">claude_run（仅默认强度）</option>
                    <option value="llm_run">llm_run（仅默认强度）</option>
                  </select>
                  <input
                    class="text-input mono"
                    value={presetModel}
                    onInput={(e) => setPresetModel((e.currentTarget as HTMLInputElement).value)}
                    placeholder="模型 ID（可选）"
                  />
                  <input
                    class="text-input mono"
                    value={presetProvider}
                    onInput={(e) => setPresetProvider((e.currentTarget as HTMLInputElement).value)}
                    placeholder="Provider（dsh_run / llm_run 可选）"
                  />
                  <select
                    class="scope-select"
                    value={presetIntensity}
                    onChange={(e) => setPresetIntensity((e.currentTarget as HTMLSelectElement).value)}
                  >
                    <option value="auto">默认强度（auto）</option>
                    <option value="fast">快速（fast）</option>
                    <option value="normal">标准（normal）</option>
                    <option value="deep">深度（deep）</option>
                    <option value="max">极限（max）</option>
                  </select>
                  <input
                    class="text-input"
                    value={presetLabel}
                    onInput={(e) => setPresetLabel((e.currentTarget as HTMLInputElement).value)}
                    placeholder="显示标签（可选）"
                  />
                </div>
                <div class="section-head" style={{ marginTop: "8px" }}>
                  <label class="check-inline">
                    <input
                      type="checkbox"
                      checked={presetFavorite}
                      onChange={(e) => setPresetFavorite((e.currentTarget as HTMLInputElement).checked)}
                    />
                    <span>设为收藏 ★</span>
                  </label>
                  <button
                    type="button"
                    class="btn sm btn-primary"
                    disabled={presetBusy || Boolean(catalog?.corruptConfig) || !presetName.trim()}
                    onClick={() => void handleSavePreset()}
                  >
                    {presetBusy ? "保存中…" : "保存预设"}
                  </button>
                </div>
              </div>
            ) : null}

            <div class="studio-section">
              <div class="studio-label">模型目录（显示 {visibleModels.length} 项）</div>
              <div class="task-list" style={{ maxHeight: "220px", overflowY: "auto" }}>
                {visibleModels.map((m) => (
                  <div key={m.canonicalId} class="resource-proc-row">
                    <div class="truncate">
                      <span class="mono">{m.favorite ? "★ " : ""}{m.canonicalId}</span>{" "}
                      {m.inheritedFavoriteFrom && m.inheritedFavoriteFrom.length > 0 && !m.directFavorite ? (
                        <span class="mini-tag" title={`继承自预设收藏：${m.inheritedFavoriteFrom.join(", ")}`}>
                          继承收藏({m.inheritedFavoriteFrom.join(",")})
                        </span>
                      ) : null}{" "}
                      <span class="mini-tag">{TRUST_LABEL[m.trustLevel || "unverified"] || m.trustLevel}</span>{" "}
                      <span class="mini-tag">
                        {m.reasoningControl.supported ? `${m.reasoningControl.parameter}` : "仅默认强度"}
                      </span>
                      {!m.callable && m.reason ? <div class="muted">{m.reason}</div> : null}
                    </div>
                    {!observeOnly ? (
                      <div class="inline-form-btns">
                        <button
                          type="button"
                          class="btn sm"
                          disabled={presetBusy}
                          title={
                            m.favorite && m.inheritedFavoriteFrom?.length
                              ? `取消收藏（同时清除预设 ${m.inheritedFavoriteFrom.join(", ")} 收藏）`
                              : m.favorite
                                ? "取消收藏"
                                : "收藏此模型"
                          }
                          onClick={() =>
                            void handleToggleFavorite(
                              m.canonicalId,
                              Boolean(m.favorite),
                              m.inheritedFavoriteFrom || []
                            )
                          }
                        >
                          {m.favorite ? "★" : "☆"}
                        </button>
                        <button
                          type="button"
                          class="btn sm btn-primary"
                          disabled={!m.callable}
                          onClick={() => handleSelectModel(m)}
                        >
                          用此派单
                        </button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
