import { useRef, useState } from "preact/hooks";
import type { Acceptance } from "../contracts/delivery.ts";
import type { Transport, MonitorOperations } from "../transport/types.ts";

type Decision = MonitorOperations["workflowDecision"];
const results: Record<string, string> = {
  pass: "通过",
  passed: "通过",
  failed: "失败",
  changes: "需修改",
  unknown: "未确认",
};
const states: Record<string, string> = {
  applied: "已交付",
  rolled_back: "已回滚",
  revised: "已有新版",
  held: "已暂存",
};
const gates = { ready: "可以交付 · 待预检", manual: "需人工确认", blocked: "交付受阻" };

export function AcceptancePanel({
  info,
  transport,
  observeOnly,
  busy,
  refresh,
  toast,
}: {
  info: Acceptance;
  transport: Transport;
  observeOnly: boolean;
  busy: boolean;
  refresh: () => void;
  toast: (msg: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [form, setForm] = useState(false);
  const [note, setNote] = useState("");
  const [paths, setPaths] = useState("");
  const [subset, setSubset] = useState(false);
  const [preview, setPreview] = useState<Decision["output"] | null>(null);
  const [details, setDetails] = useState<Decision["output"] | null>(null);
  const [comparison, setComparison] = useState<Decision["output"] | null>(null);
  const [error, setError] = useState("");
  const key = useRef("");
  const disabled = busy || pending;
  const editable = Boolean(info.writer && ["pending", "held"].includes(info.state));
  const run = async (input: Omit<Decision["input"], "run_id">) => {
    if (disabled || observeOnly) return;
    setPending(true);
    setError("");
    try {
      const out = await transport.request("workflowDecision", { ...input, run_id: info.runId });
      if (input.action === "acceptance") {
        setDetails(out);
        return;
      }
      if (input.action === "compare") {
        setComparison(out);
        return;
      }
      if (input.action === "rollback" && !input.confirm) {
        setPreview(out);
        return;
      }
      toast(
        input.action === "rework"
          ? "已启动返工、评审和检查 · " + out.runId.slice(0, 11)
          : input.action === "hold"
            ? "已暂存候选版本"
            : input.action === "release"
              ? "已解除暂存"
              : "已回滚本次交付",
      );
      setForm(false);
      setPreview(null);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPreview(null);
    } finally {
      setPending(false);
    }
  };
  const revise = () => {
    const list = paths
      .split(/\r?\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    key.current ||= "revision-" + crypto.randomUUID();
    void run({
      action: "rework",
      note: note.trim(),
      confirm: true,
      request_key: key.current,
      ...(subset ? { keep: list } : list.length ? { scope: list } : {}),
    });
  };
  return (
    <section class="acceptance-panel" data-gate={info.gate}>
      <div class="section-head">
        <strong>{states[info.state] || gates[info.gate]}</strong>
        <span class="mono muted" title={info.runId}>
          {info.runId.slice(0, 11)} · {Math.round(info.elapsedMs / 1000)} 秒
        </span>
      </div>
      <div class="pill-wrap">
        <span>{info.fileCount} 个文件</span>
        <span class="mono">
          +{info.added} / −{info.deleted}
        </span>
        {info.binaryFiles > 0 && <span>二进制文件 {info.binaryFiles}</span>}
        {info.parentId && <span>本轮变动 {info.changesSinceParent} 个文件</span>}
        <span>
          独立评审 · {results[info.review] || info.review} · {info.findings} 条意见
        </span>
        <span>项目检查 · {results[info.checks] || info.checks}</span>
      </div>
      <div class="pill-wrap">
        {info.steps.map((step) => (
          <span class="mini-tag" key={step.id}>
            {step.id === "registered-script" ? info.profile : step.id} · {results[step.result] || step.result}
            {step.count != null ? " (" + step.count + ")" : ""}
          </span>
        ))}
      </div>
      {!observeOnly && (
        <button
          type="button"
          class="btn sm"
          disabled={disabled}
          onClick={() => (details ? setDetails(null) : void run({ action: "acceptance" }))}
        >
          {details ? "收起验收详情" : "查看文件和评审意见"}
        </button>
      )}
      {details && !observeOnly && (
        <div class="acceptance-details">
          {details.reason && <div class="banner warn">{details.reason}</div>}
          {editable && (
            <strong>{details.snapshotCurrent ? "当前快照与验收记录一致" : "无法确认当前快照，禁止交付"}</strong>
          )}
          {details.issues?.map((f, i) => (
            <p key={i}>
              <strong>
                {f.severity} · {f.path}:{f.line}
              </strong>
              　{f.evidence}
            </p>
          ))}
          {details.files?.map(
            (f) =>
              typeof f !== "string" && (
                <div class="mono" key={f.path}>
                  {f.path}　{f.binary ? "二进制文件" : "+" + f.added + " / −" + f.deleted}
                </div>
              ),
          )}
        </div>
      )}
      {!observeOnly && info.parentId && info.writer && (
        <button
          type="button"
          class="btn sm"
          disabled={disabled}
          onClick={() => (comparison ? setComparison(null) : void run({ action: "compare" }))}
        >
          {comparison ? "收起版本对比" : "对比返工前后"}
        </button>
      )}
      {comparison && !observeOnly && (
        <div class="acceptance-compare">
          {[comparison.before, comparison.after].map(
            (v, i) =>
              v && (
                <div key={i}>
                  <strong>
                    {i ? "本版" : "上版"}相对基线的差异{v.truncated ? "（已截断）" : ""}
                  </strong>
                  <pre>{v.diff}</pre>
                </div>
              ),
          )}
        </div>
      )}
      {!observeOnly && editable && (
        <div class="board-actions-bar">
          <button class="btn sm" type="button" disabled={disabled} onClick={() => setForm(!form)}>
            要求返工
          </button>
          <button
            class="btn sm"
            type="button"
            disabled={disabled}
            onClick={() => void run({ action: info.state === "held" ? "release" : "hold" })}
          >
            {info.state === "held" ? "解除暂存" : "暂存此版本"}
          </button>
        </div>
      )}
      {form && editable && !observeOnly && (
        <div class="inline-form">
          <label>
            修改要求
            <textarea
              class="textarea-input"
              maxlength={2000}
              value={note}
              onInput={(e) => {
                key.current = "";
                setNote(e.currentTarget.value);
              }}
              placeholder="例如：简化登录表单，保留原有接口。"
            />
          </label>
          <label class="check-inline">
            <input
              type="checkbox"
              checked={subset}
              onChange={(e) => {
                key.current = "";
                setSubset(e.currentTarget.checked);
              }}
            />
            只保留上版中指定文件的原样改动
          </label>
          <label>
            {subset ? "要保留的文件，每行一个" : "允许修改的文件或目录，每行一个。留空表示不限定路径"}
            <textarea
              value={paths}
              class="textarea-input"
              placeholder="ui/src"
              onInput={(e) => {
                key.current = "";
                setPaths(e.currentTarget.value);
              }}
            />
          </label>
          <span class="muted">保存上一版，续接原会话。超出范围的结果将阻止交付。</span>
          <button
            class="btn sm btn-primary"
            type="button"
            disabled={disabled || !note.trim() || (subset && !paths.trim())}
            onClick={revise}
          >
            确认返工并重新验证
          </button>
        </div>
      )}
      {!observeOnly && info.state === "applied" && !preview && (
        <button type="button" class="btn sm" disabled={disabled} onClick={() => void run({ action: "rollback" })}>
          预检回滚
        </button>
      )}
      {!observeOnly && preview && (
        <div class="inline-form">
          <strong>将撤销本次交付的 {preview.files?.length} 个文件改动</strong>
          <code>{preview.files?.join(" · ")}</code>
          {preview.requiresHumanApproval ? (
            <code>
              请在本机终端执行 agent-bridge workflow rollback {info.runId} --confirm --review-id {preview.reviewId}
            </code>
          ) : (
            <button
              type="button"
              class="btn sm"
              disabled={disabled || !preview.reviewId}
              onClick={() => void run({ action: "rollback", confirm: true, review_id: preview.reviewId })}
            >
              确认回滚
            </button>
          )}
          <button type="button" class="btn sm" onClick={() => setPreview(null)}>
            取消
          </button>
        </div>
      )}
      {error && (
        <div class="banner danger" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}
