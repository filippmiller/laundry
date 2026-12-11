import { useCallback, useEffect, useRef, useState } from "react";
import { Package, RefreshCw, Truck } from "lucide-react";
import { api, dt } from "../api";
import {
  formatError,
  MANIFEST_STATE_LABELS,
  ORDER_STATE_LABELS,
  orderStateTone,
  stateLabel,
} from "../labels";
import type { Notice } from "../types";
import { Badge, type BadgeTone } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card, CardBody, CardHeader } from "../components/ui/Card";
import { DataTable, type DataTableColumn } from "../components/ui/DataTable";
import { EmptyState } from "../components/ui/EmptyState";
import { PageHeader } from "../components/ui/PageHeader";
import { Skeleton } from "../components/ui/Skeleton";
import { createRequestGeneration, type RequestGeneration } from "./request-generation";

type TransportStopItem = {
  id?: string;
  stopId?: string;
  orderId?: string;
  publicNumber?: string | null;
  orderPublicNumber?: string | null;
  buildingLabel?: string | null;
  buildingAddress?: string | null;
  address?: string | null;
  building?: string | null;
  windowLabel?: string | null;
  window?: string | null;
  windowStart?: string | null;
  windowEnd?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
  stage?: string | null;
  kind?: string | null;
  status?: string | null;
  state?: string | null;
};

type HubCustodyItem = {
  id?: string;
  manifestId?: string;
  orderId?: string;
  publicNumber?: string | null;
  orderPublicNumber?: string | null;
  orderState?: string | null;
  lifecycleState?: string | null;
  manifestState?: string | null;
  state?: string | null;
  containerCode?: string | null;
  bagCode?: string | null;
  container?: string | null;
  sealSerial?: string | null;
  seal?: string | null;
};

const STOP_STAGE_LABELS: Record<string, string> = {
  pickup: "Забор у клиента",
  delivery: "Доставка клиенту",
  hub_inbound: "Доставка на хаб",
  hub_outbound: "Вывоз с хаба",
  partner_inbound: "Передача на фабрику",
  partner_outbound: "Забор с фабрики",
  transfer: "Межплощадочный рейс",
};

const STOP_STATUS_LABELS: Record<string, string> = {
  planned: "Запланирована",
  assigned: "Назначена",
  pending: "Ожидает",
  en_route: "В пути",
  arrived: "На точке",
  completed: "Выполнена",
  done: "Выполнена",
  skipped: "Пропущена",
  cancelled: "Отменена",
};

function stopStatusTone(status: string): BadgeTone {
  switch (status) {
    case "completed":
    case "done":
      return "ok";
    case "en_route":
    case "arrived":
    case "assigned":
      return "info";
    case "skipped":
    case "cancelled":
      return "danger";
    default:
      return "neutral";
  }
}

function manifestTone(state: string): BadgeTone {
  switch (state) {
    case "received":
    case "accepted":
      return "ok";
    case "discrepancy":
    case "cancelled":
      return "danger";
    default:
      return "info";
  }
}

function formatWindowRange(item: TransportStopItem): string {
  if (item.windowLabel?.trim()) return item.windowLabel.trim();
  if (item.window?.trim()) return item.window.trim();
  const start = item.windowStart ?? item.startsAt;
  const end = item.windowEnd ?? item.endsAt;
  if (start && end) {
    return `${dt(start)} — ${dt(end)}`;
  }
  if (start) return dt(start);
  return "—";
}

function extractRows<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(record[key])) return record[key] as T[];
    }
  }
  return [];
}

/**
 * Operational read-only queue workspace for `driver` (assigned transport stops)
 * and `hub_worker` (hub custody & manifest handover queue).
 */
export function FieldOpsWorkspace({
  mode,
  notify,
}: {
  mode: "driver" | "hub";
  notify: (notice: Notice) => void;
}) {
  const [stops, setStops] = useState<TransportStopItem[]>([]);
  const [custodyRows, setCustodyRows] = useState<HubCustodyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef<RequestGeneration | null>(null);
  if (generationRef.current === null) generationRef.current = createRequestGeneration();
  const generation = generationRef.current;

  const loadData = useCallback(async () => {
    const token = generation.beginFresh();
    setLoading(true);
    setError(null);
    try {
      if (mode === "driver") {
        const res = await api<unknown>("/ops/transport/stops");
        if (!generation.isCurrent(token)) return;
        setStops(extractRows<TransportStopItem>(res, ["stops", "items", "data"]));
      } else {
        const res = await api<unknown>("/ops/hub/custody");
        if (!generation.isCurrent(token)) return;
        setCustodyRows(extractRows<HubCustodyItem>(res, ["items", "custody", "manifests", "orders", "data"]));
      }
    } catch (err) {
      if (!generation.isCurrent(token)) return;
      const msg = formatError(err);
      setError(msg);
      notify({ kind: "error", text: msg });
    } finally {
      if (generation.isCurrent(token)) setLoading(false);
    }
  }, [generation, mode, notify]);

  useEffect(() => {
    void loadData();
    return () => generation.invalidate();
  }, [loadData, generation]);

  const stopColumns: DataTableColumn<TransportStopItem>[] = [
    {
      key: "order",
      header: "Заказ",
      render: row => <span className="mono">{row.publicNumber ?? row.orderPublicNumber ?? "—"}</span>,
    },
    {
      key: "building",
      header: "Адрес / дом",
      render: row => <span>{row.buildingLabel ?? row.buildingAddress ?? row.address ?? row.building ?? "—"}</span>,
    },
    {
      key: "window",
      header: "Окно",
      render: row => <span className="mono">{formatWindowRange(row)}</span>,
    },
    {
      key: "stage",
      header: "Этап",
      render: row => {
        const stageCode = row.stage ?? row.kind ?? "";
        return <span>{stateLabel(STOP_STAGE_LABELS, stageCode)}</span>;
      },
    },
    {
      key: "status",
      header: "Статус",
      render: row => {
        const statusCode = row.status ?? row.state ?? "";
        return (
          <Badge tone={stopStatusTone(statusCode)}>
            {stateLabel(STOP_STATUS_LABELS, statusCode)}
          </Badge>
        );
      },
    },
  ];

  const custodyColumns: DataTableColumn<HubCustodyItem>[] = [
    {
      key: "order",
      header: "Заказ",
      render: row => <span className="mono">{row.publicNumber ?? row.orderPublicNumber ?? "—"}</span>,
    },
    {
      key: "orderState",
      header: "Статус заказа",
      render: row => {
        const code = row.orderState ?? row.lifecycleState ?? "";
        return (
          <Badge tone={orderStateTone(code)}>
            {stateLabel(ORDER_STATE_LABELS, code)}
          </Badge>
        );
      },
    },
    {
      key: "manifestState",
      header: "Статус манифеста",
      render: row => {
        const code = row.manifestState ?? row.state ?? "";
        return (
          <Badge tone={manifestTone(code)}>
            {stateLabel(MANIFEST_STATE_LABELS, code)}
          </Badge>
        );
      },
    },
    {
      key: "bag",
      header: "Мешок",
      render: row => <span className="mono">{row.containerCode ?? row.bagCode ?? row.container ?? "—"}</span>,
    },
    {
      key: "seal",
      header: "Пломба",
      render: row => <span className="mono">{row.sealSerial ?? row.seal ?? "—"}</span>,
    },
  ];

  const isDriver = mode === "driver";

  return (
    <div className="workspace-grid">
      <PageHeader
        eyebrow={isDriver ? "Транспорт" : "Хаб"}
        title={isDriver ? "Транспортные рейсы" : "Сортировочный хаб"}
        lede={isDriver ? "Назначенные остановки маршрута и окна передачи" : "Очередь приёмки и учёта мешков и пломб"}
        actions={
          <Button
            variant="ghost"
            disabled={loading}
            leadingIcon={<RefreshCw size={16} aria-hidden="true" />}
            onClick={() => void loadData()}
          >
            {loading ? "Обновляем…" : "Обновить"}
          </Button>
        }
      />

      <Card as="section">
        <CardHeader
          title={isDriver ? "Назначенные остановки" : "Очередь приёмки на хабе"}
          subtitle={
            isDriver
              ? "Актуальный список остановок для водителя"
              : "Активные партии заказов с привязанными мешками и пломбами"
          }
          actions={
            <Badge tone="neutral">
              {isDriver ? `Остановок: ${stops.length}` : `Позиций: ${custodyRows.length}`}
            </Badge>
          }
        />
        <CardBody>
          {error ? (
            <div className="notice error" role="alert">
              <span>{error}</span>
            </div>
          ) : loading && (isDriver ? stops.length === 0 : custodyRows.length === 0) ? (
            <Skeleton variant="block" />
          ) : isDriver ? (
            <DataTable
              columns={stopColumns}
              rows={stops}
              rowKey={(row, idx) => row.id ?? row.stopId ?? `${row.orderId ?? "stop"}-${idx}`}
              caption="Назначенные транспортные остановки"
              empty={
                <EmptyState
                  icon={<Truck size={20} aria-hidden="true" />}
                  title="Назначенных остановок пока нет"
                  text="Когда диспетчер распределит рейсы, остановки появятся в этом списке."
                />
              }
            />
          ) : (
            <DataTable
              columns={custodyColumns}
              rows={custodyRows}
              rowKey={(row, idx) => row.id ?? row.manifestId ?? `${row.orderId ?? "custody"}-${idx}`}
              caption="Очередь сортировочного хаба"
              empty={
                <EmptyState
                  icon={<Package size={20} aria-hidden="true" />}
                  title="Очередь хаба пуста"
                  text="Новые мешки и манифесты появятся здесь после передачи от курьера."
                />
              }
            />
          )}
        </CardBody>
      </Card>
    </div>
  );
}
