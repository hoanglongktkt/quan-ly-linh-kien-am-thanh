import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Product, Expense, Order, ChannelSettings, SyncLog, Supplier, ImportTransaction, BulkSaveProductUpdate, ConnectedShop, getProductChildren } from './types';
import {
  INITIAL_SYNC_LOGS,
} from './data';
import Dashboard from './components/Dashboard';
import ProductList from './components/ProductList';
import InventoryAudit from './components/InventoryAudit';
import Financials from './components/Financials';
import FinancialReconciliation from './components/FinancialReconciliation';
import SettingsView from './components/Settings';
import OrderPushSettings from './components/OrderPushSettings';
import { disableOrderPushOnLogout } from './utils/orderPush';
import SupplierManager from './components/SupplierManager';
import ImportManager from './components/ImportManager';
import MaterialImportManager from './components/MaterialImportManager';
import OrderManager from './components/OrderManager';
import OrderPicking from './components/OrderPicking';
import PublishManager from './components/PublishManager';
import VipCustomersPage from './components/VipCustomersPage';
import CustomerOrderHistoryPage from './components/CustomerOrderHistoryPage';
import ChatManager from './pages/ChatManager/ChatManager';
import { useChatUnread } from './context/ChatUnreadContext';
import { useChatSse } from './hooks/useChatSse';
import { ChatNotificationContainer, type ChatNotification } from './components/ChatNotificationPopup';
import LoginPage from './components/LoginPage';
import ErrorBoundary from './components/ErrorBoundary';
import BrandLogo, { BrandHeader } from './components/BrandLogo';
import { APP_TITLE } from './config/brand';
import { purgeLegacyCatalogCache } from './utils/catalogStorage';
import { sanitizeOrders, sortOrdersByCreatedAtDesc, orderCreatedAtMs } from './utils/sanitizeOrder';
import { safeGetItem, safeGetJson, safeRemoveItem, safeSetItem } from './utils/safeStorage';
import { parseJsonResponse } from './utils/apiClient';
import { saveImportBatchRequest, ImportBatchSaveError } from './utils/importBatch';
import { decodeJwtPayload, isJwtLocallyValid } from './utils/jwtClient';
import { onTabWake } from './utils/tabWakeGate';
import { clearLegacyOrdersLocalStorage, loadOrdersCache, saveOrdersCache } from './utils/orderCache';
import {
  EMPTY_PRODUCTS_META,
  loadCachedProductsIdb,
  loadCachedProductsSync,
  saveCachedProducts,
  type CachedProductsSnapshot,
} from './utils/productCache';
import { matchesProcessedPickupTab } from './utils/orderHandover';
import { 
  LayoutDashboard, 
  Package, 
  Coins, 
  Wallet,
  Settings, 
  HelpCircle,
  RefreshCw,
  ShoppingBag,
  Users,
  ArrowDownToLine,
  ClipboardList,
  FileText,
  Globe,
  LogOut,
  Barcode,
  Menu,
  X,
  PanelLeftOpen,
  PanelLeftClose,
  ScanLine,
  ClipboardCheck,
  PackageCheck,
  PackageX,
  CheckCircle2,
  Loader2,
  Layers,
  Zap,
  Crown,
  PlusSquare,
  MessageSquare,
} from 'lucide-react';
import type { OrdersSubTabId } from './components/OrderManager';
import {
  fetchScanBgStatus,
  ackScanBgNotifications,
  formatScanBgToast,
} from './utils/scanBgQueue';

/** Polling nhẹ — recursive setTimeout, không chồng request. */
const SCAN_BG_STATUS_POLL_MS = 30_000;

/** Gộp shallow fetch vào cache: cập nhật đơn cũ, prepend đơn mới.
 * - Khóa theo order_sn (không chỉ id) để đơn mới không bị nuốt vào đơn cũ.
 * - Không downgrade cờ bàn giao ĐVVC (true → false) khi fresh còn stale.
 * - Không downgrade SHIPPED/shipping → PROCESSED (tránh tab Đang giao bị kéo lùi). */
function mergeShallowOrders(cached: Order[], fresh: Order[]): Order[] {
  const keyOf = (o: Order) => orderSnKey(o);
  const freshByKey = new Map<string, Order>();
  const newOrders: Order[] = [];
  const cachedKeys = new Set(cached.map((o) => keyOf(o)).filter(Boolean));

  for (const o of fresh) {
    const k = keyOf(o);
    if (!k) continue;
    freshByKey.set(k, o);
    if (!cachedKeys.has(k)) newOrders.push(o);
  }

  const lifecycleRank = (o: Order): number => {
    const raw = String(o.shopee_order_status || '').toUpperCase();
    const st = String(o.status || '');
    if (raw === 'COMPLETED' || st === 'completed') return 100;
    if (raw === 'SHIPPED' || raw === 'TO_CONFIRM_RECEIVE' || st === 'shipping') return 90;
    if (
      raw === 'CANCELLED' ||
      raw === 'IN_CANCEL' ||
      raw === 'TO_RETURN' ||
      st === 'cancelled' ||
      st === 'return_pending' ||
      st === 'return_received'
    ) {
      return 80;
    }
    if (raw === 'PROCESSED' || st === 'processed') return 50;
    if (raw === 'READY_TO_SHIP' || raw === 'RETRY_SHIP' || st === 'unprocessed') return 40;
    return 0;
  };

  const preferProgress = (prev: Order, next: Order): Order => {
    if (lifecycleRank(prev) <= lifecycleRank(next)) return next;
    return {
      ...next,
      shopee_order_status: prev.shopee_order_status || next.shopee_order_status,
      status: prev.status || next.status,
      logistics_status: prev.logistics_status || next.logistics_status,
    };
  };

  const preserveHandover = (prev: Order, next: Order): Order => {
    const progressed = preferProgress(prev, next);
    const prevHanded =
      prev.is_handed_over === true ||
      prev.isHandedOverToCarrier === true ||
      String(prev.local_status || prev.localStatus || prev.internal_status || '').toUpperCase() ===
        'HANDED_OVER';
    const nextHanded =
      progressed.is_handed_over === true ||
      progressed.isHandedOverToCarrier === true ||
      String(
        progressed.local_status || progressed.localStatus || progressed.internal_status || '',
      ).toUpperCase() === 'HANDED_OVER';
    if (!prevHanded || nextHanded) return progressed;
    return {
      ...progressed,
      is_handed_over: true,
      isHandedOverToCarrier: true,
      is_handed_over_to_carrier: true,
      is_handed_over_to_courier: true,
      local_status: prev.local_status || 'HANDED_OVER',
      localStatus: prev.localStatus || 'HANDED_OVER',
      internal_status: prev.internal_status || 'HANDED_OVER',
      handedOverAt: progressed.handedOverAt || prev.handedOverAt,
      handedOverSource: progressed.handedOverSource || prev.handedOverSource,
      handed_over_source: progressed.handed_over_source || prev.handed_over_source,
    };
  };

  const updatedCached = cached.map((o) => {
    const k = keyOf(o);
    const f = k ? freshByKey.get(k) : undefined;
    return f ? preserveHandover(o, { ...o, ...f }) : o;
  });

  return sanitizeOrders([...newOrders, ...updatedCached]);
}

const MAIN_NAV_TABS = new Set([
  'dashboard',
  'products',
  'publish',
  'chat',
  'orders',
  'picking',
  'suppliers',
  'vip-customers',
  'imports',
  'material-imports',
  'financials',
  'reconciliation',
  'settings',
]);

const ORDERS_SUB_TAB_IDS = new Set<string>([
  'all',
  'pending_verification',
  'pending_confirm',
  'unprocessed',
  'processed',
  'handed_over_carrier',
  'shipping',
  'return_requests',
  'cancel_returns',
  'received_cancel_returns',
  'order_products',
  'web_orders',
  'external_orders',
  'drafts',
  'quick_pos',
  'create_external',
]);

/** Alias URL thân thiện → id tab nội bộ (vd: ?tab=da-giao-dvvc). */
const ORDERS_SUB_TAB_ALIASES: Record<string, OrdersSubTabId> = {
  'da-giao-dvvc': 'handed_over_carrier',
  'handed_over_carrier': 'handed_over_carrier',
  'cho-xac-nhan': 'pending_confirm',
  'cho-lay-hang': 'unprocessed',
  'da-xu-ly': 'processed',
  'dang-giao': 'shipping',
  'yeu-cau-tra-hang': 'all',
  'return_requests': 'all',
  'don-huy-hoan': 'cancel_returns',
  'da-nhan-huy-hoan': 'received_cancel_returns',
  'don-ngoai-san': 'external_orders',
  'external_orders': 'external_orders',
  'manual-orders': 'external_orders',
  'quick_pos': 'quick_pos',
  'tao-don-nhanh': 'quick_pos',
  'pos': 'quick_pos',
  'create_external': 'create_external',
  'tao-don-ngoai-san': 'create_external',
  'create-external': 'create_external',
};

function normalizeOrdersSubTab(raw: string | null | undefined): OrdersSubTabId | null {
  if (!raw) return null;
  const key = String(raw).trim();
  if (!key) return null;
  if (ORDERS_SUB_TAB_ALIASES[key]) return ORDERS_SUB_TAB_ALIASES[key];
  if (key === 'pending_verification') return 'pending_confirm';
  if (key === 'return_requests' || key === 'yeu-cau-tra-hang') return 'all';
  if (ORDERS_SUB_TAB_IDS.has(key)) return key as OrdersSubTabId;
  return null;
}

function readSessionTab(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSessionTab(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function resolveOrdersSubTabFromUrl(): OrdersSubTabId | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const fromQuery =
    normalizeOrdersSubTab(params.get('ordersTab')) ||
    normalizeOrdersSubTab(params.get('subtab')) ||
    normalizeOrdersSubTab(params.get('tab'));
  if (fromQuery) return fromQuery;
  return normalizeOrdersSubTab(readSessionTab('omni_orders_subtab'));
}

function resolveOrdersFetchKindFromUrl(): string {
  if (typeof window === 'undefined') return '';
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('cancelTab') || readSessionTab('omni_cancel_tab') || '';
    if (raw === 'refund_return' || raw === 'cancelled' || raw === 'failed_delivery' || raw === 'returning') return raw;
  } catch {
    /* ignore */
  }
  return '';
}

/** Mobile viewport — khớp breakpoint Tailwind `md` (768px). */
function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth < 768;
}

/** Tab đã gỡ khỏi sidebar — tránh màn trắng khi URL/session còn ?tab=cũ. */
const LEGACY_REMOVED_TABS = new Set(['bulk']);

function normalizeLegacyTab(tab: string | null | undefined): string | null {
  const raw = String(tab || '').trim();
  if (!raw || LEGACY_REMOVED_TABS.has(raw)) return null;
  return raw;
}

function parseJsonArray<T>(payload: unknown, listKey?: string): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object' && listKey) {
    const nested = (payload as Record<string, unknown>)[listKey];
    if (Array.isArray(nested)) return nested as T[];
  }
  return [];
}

function customerHistoryPhoneFromPath(): string | null {
  if (typeof window === 'undefined') return null;
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  const match = path.match(/^\/customers\/([^/]+)\/history$/i);
  if (!match?.[1]) return null;
  let raw = match[1];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* giữ nguyên */
  }
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 8 ? digits : null;
}

function resolveTabFromPath(): string {
  if (typeof window === 'undefined') return 'dashboard';
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  if (customerHistoryPhoneFromPath()) return 'vip-customers';
  if (path === '/picking') return 'picking';

  const params = new URLSearchParams(window.location.search);
  const qTab = normalizeLegacyTab(params.get('tab'));
  // ?tab=da-giao-dvvc (alias sub-tab) → mở màn Quản lý đơn
  if (qTab && normalizeOrdersSubTab(qTab) && !MAIN_NAV_TABS.has(qTab)) {
    return 'orders';
  }
  if (qTab && MAIN_NAV_TABS.has(qTab)) return qTab;
  if (params.get('ordersTab') || params.get('subtab')) return 'orders';

  // Mobile vào root `/` (không có ?tab=) → mặc định Quản lý đơn hàng
  const isBareRoot =
    path === '/' && !qTab && !params.get('ordersTab') && !params.get('subtab');
  if (isBareRoot && isMobileViewport()) {
    return 'orders';
  }

  const stored = normalizeLegacyTab(readSessionTab('omni_active_tab'));
  if (stored && MAIN_NAV_TABS.has(stored)) return stored;

  // PC: Tổng quan · Mobile: Quản lý đơn hàng
  return isMobileViewport() ? 'orders' : 'dashboard';
}

type MobileProductsView = 'list' | 'audit';

function readMobileProductsView(): MobileProductsView {
  return new URLSearchParams(window.location.search).get('productsView') === 'audit' ? 'audit' : 'list';
}

function buildNavUrl(tab: string, ordersSubTab?: string | null, productsView?: MobileProductsView): string {
  if (tab === 'picking') return '/picking';
  const params = new URLSearchParams();
  params.set('tab', tab);
  if (tab === 'orders' && ordersSubTab) {
    params.set('ordersTab', ordersSubTab);
  }
  if (tab === 'products' && productsView === 'audit') params.set('productsView', 'audit');
  const qs = params.toString();
  return qs ? `/?${qs}` : '/';
}

function readPickingTarget(): { code: string; order?: Order } | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('order')?.trim();
  return url.pathname.replace(/\/$/, '') === '/picking' && code ? { code } : null;
}

const DEMO_SHOP_INTERNAL_IDS = new Set(['shop-shopee-1', 'shop-shopee-2', 'shop-tiktok-1', 'shop-woo-1']);

/** Chỉ lọc shop seed demo cũ — không lọc theo shopId thật (VD: 4127421). */
function stripLegacyDemoShops(shops: ConnectedShop[] = []) {
  return shops.filter((s) => {
    if (DEMO_SHOP_INTERNAL_IDS.has(s.id)) return false;
    if (s.shopName === 'LTAT' || s.shopName.includes('thongtinsolutions')) return false;
    if (s.wooUrl?.includes('thongtinsolutions.com')) return false;
    if (s.apiKey?.includes('demo')) return false;
    return true;
  });
}

function mergeChannelSettings(raw: Partial<ChannelSettings> | null | undefined): ChannelSettings {
  return {
    ...emptyChannelSettings(),
    ...raw,
    shops: Array.isArray(raw?.shops) ? raw.shops : [],
  };
}

function emptyChannelSettings(): ChannelSettings {
  return {
    shopeeConnected: false,
    shopeeShopId: '',
    shopeeApiKey: '',
    tiktokConnected: false,
    tiktokShopId: '',
    tiktokApiKey: '',
    shopeeDefaultFeeRate: 12,
    packagingCostPerOrder: 0,
    shops: [],
  };
}

function mergeShopLists(primary: ConnectedShop[] = [], secondary: ConnectedShop[] = []): ConnectedShop[] {
  const map = new Map<string, ConnectedShop>();
  for (const s of primary) {
    map.set(`${s.platform}:${String(s.shopId)}`, s);
  }
  for (const s of secondary) {
    const key = `${s.platform}:${String(s.shopId)}`;
    if (!map.has(key)) map.set(key, s);
  }
  return [...map.values()];
}

function normalizeShopIdsParam(shopIds?: string[], shopId?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: unknown) => {
    const s = String(v || '').trim();
    if (!s || s === 'all' || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (Array.isArray(shopIds)) {
    for (const v of shopIds) push(v);
  }
  push(shopId);
  return out.sort();
}

function sortOrdersNewestFirst(list: Order[]): Order[] {
  return sortOrdersByCreatedAtDesc(list);
}

/** Gộp nhiều batch đơn (Promise.all đa shop) → 1 mảng, sort mới nhất trước. */
function mergeOrderBatchesNewestFirst(batches: Order[][]): Order[] {
  const byId = new Map<string, Order>();
  for (const batch of batches) {
    for (const o of batch) {
      const id = orderSnKey(o) || String(o?.id || o?.orderSn || o?.order_sn || '').trim();
      if (!id) continue;
      const prev = byId.get(id);
      if (!prev) {
        byId.set(id, o);
        continue;
      }
      const prevT = orderCreatedAtMs(prev);
      const nextT = orderCreatedAtMs(o);
      if (nextT >= prevT) byId.set(id, o);
    }
  }
  return sortOrdersNewestFirst([...byId.values()]);
}

type OrdersRefreshPayload = {
  success?: boolean;
  data?: Order[];
  error?: string;
  total?: number;
  totalPages?: number;
  currentPage?: number;
  page?: number;
  page_size?: number;
  limit?: number;
  has_more?: boolean;
  hasMore?: boolean;
  counters?: { total?: number; returned?: number; cancelled?: number; rts?: number; returning?: number };
  /** Backend gợi ý nên đợi bao lâu trước khi retry (cold-start Mongo) — có thể không có field này. */
  retryAfterMs?: number;
};

/**
 * Backoff tăng dần cho các lần retry /api/orders/refresh — tránh dồn 3-4 request cách nhau
 * cố định 3s vào đúng lúc server cPanel đang cold-start (Passenger vừa wake + Mongo đang connect).
 * retriesLeft mặc định bắt đầu ở 4 (xem fetchOrders) → lần retry đầu delay ~3s, sau đó tăng dần,
 * chặn trên REFRESH_RETRY_MAX_MS để không "mất tác dụng" (chờ quá lâu) khi server đã hồi phục.
 */
const REFRESH_RETRY_BASE_MS = 3000;
const REFRESH_RETRY_MAX_MS = 15000;
function refreshRetryDelayMs(retriesLeft: number, serverHintMs?: number): number {
  const attemptsUsed = Math.max(0, 4 - retriesLeft);
  const backoff = Math.min(REFRESH_RETRY_MAX_MS, REFRESH_RETRY_BASE_MS * 2 ** attemptsUsed);
  const hint = Number(serverHintMs) > 0 ? Number(serverHintMs) : 0;
  return Math.max(backoff, hint);
}

type OrderCounters = { total: number; returned: number; cancelled: number; rts: number; returning: number };

function emptyOrderCounters(): OrderCounters {
  return { total: 0, returned: 0, cancelled: 0, rts: 0, returning: 0 };
}

function sumOrderCounters(list: Array<OrderCounters | undefined | null>): OrderCounters {
  const out = emptyOrderCounters();
  for (const c of list) {
    out.total += Number(c?.total) || 0;
    out.returned += Number(c?.returned) || 0;
    out.cancelled += Number(c?.cancelled) || 0;
    out.rts += Number(c?.rts) || 0;
    out.returning += Number(c?.returning) || 0;
  }
  return out;
}

function orderSnKey(order: Order): string {
  return String(order.orderSn || order.order_sn || order.id || '')
    .replace(/^shopee-/i, '')
    .trim();
}

function orderUpdateStamp(order: Order): string {
  const raw = order.update_time ?? order.updateTime ?? order.return_update_time ?? '';
  return raw == null ? '' : String(raw);
}

/** Mảng trang nhỏ thì stringify từng đơn; lớn hơn thì khóa order_sn + update_time. */
const ORDER_LIST_STRINGIFY_MAX = 80;

function orderPayloadEqual(prev: Order, next: Order, useStringify: boolean): boolean {
  const prevSn = orderSnKey(prev);
  const nextSn = orderSnKey(next);
  if (!prevSn || prevSn !== nextSn) return false;
  const prevStamp = orderUpdateStamp(prev);
  const nextStamp = orderUpdateStamp(next);
  if (prevStamp && nextStamp && prevStamp !== nextStamp) return false;
  if (useStringify || !prevStamp || !nextStamp) {
    try {
      return JSON.stringify(prev) === JSON.stringify(next);
    } catch {
      return prevStamp === nextStamp;
    }
  }
  return prevStamp === nextStamp;
}

/**
 * Gộp payload /api/orders/refresh vào list đang hiển thị.
 * null = không đổi, caller không được setOrders.
 * Đơn đã có + update_time không đổi → giữ reference cũ (React.memo).
 * Đơn chưa có order_sn trong state → bắt buộc chèn vào mảng kết quả.
 */
function mergeOrdersPreservingMemo(
  prev: Order[],
  next: Order[],
  opts?: { sortNewest?: boolean },
): Order[] | null {
  if (prev.length === 0 && next.length === 0) return null;
  if (prev.length === 0) {
    if (next.length === 0) return null;
    return opts?.sortNewest === false ? next : sortOrdersNewestFirst(next);
  }
  const useStringify = prev.length <= ORDER_LIST_STRINGIFY_MAX && next.length <= ORDER_LIST_STRINGIFY_MAX;
  const prevBySn = new Map<string, Order>();
  for (let i = 0; i < prev.length; i += 1) {
    const sn = orderSnKey(prev[i]);
    if (sn && !prevBySn.has(sn)) prevBySn.set(sn, prev[i]);
  }
  const result: Order[] = [];
  const seen = new Set<string>();
  let changed = prev.length !== next.length;
  for (let i = 0; i < next.length; i += 1) {
    const incoming = next[i];
    const sn = orderSnKey(incoming);
    if (sn) {
      if (seen.has(sn)) continue;
      seen.add(sn);
    }
    const old = sn ? prevBySn.get(sn) : undefined;
    if (!old) {
      changed = true;
      result.push(incoming);
      continue;
    }
    const prevStamp = orderUpdateStamp(old);
    const nextStamp = orderUpdateStamp(incoming);
    const stampSame = Boolean(prevStamp) && prevStamp === nextStamp;
    if (stampSame && orderPayloadEqual(old, incoming, useStringify)) {
      result.push(old);
      continue;
    }
    changed = true;
    result.push(incoming);
  }
  if (!changed) {
    if (result.length !== prev.length) changed = true;
    else {
      for (let i = 0; i < prev.length; i += 1) {
        if (prev[i] !== result[i]) {
          changed = true;
          break;
        }
      }
    }
  }
  if (!changed) return null;
  return opts?.sortNewest === false ? result : sortOrdersNewestFirst(result);
}

function sameOrdersMeta(
  prev: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
    hasMore: boolean;
    counters: OrderCounters;
  },
  next: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
    hasMore: boolean;
    counters: OrderCounters;
  },
): boolean {
  return (
    prev.page === next.page &&
    prev.pageSize === next.pageSize &&
    prev.total === next.total &&
    prev.totalPages === next.totalPages &&
    prev.hasMore === next.hasMore &&
    prev.counters.total === next.counters.total &&
    prev.counters.returned === next.counters.returned &&
    prev.counters.cancelled === next.counters.cancelled &&
    prev.counters.rts === next.counters.rts &&
    prev.counters.returning === next.counters.returning
  );
}

export default function App() {
  // Authentication States
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [adminUser, setAdminUser] = useState<string>('');
  const [authChecking, setAuthChecking] = useState<boolean>(true);

  // SWR: đọc localStorage đồng bộ trước paint — mở lại app là có hàng, API cập nhật ngầm.
  const bootProductCacheRef = useRef<CachedProductsSnapshot | null>(null);
  const bootProductCacheReadyRef = useRef(false);
  if (!bootProductCacheReadyRef.current) {
    bootProductCacheReadyRef.current = true;
    bootProductCacheRef.current = loadCachedProductsSync();
  }
  const productsServerAppliedRef = useRef(false);

  const [products, setProducts] = useState<Product[]>(() => bootProductCacheRef.current?.products ?? []);
  const [productsMeta, setProductsMeta] = useState(() => bootProductCacheRef.current?.meta ?? { ...EMPTY_PRODUCTS_META });

  const [expenses, setExpenses] = useState<Expense[]>([]);

  const [orders, setOrders] = useState<Order[]>([]);
  const [ordersLoading, setOrdersLoading] = useState<boolean>(false);
  const EMPTY_ORDERS_META = {
    page: 1,
    pageSize: 50,
    total: 0,
    totalPages: 1,
    hasMore: false,
    counters: { total: 0, returned: 0, cancelled: 0, rts: 0, returning: 0 },
  };
  const [ordersMeta, setOrdersMeta] = useState(EMPTY_ORDERS_META);
  /** Tab/kind đã apply gần nhất — OrderManager dùng để ẩn Filter/Pagination khi data lệch tab. */
  const [ordersAppliedTab, setOrdersAppliedTab] = useState('');
  const [ordersAppliedKind, setOrdersAppliedKind] = useState('');
  const [ordersAppliedCancelScope, setOrdersAppliedCancelScope] = useState('');
  /** true chỉ sau khi ĐÃ có ít nhất 1 response thành công (success:true) từ
   * /api/orders/refresh — dùng để phân biệt "chưa tải xong lần đầu" (phải hiện
   * loading) với "đã tải xong và THẬT SỰ không có đơn nào" (mới hiện "0 đơn").
   * Tránh tình trạng F5 xong màn hình chớp "0 đơn" trước khi request đầu tiên
   * kịp chạy xong (silent fetch không set ordersLoading nên trước đây dễ lộ
   * trạng thái rỗng giả trong lúc chờ token verify + bootstrap chạy). */
  const [hasLoadedOrdersOnce, setHasLoadedOrdersOnce] = useState<boolean>(false);
  /** Waterfall P3: products/suppliers/... chỉ boot 1 lần sau list+counter (tab orders) hoặc ngay (tab khác). */
  const secondaryBootDoneRef = useRef(false);
  const [ordersNetworkBootReady, setOrdersNetworkBootReady] = useState(false);
  const [productsLoading, setProductsLoading] = useState<boolean>(
    () => (bootProductCacheRef.current?.products.length ?? 0) === 0,
  );
  /** Toast kết quả dò ngầm Backend (sống sót khi rời tab Đơn hàng). */
  const [scanBgToast, setScanBgToast] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const [scanBgPendingCount, setScanBgPendingCount] = useState(0);
  const scanBgToastTimerRef = useRef<number | null>(null);
  /** Làm mới ngầm khi quay lại tab trình duyệt — không trigger Shopee sync. */
  const [backgroundRefreshing, setBackgroundRefreshing] = useState(false);
  /** Sequence guard — tránh race-condition khi polling 15s + click thủ công/focus refresh
   * chạy gần nhau: chỉ response của request MỚI NHẤT được ghi vào state, response của
   * request cũ hơn (dù trả về sau) sẽ bị bỏ qua thay vì ghi đè mất dữ liệu vừa cập nhật. */
  const fetchOrdersSeqRef = useRef(0);
  /** Seq của lần APPLY (setOrders) thành công gần nhất — KHÔNG dùng fetchOrdersSeqRef
   * (seq của lần "phát" request mới nhất) để so sánh: nếu không, một request cũ hơn
   * đang chờ Mongo sẵn sàng (retry mongodb_not_ready) mà cuối cùng LẤY ĐƯỢC dữ liệu
   * thật sẽ luôn bị coi là "cũ" và bị vứt bỏ chỉ vì có request mới hơn đã được PHÁT ra
   * (kể cả khi request mới đó chưa xong hoặc cũng thất bại) — đây chính là nguyên nhân
   * phải bấm "Làm mới" 2-3 lần mới thấy dữ liệu sau khi Ctrl+F5. */
  const lastAppliedOrdersSeqRef = useRef(0);
  /** Tab đã apply gần nhất — chặn silent fetch không ?tab= đè list Đơn Hủy/Hoàn. */
  const lastAppliedOrdersTabRef = useRef('');
  /** Kind Hủy/Hoàn đã apply gần nhất — chặn silent không ?kind= đè sub-tab. */
  const lastAppliedOrdersKindRef = useRef('');
  /** Scope request mới nhất (tab+kind+q) — response lệch scope bị bỏ. */
  const latestOrdersScopeRef = useRef({ tab: '', kind: '', q: '', seq: 0 });
  /** Chỉ cho phép một lần đọc cùng mode (full / shallow) đang chạy để polling/focus/click không
   * tạo nhiều truy vấn MongoDB nặng đồng thời. */
  const fetchOrdersInFlightRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const fetchOrdersAbortRef = useRef<AbortController | null>(null);
  /** Khóa mạng — cùng flightKey dedupe; ĐỔI tab → xếp hàng + invalidate seq (KHÔNG abort spam Mongo). */
  const isFetchingRef = useRef(false);
  const pendingFetchOptsRef = useRef<Record<string, unknown> | null>(null);
  /** Chống spam: tối thiểu 300ms giữa 2 lần BẮT ĐẦU refresh thật. */
  const lastOrdersFetchStartAtRef = useRef(0);
  const pendingFetchTimerRef = useRef<number | null>(null);
  /** Số fetch non-silent đang chạy — finally LUÔN giảm, tránh kẹt spinner khi bị abort. */
  const fetchOrdersNonSilentInFlightRef = useRef(0);
  /** Snapshot cache hydrate — tránh merge shallow đè mất cache khi setState chưa flush. */
  const ordersHydrateRef = useRef<Order[]>([]);
  /** List đang hiển thị — so sánh trước setOrders, không dùng hydrate (hydrate có thể đầy khi state còn rỗng). */
  const ordersStateRef = useRef<Order[]>([]);
  ordersStateRef.current = orders;
  /** Cache tạm theo tab (SWR): chuyển lại tab cũ → hiện data cũ, không màn hình trắng. */
  type OrdersTabCacheEntry = {
    orders: Order[];
    meta: {
      page: number;
      pageSize: number;
      total: number;
      totalPages: number;
      hasMore: boolean;
      counters: { total: number; returned: number; cancelled: number; rts: number; returning: number };
    };
    at: number;
  };
  const ordersTabCacheRef = useRef<Map<string, OrdersTabCacheEntry>>(new Map());
  const MAX_ORDERS_TAB_CACHE = 12;

  /** Xóa list + meta trước fetch tab mới — chống hiển thị stale data khi loading. */
  const prepareOrdersListFetch = useCallback(() => {
    setOrders([]);
    setOrdersMeta(EMPTY_ORDERS_META);
    setOrdersAppliedTab('');
    setOrdersAppliedKind('');
    setOrdersLoading(true);
  }, []);
  /** Từ khóa search Kho SP chính — giữ qua phân trang / focus refresh. */
  const productsSearchRef = useRef('');

  useEffect(() => {
    if (!isAuthenticated) return;
    if (products.length === 0) return;
    if (productsSearchRef.current) return;
    const timer = window.setTimeout(() => {
      if (productsSearchRef.current) return;
      saveCachedProducts(products, productsMeta);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [isAuthenticated, products, productsMeta]);
  /** Sort Tồn kho / Giá bán — giữ qua phân trang. Rỗng = thứ tự mặc định. */
  const productsSortRef = useRef<{ sortBy: '' | 'stock' | 'sellingPrice'; order: '' | 'asc' | 'desc' }>({
    sortBy: '',
    order: '',
  });
  /** Sequence guard — tránh response search cũ ghi đè kết quả mới hơn. */
  const fetchProductsSeqRef = useRef(0);
  const fetchProductsAbortRef = useRef<AbortController | null>(null);

  const [logs, setLogs] = useState<SyncLog[]>(() =>
    safeGetJson('omni_logs', INITIAL_SYNC_LOGS),
  );

  const [settings, setSettings] = useState<ChannelSettings>(() => {
    const saved = safeGetJson<ChannelSettings | null>('omni_settings', null);
    if (!saved) return emptyChannelSettings();
    try {
      return mergeChannelSettings({
        ...saved,
        shops: stripLegacyDemoShops(saved.shops ?? []),
      });
    } catch {
      return emptyChannelSettings();
    }
  });

  const channelSettingsFetchRef = useRef<AbortController | null>(null);
  const channelSettingsSaveAtRef = useRef(0);

  const [suppliers, setSuppliers] = useState<Supplier[]>([]);

  const [imports, setImports] = useState<ImportTransaction[]>([]);

  const [highlightProductId, setHighlightProductId] = useState<string | null>(null);
  const [importPrefillProductId, setImportPrefillProductId] = useState<string | null>(null);

  // Active navigation tab — khôi phục từ URL (?tab=) hoặc sessionStorage khi F5
  const [activeTab, setActiveTab] = useState(() => resolveTabFromPath());
  const [customerHistoryPhone, setCustomerHistoryPhone] = useState<string | null>(() =>
    customerHistoryPhoneFromPath(),
  );
  const { totalUnreadCount, setTotalUnreadCount } = useChatUnread();
  const totalUnreadCountRef = useRef(totalUnreadCount);
  totalUnreadCountRef.current = totalUnreadCount;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [desktopSidebarPinned, setDesktopSidebarPinned] = useState(
    () => safeGetItem('omni_desktop_sidebar_pinned') === '1',
  );
  const [desktopSidebarHovered, setDesktopSidebarHovered] = useState(false);
  const [desktopSidebarFocused, setDesktopSidebarFocused] = useState(false);
  const desktopSidebarExpanded = desktopSidebarPinned || desktopSidebarHovered || desktopSidebarFocused;
  const toggleDesktopSidebarPinned = () => {
    setDesktopSidebarPinned((prev) => {
      const next = !prev;
      safeSetItem('omni_desktop_sidebar_pinned', next ? '1' : '0');
      return next;
    });
  };
  const [pushOrderId, setPushOrderId] = useState(() => new URLSearchParams(window.location.search).get('pushOrder'));
  const dismissPushOrder = useCallback(() => {
    setPushOrderId(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('pushOrder');
    window.history.replaceState(window.history.state, '', url);
  }, []);
  const [focusScanner, setFocusScanner] = useState<boolean>(false);
  const [pickingTarget, setPickingTarget] = useState(readPickingTarget);
  const [ordersSubTabHint, setOrdersSubTabHint] = useState<OrdersSubTabId | null>(() =>
    resolveOrdersSubTabFromUrl(),
  );
  const [externalOrderCount, setExternalOrderCount] = useState(0);
  const [webOrderCount, setWebOrderCount] = useState(0);
  // Mobile: tab 'products' có 2 màn — Kiểm hàng (audit) và Danh sách sản phẩm (list).
  const [mobileProductsView, setMobileProductsView] = useState(readMobileProductsView);

  // Selected products for bulk editing
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Chat notification popups — giới hạn 3 popup cùng lúc
  const [chatNotifications, setChatNotifications] = useState<ChatNotification[]>([]);

  const addChatNotification = useCallback((notification: ChatNotification) => {
    setChatNotifications((prev) => {
      // Giới hạn 3 popup, xóa popup cũ nhất nếu đầy
      const filtered = prev.filter((n) => n.id !== notification.id);
      const limited = filtered.slice(-2); // Giữ 2 popup mới nhất
      return [...limited, notification];
    });
  }, []);

  const removeChatNotification = useCallback((id: string) => {
    setChatNotifications((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const handleChatNotificationClick = useCallback((conversationId: string) => {
    // Chuyển sang tab Chat và mở hội thoại
    setActiveTab('chat');
    writeSessionTab('omni_active_tab', 'chat');
    const url = buildNavUrl('chat');
    window.history.pushState({ tab: 'chat', conversationId }, '', url);
    // ChatManager sẽ tự động mở conversationId nếu có trong state
  }, []);

  const handleChatOrderClick = useCallback((orderId: string) => {
    const normalizedId = String(orderId || '').trim();
    if (!normalizedId) return;
    setPushOrderId(normalizedId);
    setFocusScanner(false);
    setActiveTab('orders');
    setOrdersSubTabHint(null);
    writeSessionTab('omni_active_tab', 'orders');
    const url = new URL(buildNavUrl('orders'), window.location.origin);
    url.searchParams.set('pushOrder', normalizedId);
    window.history.pushState({ tab: 'orders', pushOrder: normalizedId }, '', `${url.pathname}${url.search}`);
  }, []);

  // Callback từ ChatManager khi có tin nhắn mới (thay SSE riêng)
  const handleNewChatMessage = useCallback((data: {
    shop_id: number;
    conversation_id: string;
    message_id: string;
    customer_name: string;
    snippet: string;
  }) => {
    // Chỉ hiện popup khi KHÔNG ở tab Chat
    if (activeTab === 'chat') return;

    const notification: ChatNotification = {
      id: `notif-${data.message_id}-${Date.now()}`,
      shopId: data.shop_id,
      conversationId: data.conversation_id,
      customerName: data.customer_name || 'Khách hàng',
      snippet: data.snippet || 'Tin nhắn mới',
      timestamp: Date.now(),
    };
    addChatNotification(notification);

    // Phát âm thanh nhẹ (optional)
    try {
      const audio = new Audio('/assets/tientien_1.mp3');
      audio.volume = 0.3;
      audio.play().catch(() => {
        // Trình duyệt chặn autoplay — bỏ qua
      });
    } catch {
      // Không có file âm thanh hoặc lỗi — bỏ qua
    }
  }, [activeTab, addChatNotification]);

  const handleBackgroundChatMessage = useCallback((data: {
    shop_id: number;
    conversation_id: string;
    message_id: string;
    sender_type: string;
    snippet: string;
  }) => {
    // Khi đang ở màn khác, cập nhật badge và mở popup góc phải dưới.
    const nextUnreadCount = totalUnreadCountRef.current + 1;
    totalUnreadCountRef.current = nextUnreadCount;
    setTotalUnreadCount(nextUnreadCount);
    handleNewChatMessage({
      ...data,
      customer_name: 'Khách hàng',
    });
  }, [handleNewChatMessage, setTotalUnreadCount]);

  // Giữ một kết nối SSE nền khi ChatManager không được mount ở tab khác.
  useChatSse({
    enabled: isAuthenticated && activeTab !== 'chat',
    onNewMessage: handleBackgroundChatMessage,
    onError: useCallback((error: Error) => {
      console.warn('[Chat SSE nền]', error.message);
    }, []),
  });

  /** Mở Quét mã: nếu list tab đang rỗng nhưng hydrate còn data → khôi phục pool fallback (không đụng filter list). */
  useEffect(() => {
    if (!focusScanner) return;
    if (orders.length > 0) return;
    const hydrated = ordersHydrateRef.current;
    if (Array.isArray(hydrated) && hydrated.length > 0) {
      setOrders(hydrated);
    }
  }, [focusScanner, orders.length]);

  useEffect(() => {
    const onPopState = () => {
      const historyPhone = customerHistoryPhoneFromPath();
      setCustomerHistoryPhone(historyPhone);
      const nextTab = resolveTabFromPath();
      setActiveTab(nextTab);
      setMobileProductsView(readMobileProductsView());
      setPickingTarget(readPickingTarget());
      setOrdersSubTabHint(nextTab === 'orders' ? resolveOrdersSubTabFromUrl() : null);
      setFocusScanner(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Chuẩn hóa URL khi F5 vào tab đã lưu (vd: ?tab=da-giao-dvvc → ?tab=orders&ordersTab=handed_over_carrier)
  // Mobile + root `/` không có ?tab= → redirect sang Quản lý đơn hàng
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const path = window.location.pathname.replace(/\/$/, '') || '/';
    if (customerHistoryPhoneFromPath()) {
      writeSessionTab('omni_active_tab', 'vip-customers');
      return;
    }
    if (path === '/picking') {
      writeSessionTab('omni_active_tab', 'picking');
      return;
    }

    const params = new URLSearchParams(window.location.search);
    const hasExplicitTab =
      Boolean(params.get('tab')) ||
      Boolean(params.get('ordersTab')) ||
      Boolean(params.get('subtab'));
    let tab = activeTab;
    if (path === '/' && !hasExplicitTab && isMobileViewport()) {
      tab = 'orders';
      if (activeTab !== 'orders') setActiveTab('orders');
    }

    const sub = tab === 'orders' ? ordersSubTabHint || resolveOrdersSubTabFromUrl() : null;
    const nextUrl = buildNavUrl(tab, sub, mobileProductsView) + (tab === 'orders' && pushOrderId
      ? '&pushOrder=' + encodeURIComponent(pushOrderId)
      : '');
    const cur = `${window.location.pathname}${window.location.search}`;
    if (cur !== nextUrl) {
      window.history.replaceState({ tab, ordersTab: sub }, '', nextUrl);
    }
    writeSessionTab('omni_active_tab', tab);
    if (sub) writeSessionTab('omni_orders_subtab', sub);
  }, []);

  // Đơn hàng: RAM (React state) + IndexedDB cache — không dùng localStorage.
  useEffect(() => {
    clearLegacyOrdersLocalStorage();
  }, []);

  useEffect(() => {
    const trimmed = logs.length > 200 ? logs.slice(-200) : logs;
    safeSetItem('omni_logs', JSON.stringify(trimmed));
  }, [logs]);

  useEffect(() => {
    safeSetItem('omni_settings', JSON.stringify(settings));
  }, [settings]);

  // Token Verification on Mount — chỉ xóa token khi server trả 401 (token thật sự invalid).
  useEffect(() => {
    let cancelled = false;

    const applyLocalAuthBypass = (token: string): boolean => {
      if (!isJwtLocallyValid(token)) return false;
      const payload = decodeJwtPayload(token);
      if (!payload?.username) return false;
      setIsAuthenticated(true);
      setAdminUser(payload.username);
      return true;
    };

    const retryVerifyInBackground = (token: string, attempt = 1) => {
      if (cancelled || attempt > 3) return;
      const delayMs = attempt * 5000;
      window.setTimeout(async () => {
        if (cancelled) return;
        try {
          const response = await fetch('/api/auth/verify', {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (cancelled) return;
          if (response.ok) {
            const data = await response.json();
            setIsAuthenticated(true);
            setAdminUser(data.username);
          } else if (response.status === 401) {
            safeRemoveItem('admin_token');
            setIsAuthenticated(false);
            setAdminUser('');
          } else {
            retryVerifyInBackground(token, attempt + 1);
          }
        } catch {
          if (!cancelled) retryVerifyInBackground(token, attempt + 1);
        }
      }, delayMs);
    };

    const verifyToken = async () => {
      const token = localStorage.getItem('admin_token');
      if (!token) {
        setIsAuthenticated(false);
        setAuthChecking(false);
        return;
      }

      try {
        const response = await fetch('/api/auth/verify', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        if (response.ok) {
          const data = await response.json();
          setIsAuthenticated(true);
          setAdminUser(data.username);
        } else if (response.status === 401) {
          safeRemoveItem('admin_token');
          setIsAuthenticated(false);
          setAdminUser('');
        } else {
          console.warn(
            `[Auth] Verify HTTP ${response.status} — giữ token, thử bypass local nếu còn hạn.`,
          );
          if (!applyLocalAuthBypass(token)) {
            setIsAuthenticated(false);
          } else {
            retryVerifyInBackground(token);
          }
        }
      } catch (err) {
        console.error('Auth verification error (network/backend):', err);
        if (!applyLocalAuthBypass(token)) {
          setIsAuthenticated(false);
        } else {
          retryVerifyInBackground(token);
        }
      } finally {
        setAuthChecking(false);
      }
    };

    verifyToken();
    return () => {
      cancelled = true;
    };
  }, []);

  // Fetch orders: Mongo-only pagination (default limit=50, replace — không shallow merge).
  const fetchOrders = useCallback(async (opts?: {
    silent?: boolean;
    bustCache?: boolean;
    retriesLeft?: number;
    limit?: number;
    merge?: boolean;
    page?: number;
    print_status?: 'printed' | 'unprinted' | 'all' | '';
    /** Cùng filter với /api/orders/counter — tránh badge ≠ list. */
    tab?: string;
    /** Search toàn collection — không kẹp tab. */
    q?: string;
    /** Sub-tab Hủy/Hoàn: refund_return | cancelled | failed_delivery */
    kind?: string;
    startDate?: string;
    endDate?: string;
    /** Gom nhóm nhặt hàng — server sort đơn 1 SP + cùng SKU liền kề (xuyên trang). */
    groupPicking?: boolean;
    /** Bỏ qua dedupe in-flight (vd: tab vừa visible lại sau đóng băng). */
    force?: boolean;
    /** Trả lỗi về caller thay vì giữ im lặng và chỉ retry nền. */
    throwOnError?: boolean;
    /** Hủy từ useEffect cleanup — không abort ngay lúc render. */
    signal?: AbortSignal;
    shopId?: string;
    shopIds?: string[];
    carrier?: string;
  }) => {
    const token = localStorage.getItem('admin_token');
    if (!token) {
      if (opts?.throwOnError) throw new Error('Phiên đăng nhập không hợp lệ.');
      return;
    }

    const callerSignal = opts?.signal;
    if (callerSignal?.aborted) return;

    const silent = Boolean(opts?.silent);
    const bustCache = Boolean(opts?.bustCache);
    // ERP list: mặc định 50/trang. Caller có thể tăng (vd: quét mã merge).
    const limit =
      typeof opts?.limit === 'number' && opts.limit > 0 ? opts.limit : 50;
    const page = typeof opts?.page === 'number' && opts.page > 0 ? opts.page : 1;
    // Mặc định REPLACE — bỏ shallow merge nặng (Backend trả list đã lọc theo tab).
    const merge = opts?.merge === true;
    const printStatus = String(opts?.print_status || '').trim().toLowerCase();
    const tab = String(opts?.tab || '').trim().toLowerCase();
    const q = String(opts?.q || '').trim();
    const kind = String(opts?.kind || '').trim().toLowerCase();
    const startDate = String(opts?.startDate || '').trim();
    const endDate = String(opts?.endDate || '').trim();
    const carrier = tab === 'cancel_returns' && !q ? String(opts?.carrier || '').trim().toLowerCase() : '';
    const cancelScope = [carrier || 'all', startDate, endDate].join('|');
    const shopIds = normalizeShopIdsParam(opts?.shopIds, opts?.shopId);
    const shopKey = shopIds.join(',') || 'all';
    const force = Boolean(opts?.force);
    const groupPicking = Boolean(opts?.groupPicking) && !q;
    const pickKey = groupPicking ? '|pick:1' : '';
    const flightKey = `page:${page}|limit:${limit}|print:${printStatus || 'all'}|tab:${tab || 'all'}|q:${q || ''}|kind:${kind || 'all'}|carrier:${carrier || 'all'}|shops:${shopKey}|from:${startDate || ''}|to:${endDate || ''}${pickKey}`;
    const tabCacheKey = `tab:${tab || 'all'}|kind:${kind || 'all'}|carrier:${carrier || 'all'}|q:${q || ''}|shops:${shopKey}|from:${startDate || ''}|to:${endDate || ''}|page:${page}|limit:${limit}${pickKey}`;

    /** SWR sớm: đổi sub-tab hiện cache ngay (kể cả khi fetch đang xếp hàng) — không spinner trắng. */
    let usedTabCache = false;
    if (!silent && !merge) {
      const cached = ordersTabCacheRef.current.get(tabCacheKey);
      if (cached && Array.isArray(cached.orders)) {
        usedTabCache = true;
        setOrders(cached.orders);
        setOrdersMeta(cached.meta);
        ordersHydrateRef.current = cached.orders;
        lastAppliedOrdersTabRef.current = tab;
        lastAppliedOrdersKindRef.current = kind;
        setOrdersAppliedTab(tab);
        setOrdersAppliedKind(kind);
        setOrdersAppliedCancelScope(cancelScope);
        setHasLoadedOrdersOnce(true);
        setOrdersLoading(false);
      }
    }

    if (!silent && !merge && !usedTabCache) {
      setOrders([]);
      setOrdersMeta(EMPTY_ORDERS_META);
      setOrdersAppliedTab('');
      setOrdersAppliedKind('');
    }

    // Silent không được hủy request đang hiện spinner (P0 race: bootstrap abort tab fetch).
    if (silent && !force && fetchOrdersNonSilentInFlightRef.current > 0) {
      return fetchOrdersInFlightRef.current?.promise;
    }
    // Silent khác tab/key không được abort fetch tab đang chạy (Đơn Hủy/Hoàn bị trống).
    if (silent && !force && fetchOrdersInFlightRef.current && fetchOrdersInFlightRef.current.key !== flightKey) {
      return fetchOrdersInFlightRef.current.promise;
    }
    // Silent không ?tab= không được REPLACE list đã lọc theo tab.
    if (silent && !force && !tab && !q && lastAppliedOrdersTabRef.current) {
      return fetchOrdersInFlightRef.current?.promise;
    }
    // Silent lệch tab/kind không được đè sub-tab Đơn Hủy / Đơn Hoàn.
    if (silent && !force && !q && lastAppliedOrdersTabRef.current && tab !== lastAppliedOrdersTabRef.current) {
      return fetchOrdersInFlightRef.current?.promise;
    }
    if (silent && !force && !q && lastAppliedOrdersKindRef.current && kind !== lastAppliedOrdersKindRef.current) {
      return fetchOrdersInFlightRef.current?.promise;
    }

    // Cùng flightKey đang chạy — tái sử dụng, không abort.
    // force (đơn mới / bust): không dùng lại response cũ — xếp hàng fetch mới.
    if (fetchOrdersInFlightRef.current?.key === flightKey && !force) {
      return fetchOrdersInFlightRef.current.promise;
    }
    // Đang fetch khác scope: XẾP HÀNG 1 lệnh mới nhất + invalidate seq ngay (chống race đè tab).
    // CẤM abort/gọi chồng — abort spam khiến Mongo trên cPanel chạy song song → CPU 100%.
    if (isFetchingRef.current) {
      pendingFetchOptsRef.current = (opts || {}) as Record<string, unknown>;
      const invalidateSeq = ++fetchOrdersSeqRef.current;
      latestOrdersScopeRef.current = { tab, kind, q, seq: invalidateSeq };
      return fetchOrdersInFlightRef.current?.promise;
    }

    // Rate-limit: gộp các lần gọi dồn trong 300ms thành 1 request (chống loop useEffect).
    const nowStart = Date.now();
    const elapsed = nowStart - lastOrdersFetchStartAtRef.current;
    if (!force && elapsed < 300) {
      pendingFetchOptsRef.current = (opts || {}) as Record<string, unknown>;
      const invalidateSeq = ++fetchOrdersSeqRef.current;
      latestOrdersScopeRef.current = { tab, kind, q, seq: invalidateSeq };
      if (pendingFetchTimerRef.current == null) {
        pendingFetchTimerRef.current = window.setTimeout(() => {
          pendingFetchTimerRef.current = null;
          const queued = pendingFetchOptsRef.current;
          pendingFetchOptsRef.current = null;
          if (!queued) return;
          if (isFetchingRef.current) {
            pendingFetchOptsRef.current = queued;
            return;
          }
          void fetchOrders(queued as typeof opts);
        }, 300 - elapsed);
      }
      return;
    }

    isFetchingRef.current = true;
    lastOrdersFetchStartAtRef.current = nowStart;

    const controller = new AbortController();
    fetchOrdersAbortRef.current = controller;
    // callerSignal chỉ bỏ apply nếu đã hủy — KHÔNG gắn abort HTTP (tránh storm Mongo).
    if (callerSignal?.aborted) {
      isFetchingRef.current = false;
      if (fetchOrdersAbortRef.current === controller) fetchOrdersAbortRef.current = null;
      return;
    }

    let finishInFlight: (() => void) | undefined;
    const inFlight = new Promise<void>((resolve) => {
      finishInFlight = resolve;
    });
    fetchOrdersInFlightRef.current = { key: flightKey, promise: inFlight };

    // MongoDB kết nối NGẦM sau khi Node app khởi động (không block listen) — ngay sau
    // restart, vài giây đầu isMongoReady() có thể còn false. Tự retry thay vì để
    // danh sách đơn hàng trống vĩnh viễn cho tới khi người dùng bấm "Làm mới".
    const retriesLeft = opts?.retriesLeft ?? 4;
    const requestId = ++fetchOrdersSeqRef.current;
    latestOrdersScopeRef.current = { tab, kind, q, seq: requestId };
    let requestTimeoutId: number | undefined;
    let didIncNonSilent = false;
    let aborted = false;
    try {
      if (!silent) {
        fetchOrdersNonSilentInFlightRef.current += 1;
        didIncNonSilent = true;
        // Có cache tab → tắt spinner (hiện data cũ); chưa có → spinner full-page.
        setOrdersLoading(!usedTabCache);
      }
      // Refresh chỉ đọc MongoDB nội bộ, không gọi Shopee API.
      const authHeaders = {
        Authorization: `Bearer ${token}`,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        Expires: '0',
        'If-Modified-Since': '0',
      };
      const retrySameFetch = () => {
        if (requestId !== fetchOrdersSeqRef.current) return;
        void fetchOrders({
          silent,
          bustCache,
          limit,
          merge,
          page,
          tab,
          q,
          kind,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
          carrier: carrier || undefined,
          shopIds: shopIds.length ? shopIds : undefined,
          groupPicking,
          retriesLeft: retriesLeft - 1,
        });
      };
      const fetchRefreshForShops = async (ids: string[]): Promise<OrdersRefreshPayload> => {
        const params = new URLSearchParams();
        params.set('page', String(page));
        params.set('limit', String(limit));
        if (bustCache) {
          params.set('t', String(Date.now()));
          params.set('bust', '1');
        }
        if (printStatus && printStatus !== 'all') params.set('print_status', printStatus);
        if (ids.length === 1) params.set('shop_id', ids[0]);
        else if (ids.length > 1) params.set('shop_ids', ids.join(','));
        if (q) {
          params.set('q', q);
        }
        if (tab && (!q || tab === 'external_orders')) {
          params.set('tab', tab);
          if (kind) params.set('kind', kind);
        }
        if (startDate) params.set('startDate', startDate);
        if (endDate) params.set('endDate', endDate);
        if (carrier && !q) params.set('carrier', carrier);
        if (groupPicking) params.set('group_picking', '1');
        const path = `/api/orders/refresh?${params.toString()}`;
        console.log(
          `[FRONTEND FETCHED] GET ${path} (silent=${silent} merge=${merge} tab=${tab || '(none)'} shops=${ids.join(',') || '(all)'})`,
        );
        const response = await fetch(path, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
          headers: authHeaders,
        });
        if (!response.ok) {
          return { success: false, data: [], error: `http_${response.status}`, total: 0 };
        }
        const payload = (await response.json()) as OrdersRefreshPayload;
        return payload && typeof payload === 'object' ? payload : { success: false, data: [] };
      };
      if (
        typeof window !== 'undefined' &&
        /quanly\.linhkienamthanh\.net|linhkienamthanh\.net|vercel\.app/i.test(window.location.hostname)
      ) {
        console.warn(
          '⚠️ Đang mở PRODUCTION/REMOTE — refresh đang lấy dữ liệu MongoDB trên server thật.',
        );
      }
      requestTimeoutId = window.setTimeout(() => controller.abort(), 22_000);
      // Một request shop_ids=$in (Promise.all 1 phần tử) — tránh N query song song treo pending.
      const payloads = await Promise.all([fetchRefreshForShops(shopIds)]);
      if (controller.signal.aborted || callerSignal?.aborted) {
        aborted = true;
        return;
      }
      const retryPayload = payloads.find(
        (p) =>
          p?.success === false &&
          (p.error === 'mongodb_not_ready' || p.error === 'orders_refresh_failed'),
      );
      const okPayloads = payloads.filter((p) => p && p.success !== false);
      if (okPayloads.length === 0 && retryPayload && retriesLeft > 0) {
        const delayMs = refreshRetryDelayMs(retriesLeft, retryPayload.retryAfterMs);
        console.warn(
          `[Fetch Orders] Refresh lỗi tạm thời (${retryPayload.error}) — thử lại sau ${delayMs}ms (còn ${retriesLeft} lần).`,
        );
        window.setTimeout(retrySameFetch, delayMs);
        return;
      }
      if (okPayloads.length === 0) {
        const httpFail = payloads.find((p) => String(p?.error || '').startsWith('http_'));
        if (httpFail && retriesLeft > 0 && requestId === fetchOrdersSeqRef.current) {
          window.setTimeout(retrySameFetch, refreshRetryDelayMs(retriesLeft));
          return;
        }
        if (opts?.throwOnError) {
          throw new Error(
            retryPayload?.error || httpFail?.error || 'Làm mới danh sách đơn hàng thất bại.',
          );
        }
        setHasLoadedOrdersOnce(true);
        console.warn('[Fetch Orders] Refresh failed; giữ nguyên danh sách hiện tại.');
        return;
      }
      let mergedData: Order[] = [];
      okPayloads.forEach((res) => {
        const data = Array.isArray(res.data) ? res.data : [];
        mergedData = [...mergedData, ...data];
      });
      const sanitizedRaw = sanitizeOrders(mergedData);
      // Gom nhóm nhặt hàng: giữ nguyên thứ tự server (SKU), không sort newest-first.
      const sanitized = groupPicking
        ? sanitizedRaw
        : mergeOrderBatchesNewestFirst([sanitizedRaw]);
      const total = okPayloads.reduce((sum, p) => sum + (Number(p.total) || 0), 0);
      const pageSize = Number(okPayloads[0]?.page_size ?? okPayloads[0]?.limit) || limit;
      const totalPages = Math.max(
        1,
        ...okPayloads.map((p) => Number(p.totalPages) || 0),
        Math.ceil(Math.max(0, total) / pageSize) || 1,
      );
      const currentPage =
        Number(okPayloads[0]?.currentPage ?? okPayloads[0]?.page) > 0
          ? Number(okPayloads[0]?.currentPage ?? okPayloads[0]?.page)
          : page;
      const counters = sumOrderCounters(
        okPayloads.map((p) => ({
          total: Number(p.counters?.total) || 0,
          returned: Number(p.counters?.returned) || 0,
          cancelled: Number(p.counters?.cancelled) || 0,
          rts: Number(p.counters?.rts) || 0,
          returning: Number(p.counters?.returning) || 0,
        })),
      );
      console.log(
        '🛑 DATA ĐƯỢC LẤY TỪ URL: Promise.all shops=',
        shopIds.join(',') || '(all)',
        '- SỐ LƯỢNG:',
        sanitized.length,
      );
      if (controller.signal.aborted || callerSignal?.aborted) {
        aborted = true;
        return;
      }
      if (requestId !== fetchOrdersSeqRef.current) return;
      const latestScope = latestOrdersScopeRef.current;
      if (
        latestScope.seq !== requestId ||
        latestScope.tab !== tab ||
        latestScope.kind !== kind ||
        latestScope.q !== q
      ) {
        return;
      }
      lastAppliedOrdersSeqRef.current = requestId;
      lastAppliedOrdersTabRef.current = tab;
      lastAppliedOrdersKindRef.current = kind;
      setOrdersAppliedTab(tab);
      setOrdersAppliedKind(kind);
      setOrdersAppliedCancelScope(cancelScope);
      const nextMeta = {
        page: currentPage,
        pageSize,
        total,
        totalPages,
        hasMore:
          okPayloads.some((p) => Boolean(p.has_more ?? p.hasMore)) || currentPage < totalPages,
        counters: {
          total: counters.total || (kind ? 0 : total) || 0,
          returned: counters.returned,
          cancelled: counters.cancelled,
          rts: counters.rts,
          returning: counters.returning,
        },
      };
      setOrdersMeta((prev) => (sameOrdersMeta(prev, nextMeta) ? prev : nextMeta));
      // Thành công: setOrders ĐÚNG 1 LẦN sau khi gộp + sort — không đè từng shop.
      // Đơn không đổi giữ nguyên reference để React.memo (OrderTableRow / OrderCardRow) bỏ qua.
      if (merge) {
        setOrders((prev) => {
          const base = prev.length > 0 ? prev : ordersHydrateRef.current;
          const merged = groupPicking
            ? sanitized
            : mergeOrderBatchesNewestFirst([mergeShallowOrders(base, sanitized)]);
          const stable = mergeOrdersPreservingMemo(base, merged, { sortNewest: !groupPicking });
          if (!stable) {
            const kept = prev.length > 0 ? prev : base;
            ordersStateRef.current = kept;
            return kept;
          }
          ordersStateRef.current = stable;
          ordersHydrateRef.current = stable;
          void saveOrdersCache(stable);
          return stable;
        });
      } else {
        const isRealEmpty = sanitized.length === 0 && Number(total) === 0;
        const cacheMap = ordersTabCacheRef.current;
        if (sanitized.length > 0) {
          setOrders((prev) => {
            const base = prev.length > 0 ? prev : ordersStateRef.current;
            const stable = mergeOrdersPreservingMemo(base, sanitized, { sortNewest: !groupPicking });
            if (!stable) {
              const kept = prev.length > 0 ? prev : base;
              ordersStateRef.current = kept;
              cacheMap.set(tabCacheKey, { orders: kept, meta: nextMeta, at: Date.now() });
              return kept;
            }
            ordersStateRef.current = stable;
            ordersHydrateRef.current = stable;
            void saveOrdersCache(stable);
            cacheMap.set(tabCacheKey, { orders: stable, meta: nextMeta, at: Date.now() });
            return stable;
          });
        } else if (isRealEmpty) {
          // Tab list thật sự rỗng — chỉ clear UI list, KHÔNG phá hydrate (scanner/picking fallback).
          ordersStateRef.current = [];
          setOrders((prev) => (prev.length === 0 ? prev : []));
          cacheMap.set(tabCacheKey, { orders: [], meta: nextMeta, at: Date.now() });
        }
        // sanitized=[] nhưng total>0 (race/lỗi trang): không đè list/cache.
        if (cacheMap.size > MAX_ORDERS_TAB_CACHE) {
          let oldestKey = '';
          let oldestAt = Number.POSITIVE_INFINITY;
          for (const [k, v] of cacheMap) {
            if (v.at < oldestAt) {
              oldestAt = v.at;
              oldestKey = k;
            }
          }
          if (oldestKey) cacheMap.delete(oldestKey);
        }
      }
      setHasLoadedOrdersOnce(true);
      console.log(
        `[FRONTEND FETCHED] /api/orders/refresh OK — số đơn: ${sanitized.length}` +
          `${merge ? ' (merge)' : ' (replace page ' + page + ')'} shops=${shopIds.join(',') || '(all)'}`,
      );
    } catch (err) {
      aborted =
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError') ||
        (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError');
      if (aborted || (err as { name?: string })?.name === 'AbortError') {
        aborted = true;
        // AbortError: KHÔNG retry — tránh vòng lặp abort→retry→abort đốt CPU cPanel.
        return;
      }
      console.error('[FRONTEND FETCHED] /api/orders/refresh THẤT BẠI:', err);
      if (opts?.throwOnError) throw err;
      if (retriesLeft > 0 && requestId === fetchOrdersSeqRef.current) {
        window.setTimeout(() => {
          void fetchOrders({
            silent,
            bustCache,
            limit,
            merge,
            page,
            tab,
            q,
            kind,
            startDate: startDate || undefined,
            endDate: endDate || undefined,
            shopIds: shopIds.length ? shopIds : undefined,
            retriesLeft: retriesLeft - 1,
          });
        }, refreshRetryDelayMs(retriesLeft));
      } else {
        setHasLoadedOrdersOnce(true);
      }
    } finally {
      if (requestTimeoutId !== undefined) window.clearTimeout(requestTimeoutId);
      if (didIncNonSilent) {
        fetchOrdersNonSilentInFlightRef.current = Math.max(
          0,
          fetchOrdersNonSilentInFlightRef.current - 1,
        );
      }
      // Mọi nhánh (OK / lỗi / abort / early-return trong try) đều tắt spinner.
      if (fetchOrdersNonSilentInFlightRef.current === 0) {
        setOrdersLoading(false);
      }
      const stillOwner = fetchOrdersInFlightRef.current?.promise === inFlight;
      if (stillOwner) {
        fetchOrdersInFlightRef.current = null;
      }
      if (fetchOrdersAbortRef.current === controller) {
        fetchOrdersAbortRef.current = null;
      }
      finishInFlight?.();
      // Chỉ owner mới mở khóa + chạy pending — tránh abort+supersede làm clear nhầm request mới.
      if (stillOwner) {
        isFetchingRef.current = false;
        const queued = pendingFetchOptsRef.current;
        pendingFetchOptsRef.current = null;
        if (queued) {
          void fetchOrders(queued as typeof opts);
        }
      }
    }
  }, []);

  /** Tab Nhặt hàng: khôi phục hydrate + tải pool Chờ lấy hàng (Đã xử lý). */
  useEffect(() => {
    if (!isAuthenticated || activeTab !== 'picking') return;
    if (orders.length === 0) {
      const hydrated = ordersHydrateRef.current;
      if (Array.isArray(hydrated) && hydrated.length > 0) {
        setOrders(hydrated.filter(matchesProcessedPickupTab));
      }
    }
    void fetchOrders({
      silent: true,
      page: 1,
      limit: 100,
      merge: false,
      tab: 'processed',
    });
    // Chỉ khi vào tab picking — không phụ thuộc orders.length (tránh vòng lặp fetch).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, activeTab]);

  useEffect(() => {
    // Chỉ dọn key legacy — không xóa persistence inventory mới.
    purgeLegacyCatalogCache();
  }, []);

  const fetchProducts = async (opts?: {
    page?: number;
    append?: boolean;
    pageSize?: number;
    forceRefresh?: boolean;
    silent?: boolean;
    search?: string;
    sortBy?: 'stock' | 'sellingPrice' | '';
    order?: 'asc' | 'desc' | '';
  }) => {
    const token = localStorage.getItem('admin_token');
    if (!token) return;

    const forceRefresh = !!opts?.forceRefresh;
    const page = Math.max(1, opts?.page ?? 1);
    const pageSize = Math.min(50, Math.max(1, opts?.pageSize ?? 50));
    const append = !!opts?.append;
    const silent = Boolean(opts?.silent);
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'search')) {
      productsSearchRef.current = String(opts.search ?? '').replace(/\s+/g, ' ').trim();
    }
    if (
      opts &&
      (Object.prototype.hasOwnProperty.call(opts, 'sortBy') ||
        Object.prototype.hasOwnProperty.call(opts, 'order'))
    ) {
      const sortBy = opts.sortBy === 'stock' || opts.sortBy === 'sellingPrice' ? opts.sortBy : '';
      const order = opts.order === 'asc' || opts.order === 'desc' ? opts.order : '';
      productsSortRef.current = sortBy && order ? { sortBy, order } : { sortBy: '', order: '' };
    }
    const searchQ = productsSearchRef.current;
    const sortQ = productsSortRef.current;

    const seq = ++fetchProductsSeqRef.current;
    fetchProductsAbortRef.current?.abort();

    if (!silent) setProductsLoading(true);
    const maxAttempts = forceRefresh ? 3 : 2;
    let lastErr: unknown = null;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (seq !== fetchProductsSeqRef.current) return;
        const controller = new AbortController();
        fetchProductsAbortRef.current = controller;
        try {
          // Khớp timeout backend 30s — cPanel/Mongo cold-start cần thêm thời gian.
          const timeoutId = window.setTimeout(() => controller.abort(), 30_000);
          // Chỉ đọc trực tiếp DB Kho gốc theo trang (page/pageSize/search), không tải cả kho.
          const params = new URLSearchParams({
            page: String(page),
            pageSize: String(pageSize),
            t: String(Date.now()),
          });
          // Luôn gửi search (kể cả rỗng) để backend và FE đồng bộ tham số.
          params.set('search', searchQ);
          if (sortQ.sortBy && sortQ.order) {
            params.set('sortBy', sortQ.sortBy);
            params.set('order', sortQ.order);
          }
          const response = await fetch(`/api/products?${params.toString()}`, {
            method: 'GET',
            cache: 'no-store',
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${token}`,
              'Cache-Control': 'no-cache',
              Pragma: 'no-cache',
            },
          });
          window.clearTimeout(timeoutId);
          if (seq !== fetchProductsSeqRef.current) return;
          if (!response.ok) throw new Error('Không thể đọc dữ liệu Kho gốc từ Database.');

          const data = await response.json();
          if (seq !== fetchProductsSeqRef.current) return;
          if (Array.isArray(data)) {
            productsServerAppliedRef.current = true;
            setProducts(data);
            setProductsMeta({ page: 1, pageSize: data.length, total: data.length, totalPages: 1, hasMore: false });
            return;
          }
          if (data?.success === false) {
            throw new Error(data?.message || data?.error || 'products_unavailable');
          }
          const list: Product[] = Array.isArray(data.products) ? data.products : [];
          productsServerAppliedRef.current = true;
          setProducts((prev) => (append ? [...prev, ...list] : list));
          setProductsMeta({
            page: Number(data.page) || page,
            pageSize: Number(data.pageSize) || pageSize,
            total: Number(data.total) || list.length,
            totalPages: Number(data.totalPages) || 1,
            hasMore: !!data.hasMore,
          });
          return;
        } catch (err) {
          if (seq !== fetchProductsSeqRef.current) return;
          const aborted = err instanceof DOMException && err.name === 'AbortError';
          if (aborted) return;
          lastErr = err;
          console.warn(`[Fetch Products] attempt ${attempt}/${maxAttempts} failed:`, err);
          if (attempt < maxAttempts) {
            await new Promise((r) => window.setTimeout(r, 1500 * attempt));
          }
        }
      }
      if (seq !== fetchProductsSeqRef.current) return;
      console.error('Fetch products error:', lastErr);
      // Lỗi mạng/Mongo không đồng nghĩa kho thật rỗng. Giữ danh sách hiện có.
      // Chỉ ném lỗi khi caller chủ động forceRefresh (vd: sau khởi tạo kho).
      if (forceRefresh) throw lastErr;
    } finally {
      if (seq === fetchProductsSeqRef.current && !silent) setProductsLoading(false);
    }
  };

  const resolveOrdersFetchTab = useCallback((): string => {
    // Tab Nhặt hàng chỉ lấy pool Chờ lấy hàng (Đã xử lý).
    if (activeTab === 'picking') return 'processed';
    if (activeTab !== 'orders') return '';
    const hint = String(ordersSubTabHint || '').trim().toLowerCase();
    if (
      !hint ||
      hint === 'all' ||
      hint === 'order_products' ||
      hint === 'quick_pos' ||
      hint === 'create_external' ||
      hint === 'drafts'
    ) {
      return '';
    }
    return hint;
  }, [activeTab, ordersSubTabHint]);

  const resolveOrdersFetchKind = useCallback((): string => {
    if (resolveOrdersFetchTab() !== 'cancel_returns') return '';
    return resolveOrdersFetchKindFromUrl();
  }, [resolveOrdersFetchTab]);

  // Tải số tin nhắn chưa đọc ngay sau khi đăng nhập — cache 10s backend, không tốn CPU.
  useEffect(() => {
    if (!isAuthenticated) return;

    const fetchChatUnreadCount = async () => {
      const token = localStorage.getItem('admin_token');
      if (!token) return;
      try {
        const response = await fetch('/api/chat/unread-count', {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return;
        const data = await response.json();
        const count = Number(data?.unreadCount) || 0;
        setTotalUnreadCount(count);
      } catch (err) {
        // Silent fail — không hiện lỗi, chỉ log nền.
        if (err instanceof Error && err.name !== 'AbortError') {
          console.warn('[Chat unread count]', err.message);
        }
      }
    };

    // Tải ngay sau auth + mỗi 30s (tab chat sẽ poll 20s riêng khi đang mở).
    void fetchChatUnreadCount();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      if (activeTab === 'chat') return; // ChatManager tự poll
      void fetchChatUnreadCount();
    }, 30_000);

    return () => window.clearInterval(timer);
  }, [isAuthenticated, activeTab, setTotalUnreadCount]);

  // Quay lại tab / sáng màn hình → lập tức fetch đơn mới nhất, bỏ qua cache (KHÔNG gọi Shopee).
  useEffect(() => {
    if (!isAuthenticated) return;

    const refreshFromLocalDb = async () => {
      if (document.visibilityState === 'hidden') return;
      // Khi màn Đơn hàng đang mount, OrderManager là chủ duy nhất của list/counter polling.
      // Tránh App gọi thêm /orders/refresh ngay sau đó gây nghẽn connection lúc cold-start.
      if (activeTab === 'orders') return;

      setBackgroundRefreshing(true);
      try {
        const tab = resolveOrdersFetchTab();
        const kind = resolveOrdersFetchKind();
        await fetchOrders({
          silent: true,
          page: 1,
          limit: 50,
          merge: false,
          force: true,
          bustCache: true,
          ...(tab ? { tab } : {}),
          ...(kind ? { kind } : {}),
        });
        if (
          activeTab === 'products' ||
          activeTab === 'dashboard' ||
          activeTab === 'picking' ||
          activeTab === 'publish'
        ) {
          await fetchProducts({ page: 1, append: false, pageSize: 50, silent: true });
        }
      } finally {
        setBackgroundRefreshing(false);
      }
    };

    // Priority 10: các màn khác refresh sau nhóm wake chính của OrderManager.
    const unsubscribe = onTabWake(() => {
      void refreshFromLocalDb();
    }, 10);
    return unsubscribe;
  }, [isAuthenticated, activeTab, resolveOrdersFetchTab, resolveOrdersFetchKind, setTotalUnreadCount]);

  // Poll hàng đợi dò ngầm Backend — toast toàn app kể cả khi tắt màn quét / đổi tab.
  useEffect(() => {
    if (!isAuthenticated) return;
    let cancelled = false;
    let timer: number | null = null;
    let abortCtrl: AbortController | null = null;
    let inFlight = false;
    let pausedForHidden = false;
    const schedule = () => {
      if (cancelled) return;
      timer = window.setTimeout(() => {
        void poll();
      }, SCAN_BG_STATUS_POLL_MS);
    };
    const poll = async () => {
      if (cancelled || inFlight) return;
      if (document.visibilityState === 'hidden') {
        // Dừng hẳn khi tab ẩn — không tự lặp lịch tiếp, resume có kiểm soát lúc visible lại.
        pausedForHidden = true;
        return;
      }
      if (activeTab === 'orders') {
        // Tab Đơn hàng: OrderManager poll riêng — tránh 2 request song song.
        schedule();
        return;
      }
      inFlight = true;
      abortCtrl = new AbortController();
      const signal = abortCtrl.signal;
      try {
        const status = await fetchScanBgStatus(signal);
        if (cancelled || !status) return;
        setScanBgPendingCount(status.pendingCount || 0);
        const unnotified = status.unnotified || [];
        if (unnotified.length === 0) return;
        const toast = formatScanBgToast(status.summary);
        if (toast) {
          if (scanBgToastTimerRef.current) window.clearTimeout(scanBgToastTimerRef.current);
          setScanBgToast({
            text: toast,
            type: status.summary.cancelled + status.summary.returnReceived > 0 ? 'success' : 'error',
          });
          scanBgToastTimerRef.current = window.setTimeout(() => setScanBgToast(null), 5000);
        }
        await ackScanBgNotifications(unnotified.map((j) => j.id));
        const saved =
          (status.summary?.cancelled || 0) + (status.summary?.returnReceived || 0);
        if (saved > 0) {
          const tab = resolveOrdersFetchTab();
          const kind = resolveOrdersFetchKind();
          void fetchOrders({
            silent: true,
            page: 1,
            limit: 50,
            merge: false,
            ...(tab ? { tab } : {}),
            ...(kind ? { kind } : {}),
          });
        }
      } finally {
        inFlight = false;
        schedule();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && pausedForHidden) {
        pausedForHidden = false;
        if (timer != null) {
          window.clearTimeout(timer);
          timer = null;
        }
        void poll();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    void poll();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (timer != null) window.clearTimeout(timer);
      abortCtrl?.abort();
    };
  }, [isAuthenticated, activeTab, resolveOrdersFetchTab, resolveOrdersFetchKind]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const linked = params.get('shopee_linked');
    const oauthShopId = String(params.get('shop_id') || '').trim();
    const expectedShop = String(params.get('expected_shop') || '').trim();
    const savedShops = String(params.get('saved_shops') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (linked === '0') {
      const err = params.get('error') || 'OAuth thất bại';
      alert(decodeURIComponent(err));
      window.history.replaceState({}, '', window.location.pathname + window.location.hash);
      return;
    }

    if (linked !== '1' || !oauthShopId) return;

    if (expectedShop && expectedShop !== oauthShopId) {
      alert(
        `Cảnh báo: Bạn yêu cầu OAuth shop ${expectedShop} nhưng Shopee trả về shop ${oauthShopId}.\n` +
          'Token đã lưu trên máy chủ — hãy kiểm tra Shop ID trong Cài đặt có khớp không.',
      );
      window.history.replaceState({}, '', window.location.pathname + window.location.hash);
      return;
    }

    alert(`OAuth Shopee thành công. Shop ID: ${oauthShopId}${savedShops.length ? ` (đã lưu: ${savedShops.join(', ')})` : ''}`);
    window.history.replaceState({}, '', window.location.pathname + window.location.hash);
  }, []);

  const apiAuthHeaders = (): Record<string, string> => {
    const token = localStorage.getItem('admin_token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  const persistChannelSettings = async (next: ChannelSettings): Promise<boolean> => {
    const token = localStorage.getItem('admin_token');
    if (!token) return false;
    channelSettingsFetchRef.current?.abort();
    const expectedShopIds = (next.shops ?? []).map((s) => String(s.shopId));
    try {
      const response = await fetch('/api/settings/channels', {
        method: 'PUT',
        headers: apiAuthHeaders(),
        body: JSON.stringify({ settings: next }),
      });
      const data = await parseJsonResponse<{ settings?: ChannelSettings; message?: string; error?: string; shopCount?: number }>(response);
      if (response.ok && data?.settings) {
        const merged = mergeChannelSettings(data.settings);
        const returnedIds = (merged.shops ?? []).map((s) => String(s.shopId));
        const missing = expectedShopIds.filter((id) => !returnedIds.includes(id));
        if (missing.length > 0) {
          console.error('[Channel Settings] Server thiếu shop sau khi lưu:', missing);
          return false;
        }
        channelSettingsSaveAtRef.current = Date.now();
        setSettings(merged);
        return true;
      }
      console.error('[Channel Settings] PUT failed:', data?.error || data?.message);
      return false;
    } catch (err) {
      console.error('[Channel Settings] PUT error:', err);
      return false;
    }
  };

  const fetchChannelSettings = async () => {
    const token = localStorage.getItem('admin_token');
    if (!token) return;
    channelSettingsFetchRef.current?.abort();
    const controller = new AbortController();
    channelSettingsFetchRef.current = controller;
    const fetchStartedAt = Date.now();
    try {
      const response = await fetch('/api/settings/channels', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (channelSettingsSaveAtRef.current > fetchStartedAt) return;
      if (!response.ok) return;
      const data = await parseJsonResponse<{ settings?: ChannelSettings }>(response);
      if (controller.signal.aborted) return;
      if (channelSettingsSaveAtRef.current > fetchStartedAt) return;

      const serverMerged = mergeChannelSettings(data.settings);
      setSettings((prev) => ({
        ...serverMerged,
        shops: mergeShopLists(serverMerged.shops ?? [], prev.shops ?? []),
      }));

      const local = safeGetJson<ChannelSettings | null>('omni_settings', null);
      const localShops = stripLegacyDemoShops(local?.shops ?? []);
      if ((serverMerged.shops ?? []).length === 0 && localShops.length > 0) {
        await persistChannelSettings(mergeChannelSettings({ ...local, shops: localShops }));
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      console.error('Fetch channel settings error:', err);
    }
  };

  // Persist status/tracking changes made in the UI back to the real orders database.
  const handleUpdateOrders = (updatedOrders: Order[], opts?: { persist?: boolean; invalidateList?: boolean }) => {
    if (opts?.invalidateList) { ordersTabCacheRef.current.clear(); fetchOrdersSeqRef.current += 1; }
    const sanitized = sanitizeOrders(updatedOrders);
    const previousById = new Map(orders.map(o => [o.id, o]));
    ordersStateRef.current = sanitized;
    setOrders(sanitized);
    ordersHydrateRef.current = sanitized;
    void saveOrdersCache(sanitized);

    // Handover/API đã persist JSON+Mongo — chỉ cập nhật state, tránh PATCH full order ghi đè lệch.
    if (opts?.persist === false) return;

    const token = localStorage.getItem('admin_token');
    if (!token) return;

    sanitized.forEach(order => {
      const prev = previousById.get(order.id);
      if (!prev || JSON.stringify(prev) === JSON.stringify(order)) return;

      // Dynamic orderId/orderSn — tuyệt đối không hardcode mã test.
      const sn = String(order.orderSn || '').replace(/^shopee-/i, '').trim();
      const orderKey =
        String(order.id || '').trim() ||
        (sn ? `shopee-${sn}` : '');
      if (!orderKey || /^shopee-TEST/i.test(orderKey) || /TEST-SCAN-MVC/i.test(orderKey)) {
        console.warn('[Orders PATCH] skip invalid/hardcoded order key:', orderKey || '(empty)');
        return;
      }

      fetch(`/api/orders/${encodeURIComponent(orderKey)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...order,
          id: orderKey,
          orderSn: sn || order.orderSn,
        }),
      }).catch(err => console.error(`Sync order ${orderKey} error:`, err));
    });
  };

  const handleLoginSuccess = (token: string, username: string) => {
    safeSetItem('admin_token', token);
    setIsAuthenticated(true);
    setAdminUser(username);
  };

  const handleLogout = () => {
    void disableOrderPushOnLogout(localStorage.getItem('admin_token')).catch(() => {});
    setPushOrderId(null);
    safeRemoveItem('admin_token');
    setIsAuthenticated(false);
    setAdminUser('');
    setActiveTab('dashboard');
    setPickingTarget(null);
    setFocusScanner(false);
    writeSessionTab('omni_active_tab', 'dashboard');
    window.history.replaceState({ tab: 'dashboard' }, '', '/?tab=dashboard');
  };

  // 3. Actions handlers
  const handleAddProduct = async (prod: Product, opts?: { includeInventory?: boolean }): Promise<Product> => {
    const token = localStorage.getItem('admin_token');
    if (!token) {
      throw new Error('Chưa đăng nhập.');
    }

    try {
      const response = await fetch('/api/products', {
        method: 'POST',
        headers: apiAuthHeaders(),
        body: JSON.stringify(opts?.includeInventory === false ? { ...prod, includeInventory: false } : prod),
      });
      const saved = await response.json().catch(() => ({}));
      if (!response.ok || saved?.success === false) {
        const err: any = new Error(
          saved?.message || saved?.error || `Tạo sản phẩm thất bại (HTTP ${response.status})`
        );
        err.status = response.status;
        err.code = saved?.error || 'create_failed';
        throw err;
      }

      // Hiển thị ngay từ phản hồi server sau khi lưu DB.
      if (opts?.includeInventory === false) {
        const created = saved?.product as Product | undefined;
        if (saved?.success !== true || !created?.id || !Array.isArray(created.channels)) {
          throw new Error('Máy chủ không xác nhận sản phẩm vừa tạo. Kiểm tra kho trước khi thử lại.');
        }
        setProducts((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
        prod = created;
      } else if (Array.isArray(saved?.localInventory)) {
        setProducts(saved.localInventory);
        prod = {
          id: saved.id,
          title: saved.title,
          sku: saved.sku,
          stock: saved.stock,
          importPrice: saved.importPrice,
          sellingPrice: saved.sellingPrice,
          unit: saved.unit,
          channels: saved.channels || [],
          category: saved.category,
          description: saved.description,
          imageUrl: saved.imageUrl,
          status: saved.status,
          shopeeId: saved.shopeeId,
          shopeeItemId: saved.shopeeItemId,
          shopeeModelId: saved.shopeeModelId,
          modelName: saved.modelName,
          weight: saved.weight,
          tiktokId: saved.tiktokId,
          wooId: saved.wooId,
          lastSynced: saved.lastSynced,
        } as Product;
      } else {
        const created = (saved?.product || saved) as Product;
        setProducts((prev) => [created, ...prev]);
        prod = created;
      }
    } catch (err) {
      throw err;
    }

    const channelsLabel = prod.channels.map((c) => c.toUpperCase()).join(' & ') || 'Hệ thống nội bộ';
    handleAddLog({
      id: `log-${Date.now()}`,
      timestamp: new Date().toISOString(),
      channel: prod.channels.length > 0 ? prod.channels[0] : 'all',
      type: 'publish',
      status: 'success',
      message: `Đã khởi tạo và đăng thành công sản phẩm mới [${prod.title}] lên ${channelsLabel}`,
    });
    return prod;
  };

  const handleUpdateProduct = async (updated: Product, opts?: { save?: boolean }) => {
    setProducts((prev) =>
      prev.map((p) => {
        if (p.id === updated.id) return updated;
        const children = getProductChildren(p);
        if (!children.some((c) => c.id === updated.id)) return p;
        const nextChildren = children.map((c) => (c.id === updated.id ? updated : c));
        const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
        return { ...p, children: nextChildren, stock: totalStock };
      })
    );
    if (!opts?.save) return { success: true };

    const token = localStorage.getItem('admin_token');
    if (!token) return { success: false, error: 'Chưa đăng nhập.' };

    try {
      // Chỉ lưu kho nội bộ — đồng bộ Shopee tách riêng qua nút "Đồng bộ Shopee".
      const response = await fetch(`/api/products/${encodeURIComponent(updated.id)}`, {
        method: 'PATCH',
        headers: apiAuthHeaders(),
        body: JSON.stringify({
          title: updated.title,
          sku: updated.sku,
          barcode: updated.barcode,
          stock: updated.stock,
          sellingPrice: updated.sellingPrice,
          wholesalePrice: updated.wholesalePrice,
          importPrice: updated.importPrice,
          weight: updated.weight,
          unit: updated.unit,
          status: updated.status,
          channels: updated.channels,
          shopeeId: updated.shopeeId,
          shopeeItemId: updated.shopeeItemId,
          shopeeModelId: updated.shopeeModelId,
          tiktokId: updated.tiktokId,
          wooId: updated.wooId,
        }),
      });
      const data = await parseJsonResponse(response);
      if (!response.ok || data?.success === false) {
        const error = String(
          data?.message || data?.error || `Lỗi cập nhật sản phẩm (HTTP ${response.status})`,
        );
        return {
          success: false,
          error,
          code: data?.error == null ? undefined : String(data.error),
          shopeeSynced: false,
          shopeeMessage: String(data?.shopeeMessage || error),
        };
      }

      if (data?.id) {
        setProducts((prev) =>
          prev.map((p) => {
            if (p.id === data.id) return { ...p, ...data };
            const children = getProductChildren(p);
            if (!children.some((c) => c.id === data.id)) return p;
            const nextChildren = children.map((c) => (c.id === data.id ? { ...c, ...data } : c));
            const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
            return { ...p, children: nextChildren, stock: totalStock };
          })
        );
      }
      return {
        success: true,
        shopeeSynced: false,
        shopeeMessage: 'Lưu thành công',
      };
    } catch (err: any) {
      console.error('Update product error:', err);
      return { success: false, error: err?.message || 'Lỗi cập nhật sản phẩm.' };
    }
  };

  const handleDeleteProduct = async (id: string, target: {
    parentId: string | null; expectedSku: string; removesParent?: boolean; variantCount?: number;
  }) => {
    const token = localStorage.getItem('admin_token');
    if (!token) throw new Error('Vui lòng đăng nhập lại để xóa bản ghi.');
    const response = await fetch(`/api/products/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(target),
    });
    const data = await parseJsonResponse<{ success?: boolean; deleted?: string; message?: string }>(response);
    if (!response.ok || data?.success !== true || data.deleted !== id) {
      throw new Error(data?.message || 'Máy chủ chưa xác nhận xóa bản ghi.');
    }
    setSelectedIds([]);
    await fetchProducts({ page: 1, pageSize: productsMeta.pageSize });
  };

  const handleSyncItemVariants = async (itemId: string): Promise<Product[] | null> => {
    const token = localStorage.getItem('admin_token');
    if (!token) throw new Error('Chưa đăng nhập');

    const shopeeShop = settings.shops?.find(s => s.platform === 'shopee' && s.connected);
    const response = await fetch('/api/shopee/products/sync-item-variants', {
      method: 'POST',
      headers: apiAuthHeaders(),
      body: JSON.stringify({ itemId, shopId: shopeeShop?.shopId }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data?.message || data?.error || 'Tải SKU phân loại thất bại');
    }
    if (Array.isArray(data.products)) {
      setProducts(data.products);
      return data.products;
    }
    await fetchProducts();
    return null;
  };

  /** Tìm SKU trong cây sản phẩm (parent + children) — dùng khi merge bulk-save. */
  const findProductInTree = (tree: Product[], id: string): Product | undefined => {
    const sid = String(id);
    for (const p of tree) {
      if (String(p.id) === sid) return p;
      for (const c of getProductChildren(p)) {
        if (String(c.id) === sid) return c;
      }
    }
    return undefined;
  };

  /** Merge bulk-save vào danh sách trang hiện tại — không thay cả kho, giữ pagination/search UI. */
  const mergeBulkSaveIntoProducts = (
    prev: Product[],
    updates: BulkSaveProductUpdate[],
    sourceTree?: Product[]
  ): Product[] => {
    const updateMap = new Map(updates.map((u) => [String(u.id), u]));
    const updateIds = new Set(updateMap.keys());

    return prev.map((p) => {
      if (updateIds.has(String(p.id))) {
        const fresh = sourceTree ? findProductInTree(sourceTree, p.id) : undefined;
        const patch = updateMap.get(String(p.id))!;
        if (fresh) return { ...p, ...fresh };
        return {
          ...p,
          importPrice: patch.importPrice ?? p.importPrice,
          sellingPrice: patch.sellingPrice ?? p.sellingPrice,
          stock: patch.stock ?? p.stock,
          sku: patch.sku ?? p.sku,
        };
      }

      const children = getProductChildren(p);
      if (children.length === 0) return p;
      if (!children.some((c) => updateIds.has(String(c.id)))) return p;

      const nextChildren = children.map((c) => {
        if (!updateIds.has(String(c.id))) return c;
        const fresh = sourceTree ? findProductInTree(sourceTree, c.id) : undefined;
        const patch = updateMap.get(String(c.id))!;
        if (fresh) return { ...c, ...fresh };
        return {
          ...c,
          importPrice: patch.importPrice ?? c.importPrice,
          sellingPrice: patch.sellingPrice ?? c.sellingPrice,
          stock: patch.stock ?? c.stock,
          sku: patch.sku ?? c.sku,
        };
      });
      const totalStock = nextChildren.reduce((s, c) => s + (Number(c.stock) || 0), 0);
      return { ...p, children: nextChildren, stock: totalStock };
    });
  };

  const handleBulkSaveProducts = async (updates: BulkSaveProductUpdate[]): Promise<boolean> => {
    const token = localStorage.getItem('admin_token');
    if (!token) return false;

    try {
      const response = await fetch('/api/products/bulk-save', {
        method: 'POST',
        headers: apiAuthHeaders(),
        body: JSON.stringify({ updates }),
      });
      if (!response.ok) return false;
      const data = await response.json();
      const sourceTree = Array.isArray(data.products) ? (data.products as Product[]) : undefined;
      setProducts((prev) => mergeBulkSaveIntoProducts(prev, updates, sourceTree));
      return true;
    } catch (err) {
      console.error('Bulk save products error:', err);
      return false;
    }
  };

  const handleReplaceProducts = async (newProducts: Product[]) => {
    const token = localStorage.getItem('admin_token');
    if (token) {
      try {
        const response = await fetch('/api/products/replace', {
          method: 'PUT',
          headers: apiAuthHeaders(),
          body: JSON.stringify({ products: newProducts }),
        });
        if (response.ok) {
          const data = await response.json();
          setProducts(data.products || newProducts);
          return;
        }
      } catch (err) {
        console.error('Replace products error:', err);
      }
    }
    setProducts(newProducts);
  };

  const fetchExpenses = async () => {
    const token = localStorage.getItem('admin_token');
    if (!token) return;
    try {
      const response = await fetch('/api/expenses', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) {
        setExpenses(await response.json());
      }
    } catch (err) {
      console.error('Fetch expenses error:', err);
    }
  };

  const handleAddExpense = async (exp: Expense) => {
    const token = localStorage.getItem('admin_token');
    if (token) {
      try {
        const response = await fetch('/api/expenses', {
          method: 'POST',
          headers: apiAuthHeaders(),
          body: JSON.stringify(exp),
        });
        if (response.ok) {
          const data = await response.json();
          if (Array.isArray(data.expenses)) {
            setExpenses(data.expenses);
            return;
          }
        }
      } catch (err) {
        console.error('Add expense error:', err);
      }
    }
    setExpenses((prev) => [exp, ...prev]);
  };

  const handleDeleteExpense = async (id: string) => {
    if (!confirm('Xóa bản ghi chi phí này?')) return;
    const token = localStorage.getItem('admin_token');
    if (token) {
      try {
        const response = await fetch(`/api/expenses/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (response.ok) {
          const data = await response.json();
          if (Array.isArray(data.expenses)) {
            setExpenses(data.expenses);
            return;
          }
        }
      } catch (err) {
        console.error('Delete expense error:', err);
      }
    }
    setExpenses((prev) => prev.filter((e) => e.id !== id));
  };

  const handleAddLog = (log: SyncLog) => {
    setLogs(prev => [log, ...prev]);
  };

  const handleClearLogs = () => {
    if (confirm('Xóa toàn bộ nhật ký đồng bộ hiện tại?')) {
      setLogs([]);
    }
  };

  const fetchSuppliers = async () => {
    const token = localStorage.getItem('admin_token');
    if (!token) return;
    try {
      const response = await fetch('/api/suppliers', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) {
        const data = await response.json();
        setSuppliers(parseJsonArray<Supplier>(data, 'suppliers'));
      }
    } catch (err) {
      console.error('Fetch suppliers error:', err);
    }
  };

  const handleAddSupplier = async (payload: {
    name: string;
    supplierCode: string;
    status: 'active' | 'inactive';
  }) => {
    const token = localStorage.getItem('admin_token');
    if (!token) return false;
    try {
      const response = await fetch('/api/suppliers', {
        method: 'POST',
        headers: apiAuthHeaders(),
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (response.ok && Array.isArray(data.suppliers)) {
        setSuppliers(data.suppliers);
        return true;
      }
      alert(data.error === 'supplier_code_duplicate'
        ? 'Mã nhà cung cấp đã tồn tại!'
        : 'Tạo nhà cung cấp thất bại.');
      return false;
    } catch (err) {
      console.error('Add supplier error:', err);
      return false;
    }
  };

  const handleUpdateSupplier = async (updated: Supplier) => {
    const token = localStorage.getItem('admin_token');
    if (!token) return false;
    try {
      const response = await fetch(`/api/suppliers/${encodeURIComponent(updated.id)}`, {
        method: 'PUT',
        headers: apiAuthHeaders(),
        body: JSON.stringify(updated),
      });
      const data = await response.json();
      if (response.ok && Array.isArray(data.suppliers)) {
        setSuppliers(data.suppliers);
        return true;
      }
      alert(data.error === 'supplier_code_duplicate'
        ? 'Mã nhà cung cấp đã tồn tại!'
        : 'Cập nhật nhà cung cấp thất bại.');
      return false;
    } catch (err) {
      console.error('Update supplier error:', err);
      return false;
    }
  };

  const handleDeleteSupplier = async (id: string) => {
    const token = localStorage.getItem('admin_token');
    if (!token) return false;
    try {
      const response = await fetch(`/api/suppliers/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: apiAuthHeaders(),
      });
      const data = await response.json();
      if (response.ok && Array.isArray(data.suppliers)) {
        setSuppliers(data.suppliers);
        return true;
      }
      if (data.error === 'supplier_has_debt') {
        alert('Không thể xóa nhà cung cấp này vì vẫn đang còn công nợ chưa tất toán!');
      }
      return false;
    } catch (err) {
      console.error('Delete supplier error:', err);
      return false;
    }
  };

  const fetchImports = async () => {
    const token = localStorage.getItem('admin_token');
    if (!token) return;
    try {
      const response = await fetch('/api/imports', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) {
        const data = await response.json();
        setImports(parseJsonArray<ImportTransaction>(data, 'imports'));
      }
    } catch (err) {
      console.error('Fetch imports error:', err);
    }
  };

  useEffect(() => {
    if (!isAuthenticated) return;
    if (activeTab === 'suppliers') {
      void fetchSuppliers();
    } else if (activeTab === 'imports') {
      void fetchImports();
    } else if (activeTab === 'material-imports') {
      void fetchSuppliers();
    }
  }, [activeTab, isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) return;
    let cancelled = false;

    const bootstrapCatalog = async () => {
      purgeLegacyCatalogCache();

      // IndexedDB chỉ hydrate ref (scanner fallback) — KHÔNG đổ mixed cache vào list tab cụ thể.
      const cached = await loadOrdersCache();
      if (cancelled) return;
      ordersHydrateRef.current = cached;
      if (cached.length > 0 && activeTabRef.current !== 'orders') {
        setOrders(cached);
        setHasLoadedOrdersOnce(true);
      }
      // Tab Đơn hàng: OrderManager useEffect (silent:false) là SSOT — không abort/đua request.
      if (activeTabRef.current !== 'orders') {
        void fetchOrders({ silent: true, limit: 50, page: 1, merge: false });
      }
    };

    void bootstrapCatalog();
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated]);

  /** Waterfall P3: products + tab phụ — sau refresh+counter (F5 tab orders) hoặc ngay nếu không ở Đơn hàng. */
  useEffect(() => {
    if (!isAuthenticated) return;
    if (secondaryBootDoneRef.current) return;
    if (activeTab === 'orders' && !ordersNetworkBootReady) return;

    let cancelled = false;
    secondaryBootDoneRef.current = true;
    void (async () => {
      let hadCache = (bootProductCacheRef.current?.products.length ?? 0) > 0;
      if (!hadCache) {
        const idb = await loadCachedProductsIdb();
        if (cancelled) return;
        if (!productsServerAppliedRef.current && idb && idb.products.length > 0) {
          setProducts(idb.products);
          setProductsMeta(idb.meta);
          setProductsLoading(false);
          hadCache = true;
        }
      }
      if (cancelled) return;
      void fetchProducts({
        page: 1,
        append: false,
        pageSize: 50,
        forceRefresh: false,
        silent: hadCache,
      });
    })();

    const secondaryTimer = window.setTimeout(() => {
      if (cancelled) return;
      const syncShopeeOAuthShopIds = async () => {
        const token = localStorage.getItem('admin_token');
        if (!token) return;
        try {
          const res = await fetch('/api/shopee/oauth-shops', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) return;
          const data = await res.json();
          const shopIds: string[] = Array.isArray(data.shopIds) ? data.shopIds.map(String) : [];
          if (!shopIds.length) return;
          setSettings((prev) => {
            const shops = [...(prev.shops || [])];
            const shopeeShops = shops.filter((s) => s.platform === 'shopee');
            const unmatchedTokens = shopIds.filter(
              (id) => !shopeeShops.some((s) => String(s.shopId) === id),
            );
            if (unmatchedTokens.length === 0) return prev;
            const now = new Date().toISOString();
            const additions = unmatchedTokens.map((id) => ({
              id: `shop-shopee-${id}`,
              platform: 'shopee' as const,
              shopId: id,
              shopName: id === '831052930' ? 'AuDIO' : `Shopee ${id}`,
              apiKey: 'oauth',
              connected: true,
              lastSynced: now,
            }));
            return { ...prev, shops: [...shops, ...additions] };
          });
        } catch {
          /* ignore */
        }
      };
      fetchSuppliers();
      fetchImports();
      fetchExpenses();
      fetchChannelSettings();
      void syncShopeeOAuthShopIds();
    }, 400);

    return () => {
      cancelled = true;
      window.clearTimeout(secondaryTimer);
    };
  }, [isAuthenticated, ordersNetworkBootReady, activeTab]);

  const handleAddImports = async (transactions: ImportTransaction[], batchId: string) => {
    if (!localStorage.getItem('admin_token')) {
      throw new ImportBatchSaveError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại trước khi lưu.', false);
    }
    const data = await saveImportBatchRequest(transactions, batchId, apiAuthHeaders());
    const entryIds = new Set(data.entries.map((entry) => entry.id));
    setImports((prev) => [...data.entries].reverse().concat(prev.filter((entry) => !entryIds.has(entry.id))));
    const updatedProducts = new Map(data.updatedProducts.map((product) => [product.id, product]));
    setProducts((prev) => {
      const existing = new Set(prev.map((product) => product.id));
      return [
        ...data.updatedProducts.filter((product) => !existing.has(product.id)),
        ...prev.map((product) => updatedProducts.get(product.id) || product),
      ];
    });
    if (data.supplier) {
      setSuppliers((prev) => prev.map((supplier) =>
        supplier.id === data.supplier?.id ? data.supplier : supplier,
      ));
    }
    void fetchProducts({ forceRefresh: true, silent: true }).catch((error) => {
      console.warn('[Imports] Catalog refresh after saved batch:', error);
    });
    handleAddLog({
      id: `log-${batchId}`,
      timestamp: new Date().toISOString(), channel: 'all', type: 'stock_sync', status: 'success',
      message: `Đã nhập kho ${data.entries.length} sản phẩm từ ${data.supplier?.name || transactions[0]?.supplierName || ''}.`,
    });
  };

  const navigateTab = (
    tab: string,
    opts?: { openScanner?: boolean; ordersSubTab?: OrdersSubTabId | null; pickingOrder?: Order; productsView?: MobileProductsView },
  ) => {
    const destinationOrder = tab === 'picking' ? opts?.pickingOrder : undefined;
    const pickingCode = destinationOrder?.orderSn || destinationOrder?.id || '';
    setPickingTarget(pickingCode ? { code: pickingCode, order: destinationOrder } : null);
    setCustomerHistoryPhone(null);
    setActiveTab(tab);
    if (tab === 'products') setMobileProductsView(opts?.productsView ?? 'list');
    setMobileDrawerOpen(false);
    setFocusScanner(tab === 'orders' && Boolean(opts?.openScanner));

    let nextOrdersSub: OrdersSubTabId | null = null;
    if (tab === 'orders') {
      // Ưu tiên URL/session (user vừa đổi sub-tab) hơn hint cũ từ menu
      nextOrdersSub =
        opts?.ordersSubTab ??
        resolveOrdersSubTabFromUrl() ??
        normalizeOrdersSubTab(readSessionTab('omni_orders_subtab')) ??
        ordersSubTabHint;
      setOrdersSubTabHint(nextOrdersSub);
    } else {
      setOrdersSubTabHint(null);
    }

    writeSessionTab('omni_active_tab', tab);
    if (tab === 'orders' && nextOrdersSub) {
      writeSessionTab('omni_orders_subtab', nextOrdersSub);
    }

    const nextUrl = buildNavUrl(tab, nextOrdersSub, opts?.productsView) + (pickingCode ? `?order=${encodeURIComponent(pickingCode)}` : '');
    window.history.pushState({ tab, ordersTab: nextOrdersSub }, '', nextUrl);
  };

  const clearPickingTarget = () => {
    setPickingTarget(null);
    window.history.replaceState({ tab: 'picking' }, '', '/picking');
  };

  const openCustomerHistory = (phone: string) => {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 8) return;
    setCustomerHistoryPhone(digits);
    setActiveTab('vip-customers');
    setMobileDrawerOpen(false);
    writeSessionTab('omni_active_tab', 'vip-customers');
    window.history.pushState(
      { tab: 'vip-customers', customerHistory: digits },
      '',
      `/customers/${encodeURIComponent(digits)}/history`,
    );
  };

  const handleEditProductShortcut = (productId: string) => {
    setHighlightProductId(productId);
    navigateTab('products');
  };

  const handleNavigateToImport = (productId: string) => {
    setImportPrefillProductId(productId);
    navigateTab('imports');
  };

  const navButtonClass = (tab: string, compact = false) =>
    `w-full flex items-center ${compact ? 'justify-center gap-0 px-0' : 'gap-3 px-4'} py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
      activeTab === tab
        ? 'bg-blue-600 text-white font-extrabold shadow-sm'
        : 'hover:bg-slate-800 hover:text-white text-slate-400'
    }`;

  const navLabelClass = (compact: boolean) => compact ? 'sidebar-label sr-only' : 'sidebar-label truncate whitespace-nowrap';

  const isOrdersChildNav = (id: OrdersSubTabId) =>
    activeTab === 'orders' && ordersSubTabHint === id;

  const ordersChildNavClass = (id: OrdersSubTabId, activeBg: string, compact = false) =>
    `relative w-full flex items-center ${compact ? 'justify-center gap-0 px-0' : 'gap-2.5 pl-8 pr-3'} py-2 min-h-9 rounded-lg text-left text-[11px] font-semibold uppercase tracking-wide transition-all cursor-pointer ${
      isOrdersChildNav(id)
        ? `${activeBg} text-white font-bold shadow-sm`
        : 'hover:bg-slate-800 hover:text-slate-200 text-slate-500'
    }`;

  const isOrdersReturnSidebarTab =
    ordersSubTabHint === 'cancel_returns' || ordersSubTabHint === 'received_cancel_returns';
  const isOrdersChildTab = ordersSubTabHint === 'quick_pos' || ordersSubTabHint === 'create_external' ||
    ordersSubTabHint === 'external_orders' || ordersSubTabHint === 'drafts' || ordersSubTabHint === 'web_orders';
  const hideDesktopOrdersHeader = activeTab === 'orders' && ordersSubTabHint !== 'received_cancel_returns';

  const goOrdersTab = (ordersSubTab?: OrdersSubTabId | null) => {
    if (ordersSubTab) {
      navigateTab('orders', { ordersSubTab });
      return;
    }
    if (isOrdersChildTab || isOrdersReturnSidebarTab) {
      navigateTab('orders', { ordersSubTab: 'all' });
      return;
    }
    navigateTab('orders');
  };

  if (authChecking) {
    return (
      <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center p-4">
        <div className="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-blue-500"></div>
        <p className="text-slate-400 text-xs mt-4 font-bold tracking-wider uppercase font-sans">Đang kiểm tra bảo mật...</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <LoginPage onLoginSuccess={handleLoginSuccess} />;
  }

  const renderOrdersChildNavigation = (compact: boolean) => (
    <div role="group" aria-label="Các mục trong Quản lý đơn hàng" className="space-y-1">
      <button type="button" onClick={() => goOrdersTab('web_orders')} className={ordersChildNavClass('web_orders', 'bg-indigo-600', compact)} title="ĐƠN TRÊN WEB">
        <span className="w-3.5 h-3.5 bg-indigo-600 text-white font-extrabold text-[9px] rounded flex items-center justify-center shrink-0">W</span>
        <span className={compact ? 'sr-only' : 'flex-1'}>ĐƠN TRÊN WEB</span>
        <span className={compact ? 'absolute right-1 top-1 rounded-full bg-indigo-100 px-1 text-[9px] font-bold text-indigo-800' : 'rounded-full bg-indigo-100 px-1.5 text-[10px] font-bold text-indigo-800 tabular-nums'}>{webOrderCount}</span>
      </button>
      <button type="button" onClick={() => goOrdersTab('quick_pos')} className={ordersChildNavClass('quick_pos', 'bg-sky-600', compact)} title="Tạo đơn nhanh">
        <Zap className="w-3.5 h-3.5 shrink-0" /> <span className={compact ? 'sr-only' : ''}>Tạo đơn nhanh</span>
      </button>
      <button type="button" onClick={() => goOrdersTab('create_external')} className={ordersChildNavClass('create_external', 'bg-emerald-600', compact)} title="Tạo đơn ngoại sàn">
        <PlusSquare className="w-3.5 h-3.5 shrink-0" /> <span className={compact ? 'sr-only' : ''}>Tạo đơn ngoại sàn</span>
      </button>
      <button type="button" onClick={() => goOrdersTab('external_orders')} className={ordersChildNavClass('external_orders', 'bg-emerald-600', compact)} title="Danh Sách Đơn Ngoài Sàn">
        <ShoppingBag className="w-3.5 h-3.5 shrink-0" />
        <span className={compact ? 'sr-only' : 'flex-1'}>Danh Sách Đơn Ngoài Sàn</span>
        <span className={compact ? 'absolute right-1 top-1 rounded-full bg-emerald-100 px-1 text-[9px] font-bold text-emerald-800' : 'rounded-full bg-emerald-100 px-1.5 text-[10px] font-bold text-emerald-800 tabular-nums'}>{externalOrderCount}</span>
      </button>
      <button type="button" onClick={() => goOrdersTab('drafts')} className={ordersChildNavClass('drafts', 'bg-amber-600', compact)} title="Đơn nháp">
        <FileText className="w-3.5 h-3.5 shrink-0" /> <span className={compact ? 'sr-only' : ''}>Đơn nháp</span>
      </button>
    </div>
  );

  return (
    <div className="min-h-screen bg-gray-50/50 md:flex md:flex-row antialiased font-sans text-gray-900 selection:bg-blue-100 selection:text-blue-900">
      {backgroundRefreshing && (
        <div
          className="fixed top-16 right-3 z-[100] flex items-center gap-2 rounded-full bg-slate-900/90 text-white px-3 py-1.5 shadow-lg pointer-events-none"
          role="status"
          aria-live="polite"
        >
          <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
          <span className="text-[11px] font-semibold tracking-wide">Đang làm mới...</span>
        </div>
      )}
      {scanBgPendingCount > 0 && activeTab !== 'orders' && (
        <div
          className="fixed top-16 left-3 right-3 md:left-auto md:right-3 md:max-w-sm z-[100] flex items-center gap-2 rounded-xl bg-sky-600 text-white px-3 py-2 shadow-lg"
          role="status"
        >
          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          <span className="text-[11px] font-bold">
            Đang dò ngầm {scanBgPendingCount} mã...
          </span>
        </div>
      )}
      {scanBgToast && (
        <div
          className={`fixed top-16 left-3 right-3 md:left-auto md:right-3 md:max-w-md z-[110] text-xs font-bold px-4 py-3 rounded-xl shadow-lg flex items-center gap-2 ${
            scanBgToast.type === 'success' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span className="flex-1">{scanBgToast.text}</span>
        </div>
      )}
      {activeTab !== 'chat' && (
        <button
          type="button"
          onClick={() => navigateTab('chat')}
          className="fixed bottom-20 right-4 z-[120] max-md:hidden inline-flex h-10 w-10 items-center justify-center rounded-full bg-blue-600 text-white shadow-xl shadow-blue-900/25 transition hover:scale-105 hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-blue-300 md:bottom-8 md:right-6"
          aria-label={totalUnreadCount > 0 ? `Mở chat, ${totalUnreadCount} tin chưa đọc` : 'Mở chat'}
          title="Mở chat"
        >
          <MessageSquare className="h-4 w-4" />
          {totalUnreadCount > 0 && (
            <span className="absolute -right-1 -top-1 inline-flex min-h-6 min-w-6 items-center justify-center rounded-full bg-red-500 px-1.5 text-[11px] font-black leading-none text-white ring-2 ring-white tabular-nums">
              {totalUnreadCount > 99 ? '99+' : totalUnreadCount}
            </span>
          )}
        </button>
      )}
      {/* Sidebar Navigation */}
      <aside
        className={`sidebar-panel max-md:hidden md:fixed md:inset-y-0 md:left-0 md:z-40 md:flex ${desktopSidebarExpanded ? 'md:w-64' : 'md:w-16'} md:flex-col shrink-0 h-screen overflow-hidden bg-slate-900 text-slate-300 border-r border-slate-800 md:transition-[width,box-shadow] md:duration-200 md:ease-out ${desktopSidebarExpanded && !desktopSidebarPinned ? 'shadow-2xl shadow-slate-950/50' : ''}`}
        id="sidebar-panel"
        onMouseEnter={() => setDesktopSidebarHovered(true)}
        onMouseLeave={() => setDesktopSidebarHovered(false)}
        onFocusCapture={() => setDesktopSidebarFocused(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDesktopSidebarFocused(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !desktopSidebarPinned) {
            setDesktopSidebarFocused(false);
            (event.target as HTMLElement).blur();
          }
        }}
      >
        {/* Brand Header */}
        <div className={`${desktopSidebarExpanded ? 'px-4 py-4 justify-between' : 'p-2 flex-col'} flex items-center gap-2 border-b border-slate-800 shrink-0`}>
          {desktopSidebarExpanded ? <BrandHeader logoSize={40} /> : <BrandLogo size={32} className="rounded-lg bg-white" />}
          <button
            type="button"
            onClick={toggleDesktopSidebarPinned}
            aria-pressed={desktopSidebarPinned}
            aria-label={desktopSidebarPinned ? 'Bỏ ghim thanh menu' : 'Ghim mở rộng thanh menu'}
            title={desktopSidebarPinned ? 'Bỏ ghim thanh menu' : 'Ghim mở rộng thanh menu'}
            className="grid min-h-9 min-w-9 shrink-0 place-items-center rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-400"
          >
            {desktopSidebarPinned ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}
          </button>
        </div>

        {/* Navigation Items */}
        <nav className={`sidebar-nav-scroll flex-1 min-h-0 p-4 space-y-1 overflow-y-auto ${desktopSidebarExpanded ? '' : 'sidebar-compact'}`} id="sidebar-nav">
          <button
            type="button"
            onClick={() => navigateTab('dashboard')}
            className={navButtonClass('dashboard', !desktopSidebarExpanded)}
            aria-label="Tổng quan"
            title="Tổng quan"
          >
            <LayoutDashboard className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Tổng quan</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('products')}
            className={navButtonClass('products', !desktopSidebarExpanded)}
            aria-label="Kho & Sản phẩm"
            title="Kho & Sản phẩm"
          >
            <Package className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Kho & Sản phẩm</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('publish')}
            className={navButtonClass('publish', !desktopSidebarExpanded)}
            aria-label="Đăng bán sỉ đa sàn"
            title="Đăng bán sỉ đa sàn"
          >
            <Globe className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Đăng bán sỉ đa sàn</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('chat')}
            className={`relative w-full flex items-center ${desktopSidebarExpanded ? 'gap-2 px-3' : 'justify-center gap-0 px-0'} py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
              activeTab === 'chat'
                ? 'bg-blue-600 text-white font-extrabold shadow-sm'
                : 'hover:bg-slate-800 hover:text-white text-slate-400'
            }`}
            aria-label="Trả Lời Tin Nhắn Khách"
            title="Trả Lời Tin Nhắn Khách"
          >
            <MessageSquare className="w-4 h-4 shrink-0" />
            <span className={desktopSidebarExpanded ? 'min-w-0 flex-1 truncate text-left' : 'sr-only'}>Trả Lời Tin Nhắn Khách</span>
            <span className={desktopSidebarExpanded ? 'ml-auto inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-red-500 px-1.5 text-[10px] font-black leading-none text-white tabular-nums' : 'absolute right-1 top-1 inline-flex min-w-3 h-3 items-center justify-center rounded-full bg-red-500 px-0.5 text-[8px] font-black leading-none text-white'}>
              {totalUnreadCount}
            </span>
          </button>

          <button
            onClick={() => goOrdersTab()}
            className={`w-full flex items-center ${desktopSidebarExpanded ? 'gap-3 px-4' : 'justify-center gap-0 px-0'} py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
              activeTab === 'orders' && !isOrdersChildTab && !isOrdersReturnSidebarTab
                ? 'bg-blue-600 text-white font-extrabold shadow-sm'
                : 'hover:bg-slate-800 hover:text-white text-slate-400'
            }`}
            aria-label="Quản lý đơn hàng"
            title="Quản lý đơn hàng"
          >
            <ClipboardList className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Quản lý đơn hàng</span>
          </button>

          {renderOrdersChildNavigation(!desktopSidebarExpanded)}

          <button
            onClick={() => navigateTab('orders', { ordersSubTab: 'cancel_returns' })}
            className={`w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
              activeTab === 'orders' && ordersSubTabHint === 'cancel_returns'
                ? 'bg-orange-600 text-white font-extrabold shadow-sm'
                : 'hover:bg-slate-800 hover:text-white text-slate-400'
            }`}
          >
            <PackageX className="w-4 h-4 shrink-0" /> Đơn hủy, đơn hoàn
          </button>

          <button
            onClick={() => navigateTab('orders', { ordersSubTab: 'received_cancel_returns' })}
            className={`w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
              activeTab === 'orders' && ordersSubTabHint === 'received_cancel_returns'
                ? 'bg-teal-600 text-white font-extrabold shadow-sm'
                : 'hover:bg-slate-800 hover:text-white text-slate-400'
            }`}
          >
            <PackageCheck className="w-4 h-4 shrink-0" /> Đã nhận đơn hủy, đơn hoàn
            {scanBgPendingCount > 0 && (
              <span className="ml-auto text-[9px] font-black bg-sky-500 text-white px-1.5 py-0.5 rounded-full tabular-nums">
                {scanBgPendingCount}
              </span>
            )}
          </button>

          <button
            onClick={() => navigateTab('picking')}
            className={`${navButtonClass('picking')} max-md:hidden`}
          >
            <ScanLine className="w-4 h-4 shrink-0" /> Nhặt hàng
          </button>

          <button
            type="button"
            onClick={() => navigateTab('suppliers')}
            className={navButtonClass('suppliers', !desktopSidebarExpanded)}
            aria-label="Nhà Cung Cấp"
            title="Nhà Cung Cấp"
          >
            <Users className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Nhà Cung Cấp</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('vip-customers')}
            className={navButtonClass('vip-customers', !desktopSidebarExpanded)}
            aria-label="Khách hàng VIP"
            title="Khách hàng VIP"
          >
            <Crown className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Khách hàng VIP</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('imports')}
            className={navButtonClass('imports', !desktopSidebarExpanded)}
            aria-label="Nhập Hàng"
            title="Nhập Hàng"
          >
            <ArrowDownToLine className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Nhập Hàng</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('material-imports')}
            className={navButtonClass('material-imports', !desktopSidebarExpanded)}
            aria-label="Nhập Vật Tư"
            title="Nhập Vật Tư"
          >
            <Layers className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Nhập Vật Tư</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('financials')}
            className={navButtonClass('financials', !desktopSidebarExpanded)}
            aria-label="Chi Phí Bán Hàng"
            title="Chi Phí Bán Hàng"
          >
            <Coins className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Chi Phí Bán Hàng</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('reconciliation')}
            className={navButtonClass('reconciliation', !desktopSidebarExpanded)}
            aria-label="Đối soát tiền"
            title="Đối soát tiền"
          >
            <Wallet className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Đối soát tiền</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTab('settings')}
            className={navButtonClass('settings', !desktopSidebarExpanded)}
            aria-label="Cấu hình & Kết nối"
            title="Cấu hình & Kết nối"
          >
            <Settings className="w-4 h-4 shrink-0" /> <span className={navLabelClass(!desktopSidebarExpanded)}>Cấu hình & Kết nối</span>
          </button>

          <button
            onClick={() => {
              setMobileDrawerOpen(false);
              handleLogout();
            }}
            className="w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer hover:bg-rose-950/40 hover:text-rose-400 text-slate-400 mt-4 border border-dashed border-slate-800/80 hover:border-rose-900/40"
          >
            <LogOut className="w-4 h-4 shrink-0 text-rose-500" /> Đăng xuất ({adminUser})
          </button>
        </nav>

        {/* Sidebar Footer */}
        <div className={`${desktopSidebarExpanded ? '' : 'hidden'} p-4 border-t border-slate-800 text-center space-y-1.5 text-[10px] text-slate-500 font-medium shrink-0`}>
          <p>{APP_TITLE}</p>
          <p>© 2026 Linh Kiện Âm Thanh</p>
        </div>
      </aside>

      {/* Mobile drawer navigation */}
      {mobileDrawerOpen && (
        <>
          <button
            type="button"
            className="fixed inset-0 bg-black/50 z-60 md:hidden"
            aria-label="Đóng menu"
            onClick={() => setMobileDrawerOpen(false)}
          />
          <aside className="fixed inset-y-0 left-0 w-[min(100vw-3rem,18rem)] z-70 md:hidden flex flex-col bg-slate-900 text-slate-300 border-r border-slate-800 shadow-2xl">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between gap-3">
              <BrandHeader />
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(false)}
                className="min-h-11 min-w-11 flex items-center justify-center rounded-xl text-slate-400 hover:text-white hover:bg-slate-800"
                aria-label="Đóng menu"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-4 space-y-1 overflow-y-auto">
              <button onClick={() => navigateTab('dashboard')} className={navButtonClass('dashboard')}>
                <LayoutDashboard className="w-4 h-4 shrink-0" /> Tổng quan
              </button>
              <button onClick={() => navigateTab('products')} className={navButtonClass('products')}>
                <Package className="w-4 h-4 shrink-0" /> Kho & Sản phẩm
              </button>
              <button onClick={() => navigateTab('publish')} className={navButtonClass('publish')}>
                <Globe className="w-4 h-4 shrink-0" /> Đăng bán sỉ đa sàn
              </button>
              <button
                type="button"
                onClick={() => navigateTab('chat')}
                className={`w-full flex items-center gap-2 px-3 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
                  activeTab === 'chat'
                    ? 'bg-blue-600 text-white font-extrabold shadow-sm'
                    : 'hover:bg-slate-800 hover:text-white text-slate-400'
                }`}
              >
                <MessageSquare className="w-4 h-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-left">Trả Lời Tin Nhắn Khách</span>
                <span className="ml-auto inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-red-500 px-1.5 text-[10px] font-black leading-none text-white tabular-nums">
                  {totalUnreadCount}
                </span>
              </button>
              <button
                onClick={() => goOrdersTab()}
                className={`w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
                  activeTab === 'orders' && !isOrdersChildTab && !isOrdersReturnSidebarTab
                    ? 'bg-blue-600 text-white font-extrabold shadow-sm'
                    : 'hover:bg-slate-800 hover:text-white text-slate-400'
                }`}
              >
                <ClipboardList className="w-4 h-4 shrink-0" /> Quản lý đơn hàng
              </button>
              {renderOrdersChildNavigation(false)}
              <button
                onClick={() => navigateTab('orders', { ordersSubTab: 'cancel_returns' })}
                className={`w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
                  activeTab === 'orders' && ordersSubTabHint === 'cancel_returns'
                    ? 'bg-orange-600 text-white font-extrabold shadow-sm'
                    : 'hover:bg-slate-800 hover:text-white text-slate-400'
                }`}
              >
                <PackageX className="w-4 h-4 shrink-0" /> Đơn hủy, đơn hoàn
              </button>
              <button
                onClick={() => navigateTab('orders', { ordersSubTab: 'received_cancel_returns' })}
                className={`w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${
                  activeTab === 'orders' && ordersSubTabHint === 'received_cancel_returns'
                    ? 'bg-teal-600 text-white font-extrabold shadow-sm'
                    : 'hover:bg-slate-800 hover:text-white text-slate-400'
                }`}
              >
                <PackageCheck className="w-4 h-4 shrink-0" /> Đã nhận đơn hủy, đơn hoàn
                {scanBgPendingCount > 0 && (
                  <span className="ml-auto text-[9px] font-black bg-sky-500 text-white px-1.5 py-0.5 rounded-full tabular-nums">
                    {scanBgPendingCount}
                  </span>
                )}
              </button>
              <button onClick={() => navigateTab('orders', { openScanner: true })} className={`w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer ${activeTab === 'orders' && focusScanner ? 'bg-blue-600 text-white' : 'hover:bg-slate-800 hover:text-white text-slate-400'}`}>
                <Barcode className="w-4 h-4 shrink-0" /> Quét mã vạch
              </button>
              <button onClick={() => navigateTab('suppliers')} className={navButtonClass('suppliers')}>
                <Users className="w-4 h-4 shrink-0" /> Nhà Cung Cấp
              </button>
              <button onClick={() => navigateTab('vip-customers')} className={navButtonClass('vip-customers')}>
                <Crown className="w-4 h-4 shrink-0" /> Khách hàng VIP
              </button>
              <button onClick={() => navigateTab('imports')} className={navButtonClass('imports')}>
                <ArrowDownToLine className="w-4 h-4 shrink-0" /> Nhập Hàng
              </button>
              <button onClick={() => navigateTab('material-imports')} className={navButtonClass('material-imports')}>
                <Layers className="w-4 h-4 shrink-0" /> Nhập Vật Tư
              </button>
              <button onClick={() => navigateTab('financials')} className={navButtonClass('financials')}>
                <Coins className="w-4 h-4 shrink-0" /> Chi Phí Bán Hàng
              </button>
              <button onClick={() => navigateTab('reconciliation')} className={navButtonClass('reconciliation')}>
                <Wallet className="w-4 h-4 shrink-0" /> Đối soát tiền
              </button>
              <button onClick={() => navigateTab('settings')} className={navButtonClass('settings')}>
                <Settings className="w-4 h-4 shrink-0" /> Cấu hình & Kết nối
              </button>
              <button
                onClick={() => {
                  setMobileDrawerOpen(false);
                  handleLogout();
                }}
                className="w-full flex items-center gap-3 px-4 py-3 min-h-11 rounded-xl text-xs font-bold uppercase tracking-wider transition-all cursor-pointer hover:bg-rose-950/40 hover:text-rose-400 text-slate-400 mt-4 border border-dashed border-slate-800/80"
              >
                <LogOut className="w-4 h-4 shrink-0 text-rose-500" /> Đăng xuất
              </button>
            </nav>
          </aside>
        </>
      )}

      {/* Main Content Area — md:ml-64 tránh bị sidebar fixed đè lên */}
      <main className={`md:flex-1 min-w-0 w-full ${desktopSidebarExpanded ? 'md:ml-64' : 'md:ml-16'} md:transition-[margin-left] md:duration-200 ${activeTab === 'orders' && !focusScanner ? 'max-md:bg-[#F1F5F9]' : ''}`}>
        {/* Header toolbar */}
        <header className={`bg-white border-b border-gray-100 shadow-xs shrink-0 ${focusScanner ? 'max-md:hidden' : 'max-md:flex'} ${hideDesktopOrdersHeader ? 'md:hidden' : 'md:flex'} ${activeTab === 'orders' ? 'max-md:border-slate-900 max-md:bg-slate-900' : ''}`}>
          <div className="app-main-container w-full px-4 md:px-6 py-3 md:py-4 flex items-center justify-between gap-3">
          <button
            type="button"
            className={`md:hidden shrink-0 min-h-11 min-w-11 app-touch-target flex items-center justify-center rounded-xl border ${activeTab === 'orders' ? 'border-slate-700 bg-slate-800 text-white active:bg-slate-700' : 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50 active:bg-gray-100'}`}
            onClick={() => setMobileDrawerOpen(true)}
            aria-label="Mở menu điều hướng"
          >
            <Menu className="w-5 h-5" />
          </button>
          <div className="md:hidden shrink-0">
            <BrandLogo size={36} className="rounded-lg" />
          </div>
          <div className={`flex-1 min-w-0 ${activeTab === 'dashboard' || activeTab === 'picking' || activeTab === 'products' ? 'max-md:hidden' : ''}`}>
            {activeTab === 'orders' && <h2 className="truncate text-base font-semibold tracking-tight text-white md:hidden">Quản lý cửa hàng</h2>}
            {activeTab !== 'dashboard' && !hideDesktopOrdersHeader && (
              <>
                <h2 className={`text-lg font-extrabold text-gray-900 tracking-tight ${activeTab === 'orders' ? 'om-orders-mobile-hide-page-title' : ''}`}>
                  {activeTab === 'products' && 'Quản Lý Danh Sách Sản Phẩm'}
                  {activeTab === 'publish' && 'Hệ Thống Đăng Bán Sản Phẩm Đa Kênh'}
                  {activeTab === 'chat' && 'Trả Lời Tin Nhắn Khách'}
                  {activeTab === 'orders' && ordersSubTabHint === 'received_cancel_returns' && 'Đã nhận đơn hủy, đơn hoàn'}
                  {activeTab === 'picking' && 'Nhặt Hàng (Picking)'}
                  {activeTab === 'suppliers' && 'Quản Lý Đối Tác Nhà Cung Cấp'}
                  {activeTab === 'vip-customers' && !customerHistoryPhone && 'Khách Hàng VIP'}
                  {activeTab === 'vip-customers' && customerHistoryPhone && 'Lịch sử đơn hàng'}
                  {activeTab === 'imports' && 'Quản Lý Nhập Hàng'}
                  {activeTab === 'material-imports' && 'Quản Lý Nhập Vật Tư'}
                  {activeTab === 'financials' && 'Chi Phí Bán Hàng'}
                  {activeTab === 'reconciliation' && 'Đối soát tiền'}
                  {activeTab === 'settings' && 'Thiết Lập API Sàn Thương Mại'}
                </h2>
                <p className={`text-xs text-gray-400 ${activeTab === 'orders' ? 'om-orders-mobile-hide-page-desc' : ''}`}>
                  {activeTab === 'products' && 'Quản lý giá nhập, giá bán lẻ, tồn kho và xuất bản kênh.'}
                  {activeTab === 'publish' && 'Đăng bán sản phẩm lên nhiều gian hàng đồng thời, lồng khung hình sỉ hàng loạt và tối ưu tiêu đề chống spam bằng AI.'}
                  {activeTab === 'chat' && 'Hộp thư hội thoại khách hàng — giao diện mẫu, chưa kết nối API.'}
                  {activeTab === 'orders' && ordersSubTabHint === 'received_cancel_returns' && 'Đối soát kiện hủy/hoàn đã nhận về kho — dữ liệu lưu vĩnh viễn.'}
                  {activeTab === 'picking' && 'Quét mã đơn, tích sản phẩm đã nhặt và chuyển sang đóng gói.'}
                  {activeTab === 'suppliers' && 'Quản lý thông tin liên hệ, công nợ sỉ và tiền độ thanh toán cho xưởng sỉ.'}
                  {activeTab === 'vip-customers' && !customerHistoryPhone && 'Xếp hạng khách quen theo tổng chi tiêu từ Sổ địa chỉ — lọc tháng/năm để chọn khách tặng quà.'}
                  {activeTab === 'vip-customers' && customerHistoryPhone && 'Chi tiết từng sản phẩm trong các đơn của khách.'}
                  {activeTab === 'imports' && 'Quản lý hóa đơn nhập đầu vào, theo dõi biến động % giá nhập hàng.'}
                  {activeTab === 'material-imports' && 'Quản lý vật tư sản xuất (chợ, 1688…) — độc lập với kho sản phẩm bán.'}
                  {activeTab === 'financials' && 'Theo dõi chi phí hoạt động, cơ cấu quỹ và mô phỏng lợi nhuận sau phí sàn.'}
                  {activeTab === 'reconciliation' && 'Đối soát tiền thực nhận từ ví Shopee với giá vốn và doanh thu đơn đã hoàn thành.'}
                  {activeTab === 'settings' && 'Cập nhật mã gian hàng, API key và trỏ DNS về hosting riêng.'}
                </p>
              </>
            )}
          </div>

          <div className="max-md:hidden md:flex items-center gap-4 text-xs font-semibold shrink-0">
            {/* Shopee Connection badge */}
            <div className="flex items-center gap-1.5 bg-gray-50 border border-gray-100 px-3 py-1.5 rounded-xl">
              <span className={`w-2 h-2 rounded-full ${settings.shopeeConnected ? 'bg-emerald-500' : 'bg-gray-300'}`}></span>
              <span className="text-gray-600">Shopee</span>
            </div>

            {/* TikTok Connection badge */}
            <div className="flex items-center gap-1.5 bg-gray-50 border border-gray-100 px-3 py-1.5 rounded-xl">
              <span className={`w-2 h-2 rounded-full ${settings.tiktokConnected ? 'bg-emerald-500' : 'bg-gray-300'}`}></span>
              <span className="text-gray-600">TikTok Shop</span>
            </div>
          </div>
          </div>
        </header>

        {/* Active Tab rendering */}
        <div className={`app-main-container app-page-content app-scroll-list ${activeTab === 'orders' ? 'max-md:pt-0 max-md:px-2' : activeTab === 'picking' || activeTab === 'products' ? 'max-md:pt-1 max-md:px-2' : 'max-md:pt-2 max-md:px-3'} ${activeTab === 'dashboard' ? 'px-4 pt-3 pb-24 md:px-6 md:pt-4 md:pb-6' : 'p-4 md:p-6 pb-24 md:pb-6'}`}>
          {activeTab === 'dashboard' && (
            <ErrorBoundary label="Tổng quan">
              <Dashboard
                orders={orders}
                products={products}
                systemFees={settings.systemFees ?? []}
                rtsCount={ordersMeta.counters.rts}
                onTabChange={(tab, options) => navigateTab(tab, options)}
                onEditProductShortcut={handleEditProductShortcut}
                onUpdateProduct={handleUpdateProduct}
                onNavigateToImport={handleNavigateToImport}
              />
            </ErrorBoundary>
          )}

          {activeTab === 'products' && (
            <>
              <div className={`${mobileProductsView === 'audit' ? 'max-md:block' : 'max-md:hidden'} md:hidden`}>
                <InventoryAudit
                  products={products}
                  shopId={settings.shops?.find((s) => s.platform === 'shopee' && s.connected)?.shopId}
                  onRefreshProducts={fetchProducts}
                />
              </div>
              <div className={`${mobileProductsView === 'list' ? 'max-md:block' : 'max-md:hidden'} md:block`}>
                <ProductList
                  products={products}
                  onAddProduct={handleAddProduct}
                  onUpdateProduct={handleUpdateProduct}
                  onDeleteProduct={handleDeleteProduct}
                  onReplaceProducts={handleReplaceProducts}
                  onBulkSave={handleBulkSaveProducts}
                  onSyncItemVariants={handleSyncItemVariants}
                  onRefreshProducts={fetchProducts}
                  onProductsUpdated={(prods) => setProducts(prods)}
                  onBulkSelect={setSelectedIds}
                  selectedIds={selectedIds}
                  highlightProductId={highlightProductId}
                  onClearHighlight={() => setHighlightProductId(null)}
                  shops={settings.shops || []}
                  suppliers={suppliers}
                  onAddLog={handleAddLog}
                  productsLoading={productsLoading}
                  systemFees={settings.systemFees ?? []}
                  productsMeta={productsMeta}
                />
              </div>
            </>
          )}

          {activeTab === 'publish' && (
            <PublishManager 
              products={products}
              onUpdateProduct={handleUpdateProduct}
              onAddLog={handleAddLog}
              shops={settings.shops || []}
            />
          )}

          {activeTab === 'chat' && (
            <ErrorBoundary label="Trả lời tin nhắn khách">
              <ChatManager
                shops={settings.shops || []}
                onOpenOrder={handleChatOrderClick}
                onNewMessage={handleNewChatMessage}
              />
            </ErrorBoundary>
          )}

          {activeTab === 'picking' && (
            <OrderPicking
              key={pickingTarget?.code || 'picking'}
              orders={orders}
              initialOrder={pickingTarget?.order}
              initialOrderCode={pickingTarget?.code}
              onBackToOrders={pickingTarget ? () => navigateTab('orders') : undefined}
              onOrderPacked={(saved) => {
                handleUpdateOrders(ordersStateRef.current.map((order) => order.id === saved.id ? saved : order), { persist: false, invalidateList: true });
                if (pickingTarget && readPickingTarget()?.code === pickingTarget.code) clearPickingTarget();
              }}
              onAddLog={handleAddLog}
            />
          )}

          {activeTab === 'orders' && (
            <ErrorBoundary label="Quản lý đơn hàng">
              <OrderManager 
              orders={orders}
              ordersMeta={ordersMeta}
              onUpdateOrders={handleUpdateOrders}
              onFetchOrders={fetchOrders}
              onPrepareTabFetch={prepareOrdersListFetch}
              ordersAppliedTab={ordersAppliedTab}
              ordersAppliedKind={ordersAppliedKind}
              ordersAppliedCancelScope={ordersAppliedCancelScope}
              ordersLoading={ordersLoading || (!hasLoadedOrdersOnce && orders.length === 0)}
              shops={settings.shops || []}
              systemFees={settings.systemFees ?? []}
              onAddLog={handleAddLog}
              products={products}
              onUpdateProduct={handleUpdateProduct}
              focusScanner={focusScanner}
              initialOrdersSubTab={ordersSubTabHint}
              pushOrderId={pushOrderId}
              onDismissPushOrder={dismissPushOrder}
              onOrdersSubTabChange={(tab) => {
                setOrdersSubTabHint((prev) => (prev === tab ? prev : tab));
                writeSessionTab('omni_orders_subtab', tab);
              }}
              onExternalOrderCountChange={setExternalOrderCount}
              onWebOrderCountChange={setWebOrderCount}
              onOpenPickingOrder={(order) => navigateTab('picking', { pickingOrder: order })}
              onOrdersBootReady={() => {
                setOrdersNetworkBootReady((prev) => (prev ? prev : true));
              }}
              onCloseScanner={() => {
                // Chỉ đóng UI quét — giữ nguyên tab Quản lý đơn, không về trang chủ.
                setFocusScanner(false);
                navigateTab('orders', {
                  ordersSubTab: ordersSubTabHint ?? resolveOrdersSubTabFromUrl(),
                });
              }}
              onEndScanSession={() => {
                setFocusScanner(false);
                navigateTab('orders', {
                  ordersSubTab: ordersSubTabHint ?? resolveOrdersSubTabFromUrl(),
                });
              }}
            />
            </ErrorBoundary>
          )}

          {activeTab === 'suppliers' && (
            <ErrorBoundary label="Nhà cung cấp">
              <SupplierManager 
                suppliers={suppliers}
                onAddSupplier={handleAddSupplier}
                onUpdateSupplier={handleUpdateSupplier}
                onDeleteSupplier={handleDeleteSupplier}
              />
            </ErrorBoundary>
          )}

          {customerHistoryPhone && (
            <ErrorBoundary label="Lịch sử đơn hàng">
              <CustomerOrderHistoryPage
                phone={customerHistoryPhone}
                authHeaders={apiAuthHeaders}
                onBack={() => navigateTab('vip-customers')}
              />
            </ErrorBoundary>
          )}

          {!customerHistoryPhone && activeTab === 'vip-customers' && (
            <ErrorBoundary label="Khách hàng VIP">
              <VipCustomersPage
                authHeaders={apiAuthHeaders}
                onOpenHistory={openCustomerHistory}
              />
            </ErrorBoundary>
          )}

          {activeTab === 'imports' && (
            <ErrorBoundary label="Nhập hàng">
              <ImportManager 
                imports={imports}
                suppliers={suppliers}
                onRefreshSuppliers={fetchSuppliers}
                onSuppliersUpdated={setSuppliers}
                products={products}
                onAddImports={handleAddImports}
                onEditProductShortcut={handleEditProductShortcut}
                initialProductId={importPrefillProductId}
                onInitialProductConsumed={() => setImportPrefillProductId(null)}
                onProductCreated={(p) =>
                  setProducts((prev) => (prev.some((x) => x.id === p.id) ? prev : [p, ...prev]))
                }
                systemFees={settings.systemFees ?? []}
                onProductPriceUpdated={(productId, sellingPrice) => {
                  setProducts((prev) =>
                    prev.map((p) => {
                      if (p.id === productId) return { ...p, sellingPrice };
                      const children = getProductChildren(p);
                      if (!children.some((c) => c.id === productId)) return p;
                      return {
                        ...p,
                        children: children.map((c) => (c.id === productId ? { ...c, sellingPrice } : c)),
                      };
                    }),
                  );
                }}
              />
            </ErrorBoundary>
          )}

          {activeTab === 'material-imports' && (
            <ErrorBoundary label="Nhập vật tư">
              <MaterialImportManager
                suppliers={suppliers}
                onRefreshSuppliers={fetchSuppliers}
                onSuppliersUpdated={setSuppliers}
              />
            </ErrorBoundary>
          )}

          {activeTab === 'financials' && (
            <Financials 
              expenses={expenses}
              products={products}
              orders={orders}
              onAddExpense={handleAddExpense}
              onDeleteExpense={handleDeleteExpense}
              settings={settings}
              onUpdateSettings={persistChannelSettings}
            />
          )}

          {activeTab === 'reconciliation' && (
            <ErrorBoundary label="Đối soát tiền">
              <FinancialReconciliation
                authHeaders={apiAuthHeaders}
                shops={settings.shops || []}
              />
            </ErrorBoundary>
          )}

          {activeTab === 'settings' && (
            <>
              <OrderPushSettings />
              <SettingsView
                settings={settings}
                onUpdateSettings={persistChannelSettings}
                logs={logs}
                onClearLogs={handleClearLogs}
              />
            </>
          )}
        </div>
      </main>

      {/* Mobile Bottom Navigation Bar */}
      <div className={`fixed bottom-0 left-0 right-0 bg-slate-900 border-t border-slate-800 z-50 max-md:flex md:hidden items-stretch justify-between py-1.5 px-1 shadow-xl safe-area-pb ${focusScanner ? 'max-md:hidden' : ''}`}>
        <button
          onClick={() => navigateTab('chat')}
          type="button"
          aria-label={totalUnreadCount > 0 ? `Chat, ${totalUnreadCount} tin chưa đọc` : 'Chat'}
          className={`flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 min-h-12 px-0.5 py-2 app-touch-target cursor-pointer transition-all ${
            activeTab === 'chat'
              ? 'text-blue-500 font-extrabold'
              : 'text-slate-400 hover:text-white font-medium'
          }`}
        >
          <span className="relative inline-flex shrink-0">
            <MessageSquare className="w-5 h-5" />
            {totalUnreadCount > 0 && (
              <span className="absolute -top-1.5 -right-2 inline-flex h-4 min-w-4 max-w-7 items-center justify-center rounded-full bg-red-500 px-0.5 text-[8px] font-black leading-none text-white tabular-nums">
                {totalUnreadCount > 99 ? '99+' : totalUnreadCount}
              </span>
            )}
          </span>
          <span className="max-w-full truncate text-[9px] uppercase tracking-wide font-extrabold whitespace-nowrap leading-none">Chat</span>
        </button>

        <button
          onClick={() => navigateTab('products')}
          type="button"
          aria-current={activeTab === 'products' && mobileProductsView === 'list' ? 'page' : undefined}
          className={`flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 min-h-12 px-0.5 py-2 app-touch-target cursor-pointer transition-all ${
            activeTab === 'products' && mobileProductsView === 'list'
              ? 'text-blue-500 font-extrabold'
              : 'text-slate-400 hover:text-white font-medium'
          }`}
        >
          <Package className="w-5 h-5" />
          <span className="max-w-full truncate text-[9px] uppercase tracking-wide font-extrabold whitespace-nowrap leading-none">Sản Phẩm</span>
        </button>

        <button
          onClick={() => navigateTab('orders', { ordersSubTab: 'unprocessed' })}
          type="button"
          aria-label="Đơn chưa xử lý"
          className={`flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 min-h-12 px-0.5 py-2 app-touch-target cursor-pointer transition-all ${
            activeTab === 'orders' && ordersSubTabHint === 'unprocessed' && !focusScanner
              ? 'text-blue-500 font-extrabold'
              : 'text-slate-400 hover:text-white font-medium'
          }`}
        >
          <ClipboardList className="w-5 h-5" />
          <span className="max-w-full truncate text-[9px] uppercase tracking-wide font-extrabold whitespace-nowrap leading-none">Đơn hàng</span>
        </button>

        <button
          onClick={() => navigateTab('products', { productsView: 'audit' })}
          type="button"
          aria-current={activeTab === 'products' && mobileProductsView === 'audit' ? 'page' : undefined}
          className={`flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 min-h-12 px-0.5 py-2 app-touch-target cursor-pointer transition-all ${
            activeTab === 'products' && mobileProductsView === 'audit'
              ? 'text-blue-500 font-extrabold'
              : 'text-slate-400 hover:text-white font-medium'
          }`}
        >
          <ClipboardCheck className="w-5 h-5" />
          <span className="max-w-full truncate text-[9px] uppercase tracking-wide font-extrabold whitespace-nowrap leading-none">Kiểm kho</span>
        </button>

        <button
          onClick={() => navigateTab('orders', { openScanner: true })}
          type="button"
          className={`flex flex-1 min-w-0 flex-col items-center justify-center gap-0.5 min-h-12 px-0.5 py-2 app-touch-target cursor-pointer transition-all ${
            activeTab === 'orders' && focusScanner
              ? 'text-blue-500 font-extrabold'
              : 'text-slate-400 hover:text-white font-medium'
          }`}
        >
          <Barcode className="w-5 h-5" />
          <span className="max-w-full truncate text-[9px] uppercase tracking-wide font-extrabold whitespace-nowrap leading-none">Quét mã</span>
        </button>
      </div>

      {/* Chat notification popups — góc phải màn hình */}
      <ChatNotificationContainer
        notifications={chatNotifications}
        onClose={removeChatNotification}
        onClick={handleChatNotificationClick}
      />
    </div>
  );
}
