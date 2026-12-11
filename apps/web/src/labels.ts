export const ROLE_LABELS: Record<string, string> = {
  customer: "Клиент",
  courier: "Курьер",
  driver: "Водитель",
  hub_worker: "Сотрудник хаба",
  laundry_operator: "Прачечная (оператор)",
  laundry_supervisor: "Прачечная (технолог)",
  partner_finance: "Прачечная (финансы)",
  dispatcher: "Диспетчер",
  customer_support: "Поддержка",
  claims_investigator: "Расследование претензий",
  claims_approver: "Претензии",
  platform_finance: "Финансы",
  platform_admin: "Администратор",
  security_auditor: "Аудит безопасности",
  system_worker: "Системный процесс",
};

export const ORDER_STATE_LABELS: Record<string, string> = {
  draft: "Черновик",
  confirmed: "Подтверждён",
  scheduled: "Слоты забронированы",
  pickup_assigned: "Назначен курьер на забор",
  picked_up: "Принят курьером",
  at_hub: "На сортировочном хабе",
  partner_received: "Принят на фабрике",
  inspection: "Осмотр технологом",
  awaiting_approval: "Требуется согласование доплаты",
  processing: "В обработке",
  quality_check: "Контроль качества",
  ready: "Готов к выдаче",
  out_for_delivery: "В доставке клиенту",
  delivered: "Доставлен",
  closed: "Закрыт",
  cancelled: "Отменён",
};

export const ORDER_FLOW_STEPS = [
  "confirmed",
  "scheduled",
  "pickup_assigned",
  "picked_up",
  "partner_received",
  "inspection",
  "processing",
  "ready",
  "out_for_delivery",
  "delivered",
] as const;

export const EVENT_LABELS: Record<string, string> = {
  "order.confirmed": "Заказ подтверждён",
  "order.scheduled": "Забор и доставка забронированы",
  "order.cancelled": "Заказ отменён, слоты освобождены",
  "order.rescheduled": "Слоты заказа перенесены",
  "order.assign_pickup": "Назначен курьер на забор",
  "order.accept_handoff": "Вещи приняты курьером и опломбированы",
  "order.picked_up": "Заказ принят курьером",
  "order.at_hub": "Заказ прибыл на сортировочный хаб",
  "order.hub_receive": "Заказ принят на сортировочном хабе",
  "order.pack": "Заказ упакован к отправке",
  "order.partner_assigned": "Назначена фабрика-прачечная",
  "order.partner_receive": "Фабрика приняла партию",
  "order.inspect": "Начат входной осмотр технологом",
  "order.inspection": "Заказ на осмотре технологом",
  "order.propose_change": "Предложена доплата или изменение технологии",
  "order.approve_change": "Клиент согласовал изменение",
  "order.decline_change": "Клиент отклонил доплату",
  "order.return_unprocessed": "Заказ оформлен к возврату без обработки",
  "order.start_processing": "Запущена производственная партия",
  "order.processing": "Заказ в обработке",
  "processing.completed": "Производственная обработка завершена",
  "order.qc_started": "Начат контроль качества (ОТК)",
  "order.qc_passed": "Контроль качества пройден",
  "order.qc_failed": "Отправлено на повторную обработку (ОТК)",
  "order.ready": "Заказ готов к выдаче",
  "order.dispatch": "Заказ передан в доставку клиенту",
  "order.delivered": "Заказ доставлен клиенту",
  "delivery.en_route": "Курьер выехал на точку",
  "delivery.arrived": "Курьер прибыл по адресу",
  "delivery.delivered": "Заказ выдан клиенту",
  "delivery.partial": "Частичная выдача — назначен повторный визит",
  "invoice.created": "Сформирован счёт",
  "payment.captured": "Оплата зафиксирована (демо-провайдер)",
  captured: "Оплата зафиксирована",
  "payment.refunded": "Выполнен возврат средств",
  "claim.opened": "Открыта претензия, доказательства защищены",
  "claim.decided": "Вынесено решение по претензии",
  "custody.discrepancy": "Зафиксировано расхождение при приёмке",
  "custody.seal_broken": "Зафиксировано повреждение пломбы",
  "order.closed": "Заказ закрыт",
  "order.qc_rewash": "Отправлено на повторную обработку (ОТК)",
  "slot.held": "Слот забронирован",
  "slot.confirmed": "Слот подтверждён",
  "slot.released": "Слот освобождён",
  "slot.expired": "Слот истёк",
  "capacity.repaired": "Ёмкость слотов восстановлена",
  "shift.opened": "Смена курьера открыта",
  "shift.completed": "Смена курьера завершена",
  "shift.reconciliation_adjusted": "Сверка смены курьера скорректирована",
  "support.opened": "Обращение в поддержку открыто",
  "support.closed": "Обращение в поддержку закрыто",
  "support.reopened": "Обращение в поддержку переоткрыто",
  "claim.reopened": "Претензия переоткрыта",
  "claim.compensation_proposed": "Предложена компенсация по претензии",
  "claim.compensation_approved": "Компенсация по претензии одобрена",
  "claim.compensation_denied": "Компенсация по претензии отклонена",
  "claim.compensation_settled": "Компенсация по претензии выплачена",
  "payment.chargeback": "По платежу открыт чарджбэк",
  "partner_invoice.created": "Счёт для прачечной сформирован",
  "partner_invoice.disputed": "Счёт для прачечной оспорен",
  "partner_payout.created": "Выплата партнёру запланирована",
  "partner_payout.scheduled": "Выплата партнёру запланирована",
  "partner_payout.approved": "Выплата партнёру одобрена",
  "partner_payout.cancelled": "Выплата партнёру отменена",
  "partner_credit_note.approved": "Кредит-нота партнёра одобрена",
  "partner_dispute.resolved": "Спор с партнёром урегулирован",
  "quote.created": "Расчёт стоимости создан",
  "route.optimized": "Маршрут оптимизирован",
  "evidence.verified": "Доказательство проверено",
  "evidence.deleted": "Доказательство удалено",
  "delivery.recipient_unavailable": "Получателя нет на месте",
  "delivery.wrong_recipient": "Доставлено не тому получателю",
  "delivery.refused": "Получатель отказался принять заказ",
  "delivery.damaged": "Заказ повреждён при доставке",
  "order.escalated": "Заказ взят под эскалацию — назначен ответственный",
  "order.escalation_resolved": "Эскалация снята, заказ снова в работе",
  "admin.role_granted": "Роль выдана",
  "admin.role_revoked": "Роль отозвана",
  "admin.membership_state": "Статус доступа изменён",
  "admin.member_state_changed": "Статус участника изменён",
  "admin.session_revoked": "Сессия отозвана",
  "review.hidden": "Отзыв скрыт",
  "auth.preview_unlocked": "Предпросмотр открыт",
  "privacy.churn_read": "Прочитан список клиентов на грани оттока",
  "privacy.order_search": "Выполнен поиск по заказам",
};

/**
 * Subjects of a domain event. Used by the generic fallback below so that even
 * an event type nobody mapped yet is shown to the operator in Russian.
 */
const EVENT_SUBJECT_LABELS: Record<string, string> = {
  order: "Заказ",
  delivery: "Доставка",
  slot: "Слот",
  shift: "Смена",
  support: "Обращение",
  claim: "Претензия",
  payment: "Платёж",
  invoice: "Счёт",
  partner_invoice: "Счёт прачечной",
  partner_payout: "Выплата партнёру",
  partner_credit_note: "Кредит-нота партнёра",
  partner_dispute: "Спор с партнёром",
  processing: "Обработка",
  quote: "Расчёт",
  route: "Маршрут",
  route_stop: "Остановка маршрута",
  custody: "Приёмка",
  hub: "Сортировочный хаб",
  manifest: "Манифест",
  container: "Мешок",
  seal: "Пломба",
  capacity: "Ёмкость слотов",
  evidence: "Доказательство",
  admin: "Администрирование",
  privacy: "Персональные данные",
  review: "Отзыв",
  auth: "Вход",
  membership: "Участник",
  session: "Сессия",
};

/**
 * Predicates of a domain event, kept in the nominative so the fallback never
 * has to guess Russian gender agreement.
 */
const EVENT_PREDICATE_LABELS: Record<string, string> = {
  confirmed: "подтверждение",
  held: "бронирование",
  released: "освобождение",
  expired: "истечение",
  opened: "открытие",
  closed: "закрытие",
  completed: "завершение",
  created: "создание",
  scheduled: "планирование",
  cancelled: "отмена",
  proposed: "предложение",
  approved: "одобрение",
  settled: "выплата",
  verified: "проверка",
  denied: "отклонение",
  rejected: "отклонение",
  reopened: "переоткрытие",
  disputed: "спор",
  resolved: "урегулирование",
  deleted: "удаление",
  optimized: "оптимизация",
  repaired: "восстановление",
  refunded: "возврат средств",
  captured: "фиксация оплаты",
  chargeback: "чарджбэк",
  decision: "принято решение",
  arrived: "прибытие",
  en_route: "выезд",
  delivered: "вручение",
  partial: "частичное вручение",
  failed: "неудача",
  damaged: "повреждение",
  refused: "отказ",
  rolled_back: "откат",
  withdrawn: "отзыв",
  assigned: "назначение",
  rescheduled: "перенос",
  dispatched: "передача в доставку",
  inspected: "осмотр",
  processed: "обработка",
  graded: "оценка",
  started: "начало",
  stopped: "остановка",
  expired_at: "истечение",
  received: "приёмка",
  receive: "приёмка",
  hub_receive: "приёмка на хабе",
  pack: "упаковка",
  packed: "упаковка",
  qc_started: "начало ОТК",
  qc_passed: "прохождение ОТК",
  qc_failed: "замечание ОТК",
  partner_receive: "приёмка фабрикой",
  partner_assigned: "назначение фабрики",
  accept_handoff: "приёмка курьером",
  assign_pickup: "назначение забора",
  start_processing: "запуск обработки",
  propose_change: "предложение доплаты",
  approve_change: "согласование доплаты",
  decline_change: "отклонение доплаты",
  return_unprocessed: "возврат без обработки",
  compensation_proposed: "предложение компенсации",
  compensation_settled: "выплата компенсации",
  compensation_approved: "одобрение компенсации",
  compensation_denied: "отклонение компенсации",
  reconciliation_adjusted: "корректировка сверки",
  escalated: "эскалация",
  escalation_resolved: "снятие эскалации",
  role_granted: "выдача роли",
  role_revoked: "отзыв роли",
  member_state_changed: "изменение статуса участника",
  membership_state: "изменение статуса доступа",
  session_revoked: "отзыв сессии",
  order_search: "поиск по заказам",
  churn_read: "чтение сигналов оттока",
};

/**
 * Never show a raw Latin code to the operator: fall back to a Russian
 * "субъект · действие" reading built from the code itself.
 */
export function eventLabel(code: string): string {
  const direct = EVENT_LABELS[code];
  if (direct) return direct;
  const [subject, ...rest] = code.split(".");
  const subjectLabel = EVENT_SUBJECT_LABELS[subject];
  if (rest.length === 0) return subjectLabel ?? "Системное событие";
  const mapped = rest
    .map(part => EVENT_PREDICATE_LABELS[part])
    .filter((part): part is string => Boolean(part));
  if (mapped.length === 0) {
    return subjectLabel ? `${subjectLabel} · обновление состояния` : "Системное обновление";
  }
  return `${subjectLabel ?? "Системное событие"} · ${mapped.join(" · ")}`;
}

/** Audit journal actions that only the platform administrator can trigger. */
export const ADMIN_AUDIT_ACTION_LABELS: Record<string, string> = {
  "admin.role_granted": "Роль выдана",
  "admin.role_revoked": "Роль отозвана",
  "admin.membership_state": "Статус доступа изменён",
  "admin.member_state_changed": "Статус участника изменён",
  "admin.session_revoked": "Сессия отозвана",
  "review.hidden": "Отзыв скрыт",
  "auth.preview_unlocked": "Предпросмотр открыт",
  "privacy.churn_read": "Прочитан список клиентов на грани оттока",
  "privacy.order_search": "Выполнен поиск по заказам",
};

/** Domain resources an audit event can point at (the aggregate type). */
export const RESOURCE_TYPE_LABELS: Record<string, string> = {
  order: "Заказ",
  claim: "Претензия",
  invoice: "Счёт",
  partner_invoice: "Счёт прачечной",
  payment: "Платёж",
  refund: "Возврат",
  quote: "Расчёт",
  route: "Маршрут",
  route_stop: "Остановка маршрута",
  slot_reservation: "Бронирование слота",
  service_window: "Окно обслуживания",
  courier_shift: "Смена курьера",
  support_thread: "Обращение",
  evidence: "Доказательство",
  membership: "Участник",
  session: "Сессия",
  review: "Отзыв",
  churn_signal: "Сигнал оттока",
  order_search: "Поиск по заказам",
};

/** Audit resource type, always in Russian — never a raw Latin aggregate type. */
export function resourceTypeLabel(code: string): string {
  return RESOURCE_TYPE_LABELS[code] ?? EVENT_SUBJECT_LABELS[code] ?? "Запись";
}

export const NOTIFICATION_LABELS: Record<string, string> = {
  order_confirmed: "Заказ оформлен — ожидается выбор слота",
  order_scheduled: "Слоты забора и доставки подтверждены",
  order_cancelled: "Заказ отменён, ёмкость слотов освобождена",
  order_rescheduled: "Слоты заказа изменены",
  order_picked_up: "Заказ принят курьером",
  order_partner_assigned: "Назначена фабрика обработки",
  order_partner_receive: "Вещи приняты фабрикой",
  order_propose_change: "Предложена доплата или изменение обработки",
  order_approve_change: "Доплата согласована клиентом",
  order_decline_change: "Доплата отклонена клиентом",
  order_qc_passed: "Контроль качества пройден, готовим доставку",
  order_qc_failed: "Замечание на ОТК — отправлено на повторную обработку",
  order_return_unprocessed: "Вещи готовятся к возврату без обработки",
  order_delivered: "Заказ доставлен клиенту",
  order_closed: "Заказ закрыт",
  intake_confirmed: "Курьер принял вещи и оформил квитанцию",
  delivery_confirmed: "Вещи доставлены",
  delivery_failed: "Попытка доставки не состоялась",
  delivery_partial: "Частичная доставка — запланирован довоз",
  invoice_created: "Выставлен счёт по заказу",
  payment_captured: "Оплата получена",
  payment_refunded: "Оформлен возврат",
  claim_opened: "Претензия принята в работу",
  claim_decided: "По претензии принято решение",
  partner_assigned: "Назначена фабрика обработки",
  partner_received: "Вещи поступили на фабрику",
  adjustment_proposed: "Требуется ваше решение по доплате/обработке",
  adjustment_approved: "Доплата согласована, обработка запущена",
  adjustment_declined: "Предложение по доплате отклонено",
  return_unprocessed: "Вещи готовятся к возврату без обработки",
  qc_passed: "Контроль качества пройден, готовим доставку",
  qc_rewash: "Выявлено замечание на ОТК — отправлено на доработку",
  support_closed: "Обращение в поддержку закрыто",
  support_reopened: "Обращение в поддержку переоткрыто — ответьте клиенту",
};

export const NOTIFICATION_CHANNEL_LABELS: Record<string, string> = {
  push: "Push-уведомление",
  sms: "SMS",
  email: "Эл. почта",
  in_app: "В приложении",
  webhook: "Системное",
};

export const CLAIM_STATE_LABELS: Record<string, string> = {
  opened: "Открыта",
  triage: "Первичная оценка",
  investigating: "Расследование",
  decision_pending: "Ожидает решения",
  resolved: "Удовлетворена",
  denied_with_reason: "Отклонена (с обоснованием)",
  escalated: "Эскалация",
  reopened: "Переоткрыта",
};

/**
 * The states of an escalation of a stuck order. An open escalation is a jam that still has
 * an owner; a resolved one is a jam that was worked out and closed with a record.
 */
export const ESCALATION_STATE_LABELS: Record<string, string> = {
  open: "Открыта",
  resolved: "Снята",
};

export const ADJUSTMENT_STATE_LABELS: Record<string, string> = {
  proposed: "Ожидает вашего решения",
  accepted: "Согласовано",
  declined: "Отклонено",
  expired: "Истекло",
};

/** Refund lifecycle as returned by the payments service. */
export const REFUND_STATE_LABELS: Record<string, string> = {
  pending: "Ожидает возврата",
  succeeded: "Возвращён",
  completed: "Возвращён",
  failed: "Ошибка возврата",
  canceled: "Отменён",
};

/** Kind of the container a garment travels in. */
export const CONTAINER_KIND_LABELS: Record<string, string> = {
  bag: "Мешок",
  box: "Короб",
  crate: "Ящик",
  basket: "Корзина",
};

/** Kind of the problem a claim was opened for. */
export const CLAIM_TYPE_LABELS: Record<string, string> = {
  not_returned: "Вещь не возвращена",
  damage: "Повреждение вещи",
  missing: "Недостача",
  missing_item: "Недостача вещи",
  quality: "Качество обработки",
  quality_issue: "Качество обработки",
  billing: "Вопрос по оплате",
  delay: "Нарушение сроков",
  service_quality: "Качество сервиса",
  other: "Другое",
};

/**
 * The fiscal adapter is a demo stub: the server returns this disclaimer in
 * English, so the interface keeps its own Russian wording.
 */
export const FISCAL_ADAPTER_NOTE =
  "Состояние фискальной регистрации — это не кассовый чек и не даёт права на вычет по 54-ФЗ.";

export const PAYMENT_STATE_LABELS: Record<string, string> = {
  pending: "Ожидает оплаты",
  authorized: "Авторизован",
  captured: "Оплачен",
  partially_refunded: "Частичный возврат",
  refunded: "Возвращён",
  failed: "Ошибка",
  disputed: "Оспорен (чарджбэк)",
  chargeback_lost: "Чарджбэк проигран",
};

export const PROVIDER_LABELS: Record<string, string> = {
  fake: "Тестовый платёжный шлюз",
  demo: "Демо-провайдер",
  demo_stub: "Демо-шлюз",
  stub: "Тестовый фискальный шлюз",
  mock: "Тестовый шлюз",
  yookassa: "ЮKassa",
  tinkoff: "Т-Банк",
  sbp: "СБП",
  atol: "АТОЛ Онлайн",
  cloudpayments: "CloudPayments",
};

export function providerLabel(provider: string | null | undefined): string {
  if (!provider) return "—";
  return PROVIDER_LABELS[provider.toLowerCase()] ?? "Платёжный шлюз";
}

export const EVIDENCE_PURPOSE_LABELS: Record<string, string> = {
  intake: "Приёмка курьером",
  intake_photo: "Фото приёмки",
  intake_condition: "Состояние при приёмке",
  pickup: "Забор заказа",
  inspection: "Осмотр технологом",
  inspection_photo: "Фото осмотра",
  qc: "Контроль качества",
  qc_photo: "Фото ОТК",
  delivery: "Выдача клиенту",
  delivery_photo: "Фото доставки",
  delivery_proof: "Подтверждение выдачи",
  claim: "Материалы претензии",
  claim_photo: "Фото по претензии",
  claim_evidence: "Материалы по претензии",
  damage: "Фиксация повреждения",
  seal: "Фото пломбы",
  other: "Прочее",
};

export const GARMENT_STATUS_LABELS: Record<string, string> = {
  declared: "Заявлена",
  accepted: "Принята",
  inspected: "Осмотрена",
  processing: "В обработке",
  packed: "Упакована",
  delivered: "Выдана клиенту",
  returned_unprocessed: "Возвращена без обработки",
  missing_reported: "Заявлена недостача",
  lost: "Утрачена",
};

export const DELIVERY_OUTCOME_LABELS: Record<string, string> = {
  delivered: "Вручено",
  partial: "Вручено частично",
  recipient_unavailable: "Получателя нет на месте",
  wrong_recipient: "Не тот получатель",
  refused: "Отказались принять",
  damaged: "Повреждено при доставке",
};

export const TIER_LABELS: Record<string, string> = {
  economy: "Эконом",
  protected: "Защищённый",
};

export const INVOICE_STATE_LABELS: Record<string, string> = {
  open: "Выставлен",
  paid: "Оплачен",
  void: "Аннулирован",
  refunded: "Возвращён",
};

export const LEDGER_STATE_LABELS: Record<string, string> = {
  draft: "Черновик",
  posted: "Проведён",
  reversed: "Сторнирован",
};

export const FISCAL_STATE_LABELS: Record<string, string> = {
  not_created: "Не создан",
  pending_registration: "Ждёт регистрации",
  registered: "Зарегистрирован",
  retry_pending: "Ожидает повтора",
  correction_requested: "Запрошена корректировка",
  correction_pending: "Корректировка в работе",
  corrected: "Скорректирован",
  failed: "Ошибка",
};

export const COMPENSATION_STATE_LABELS: Record<string, string> = {
  proposed: "Предложена",
  approved: "Одобрена",
  denied: "Отклонена",
  rejected: "Отклонена",
  paid: "Выплачена",
};

export const SHIFT_STATE_LABELS: Record<string, string> = {
  planned: "Запланирована",
  active: "Активна",
  completed: "Завершена",
};

export const PARTNER_INVOICE_STATE_LABELS: Record<string, string> = {
  draft: "Черновик",
  issued: "Выставлен",
  approved: "Подтверждён",
  settled: "Оплачен",
  paid: "Оплачен",
  disputed: "Оспорен",
};

/**
 * The states of the partner money objects. They live here, and not in the workspace that renders
 * them, because two workspaces show the same money: the partner sees its own accruals and the
 * finance desk sees the same payouts and credit notes. Two copies of one map drift apart, and
 * the operator ends up reading "Запланирована" on one screen and "scheduled" on the next.
 */
export const PARTNER_PAYOUT_STATE_LABELS: Record<string, string> = {
  scheduled: "Запланирована",
  pending: "Ожидает одобрения",
  approved: "Одобрена",
  paid: "Выплачена",
  cancelled: "Отменена",
};

export const PARTNER_CREDIT_NOTE_STATE_LABELS: Record<string, string> = {
  draft: "Черновик",
  pending: "На согласовании",
  approved: "Одобрена",
  applied: "Применена",
  rejected: "Отклонена",
};

export const PARTNER_DISPUTE_STATE_LABELS: Record<string, string> = {
  open: "Открыт",
  investigating: "На проверке",
  resolved: "Решён",
};

export const PARTNER_DISPUTE_OUTCOME_LABELS: Record<string, string> = {
  upheld: "Спор подтверждён",
  rejected: "Спор отклонён",
  partial: "Спор решён частично",
};

export const MANIFEST_STATE_LABELS: Record<string, string> = {
  accepted: "Принят курьером",
  created: "Создан",
  received: "Принят фабрикой",
  discrepancy: "Расхождение",
  cancelled: "Отменён",
};

export const PARTNER_ADJUSTMENT_STATE_LABELS: Record<string, string> = {
  proposed: "Ожидает решения клиента",
  approved: "Согласовано клиентом",
  declined: "Отклонено клиентом",
  expired: "Истёк срок",
};

/** The state of a billed accrual line — the server keeps it as free text. */
export const PARTNER_ACCRUAL_LINE_STATE_LABELS: Record<string, string> = {
  pending: "Начислено",
  estimated: "Расчётное",
  matched: "Подтверждено",
  discrepancy: "Расхождение",
  accepted: "Принято",
  disputed: "Оспорено",
  credited: "Сторнировано",
  voided: "Аннулировано",
};

export type StatusTone = "neutral" | "ok" | "warn" | "danger" | "info" | "accent" | "dark";

/**
 * Maps an order lifecycle state to the badge tone that matches its meaning.
 * Keeping this next to the labels means the colour and the word can never
 * drift apart: an operator never has to remember which tone "picked_up" wants.
 */
export function orderStateTone(state: string): StatusTone {
  switch (state) {
    case "delivered":
    case "closed":
      return "ok";
    case "cancelled":
      return "danger";
    case "draft":
    case "awaiting_approval":
      return "warn";
    case "confirmed":
    case "scheduled":
    case "pickup_assigned":
    case "picked_up":
    case "at_hub":
    case "partner_received":
    case "inspection":
    case "processing":
    case "quality_check":
    case "ready":
    case "out_for_delivery":
      return "info";
    default:
      return "neutral";
  }
}

export function paymentStateTone(state: string): StatusTone {
  switch (state) {
    case "captured":
      return "ok";
    case "refunded":
    case "partially_refunded":
      return "warn";
    case "failed":
    case "disputed":
    case "chargeback_lost":
      return "danger";
    case "pending":
    case "authorized":
      return "info";
    default:
      return "neutral";
  }
}

export function claimStateTone(state: string): StatusTone {
  switch (state) {
    case "resolved":
      return "ok";
    case "denied_with_reason":
      return "danger";
    case "opened":
    case "triage":
    case "investigating":
    case "decision_pending":
    case "escalated":
    case "reopened":
      return "warn";
    default:
      return "neutral";
  }
}

/**
 * An open escalation is a jam that still needs a person, so it warns; a closed one is a
 * solved jam and reads as an ordinary fact.
 */
export function escalationStateTone(state: string): StatusTone {
  switch (state) {
    case "resolved":
      return "ok";
    case "open":
      return "warn";
    default:
      return "neutral";
  }
}

export function garmentStateTone(state: string): StatusTone {
  switch (state) {
    case "delivered":
    case "packed":
      return "ok";
    case "lost":
    case "missing_reported":
      return "danger";
    case "returned_unprocessed":
      return "warn";
    case "declared":
    case "accepted":
    case "inspected":
    case "processing":
      return "info";
    default:
      return "neutral";
  }
}

export function adjustmentStateTone(state: string): StatusTone {
  switch (state) {
    case "accepted":
      return "ok";
    case "proposed":
      return "warn";
    case "declined":
    case "expired":
      return "danger";
    default:
      return "neutral";
  }
}

export function partnerInvoiceStateTone(state: string): StatusTone {
  switch (state) {
    case "approved":
    case "settled":
    case "paid":
      return "ok";
    case "issued":
      return "info";
    case "disputed":
      return "danger";
    default:
      return "neutral";
  }
}

export const ERROR_LABELS: Record<string, string> = {
  UNAUTHORIZED: "Требуется вход в систему",
  FORBIDDEN: "Недостаточно прав для этого действия",
  NOT_FOUND: "Запись не найдена или недоступна",
  BAD_REQUEST: "Проверьте корректность введённых данных",
  VALIDATION_ERROR: "Проверьте заполнение обязательных полей",
  CONFLICT: "Конфликт состояния — обновите данные и повторите попытку",
  CONFLICT_VERSION: "Данные изменились — обновите страницу и повторите попытку",
  RATE_LIMITED: "Слишком много запросов — повторите чуть позже",
  INTERNAL_ERROR: "Внутренняя ошибка сервера — повторите попытку позже",
  REQUEST_FAILED: "Не удалось выполнить запрос — повторите попытку",
  QUOTE_EXPIRED: "Срок действия расчёта истёк — выполните расчёт заново",
  SLOT_FULL: "Выбранный слот уже занят — выберите другое окно",
  INVALID_STATE_TRANSITION: "Действие недоступно для текущего статуса",
  BOTH_RESERVATIONS_REQUIRED: "Нужно выбрать и забор, и доставку в одном доме",
  ORDER_ALREADY_CAPTURED: "Заказ уже оплачен — повторное списание заблокировано",
  AMOUNT_MISMATCH: "Сумма оплаты не совпадает со счётом",
  ORIGIN_MISMATCH: "Запрос отклонён защитой CSRF (недопустимый Origin)",
  HANDOFF_PIN_MISMATCH: "Неверный 6-значный PIN-код передачи заказа",
  SEAL_NOT_AVAILABLE: "Пломба не найдена или уже использована. Выберите свободную пломбу из списка.",
  SEAL_NOT_INTACT: "Пломба повреждена — требуется фиксация инцидента",
  QC_INCOMPLETE_COVERAGE: "ОТК должен проверить каждую принятую вещь",
  QC_DUPLICATE_GARMENT: "В результатах ОТК обнаружены повторяющиеся вещи",
  QC_DECISION_REQUIRED: "Выберите явное решение ОТК по партии (пройден или на доработку)",
  PAYOUT_EXCEEDS_PAYABLE: "Сумма выплаты превышает доступный остаток к выплате партнёру. Отмените или скорректируйте запланированные выплаты.",
  PAYOUT_ALREADY_FINALIZED: "Нельзя отменить уже одобренную или проведённую выплату.",
  CANCEL_REASON_REQUIRED: "Укажите причину отмены (минимум 3 символа).",
  RECIPIENT_PROOF_REQUIRED: "Для подтверждения доставки введите PIN-код, подпись или прикрепите подтверждённое фото доставки.",
  CLAIM_NOT_ELIGIBLE_FOR_ORDER_STATE: "Претензию о повреждении или недостаче вещей можно открыть только после передачи заказа курьеру.",
  SELF_ACTION_FORBIDDEN: "Нельзя изменять собственные роли, статус доступа или отзывать текущую сессию.",
  DELIVERY_SET_MISMATCH: "Для полной выдачи отметьте все вещи заказа или выберите частичную доставку",
  OTP_INVALID: "Неверный код подтверждения",
  OTP_LOCKED: "Превышено число попыток кода — запросите новый код",
  OTP_EXPIRED_OR_MISSING: "Код подтверждения истёк или не запрашивался",
  IDEMPOTENCY_OWNER_MISMATCH: "Ключ идемпотентности принадлежит другому пользователю",
  EVIDENCE_ON_LEGAL_HOLD: "Доказательство защищено юридическим удержанием по претензии",
  ORDER_ALREADY_ASSIGNED: "Заказ уже закреплён за другой фабрикой-прачечной",
  PAYMENT_NOT_REFUNDABLE: "Платёж в текущем статусе не подлежит возврату",
  PAYMENT_NOT_DISPUTABLE: "Платёж в текущем статусе нельзя оспорить",
  SELF_ROLE_GRANT: "Нельзя выдавать роли самому себе.",
  LAST_ADMIN: "Нельзя снять права или заблокировать последнего активного администратора.",
  SELF_SUSPENSION: "Нельзя приостановить собственную учётную запись.",
  DEVICE_NOT_OWNED: "Устройство не зарегистрировано за этим курьером.",
  ORDER_NOT_ASSIGNED: "Заказ не назначен текущему курьеру.",
  CONTAINER_NOT_ASSIGNED: "Мешок не привязан к этому заказу.",
  SEAL_NOT_ASSIGNED: "Пломба не закреплена за этим заказом или контейнером.",
  CONTEXT_ORDER_MISMATCH: "Контекст сканирования не совпадает с заказом.",
  NO_ACTIVE_SHIFT: "Откройте рабочую смену курьера перед синхронизацией сканов.",
  HASH_MISMATCH: "Повторная отправка события с изменёнными данными отклонена.",
  PAYLOAD_HASH_MISMATCH: "Повторная отправка события с изменёнными данными отклонена.",
  INVALID_CAPTURED_AT: "Некорректное время фиксации события.",
  FINANCIAL_HOLD: "Операция заблокирована финансовым ограничением.",
  CUSTODY_CONFLICT: "Конфликт учёта мешка или пломбы.",
  EVIDENCE_REQUIRED: "Для завершения операции требуется подтверждение (фото или PIN-код).",
  CLAIM_NOT_DECIDABLE: "По претензии в текущем статусе нельзя вынести решение",
  THREAD_CLOSED: "Обращение уже закрыто",
  ADDRESS_IN_USE: "Адрес используется в заказах и не может быть удалён",
  PREVIEW_KEY_REQUIRED: "Требуется ключ доступа к демо-среде",
  DEMO_AUTH_DISABLED: "Демо-вход отключён в этой среде",
  SHIFT_WINDOW_MISMATCH: "Окно заказа не пересекается со сменой курьера",
  OVERRIDE_REASON_REQUIRED: "Укажите причину исключения (минимум 5 символов)",
  SESSION_ACTOR_MISMATCH: "Сессия изменилась — обновите страницу и войдите заново",
  ACTOR_SESSION_MISMATCH: "Сессия изменилась — обновите страницу и войдите заново",
  SESSION_SCOPE_MISSING: "Сессия не активна — войдите в систему заново",
  DRAFT_VERSION_CONFLICT: "Черновик был изменён в другой вкладке — обновите переписку",
};

export function formatError(err: unknown): string {
  const serverMessage = (err as { serverMessage?: unknown } | null)?.serverMessage;
  if (typeof serverMessage === "string" && ERROR_LABELS[serverMessage]) {
    return ERROR_LABELS[serverMessage];
  }
  const raw = err instanceof Error ? err.message : String(err);
  const trimmed = raw.trim();
  if (ERROR_LABELS[trimmed]) return ERROR_LABELS[trimmed];
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && ERROR_LABELS[code]) {
    return ERROR_LABELS[code];
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(trimmed)) {
    return "Не удалось выполнить операцию. Повторите попытку позже.";
  }
  return trimmed || "Произошла ошибка. Повторите попытку позже.";
}

/**
 * Reads a machine state through its Russian label.
 * A state nobody mapped is shown as "Прочее" rather than as a raw Latin code —
 * the operator never reads an API enum.
 */
export function stateLabel(
  labels: Record<string, string>,
  state: string | null | undefined,
  fallback = "Прочее",
): string {
  if (!state) return "—";
  return labels[state] ?? fallback;
}
