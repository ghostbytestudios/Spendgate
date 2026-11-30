export interface NavItem {
  to: string;
  label: string;
  group: 'monitor' | 'configure';
}

export const NAV: readonly NavItem[] = [
  { to: '/', label: 'Overview', group: 'monitor' },
  { to: '/queue', label: 'Queue', group: 'monitor' },
  { to: '/log', label: 'Audit log', group: 'monitor' },
  { to: '/providers', label: 'Providers', group: 'configure' },
  { to: '/apps', label: 'Apps & Caps', group: 'configure' },
];

export interface TodayItem {
  id: string;
  kind: 'request' | 'approval';
  title: string;
  detail: string;
  amount?: string;
  app: string;
}

export interface SettingsTab {
  id: 'general' | 'notifications' | 'pairing' | 'service' | 'about';
  label: string;
  keywords: string;
}

export const SETTINGS_TABS: readonly SettingsTab[] = [
  { id: 'general', label: 'General', keywords: 'computer queue preference save' },
  { id: 'notifications', label: 'Notifications', keywords: 'browser approval alerts' },
  { id: 'pairing', label: 'Pairing', keywords: 'code browser access' },
  { id: 'service', label: 'Service', keywords: 'launchd systemd install login' },
  { id: 'about', label: 'About', keywords: 'version pricing privacy prompts' },
];

export type LiveStatus = 'connecting' | 'live' | 'reconnecting' | 'demo';

/** First rows paint immediately. Later rows can skip off-screen work. */
export const EAGER_LOG_ROWS = 8;

export function visibleNav(query: string): { monitor: NavItem[]; configure: NavItem[] } {
  const monitor = NAV.filter((item) => item.group === 'monitor');
  const configure = NAV.filter((item) => item.group === 'configure');
  const q = query.trim().toLowerCase();
  if (!q) return { monitor, configure };
  function pick(items: NavItem[], label: string): NavItem[] {
    if (label.toLowerCase().includes(q)) return items;
    return items.filter((item) => item.label.toLowerCase().includes(q));
  }
  return { monitor: pick(monitor, 'Monitor'), configure: pick(configure, 'Configure') };
}

export function matchingToday(
  items: readonly TodayItem[],
  query: string,
  app: string,
): TodayItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (app && item.app !== app) return false;
    if (!q) return true;
    return `${item.title} ${item.detail} ${item.kind}`.toLowerCase().includes(q);
  });
}

export function usagePath(by: 'app' | 'day', app: string, range?: { since?: string }): string {
  const params = new URLSearchParams({ by });
  if (app) params.set('app', app);
  if (range?.since) params.set('since', range.since);
  return `/api/v1/usage?${params}`;
}

export function logPath(app: string, tail = '50', since?: string): string {
  const params = new URLSearchParams();
  params.set('tail', tail);
  if (app) params.set('app', app);
  if (since) params.set('since', since);
  return `/api/v1/log?${params}`;
}

/** Calendar day of an instant in UTC, `YYYY-MM-DD`. */
export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Inclusive start of the UTC day that contains `now`. */
export function startOfUtcDay(now = new Date()): string {
  return `${utcDay(now)}T00:00:00.000Z`;
}

/** Inclusive start of the UTC month that contains `now`. */
export function startOfUtcMonth(now = new Date()): string {
  return `${utcDay(now).slice(0, 7)}-01T00:00:00.000Z`;
}

export function onUtcDay(createdAt: string, day = utcDay()): boolean {
  return createdAt.slice(0, 10) === day;
}

export function todayMicros(
  groups: readonly { bucket: string; costMicros: number }[],
  day = utcDay(),
): number {
  return groups.find((group) => group.bucket === day)?.costMicros ?? 0;
}

export function sumCostMicros(groups: readonly { costMicros: number }[]): number {
  return groups.reduce((sum, group) => sum + group.costMicros, 0);
}

/** Two decimals, or four when the amount would otherwise round to $0.00. */
export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount)) return '$0.00';
  const digits = Math.abs(amount) > 0 && Math.abs(amount) < 0.01 ? 4 : 2;
  return `$${amount.toFixed(digits)}`;
}

/** Log status a person can read. 499 is a client disconnect, not an upstream error. */
export function logStatusLabel(status: string, httpStatus: number): string {
  if (httpStatus === 499) return 'client closed';
  if (httpStatus === 504) return 'timed out';
  if (status === 'ok') return `ok ${httpStatus}`;
  if (status === 'rejected') return `rejected ${httpStatus}`;
  return `${status} ${httpStatus}`;
}

/** An estimate settlement is marked so it is not read as a provider usage total. */
export function formatLogCost(costUsd: number, costSource?: string): string {
  const amount = `$${costUsd.toFixed(6)}`;
  if (costSource === 'estimate') return `~${amount}`;
  return amount;
}

export function unknownModelNote(known: boolean | undefined): string | null {
  if (known === false) return 'Unknown model, priced at the highest listed rate.';
  return null;
}

export function usageRecordedNotice(event: {
  app?: string;
  model?: string;
  httpStatus?: number;
  known?: boolean;
}): string | null {
  const who = event.app ?? 'An app';
  const model = event.model ? ` on ${event.model}` : '';
  if (event.httpStatus === 499) {
    return `${who}${model} closed before the response finished. The log kept the cost Spndr could settle.`;
  }
  if (event.httpStatus === 504) {
    return `${who}${model} timed out. The log kept the cost Spndr could settle.`;
  }
  if (event.known === false) {
    return `${who} used an unknown model${event.model ? ` (${event.model})` : ''}. Spndr priced it at the highest listed rate.`;
  }
  return null;
}

export function rejectionNotice(event: { app?: string; reason?: string }): string | null {
  const who = event.app ?? 'An app';
  if (event.reason === 'endpoint_not_priceable') {
    return `${who} called a path Spndr does not price, so the request was refused.`;
  }
  if (event.reason === 'unknown_model') {
    return `${who} was refused because the model is not in the price table.`;
  }
  if (!event.reason) return null;
  return `${who} was refused (${event.reason}).`;
}

/** Null when the app has no positive daily cap. */
export function capUtilization(spentUsd: number, capUsd: number | null): number | null {
  if (capUsd === null || !(capUsd > 0)) return null;
  return spentUsd / capUsd;
}

export function logRowDeferred(index: number): boolean {
  return index >= EAGER_LOG_ROWS;
}

export function queueDecision(key: string): 'allow' | 'deny' | null {
  const lowered = key.toLowerCase();
  if (lowered === 'a') return 'allow';
  if (lowered === 'd') return 'deny';
  return null;
}

export type QueueKeyAction = 'allow' | 'deny' | 'up' | 'down';

/** A and D ignore key repeat. Arrows may repeat. `blocked` drops the shortcut. */
export function queueKeyAction(input: {
  key: string;
  repeat: boolean;
  blocked: boolean;
}): QueueKeyAction | null {
  if (input.blocked) return null;
  const decision = queueDecision(input.key);
  if (decision) return input.repeat ? null : decision;
  if (input.key === 'ArrowDown') return 'down';
  if (input.key === 'ArrowUp') return 'up';
  return null;
}

export function moveSelection(current: number, key: string, count: number): number {
  if (count <= 0) return 0;
  if (key === 'ArrowDown') return Math.min(count - 1, current + 1);
  if (key === 'ArrowUp') return Math.max(0, current - 1);
  return Math.min(current, count - 1);
}

/** Keep the highlighted approval when a refresh reorders the queue. */
export function selectedRowId(ids: readonly string[], selectedId: string | null): string | null {
  if (selectedId && ids.includes(selectedId)) return selectedId;
  return ids[0] ?? null;
}

export function moveSelectedId(
  ids: readonly string[],
  selectedId: string | null,
  direction: 'up' | 'down',
): string | null {
  if (ids.length === 0) return null;
  const currentId = selectedRowId(ids, selectedId);
  const current = currentId ? ids.indexOf(currentId) : 0;
  const next =
    direction === 'down' ? Math.min(ids.length - 1, current + 1) : Math.max(0, current - 1);
  return ids[next] ?? null;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as { tagName?: string; isContentEditable?: boolean };
  const tag = element.tagName;
  return (
    tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable === true
  );
}

export function matchingTabs(query: string): SettingsTab[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...SETTINGS_TABS];
  return SETTINGS_TABS.filter((tab) => `${tab.label} ${tab.keywords}`.toLowerCase().includes(q));
}

export function pageTitle(pathname: string): string {
  if (pathname === '/settings') return 'Settings';
  return NAV.find((item) => item.to === pathname)?.label ?? 'Overview';
}

export function liveLabel(status: LiveStatus): string {
  if (status === 'live') return 'Live';
  if (status === 'reconnecting') return 'Reconnecting';
  if (status === 'demo') return 'Demo';
  return 'Connecting';
}

export interface ConsolePrefs {
  openQueue: boolean;
}

const PREFS_KEY = 'spndr.console';

export function readPrefs(): ConsolePrefs {
  if (typeof localStorage === 'undefined') return { openQueue: false };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { openQueue: false };
    const parsed = JSON.parse(raw) as { openQueue?: unknown };
    return { openQueue: parsed.openQueue === true };
  } catch {
    return { openQueue: false };
  }
}

export function writePrefs(prefs: ConsolePrefs): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(PREFS_KEY, JSON.stringify({ openQueue: prefs.openQueue }));
}

export function prefsDirty(saved: ConsolePrefs, draft: ConsolePrefs): boolean {
  return saved.openQueue !== draft.openQueue;
}

export interface DirtyControl {
  type?: string;
  value: string;
  defaultValue: string;
  checked?: boolean;
  defaultChecked?: boolean;
  options?: readonly { selected: boolean; defaultSelected: boolean }[];
}

export function controlsDirty(controls: readonly DirtyControl[]): boolean {
  return controls.some((control) => {
    if (control.type === 'checkbox' || control.type === 'radio') {
      return control.checked !== control.defaultChecked;
    }
    if (control.options) {
      return control.options.some((option) => option.selected !== option.defaultSelected);
    }
    return control.value !== control.defaultValue;
  });
}

export function queueJumpBlocked(input: {
  fieldFocused: boolean;
  formFocused: boolean;
  formDirty: boolean;
  dialogOpen: boolean;
}): boolean {
  return input.fieldFocused || input.formFocused || input.formDirty || input.dialogOpen;
}

/** What to do when a held request arrives and the open-queue preference is on. */
export function approvalArrivalAction(input: {
  openQueue: boolean;
  onQueue: boolean;
  blocked: boolean;
}): 'navigate' | 'notify' | 'ignore' {
  if (!input.openQueue || input.onQueue) return 'ignore';
  if (input.blocked) return 'notify';
  return 'navigate';
}

/** A closed event stream after an unpaired session should return to pairing. */
export function streamClosedAction(sessionStatus: number): 'setup' | 'reconnecting' {
  return sessionStatus === 401 ? 'setup' : 'reconnecting';
}

export interface CapDraft {
  daily: string;
  monthly: string;
  dailyNoCap: boolean;
  monthlyNoCap: boolean;
}

/** `null` clears that cap. An empty amount is not a clear. */
export function capUpdateBody(
  draft: CapDraft,
): { dailyUsd: number | null; monthlyUsd: number | null } | null {
  if (!draft.dailyNoCap && draft.daily.trim() === '') return null;
  if (!draft.monthlyNoCap && draft.monthly.trim() === '') return null;
  const dailyUsd = draft.dailyNoCap ? null : Number(draft.daily);
  const monthlyUsd = draft.monthlyNoCap ? null : Number(draft.monthly);
  if (dailyUsd !== null && !Number.isFinite(dailyUsd)) return null;
  if (monthlyUsd !== null && !Number.isFinite(monthlyUsd)) return null;
  return { dailyUsd, monthlyUsd };
}

export function queueShortcutsBlocked(doc: Document): boolean {
  if (isTypingTarget(doc.activeElement)) return true;
  if (doc.querySelector('dialog[open]')) return true;
  if (doc.querySelector('[aria-modal="true"]')) return true;
  if (!supportsPopover()) return false;
  for (const node of doc.querySelectorAll(':popover-open')) {
    if (node.getAttribute('data-queue-toast') === 'true') continue;
    return true;
  }
  return false;
}

/** Skip the queue jump while someone is editing, or a dialog is covering the page. */
export function readQueueJumpBlock(doc: Document): boolean {
  const active = doc.activeElement;
  const fieldFocused = isTypingTarget(active);
  let formFocused = false;
  let formDirty = false;
  if (doc.querySelector('[data-unsaved="true"]')) formDirty = true;
  for (const form of doc.querySelectorAll('form')) {
    if (form.getAttribute('role') === 'search') continue;
    if (active instanceof Node && form.contains(active)) formFocused = true;
    if (controlsDirty(snapshotForm(form))) formDirty = true;
  }
  return queueJumpBlocked({
    fieldFocused,
    formFocused,
    formDirty,
    dialogOpen: doc.querySelector('dialog[open]') !== null,
  });
}

function snapshotForm(form: HTMLFormElement): DirtyControl[] {
  return [...form.elements].flatMap((element) => {
    if (element instanceof HTMLInputElement) {
      if (element.dataset.capToggle === 'true') return [];
      return [
        {
          type: element.type,
          value: element.value,
          defaultValue: element.defaultValue,
          checked: element.checked,
          defaultChecked: element.defaultChecked,
        },
      ];
    }
    if (element instanceof HTMLTextAreaElement) {
      return [{ value: element.value, defaultValue: element.defaultValue }];
    }
    if (element instanceof HTMLSelectElement) {
      return [
        {
          value: element.value,
          defaultValue: element.value,
          options: [...element.options].map((option) => ({
            selected: option.selected,
            defaultSelected: option.defaultSelected,
          })),
        },
      ];
    }
    return [];
  });
}

/** True when `ariaNotify` accepted the message. Otherwise the caller uses a live region. */
export function announceStatus(doc: Document, message: string): boolean {
  const host = doc as Document & { ariaNotify?: (text: string) => void };
  if (typeof host.ariaNotify !== 'function') return false;
  host.ariaNotify(message);
  return true;
}

export function supportsInvoker(): boolean {
  return (
    typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype
  );
}

export function supportsPopover(): boolean {
  return typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
}
