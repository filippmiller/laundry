import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  Bell,
  ClipboardList,
  KeyRound,
  RefreshCw,
  Search,
  Shield,
  TimerReset,
  UserCog,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import { api, apiRaw, dt, money, newKey } from "../api";
import { invalidateAuthSession } from "../lib/session-lifecycle";
import { ADMIN_AUDIT_ACTION_LABELS, eventLabel, resourceTypeLabel, ROLE_LABELS, formatError, stateLabel } from "../labels";
import { ModalDialog } from "../components/ModalDialog";
import { FinanceMoneyPanel } from "./analytics-panels";
import { createRequestGeneration, type RequestGeneration } from "./request-generation";
import { Badge, type BadgeTone } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card, CardHeader } from "../components/ui/Card";
import { DataTable, type DataTableColumn } from "../components/ui/DataTable";
import { EmptyState } from "../components/ui/EmptyState";
import { Input, Select } from "../components/ui/Field";
import { IconButton } from "../components/ui/IconButton";
import { PageHeader } from "../components/ui/PageHeader";
import { Reveal, Stagger } from "../components/ui/Reveal";
import { StatGrid, StatTile } from "../components/ui/StatTile";

type NotifyFn = (n: { kind: "ok" | "error"; text: string } | null) => void;

type MemberState = "active" | "suspended" | "revoked";

type AdminMember = {
  id?: string;
  userId?: string;
  phone: string;
  displayName?: string | null;
  partnerName?: string | null;
  state: MemberState | string;
  roles: string[];
};

type OpsMetrics = {
  activeOrders?: number;
  ordersInProgress?: number;
  inProgressOrders?: number;
  ordersByState?: Record<string, number>;
  openClaims?: number;
  capturedKopeks?: number;
  capturedTotalKopeks?: number;
  revenueKopeks?: number;
  orders?: { active?: number; inProgress?: number };
  claims?: { open?: number };
  payments?: { capturedKopeks?: number };
  pendingOutbox?: number;
  openThreads?: number;
  activeShifts?: number;
};

type FraudSignal = {
  id?: string;
  severity: "high" | "medium" | "low" | string;
  kind: string;
  subjectType: string;
  subjectId?: string;
  facts?: Record<string, unknown>;
  recommendation: string;
  createdAt?: string;
  occurredAt?: string;
};

type AuditEvent = {
  id?: string;
  occurredAt?: string;
  createdAt?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  reason?: string | null;
  actorUserId?: string;
  metadata?: Record<string, unknown> | null;
  scopeJson?: Record<string, unknown> | null;
};

type AuthSession = {
  id: string;
  createdAt?: string;
  expiresAt?: string;
  lastSeenAt?: string;
  userAgent?: string | null;
  ipAddress?: string | null;
  current?: boolean;
  isCurrent?: boolean;
  revokedAt?: string | null;
};

type MemberModalState =
  | { kind: "grant_role"; member: AdminMember }
  | { kind: "revoke_role"; member: AdminMember; role: string }
  | { kind: "change_state"; member: AdminMember }
  | null;

const MEMBER_STATE_LABELS: Record<string, string> = {
  active: "Активен",
  suspended: "Приостановлен",
  revoked: "Отозван",
};

const SEVERITY_LABELS: Record<string, string> = {
  high: "Высокий",
  medium: "Средний",
  low: "Низкий",
};

/** API codes that reach the operator as Latin text — the operator reads them in Russian. */
const FRAUD_KIND_LABELS: Record<string, string> = {
  claim_velocity: "Скорость претензий",
  cancel_velocity: "Скорость отмен",
  refund_without_delivery: "Возврат без доставки",
  repeated_partial_delivery: "Повторная частичная доставка",
  shared_devices: "Общие устройства",
};

const FRAUD_SUBJECT_LABELS: Record<string, string> = {
  customer: "Клиент",
  courier: "Курьер",
  order: "Заказ",
  device: "Устройство",
};

const FRAUD_RECOMMENDATION_LABELS: Record<string, string> = {
  manual_review: "Ручная проверка",
};

function unwrapList<T>(res: unknown, keys: string[]): T[] {
  if (Array.isArray(res)) return res as T[];
  if (res && typeof res === "object") {
    const obj = res as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(obj[key])) return obj[key] as T[];
    }
  }
  return [];
}

function getMemberRowKey(member: AdminMember): string {
  return member.id ?? member.userId ?? member.phone;
}

function getMemberId(member: AdminMember): string {
  return member.userId ?? member.id ?? member.phone;
}

function getSeverityTone(severity: string): BadgeTone {
  const tone = severity.toLowerCase();
  if (tone === "high") return "danger";
  if (tone === "medium") return "warn";
  return "info";
}

function getMemberStateTone(state: string): BadgeTone {
  if (state === "active") return "ok";
  if (state === "suspended") return "warn";
  if (state === "revoked") return "danger";
  return "info";
}

const ADMIN_PAGE_SIZE = 20;

function PaginationControls({
  page,
  totalPages,
  canPrev,
  canNext,
  disabled,
  onPrev,
  onNext,
}: {
  page: number;
  totalPages: number;
  canPrev: boolean;
  canNext: boolean;
  disabled?: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  if (totalPages <= 1 && !canPrev && !canNext) return null;
  return (
    <div className="row row--between u-mt-12px">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled || !canPrev}
        onClick={onPrev}
      >
        Назад
      </Button>
      <span className="muted mono">
        Стр. {page} из {Math.max(1, totalPages)}
      </span>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled || !canNext}
        onClick={onNext}
      >
        Вперёд
      </Button>
    </div>
  );
}

async function fetchMembersPage(options: {
  cursor?: string | null;
  query?: string;
}): Promise<{ items: AdminMember[]; totalCount: number; nextCursor: string | null; hasMore: boolean }> {
  const params = new URLSearchParams({ limit: String(ADMIN_PAGE_SIZE) });
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.query?.trim()) params.set("query", options.query.trim());
  const response = await apiRaw(`/admin/members?${params.toString()}`);
  const payload = await response.json().catch(() => ({}));
  const items = unwrapList<AdminMember>(payload, ["members", "items", "data"]);
  const rawTotal = response.headers.get("X-Total-Count");
  const parsedTotal = rawTotal !== null ? Number(rawTotal) : NaN;
  const totalCount = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? parsedTotal : items.length;
  const nextCursor = response.headers.get("X-Next-Cursor");
  const hasMore = response.headers.get("X-Has-More") === "true" && Boolean(nextCursor);
  return { items, totalCount, nextCursor, hasMore };
}

export function AdminWorkspace({
  notify,
  roles = [],
  currentUserId,
}: {
  notify: NotifyFn;
  roles?: string[];
  currentUserId?: string;
}) {
  const canAdminWrite = roles.includes("platform_admin");
  const canViewFinance = roles.includes("platform_admin") || roles.includes("platform_finance");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [metrics, setMetrics] = useState<OpsMetrics | null>(null);
  const [members, setMembers] = useState<AdminMember[]>([]);
  const [membersUnfilteredTotal, setMembersUnfilteredTotal] = useState<number | null>(null);
  const [membersTotalCount, setMembersTotalCount] = useState<number | null>(null);
  const [membersNextCursor, setMembersNextCursor] = useState<string | null>(null);
  const [membersHasMore, setMembersHasMore] = useState(false);
  const [membersPage, setMembersPage] = useState(1);
  const [membersCursorStack, setMembersCursorStack] = useState<Array<string | null>>([null]);
  const [membersSearch, setMembersSearch] = useState("");
  const [appliedMembersSearch, setAppliedMembersSearch] = useState("");
  const [membersLoadError, setMembersLoadError] = useState<string | null>(null);
  const [signals, setSignals] = useState<FraudSignal[]>([]);
  const [signalsPage, setSignalsPage] = useState(1);
  const [signalsLoadError, setSignalsLoadError] = useState<string | null>(null);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditPage, setAuditPage] = useState(1);
  const [auditLoadError, setAuditLoadError] = useState<string | null>(null);
  const [ownSessions, setOwnSessions] = useState<AuthSession[]>([]);

  // Modal state for member RBAC & access state actions
  const [modal, setModal] = useState<MemberModalState>(null);
  const [grantRoleValue, setGrantRoleValue] = useState("dispatcher");
  const [targetStateValue, setTargetStateValue] = useState<MemberState>("active");
  const [memberActionReason, setMemberActionReason] = useState("");

  // Admin session revocation form state
  const [adminSessionId, setAdminSessionId] = useState("");
  const [adminSessionReason, setAdminSessionReason] = useState("");

  const [membersRefreshing, setMembersRefreshing] = useState(false);
  const membersGenRef = useRef<RequestGeneration | null>(null);
  if (membersGenRef.current === null) membersGenRef.current = createRequestGeneration();
  const membersGen = membersGenRef.current;
  const membersCursorQueryRef = useRef("");
  const mountedRef = useRef(true);

  const loadMembersPage = useCallback(
    async (
      queryText: string,
      pageNumber: number,
      cursor: string | null,
    ): Promise<{ applied: boolean }> => {
      if (!mountedRef.current) return { applied: false };
      const token = membersGen.beginFresh();
      setMembersRefreshing(true);
      if (queryText !== membersCursorQueryRef.current) {
        setMembersNextCursor(null);
        setMembersHasMore(false);
      }
      try {
        const page = await fetchMembersPage({ query: queryText, cursor });
        if (!membersGen.isCurrent(token) || !mountedRef.current) return { applied: false };
        membersCursorQueryRef.current = queryText;
        setMembers(page.items);
        setMembersTotalCount(page.totalCount);
        if (queryText.trim() === "") {
          setMembersUnfilteredTotal(page.totalCount);
        }
        setMembersNextCursor(page.nextCursor);
        setMembersHasMore(page.hasMore);
        setMembersPage(pageNumber);
        setMembersLoadError(null);
        return { applied: true };
      } catch (err) {
        if (!membersGen.isCurrent(token) || !mountedRef.current) return { applied: false };
        const msg = formatError(err);
        setMembersLoadError(msg);
        throw err;
      } finally {
        if (membersGen.isCurrent(token) && mountedRef.current) {
          setMembersRefreshing(false);
        }
      }
    },
    [membersGen],
  );

  const handleMembersPrevPage = useCallback(async () => {
    if (membersPage <= 1 || membersRefreshing) return;
    const targetPage = membersPage - 1;
    const targetCursor = membersCursorStack[targetPage - 1] ?? null;
    try {
      await loadMembersPage(appliedMembersSearch, targetPage, targetCursor);
    } catch (err) {
      if (mountedRef.current) notify({ kind: "error", text: formatError(err) });
    }
  }, [appliedMembersSearch, loadMembersPage, membersCursorStack, membersPage, membersRefreshing, notify]);

  const handleMembersNextPage = useCallback(async () => {
    if (!membersHasMore || !membersNextCursor || membersRefreshing) return;
    const targetPage = membersPage + 1;
    const nextCursor = membersNextCursor;
    try {
      const res = await loadMembersPage(appliedMembersSearch, targetPage, nextCursor);
      if (res.applied) {
        setMembersCursorStack((prev) => {
          const next = prev.slice(0, targetPage - 1);
          next[targetPage - 1] = nextCursor;
          return next;
        });
      }
    } catch (err) {
      if (mountedRef.current) notify({ kind: "error", text: formatError(err) });
    }
  }, [appliedMembersSearch, loadMembersPage, membersHasMore, membersNextCursor, membersPage, membersRefreshing, notify]);

  const loadAllGenRef = useRef<RequestGeneration | null>(null);
  if (loadAllGenRef.current === null) loadAllGenRef.current = createRequestGeneration();
  const loadAllGen = loadAllGenRef.current;

  const loadAll = useCallback(async () => {
    if (!mountedRef.current) return;
    const token = loadAllGen.beginFresh();
    setLoading(true);
    setMembersCursorStack([null]);
    try {
      const [metricsRes, membersRes, signalsRes, auditRes, sessionsRes] = await Promise.allSettled([
        api<OpsMetrics>("/ops/metrics"),
        loadMembersPage(appliedMembersSearch, 1, null),
        api<unknown>("/admin/fraud/signals?limit=200"),
        api<unknown>("/admin/audit-events?limit=200"),
        api<unknown>("/auth/sessions"),
      ]);
      if (!mountedRef.current || !loadAllGen.isCurrent(token)) return;

      const errors: string[] = [];

      if (metricsRes.status === "fulfilled") {
        setMetrics(metricsRes.value);
      } else {
        errors.push(formatError(metricsRes.reason));
      }

      if (membersRes.status === "rejected") {
        errors.push(formatError(membersRes.reason));
      }

      if (signalsRes.status === "fulfilled") {
        setSignals(unwrapList<FraudSignal>(signalsRes.value, ["signals", "items", "data"]));
        setSignalsLoadError(null);
      } else {
        const msg = formatError(signalsRes.reason);
        setSignalsLoadError(msg);
        errors.push(msg);
      }

      if (auditRes.status === "fulfilled") {
        setAuditEvents(unwrapList<AuditEvent>(auditRes.value, ["events", "auditEvents", "items", "data"]));
        setAuditLoadError(null);
      } else {
        const msg = formatError(auditRes.reason);
        setAuditLoadError(msg);
        errors.push(msg);
      }

      if (sessionsRes.status === "fulfilled") {
        setOwnSessions(unwrapList<AuthSession>(sessionsRes.value, ["sessions", "items", "data"]));
      } else {
        errors.push(formatError(sessionsRes.reason));
      }

      if (errors.length > 0 && mountedRef.current) {
        notify({ kind: "error", text: errors[0] });
      }
    } finally {
      if (mountedRef.current && loadAllGen.isCurrent(token)) setLoading(false);
    }
  }, [loadAllGen, notify, loadMembersPage, appliedMembersSearch]);

  const handleMembersSearchSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!mountedRef.current) return;
    const nextQuery = membersSearch.trim();
    if (nextQuery !== appliedMembersSearch) {
      // Changing appliedMembersSearch triggers useEffect -> loadAll() automatically; avoid firing a duplicate request.
      setAppliedMembersSearch(nextQuery);
      return;
    }
    try {
      setMembersCursorStack([null]);
      await loadMembersPage(nextQuery, 1, null);
    } catch (err) {
      if (mountedRef.current) notify({ kind: "error", text: formatError(err) });
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAllGen.invalidate();
      membersGen.invalidate();
    };
  }, [loadAllGen, membersGen]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const closeModal = useCallback(() => {
    setModal(null);
    setMemberActionReason("");
  }, []);

  const openGrantRoleModal = (member: AdminMember) => {
    const firstMissingRole =
      Object.keys(ROLE_LABELS).find((role) => !member.roles.includes(role)) ?? "dispatcher";
    setGrantRoleValue(firstMissingRole);
    setMemberActionReason("");
    setModal({ kind: "grant_role", member });
  };

  const openRevokeRoleModal = (member: AdminMember, role: string) => {
    setMemberActionReason("");
    setModal({ kind: "revoke_role", member, role });
  };

  const openChangeStateModal = (member: AdminMember) => {
    const initialState: MemberState =
      member.state === "suspended" || member.state === "revoked" ? member.state : "active";
    setTargetStateValue(initialState);
    setMemberActionReason("");
    setModal({ kind: "change_state", member });
  };

  const handleMemberModalSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!modal || !mountedRef.current) return;

    const reason = memberActionReason.trim();
    if (reason.length < 5) {
      notify({ kind: "error", text: "Укажите причину длиной не менее 5 символов" });
      return;
    }

    const userId = getMemberId(modal.member);
    const activeModal = modal;
    setBusy(true);
    try {
      if (activeModal.kind === "grant_role") {
        await api(`/admin/members/${encodeURIComponent(userId)}/roles`, {
          method: "POST",
          body: { role: grantRoleValue, reason },
        });
        if (!mountedRef.current) return;
        notify({
          kind: "ok",
          text: `Роль «${stateLabel(ROLE_LABELS, grantRoleValue)}» выдана пользователю ${activeModal.member.phone}`,
        });
      } else if (activeModal.kind === "revoke_role") {
        const key = newKey();
        const params = new URLSearchParams({ reason, key });
        await api(
          `/admin/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(activeModal.role)}?${params.toString()}`,
          { method: "DELETE", key },
        );
        if (!mountedRef.current) return;
        notify({
          kind: "ok",
          text: `Роль «${stateLabel(ROLE_LABELS, activeModal.role)}» отозвана у пользователя ${activeModal.member.phone}`,
        });
      } else if (activeModal.kind === "change_state") {
        await api(`/admin/members/${encodeURIComponent(userId)}/state`, {
          method: "POST",
          body: { state: targetStateValue, reason },
        });
        if (!mountedRef.current) return;
        notify({
          kind: "ok",
          text: `Статус доступа обновлён: ${stateLabel(MEMBER_STATE_LABELS, targetStateValue)}`,
        });
      }

      closeModal();
      await loadAll();
    } catch (err) {
      if (mountedRef.current) notify({ kind: "error", text: formatError(err) });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRevokeOwnSession = async (sessionId: string) => {
    if (!mountedRef.current) return;
    setBusy(true);
    try {
      const targetSession = ownSessions.find((s) => s.id === sessionId);
      const isCurrentSession = Boolean(targetSession?.current ?? targetSession?.isCurrent);
      await api(`/auth/sessions/${encodeURIComponent(sessionId)}/revoke`, {
        method: "POST",
        body: {},
      });
      if (isCurrentSession) {
        invalidateAuthSession();
        window.location.reload();
        return;
      }
      if (!mountedRef.current) return;
      notify({ kind: "ok", text: `Сессия ${sessionId} отозвана` });
      await loadAll();
    } catch (err) {
      if (mountedRef.current) notify({ kind: "error", text: formatError(err) });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleAdminRevokeSession = async (e: FormEvent) => {
    e.preventDefault();
    if (!mountedRef.current) return;
    const sessionId = adminSessionId.trim();
    const reason = adminSessionReason.trim();

    if (!sessionId) {
      notify({ kind: "error", text: "Введите идентификатор сессии" });
      return;
    }
    if (reason.length < 5) {
      notify({ kind: "error", text: "Причина отзыва должна содержать минимум 5 символов" });
      return;
    }

    setBusy(true);
    try {
      const isCurrentSession = ownSessions.some(
        (s) => s.id === sessionId && Boolean(s.current ?? s.isCurrent),
      );
      await api(`/admin/sessions/${encodeURIComponent(sessionId)}/revoke`, {
        method: "POST",
        body: { reason },
      });
      if (isCurrentSession) {
        invalidateAuthSession();
        window.location.reload();
        return;
      }
      if (!mountedRef.current) return;
      notify({ kind: "ok", text: `Сессия ${sessionId} отозвана администратором` });
      setAdminSessionId("");
      setAdminSessionReason("");
      await loadAll();
    } catch (err) {
      if (mountedRef.current) notify({ kind: "error", text: formatError(err) });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const TERMINAL_ORDER_STATES = new Set(["delivered", "closed", "cancelled"]);

  /**
   * Runs one of the manual operations that the background worker normally performs: delivering
   * the notification outbox and releasing slot holds whose TTL has expired. Without the worker
   * these two jobs never happen, so the operator needs a way to run them on demand.
   */
  const runOpsAction = async (
    key: string,
    path: string,
    successText: string,
  ) => {
    if (!mountedRef.current) return;
    setBusy(true);
    try {
      const result = await api<Record<string, unknown>>(path, {
        method: "POST",
        body: {},
      });
      if (!mountedRef.current) return;
      const processed = Number(result?.processed ?? result?.expired ?? 0);
      notify({
        kind: "ok",
        text: processed > 0 ? `${successText}: ${processed}` : `Готово: ${successText} — 0`,
      });
      await loadAll();
    } catch (err) {
      if (mountedRef.current) notify({ kind: "error", text: formatError(err) });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const activeOrdersCount =
    metrics?.activeOrders ??
    metrics?.ordersInProgress ??
    metrics?.inProgressOrders ??
    metrics?.orders?.active ??
    metrics?.orders?.inProgress ??
    (metrics?.ordersByState
      ? Object.entries(metrics.ordersByState).reduce(
          (sum, [state, count]) => (TERMINAL_ORDER_STATES.has(state) ? sum : sum + count),
          0,
        )
      : 0);
  const openClaimsCount = metrics?.openClaims ?? metrics?.claims?.open ?? 0;
  const capturedKopeks =
    metrics?.capturedKopeks ?? metrics?.capturedTotalKopeks ?? metrics?.payments?.capturedKopeks ?? metrics?.revenueKopeks ?? 0;

  const isSelfMember = (member: AdminMember): boolean =>
    Boolean(currentUserId && getMemberId(member) === currentUserId);

  const memberColumns: DataTableColumn<AdminMember>[] = [
    { key: "phone", header: "Телефон", render: (member) => <span className="mono">{member.phone}</span> },
    { key: "name", header: "Имя", render: (member) => member.displayName || "—" },
    { key: "partner", header: "Партнёр", render: (member) => member.partnerName || "—" },
    {
      key: "state",
      header: "Статус",
      render: (member) => (
        <Badge tone={getMemberStateTone(member.state)}>
          {stateLabel(MEMBER_STATE_LABELS, member.state)}
        </Badge>
      ),
    },
    {
      key: "roles",
      header: "Роли",
      render: (member) =>
        member.roles.length === 0 ? (
          <span className="muted">Нет ролей</span>
        ) : (
          <div className="row row--tight">
            {member.roles.map((role) => (
              <span key={role} className="inline-nowrap">
                <Badge tone="info">{stateLabel(ROLE_LABELS, role)}</Badge>
                {canAdminWrite && !isSelfMember(member) && (
                  <IconButton
                    size="sm"
                    label={`Отозвать роль ${stateLabel(ROLE_LABELS, role)} у ${member.phone}`}
                    title="Отозвать роль"
                    icon={<UserMinus size={12} aria-hidden="true" />}
                    disabled={busy}
                    onClick={() => openRevokeRoleModal(member, role)}
                  />
                )}
              </span>
            ))}
          </div>
        ),
    },
    ...(canAdminWrite
      ? [
          {
            key: "actions",
            header: "Действия",
            render: (member: AdminMember) =>
              isSelfMember(member) ? (
                <span className="muted">Текущая учётная запись (самоизменение запрещено)</span>
              ) : (
                <div className="row row--tight">
                  <Button
                    variant="ghost"
                    size="sm"
                    leadingIcon={<UserPlus size={14} aria-hidden="true" />}
                    disabled={busy}
                    onClick={() => openGrantRoleModal(member)}
                  >
                    Выдать роль
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    leadingIcon={<UserCog size={14} aria-hidden="true" />}
                    disabled={busy}
                    onClick={() => openChangeStateModal(member)}
                  >
                    Статус доступа
                  </Button>
                </div>
              ),
          },
        ]
      : []),
  ];

  const signalColumns: DataTableColumn<FraudSignal>[] = [
    {
      key: "severity",
      header: "Уровень",
      render: (signal) => (
        <Badge tone={getSeverityTone(signal.severity)}>
          {stateLabel(SEVERITY_LABELS, signal.severity.toLowerCase())}
        </Badge>
      ),
    },
    {
      key: "kind",
      header: "Тип сигнала",
      render: (signal) => stateLabel(FRAUD_KIND_LABELS, signal.kind),
    },
    {
      key: "subject",
      header: "Субъект",
      render: (signal) => {
        const publicNumber =
          typeof signal.facts?.publicNumber === "string" && signal.facts.publicNumber
            ? signal.facts.publicNumber
            : null;
        return (
          <span className="row row--tight">
            <span>{stateLabel(FRAUD_SUBJECT_LABELS, signal.subjectType)}</span>
            {publicNumber ? <span className="mono">{publicNumber}</span> : null}
          </span>
        );
      },
    },
    {
      key: "recommendation",
      header: "Рекомендация",
      render: (signal) => stateLabel(FRAUD_RECOMMENDATION_LABELS, signal.recommendation),
    },
  ];

  const auditColumns: DataTableColumn<AuditEvent>[] = [
    { key: "time", header: "Время", render: (event) => <span className="mono">{dt(event.occurredAt ?? event.createdAt)}</span> },
    {
      key: "action",
      header: "Действие",
      render: (event) => ADMIN_AUDIT_ACTION_LABELS[event.action] ?? eventLabel(event.action),
    },
    {
      key: "resource",
      header: "Ресурс",
      render: (event) => {
        const publicNumber =
          (typeof event.metadata?.publicNumber === "string" && event.metadata.publicNumber) ||
          (typeof event.scopeJson?.publicNumber === "string" && event.scopeJson.publicNumber) ||
          null;
        return (
          <span className="row row--tight">
            <span>{resourceTypeLabel(event.resourceType)}</span>
            {publicNumber ? <span className="mono">{publicNumber}</span> : null}
          </span>
        );
      },
    },
    { key: "reason", header: "Причина", render: (event) => event.reason || "—" },
  ];

  const membersTotalPages = Math.max(
    1,
    Math.ceil((membersTotalCount ?? members.length) / ADMIN_PAGE_SIZE),
  );
  const signalsTotalPages = Math.max(1, Math.ceil(signals.length / ADMIN_PAGE_SIZE));
  const safeSignalsPage = Math.min(signalsPage, signalsTotalPages);
  const pagedSignals = signals.slice(
    (safeSignalsPage - 1) * ADMIN_PAGE_SIZE,
    safeSignalsPage * ADMIN_PAGE_SIZE,
  );
  const auditTotalPages = Math.max(1, Math.ceil(auditEvents.length / ADMIN_PAGE_SIZE));
  const safeAuditPage = Math.min(auditPage, auditTotalPages);
  const pagedAuditEvents = auditEvents.slice(
    (safeAuditPage - 1) * ADMIN_PAGE_SIZE,
    safeAuditPage * ADMIN_PAGE_SIZE,
  );

  return (
    <div className="workspace-grid">
      <PageHeader eyebrow="Администрирование" title="Участники, роли и аудит" />

      {/* 0. Денежный контур: сколько нам должны и сколько должны мы */}
      {canViewFinance && <FinanceMoneyPanel notify={notify} />}

      {/* 1. Сводка и метрики платформы */}
      <Card as="section" className="content-auto">
        <CardHeader
          title={
            <span className="row row--tight">
              <Activity size={18} aria-hidden="true" />
              <span>Сводка и метрики платформы</span>
            </span>
          }
          actions={
            <Button
              variant="ghost"
              leadingIcon={<RefreshCw size={16} aria-hidden="true" />}
              onClick={() => void loadAll()}
              disabled={loading || busy}
            >
              {loading ? "Обновление..." : "Обновить"}
            </Button>
          }
        />
        <StatGrid>
          <StatTile label="Участники" value={membersUnfilteredTotal ?? membersTotalCount ?? members.length} />
          <StatTile label="Сигналы антифрода" value={signals.length} />
          <StatTile label="Заказы в работе" value={activeOrdersCount} />
          <StatTile label="Открытые претензии" value={openClaimsCount} />
          <StatTile label="Принято (демо)" value={money(capturedKopeks)} />
          <StatTile label="События аудита" value={auditEvents.length} />
          <StatTile
            label="Недоставленные уведомления"
            value={metrics?.pendingOutbox ?? 0}
            tone={metrics?.pendingOutbox ? "warn" : "default"}
          />
        </StatGrid>
        {canAdminWrite ? (
          <>
            <p className="muted">
              Фоновый воркер разворачивает уведомления и освобождает просроченные брони слотов. Если он
              не запущен, операции ниже выполняются вручную — они доступны только администратору.
            </p>
            <div className="button-row">
              <Button
                variant="secondary"
                disabled={busy}
                leadingIcon={<Bell size={16} aria-hidden="true" />}
                onClick={() => void runOpsAction("outbox", "/ops/outbox/drain", "уведомлений доставлено")}
              >
                Доставить уведомления
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                leadingIcon={<TimerReset size={16} aria-hidden="true" />}
                onClick={() => void runOpsAction("holds", "/ops/expire-holds", "просроченных броней освобождено")}
              >
                Освободить просроченные брони
              </Button>
            </div>
          </>
        ) : (
          <p className="muted">
            Режим только для чтения: запуск фоновых операций доступен только администратору платформы.
          </p>
        )}
      </Card>

      {/* 2. Управление участниками и RBAC */}
      <Card as="section" className="content-auto">
        <CardHeader
          title={
            <span className="row row--tight">
              <Users size={18} aria-hidden="true" />
              <span>Управление участниками и RBAC</span>
            </span>
          }
          subtitle={
            membersTotalCount !== null
              ? `Показано ${members.length} из ${membersTotalCount}`
              : undefined
          }
        />

        <form className="row row--tight u-mb-12px" onSubmit={(e) => void handleMembersSearchSubmit(e)}>
          <Input
            aria-label="Поиск участников по телефону, имени или партнёру"
            type="text"
            value={membersSearch}
            onChange={(e) => setMembersSearch(e.target.value)}
            placeholder="Поиск по телефону, имени или партнёру…"
          />
          <Button
            type="submit"
            variant="secondary"
            size="sm"
            disabled={loading || membersRefreshing || busy}
            leadingIcon={<Search size={14} aria-hidden="true" />}
          >
            Найти
          </Button>
          {appliedMembersSearch && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading || busy}
              onClick={() => {
                setMembersSearch("");
                setAppliedMembersSearch("");
              }}
            >
              Сбросить
            </Button>
          )}
        </form>

        {membersLoadError && (
          <div className="alert-banner u-mb-12px" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>Не удалось загрузить список участников: {membersLoadError}</span>
          </div>
        )}

        {members.length === 0 ? (
          loading ? (
            <p className="muted">Загрузка списка участников...</p>
          ) : membersLoadError ? null : (
            <EmptyState
              icon={<Users size={20} aria-hidden="true" />}
              title="Участники не найдены."
            />
          )
        ) : (
          <>
            <DataTable
              columns={memberColumns}
              rows={members}
              rowKey={(member) => getMemberRowKey(member)}
              caption="Участники платформы, их роли и статус доступа"
            />
            <PaginationControls
              page={membersPage}
              totalPages={membersTotalPages}
              canPrev={membersPage > 1}
              canNext={membersHasMore}
              disabled={loading || membersRefreshing || busy}
              onPrev={() => void handleMembersPrevPage()}
              onNext={() => void handleMembersNextPage()}
            />
          </>
        )}
      </Card>

      {/* 3. Отзыв сессии */}
      <Card as="section" className="content-auto">
        <CardHeader
          title={
            <span className="row row--tight">
              <KeyRound size={18} aria-hidden="true" />
              <span>Управление и отзыв сессий</span>
            </span>
          }
        />

        <div className="grid-two">
          <div className="stack">
            <h3 className="section-title">Мои активные сессии</h3>
            {ownSessions.length === 0 ? (
              loading ? (
                <p className="muted">Загрузка сессий...</p>
              ) : (
                <EmptyState
                  icon={<KeyRound size={20} aria-hidden="true" />}
                  title="Активные сессии не найдены."
                />
              )
            ) : (
              <Stagger as="ul" className="data-list">
                {ownSessions.map((session) => {
                  const isCurrent = Boolean(session.current ?? session.isCurrent);
                  const isRevoked = Boolean(session.revokedAt);
                  return (
                    <Reveal as="li" key={session.id} className="data-row">
                      <span className="data-row__main">
                        <span className="mono">{session.id}</span>
                        <span className="muted">
                          Создана: {dt(session.createdAt)}
                          {session.lastSeenAt ? ` · Активность: ${dt(session.lastSeenAt)}` : ""}
                          {session.ipAddress ? ` · IP: ${session.ipAddress}` : ""}
                        </span>
                        <span className="row row--tight">
                          {isCurrent && <Badge tone="ok">Текущая</Badge>}
                          {isRevoked && <Badge tone="danger">Отозвана</Badge>}
                        </span>
                      </span>
                      {!isRevoked && (
                        <Button
                          variant="ghost"
                          size="sm"
                          leadingIcon={<Shield size={14} aria-hidden="true" />}
                          disabled={busy}
                          onClick={() => void handleRevokeOwnSession(session.id)}
                        >
                          Завершить
                        </Button>
                      )}
                    </Reveal>
                  );
                })}
              </Stagger>
            )}
          </div>

          {canAdminWrite && (
            <form className="stack" onSubmit={(e) => void handleAdminRevokeSession(e)}>
              <h3 className="section-title">Принудительный отзыв сессии (Админ)</h3>
              <Input
                label="ID сессии"
                type="text"
                value={adminSessionId}
                onChange={(e) => setAdminSessionId(e.target.value)}
                placeholder="00000000-0000-4000-8000-000000000000"
                required
              />
              <Input
                label="Причина отзыва для аудита (от 5 символов)"
                type="text"
                value={adminSessionReason}
                onChange={(e) => setAdminSessionReason(e.target.value)}
                placeholder="Компрометация устройства или проверка безопасности"
                minLength={5}
                required
              />
              <div className="button-row">
                <Button
                  type="submit"
                  variant="primary"
                  disabled={busy}
                  leadingIcon={<Shield size={16} aria-hidden="true" />}
                >
                  Отозвать сессию
                </Button>
              </div>
            </form>
          )}
        </div>
      </Card>

      {/* 4. Очередь сигналов антифрода */}
      <Card as="section" className="content-auto">
        <CardHeader
          title={
            <span className="row row--tight">
              <AlertTriangle size={18} aria-hidden="true" />
              <span>Очередь сигналов антифрода</span>
            </span>
          }
        />

        {signalsLoadError && (
          <div className="alert-banner u-mb-12px" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>Не удалось загрузить сигналы антифрода: {signalsLoadError}</span>
          </div>
        )}

        {signals.length === 0 ? (
          loading ? (
            <p className="muted">Загрузка сигналов антифрода...</p>
          ) : signalsLoadError ? null : (
            <EmptyState
              icon={<AlertTriangle size={20} aria-hidden="true" />}
              title="Подозрительных сигналов не обнаружено."
            />
          )
        ) : (
          <>
            <DataTable
              columns={signalColumns}
              rows={pagedSignals}
              rowKey={(signal, index) => signal.id ?? `${signal.kind}-${signal.subjectType}-${index}`}
              caption="Очередь сигналов антифрода с рекомендациями по проверке"
            />
            <PaginationControls
              page={safeSignalsPage}
              totalPages={signalsTotalPages}
              canPrev={safeSignalsPage > 1}
              canNext={safeSignalsPage < signalsTotalPages}
              disabled={loading || busy}
              onPrev={() => setSignalsPage((p) => Math.max(1, p - 1))}
              onNext={() => setSignalsPage((p) => Math.min(signalsTotalPages, p + 1))}
            />
          </>
        )}
      </Card>

      {/* 5. Журнал аудита */}
      <Card as="section" className="content-auto">
        <CardHeader
          title={
            <span className="row row--tight">
              <ClipboardList size={18} aria-hidden="true" />
              <span>Журнал аудита</span>
            </span>
          }
        />

        {auditLoadError && (
          <div className="alert-banner u-mb-12px" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>Не удалось загрузить журнал аудита: {auditLoadError}</span>
          </div>
        )}

        {auditEvents.length === 0 ? (
          loading ? (
            <p className="muted">Загрузка журнала аудита...</p>
          ) : auditLoadError ? null : (
            <EmptyState
              icon={<ClipboardList size={20} aria-hidden="true" />}
              title="Записи аудита отсутствуют."
            />
          )
        ) : (
          <>
            <DataTable
              columns={auditColumns}
              rows={pagedAuditEvents}
              rowKey={(event, index) => event.id ?? `${event.action}-${event.occurredAt ?? index}`}
              caption="Журнал аудита платформы"
            />
            <PaginationControls
              page={safeAuditPage}
              totalPages={auditTotalPages}
              canPrev={safeAuditPage > 1}
              canNext={safeAuditPage < auditTotalPages}
              disabled={loading || busy}
              onPrev={() => setAuditPage((p) => Math.max(1, p - 1))}
              onNext={() => setAuditPage((p) => Math.min(auditTotalPages, p + 1))}
            />
          </>
        )}
      </Card>

      {/* Модальное окно действий над участником */}
      <ModalDialog
        open={modal !== null}
        title={
          modal?.kind === "grant_role"
            ? `Выдать роль: ${modal.member.phone}`
            : modal?.kind === "revoke_role"
              ? `Отозвать роль: ${stateLabel(ROLE_LABELS, modal.role)}`
              : modal?.kind === "change_state"
                ? `Статус доступа: ${modal.member.phone}`
                : ""
        }
        onClose={closeModal}
      >
        {modal ? (
          <form className="stack" onSubmit={(e) => void handleMemberModalSubmit(e)}>
            {modal.kind === "grant_role" && (
              <Select
                label="Роль"
                value={grantRoleValue}
                onChange={(e) => setGrantRoleValue(e.target.value)}
              >
                {Object.entries(ROLE_LABELS).map(([roleKey, roleLabel]) => (
                  <option key={roleKey} value={roleKey}>
                    {roleLabel}
                  </option>
                ))}
              </Select>
            )}

            {modal.kind === "revoke_role" && (
              <p>
                Отозвать роль <strong>{stateLabel(ROLE_LABELS, modal.role)}</strong> у пользователя{" "}
                <strong>{modal.member.displayName || modal.member.phone}</strong>?
              </p>
            )}

            {modal.kind === "change_state" && (
              <Select
                label="Новый статус доступа"
                value={targetStateValue}
                onChange={(e) => setTargetStateValue(e.target.value as MemberState)}
              >
                <option value="active">Активен</option>
                <option value="suspended">Приостановлен</option>
                <option value="revoked">Отозван</option>
              </Select>
            )}

            <Input
              label="Причина изменения (от 5 символов)"
              type="text"
              value={memberActionReason}
              onChange={(e) => setMemberActionReason(e.target.value)}
              placeholder="Укажите обоснование для журнала аудита"
              minLength={5}
              required
            />

            <div className="row row--end row--tight">
              <Button variant="ghost" disabled={busy} onClick={closeModal}>
                Отмена
              </Button>
              <Button type="submit" variant="primary" disabled={busy}>
                {modal.kind === "grant_role"
                  ? "Выдать роль"
                  : modal.kind === "revoke_role"
                    ? "Отозвать роль"
                    : "Сохранить статус"}
              </Button>
            </div>
          </form>
        ) : null}
      </ModalDialog>
    </div>
  );
}
