import {
  ACTIVE_STATUSES,
  type FontScale,
  type GroupStats,
  type MainTab,
  type MonitorScope,
  type ThemePreference,
} from "../contracts/monitor.ts";
import type { MonitorState } from "../state/store.ts";
import { fontScaleLabel, nextFontScale, nextThemePreference, themeLabel } from "../visual/theme.ts";

export interface TopBarProps {
  state: MonitorState;
  observeOnly?: boolean;
  pinnedProject?: boolean;
  onConversation: () => void;
  onSelectTab: (tab: MainTab) => void;
  onSelectScope: (scope: MonitorScope) => void;
  onOpenGroupDropdown: () => void;
  onOpenQuickDispatch: () => void;
  onOpenModelsStudio: () => void;
  onToggleResources: () => void;
  onRefresh: () => void;
  onCycleTheme: (next: ThemePreference) => void;
  onCycleFontScale: (next: FontScale) => void;
}

const TABS: Array<{ id: MainTab; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "board", label: "协同板" },
  { id: "members", label: "成员" },
  { id: "graph", label: "关系图" },
  { id: "delivery", label: "交付台" },
];

export function TopBar({
  state,
  observeOnly = false,
  pinnedProject = false,
  onConversation,
  onSelectTab,
  onSelectScope,
  onOpenGroupDropdown,
  onOpenQuickDispatch,
  onOpenModelsStudio,
  onToggleResources,
  onRefresh,
  onCycleTheme,
  onCycleFontScale,
}: TopBarProps) {
  const { connection, navigation, preferences, server, attention, actionQueue, deliverySummary } = state;

  // Merge known groups from groupDirectory and current snapshot
  const groupMap = new Map<string, GroupStats>();
  for (const g of state.groupDirectory?.groups || []) groupMap.set(g.groupId, g);
  for (const g of state.groupsById.values()) groupMap.set(g.groupId, g);
  const groupList = [...groupMap.values()];

  const loadedActiveCount = state.jobOrder.filter((id) => {
    const j = state.jobsById.get(id);
    return j && ACTIVE_STATUSES.has(j.status);
  }).length;
  const scopeActiveCount =
    state.scopeSummary.total > 0 || loadedActiveCount === 0
      ? state.scopeSummary.activeCount
      : loadedActiveCount;
  const globalActiveCount = state.globalSummary.activeCount;
  const maxConcurrent = state.globalSummary.maxConcurrent ?? 8;
  const hasConfigError = Boolean(state.policy.corruptConfig || state.policy.invalidApplyApproval);

  const urgentOrHighAttention =
    actionQueue.length > 0
      ? actionQueue.filter((a) => a.severity === "urgent" || a.severity === "high").length
      : attention.filter((a) => a.severity === "urgent" || a.severity === "high").length;

  const scopeValue =
    navigation.scope.kind === "group" && navigation.scope.groupId
      ? `group:${navigation.scope.groupId}`
      : navigation.scope.kind === "ungrouped"
        ? "ungrouped"
        : "recent";

  const handleScopeChange = (e: Event) => {
    const val = (e.currentTarget as HTMLSelectElement).value;
    const projectKey = navigation.scope.projectKey || null;
    if (val === "recent") onSelectScope({ kind: "recent", groupId: null, projectKey });
    else if (val === "ungrouped") onSelectScope({ kind: "ungrouped", groupId: null, projectKey });
    else if (val.startsWith("group:")) onSelectScope({ kind: "group", groupId: val.slice(6), projectKey });
  };

  const handleProjectChange = (e: Event) => {
    const val = (e.currentTarget as HTMLSelectElement).value;
    onSelectScope({
      kind: navigation.scope.kind,
      groupId: navigation.scope.groupId,
      projectKey: val || null,
    });
  };

  const res = state.resources;
  const resourceChipLabel = res
    ? `并发 ${res.concurrency.active}/${res.concurrency.max} · 当前服务 ${res.serverRssMB} MiB${
        res.workers.reportedCount > 0 ? ` · Worker ${res.workers.totalRssMB} MiB` : ""
      }`
    : navigation.scope.kind === "recent"
      ? `并发 ${globalActiveCount}/${maxConcurrent}`
      : `范围活跃 ${scopeActiveCount} · 全局 ${globalActiveCount}/${maxConcurrent}`;

  const syncLabel =
    connection.syncStatus === "live"
      ? "Live"
      : connection.syncStatus === "delayed"
        ? "延迟"
        : connection.syncStatus === "error"
          ? "断开"
          : "暂停";

  return (
    <header class="topbar">
      <div class="topbar-row">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">◆</span>
          <span class="brand-title">Agent Bridge</span>
          <span class="brand-version">v{server.version}</span>
        </div>

        <div class="topbar-controls">
          <button type="button" class="btn sm" onClick={onConversation}>任务对话</button>
          {observeOnly ? (
            <span class="mini-tag warn" title="独立本地 Web Monitor 当前为只读观察版，所有写操作与干预已在服务端禁用">
              观察版（只读）
            </span>
          ) : (
            <button
              type="button"
              class="btn sm btn-primary"
              title="快捷派单：直选执行器、模型、思考强度与读写边界"
              onClick={onOpenQuickDispatch}
            >
              + 派单
            </button>
          )}
          <button
            type="button"
            class="btn sm"
            title={observeOnly ? "只读浏览可用模型与 @preset 目录" : "浏览可用模型、reasoningControl 与管理 @preset"}
            onClick={onOpenModelsStudio}
          >
            模型/预设
          </button>
          {state.graph.replayMode !== "live" ? (
            <span class="mini-tag warn" title="关系图处于历史回放状态">
              回放中
            </span>
          ) : null}
          <span class={`live-pill status-${connection.syncStatus}`} title={connection.lastError || "实时同步状态"}>
            <span class="live-dot" aria-hidden="true" />
            <span>{syncLabel}</span>
          </span>
          <button
            type="button"
            class="icon-btn"
            title={`主题：${themeLabel(preferences.theme)}（点击切换）`}
            onClick={() => onCycleTheme(nextThemePreference(preferences.theme))}
          >
            ◐ {themeLabel(preferences.theme)}
          </button>
          <button
            type="button"
            class="icon-btn"
            title={`字号：${fontScaleLabel(preferences.fontScale)}（点击切换）`}
            onClick={() => onCycleFontScale(nextFontScale(preferences.fontScale))}
          >
            Aa {fontScaleLabel(preferences.fontScale)}
          </button>
          <button type="button" class="icon-btn" title="刷新当前视图" onClick={onRefresh}>
            ↻
          </button>
        </div>
      </div>

      <div class="topbar-scope-row">
        <label class="scope-select-wrap">
          <span class="sr-only">任务组范围</span>
          <select
            class="scope-select"
            value={scopeValue}
            onFocus={onOpenGroupDropdown}
            onClick={onOpenGroupDropdown}
            onChange={handleScopeChange}
            aria-label="切换任务组"
          >
            <option value="recent">全部最近任务</option>
            <option value="ungrouped">
              未分组{state.groupDirectory ? ` (${state.groupDirectory.ungroupedCount})` : ""}
            </option>
            {groupList.map((g) => (
              <option key={g.groupId} value={`group:${g.groupId}`}>
                组：{g.groupId} ({g.activeCount > 0 ? `${g.activeCount} 活跃 / ` : ""}共 {g.jobCount})
              </option>
            ))}
          </select>
        </label>
        {pinnedProject ? (
          <span class="policy-chip" title="服务端已按启动参数锁定当前项目范围，无法切换至其他项目">
            项目已锁定{state.projects[0]?.label ? `：${state.projects[0].label}` : ""}
          </span>
        ) : state.projects.length > 0 ? (
          <label class="scope-select-wrap project-select-wrap">
            <span class="sr-only">项目筛选</span>
            <select
              class="scope-select"
              value={navigation.scope.projectKey || ""}
              onChange={handleProjectChange}
              aria-label="按项目筛选"
            >
              <option value="">全部项目 ({state.projects.length})</option>
              {state.projects.map((p) => (
                <option key={p.key} value={p.key} title={p.path}>
                  项目：{p.label} ({p.activeJobs > 0 ? `${p.activeJobs} 活跃 / ` : ""}共 {p.totalJobs})
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button
          type="button"
          class={`policy-chip resource-chip-btn ${state.resourcesOpen ? "active" : ""}`}
          onClick={onToggleResources}
          title={`点击展开按需资源详情（当前服务 PID ${res?.serverPid ?? "-"}；范围活跃 ${scopeActiveCount} · 全局并发 ${globalActiveCount}/${maxConcurrent}）`}
        >
          {resourceChipLabel}
        </button>
        <span
          class={`policy-chip ${hasConfigError ? "danger" : ""}`}
          title={
            state.policy.applyApproval === "require_human"
              ? "当前策略：require_human（正式交付需本机 CLI 签发一次性审批令牌）"
              : "当前策略：auto_after_verify（当前尚未启用 Bridge 自动验证门禁，正式交付前请自行核验改动）"
          }
        >
          {hasConfigError
            ? "配置异常：Fail-Closed"
            : state.policy.applyApproval === "require_human"
              ? "策略：需本机人工审批"
              : "策略：免令牌（未经自动验证）"}
        </span>
      </div>

      <nav class="tabbar" role="tablist" aria-label="主视图切换">
        {TABS.map((t) => {
          const active = navigation.tab === t.id;
          let badge: number | null = null;
          let badgeTone = "";
          if (t.id === "overview" && urgentOrHighAttention > 0) {
            badge = urgentOrHighAttention;
            badgeTone = "danger";
          } else if (t.id === "members" && scopeActiveCount > 0) {
            badge = scopeActiveCount;
            badgeTone = "active";
          } else if (t.id === "delivery" && deliverySummary.reviewPending > 0) {
            badge = deliverySummary.reviewPending;
            badgeTone = "warn";
          }
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              class={`tab-btn ${active ? "active" : ""}`}
              onClick={() => onSelectTab(t.id)}
            >
              <span>{t.label}</span>
              {badge !== null ? <span class={`tab-badge ${badgeTone}`}>{badge}</span> : null}
            </button>
          );
        })}
      </nav>
    </header>
  );
}
