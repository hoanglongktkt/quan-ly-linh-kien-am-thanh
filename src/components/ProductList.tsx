import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Product, ConnectedShop, SyncLog, Supplier, BulkSaveProductUpdate, SystemFee, getProductChildren } from '../types';
import ProductDetailModal, {
  buildProductGroups,
  formatPriceRange,
  getShopeeItemKey,
  isJunkCategoryLabel,
  type ProductGroupRow,
} from './ProductDetailModal';
import BulkEditModal from './BulkEditModal';
import BulkPriceEditModal from './BulkPriceEditModal';
import ImportPriceModal from './ImportPriceModal';
import ProductLinking from './ProductLinking';
import InventoryAudit from './InventoryAudit';
import AddProductModal from './AddProductModal';
import { parseJsonResponse, formatShopeeSyncAlertLines } from '../utils/apiClient';
import { calculateProfitWithSystemFees } from '../utils/profitCalculator';
import { buildShopeeSyncPayload } from '../utils/shopeeSyncPayload';
import { clearInventoryBrowserCache } from '../utils/catalogStorage';
import { useWindowVirtualRange } from '../hooks/useWindowVirtualRange';
import InlineCommitInput from './InlineCommitInput';
import { 
  Plus, 
  Search, 
  Filter, 
  Edit3, 
  Trash2, 
  Check, 
  AlertCircle, 
  TrendingUp, 
  ShoppingBag,
  Store,
  ExternalLink,
  Package,
  RefreshCw,
  Database,
  ArrowRightLeft,
  ClipboardList,
  X,
  CheckCircle2,
  AlertTriangle,
  ChevronRight,
  ChevronDown,
  Save,
  Loader2,
  ArrowUp,
  ArrowDown,
  ArrowUpDown
} from 'lucide-react';

interface ProductListProps {
  products: Product[];
  onAddProduct: (product: Product) => void | Promise<Product | void>;
  onUpdateProduct: (product: Product, opts?: { save?: boolean }) => void | Promise<any>;
  onDeleteProduct: (id: string, target: InventoryDeleteTarget) => Promise<void>;
  onReplaceProducts?: (products: Product[]) => void;
  onBulkSave?: (updates: BulkSaveProductUpdate[]) => Promise<boolean>;
  onSyncItemVariants?: (itemId: string) => Promise<Product[] | null>;
  onRefreshProducts?: (opts?: {
    page?: number;
    append?: boolean;
    pageSize?: number;
    forceRefresh?: boolean;
    search?: string;
    sortBy?: 'stock' | 'sellingPrice' | '';
    order?: 'asc' | 'desc' | '';
  }) => Promise<void>;
  onProductsUpdated?: (products: Product[]) => void;
  onBulkSelect: (selectedIds: string[]) => void;
  selectedIds: string[];
  highlightProductId?: string | null;
  onClearHighlight?: () => void;
  shops?: ConnectedShop[];
  suppliers?: Supplier[];
  onAddLog?: (log: SyncLog) => void;
  productsLoading?: boolean;
  systemFees?: SystemFee[];
  productsMeta?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
    hasMore: boolean;
  };
}

function calculateEstimatedProductProfit(product: Product, systemFees: SystemFee[]): number {
  return calculateProfitWithSystemFees(product.sellingPrice, product.importPrice, systemFees);
}

/**
 * Map Shop ID → tên hiển thị trên toast đồng bộ thành công.
 * Thêm cặp ID mới tại đây khi có shop khác.
 */
const SHOPEE_SYNC_SUCCESS_SHOP_NAMES: Record<string, string> = {
  '831052930': 'ÂM THANH',
  '4127421': 'LK AT',
};

function resolveShopeeSyncShopName(shopId: string): string {
  return SHOPEE_SYNC_SUCCESS_SHOP_NAMES[shopId] || `Shop ${shopId}`;
}

type InventoryDeleteTarget = {
  parentId: string | null;
  expectedSku: string;
  removesParent?: boolean;
  variantCount?: number;
};

type DuplicateSelection = { id: string; parentId: string | null; sku: string };
type DuplicateReviewRow = DuplicateSelection & { title: string; modelName: string; parentTitle: string | null; stock?: number; sellingPrice?: number; importPrice?: number; mappingRisk?: boolean };
type DuplicateReview = { sku: string; chosen: DuplicateReviewRow[]; kept: DuplicateReviewRow[] };
const duplicateSelectionKey = ({ id, parentId, sku }: DuplicateSelection) => JSON.stringify([parentId, id, sku.trim().replace(/\s+/g, ' ').toLowerCase()]);

type BulkCleanupSummary = {
  revision: string;
  canApply: boolean;
  totalGroups: number;
  remainingGroups: number;
  deleteCount: number;
  blocked: Record<string, number>;
};

type InventorySkuGroup = {
  sku: string;
  totalRows?: number;
  rows: Array<{ id: string; parentId: string | null; sku: string; title: string;
    parentTitle: string | null; modelName: string; removesParent: boolean; variantCount: number }>;
};

/** Đổi `[831052930] ...` thành toast thân thiện với tên shop. */
function formatShopeeSyncSuccessToast(shopeeMessage?: string | null): string {
  const raw = String(shopeeMessage ?? '');
  const ids = [...raw.matchAll(/\[(\d+)\]/g)].map((m) => m[1]);
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) {
    return 'Đồng bộ Shopee thành công! Đã cập nhật giá và tồn kho.';
  }
  const names = uniqueIds.map(resolveShopeeSyncShopName).join(', ');
  return `Đồng bộ Shopee (${names}) thành công! Đã cập nhật giá và tồn kho.`;
}

/** Item ID trên Shopee Seller — parent hoặc biến thể cùng item. */
function resolveShopeeItemId(product: Product, extras: Product[] = []): string {
  for (const row of [product, ...extras]) {
    if (!row) continue;
    const fromKey = String(getShopeeItemKey(row) || '').trim();
    if (/^\d+$/.test(fromKey)) return fromKey;
    const rawId = String(row.shopeeId || '').trim();
    const itemPart = rawId.includes(':') ? rawId.split(':')[0].trim() : rawId;
    if (/^\d+$/.test(itemPart)) return itemPart;
  }
  return '';
}

function ShopeeSellerEditLink({ itemId, iconClassName }: { itemId: string; iconClassName: string }) {
  if (!itemId) return null;
  return (
    <a
      href={`https://banhang.shopee.vn/portal/product/${itemId}`}
      target="_blank"
      rel="noopener"
      onClick={(e) => e.stopPropagation()}
      className="p-1.5 text-orange-500 hover:text-orange-600 hover:bg-orange-50 rounded-lg transition-all shrink-0"
      title="Sửa trên Shopee"
    >
      <ExternalLink className={iconClassName} />
    </a>
  );
}

export default function ProductList({ 
  products, 
  onAddProduct, 
  onUpdateProduct, 
  onDeleteProduct, 
  onReplaceProducts,
  onBulkSave,
  onSyncItemVariants,
  onRefreshProducts,
  onProductsUpdated,
  onBulkSelect,
  selectedIds,
  highlightProductId,
  onClearHighlight,
  shops = [],
  suppliers = [],
  onAddLog = () => {},
  productsLoading = false,
  systemFees = [],
  productsMeta,
}: ProductListProps) {
  // Listen for external highlight trigger
  React.useEffect(() => {
    if (highlightProductId) {
      const prod = products.find(p => p.id === highlightProductId);
      if (prod) {
        setActiveProduct(prod);
      }
      if (onClearHighlight) {
        onClearHighlight();
      }
    }
  }, [highlightProductId, products, onClearHighlight]);

  // Master sub-tab selection: 'warehouse' (Kho sản phẩm chính) or 'linking' (Liên kết sản phẩm)
  const [subTab, setSubTab] = useState<'warehouse' | 'linking' | 'audit'>('warehouse');

  // F5 / mở tab Kho gốc → tự động tải danh sách từ DB (không bắt user bấm nút).
  const warehouseLoadedRef = React.useRef(false);
  useEffect(() => {
    if (subTab !== 'warehouse') return;
    if (warehouseLoadedRef.current) return;
    if (products.length > 0) {
      warehouseLoadedRef.current = true;
      return;
    }
    warehouseLoadedRef.current = true;
    void onRefreshProducts?.({ page: 1, append: false });
  }, [subTab, products.length, onRefreshProducts]);

  // Marketplace initialization state
  const [showInitModal, setShowInitModal] = useState(false);
  const [showImportPriceModal, setShowImportPriceModal] = useState(false);
  const [initPlatform, setInitPlatform] = useState<'shopee' | 'tiktok'>('shopee');
  const [initShopId, setInitShopId] = useState('');
  const [isInitializing, setIsInitializing] = useState(false);
  const [initProgress, setInitProgress] = useState<string[]>([]);
  const [initToast, setInitToast] = useState<string | null>(null);
  const [isClearingInventory, setIsClearingInventory] = useState(false);
  const [isImportingPrice, setIsImportingPrice] = useState(false);
  const [duplicateGroups, setDuplicateGroups] = useState<InventorySkuGroup[] | null>(null);
  const [duplicateLoading, setDuplicateLoading] = useState(false);
  const [duplicateCleanupSku, setDuplicateCleanupSku] = useState<string | null>(null);
  const [duplicateError, setDuplicateError] = useState('');
  const [bulkCleanupBusy, setBulkCleanupBusy] = useState(false);
  const [bulkAutoCleanup, setBulkAutoCleanup] = useState<BulkCleanupSummary | null>(null);
  const [bulkAutoCleanupState, setBulkAutoCleanupState] = useState<'idle' | 'previewing' | 'applying'>('idle');
  const [duplicateSelection, setDuplicateSelection] = useState(new Map<string, DuplicateSelection>());
  const [duplicateReview, setDuplicateReview] = useState<{ review: DuplicateReview[]; revision: string; canApply: boolean } | null>(null);
  const [duplicateReviewPage, setDuplicateReviewPage] = useState(0);
  const [duplicateNotice, setDuplicateNotice] = useState('');
  const deletingRef = useRef(false);
  const [deleting, setDeleting] = useState(false);

  const [duplicatePage, setDuplicatePage] = useState({ page: 1, totalPages: 1, totalGroups: 0, totalRows: 0 });

  const loadDuplicateGroups = async (page = 1, removed?: { id: string; parentId: string | null }) => {
    setDuplicateLoading(true);
    setDuplicateError('');
    try {
      const token = localStorage.getItem('admin_token');
      if (!token) throw new Error('Vui lòng đăng nhập lại để lọc SKU trùng.');
      const res = await fetch(`/api/products/duplicates?page=${page}&t=${Date.now()}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await parseJsonResponse<Partial<typeof duplicatePage> & { success?: boolean; groups?: InventorySkuGroup[]; message?: string }>(res);
      if (!res.ok || data?.success !== true || !Array.isArray(data.groups)) {
        throw new Error(data?.message || 'Không thể tải danh sách SKU trùng.');
      }
      setDuplicatePage({
        page: data.page ?? 1,
        totalPages: data.totalPages ?? 1,
        totalGroups: data.totalGroups ?? data.groups.length,
        totalRows: data.totalRows ?? data.groups.reduce((total, group) => total + group.rows.length, 0),
      });
      setDuplicateGroups(data.groups);
      if (removed && data.groups.some(({ rows }) =>
        rows.some(({ id, parentId }) => id === removed.id && parentId === removed.parentId))) {
        setDuplicateError('Bản ghi vừa xóa vẫn có trong Kho gốc. Hãy tải lại trước khi thử xóa lần nữa.');
      }
    } catch (err) {
      setDuplicateGroups(null);
      setDuplicateError(err instanceof Error ? err.message : 'Không thể tải danh sách SKU trùng.');
    } finally {
      setDuplicateLoading(false);
    }
  };

  const runDuplicateSelection = async (action: 'suggest' | 'preview' | 'apply') => {
    if (deletingRef.current || (action !== 'suggest' && !duplicateSelection.size) || (action === 'apply' && !duplicateReview?.canApply)) return;
    deletingRef.current = true;
    setBulkCleanupBusy(true);
    setDuplicateError('');
    setDuplicateNotice('');
    const revision = action === 'apply' ? duplicateReview?.revision : undefined;
    setDuplicateReview(null);
    try {
      const token = localStorage.getItem('admin_token');
      if (!token) throw new Error('Vui lòng đăng nhập lại để dọn SKU trùng.');
      const res = await fetch('/api/products/duplicates/selection', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, revision, targets: action === 'suggest' ? undefined : [...duplicateSelection.values()] }),
      });
      const data = await parseJsonResponse<{
        success?: boolean; revision: string; canApply: boolean; message?: string;
        targets?: DuplicateSelection[]; review?: DuplicateReview[]; deletedCount?: number; batchId?: string;
      }>(res);
      if (!res.ok || data?.success !== true) throw new Error(data?.message || 'Không thể xử lý danh sách SKU đã chọn.');
      if (action === 'suggest') {
        const suggested = data.targets ?? [];
        setDuplicateSelection(new Map(suggested.map((row) => [duplicateSelectionKey(row), row])));
        setDuplicateNotice(suggested.length ? `Đã chọn ${suggested.length} dòng đề xuất. Bạn có thể đổi lựa chọn trước khi xem trước.` : 'Không có đề xuất phù hợp. Bạn có thể tự chọn các dòng bên dưới.');
      } else if (action === 'preview' && data.review && data.revision) {
        setDuplicateReview({ review: data.review, revision: data.revision, canApply: data.canApply });
        setDuplicateReviewPage(0);
      } else if (action === 'apply' && data.batchId) {
        setDuplicateSelection(new Map());
        setDuplicateNotice(`Đã xóa ${data.deletedCount} dòng. Mã bản sao lưu: ${data.batchId}.`);
        await Promise.all([
          loadDuplicateGroups(),
          onRefreshProducts?.({ page: 1, append: false, forceRefresh: true }),
        ]);
      } else throw new Error('Phản hồi chưa xác nhận được kết quả. Hãy tải lại Kho gốc.');
    } catch (err) {
      setDuplicateError(err instanceof Error ? err.message : 'Không thể xử lý danh sách SKU đã chọn.');
    } finally {
      deletingRef.current = false;
      setBulkCleanupBusy(false);
    }
  };

  const runBulkAutoCleanup = async (apply = false) => {
    if (deletingRef.current || (apply && (!bulkAutoCleanup?.canApply || !bulkAutoCleanup.deleteCount))) return;
    if (apply && !confirm(`Xóa ${bulkAutoCleanup.deleteCount} bản Shopee độc lập dư trong toàn kho? Bản trong sản phẩm cha sẽ được giữ lại.`)) return;
    deletingRef.current = true;
    setBulkCleanupBusy(true);
    setBulkAutoCleanupState(apply ? 'applying' : 'previewing');
    setDuplicateError('');
    try {
      const token = localStorage.getItem('admin_token');
      if (!token) throw new Error('Vui lòng đăng nhập lại để dọn SKU trùng.');
      const res = await fetch('/api/products/duplicates/cleanup-bulk', {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'shopee-standalone-with-parent', ...(apply ? { revision: bulkAutoCleanup?.revision } : {}) }),
      });
      const data = await parseJsonResponse<Partial<BulkCleanupSummary> & { success?: boolean; deletedCount?: number; batchId?: string; message?: string }>(res);
      if (!res.ok || data?.success !== true) throw new Error(data?.message || 'Không thể dọn SKU toàn kho.');
      if (apply) {
        setBulkAutoCleanup(null);
        setDuplicateNotice(`Đã xóa ${data.deletedCount ?? 0} bản Shopee dư${data.batchId ? `. Mã bản sao lưu: ${data.batchId}.` : '.'}`);
        await Promise.all([loadDuplicateGroups(), onRefreshProducts?.({ page: 1, append: false, forceRefresh: true })]);
      } else if (data.revision) {
        setBulkAutoCleanup(data as BulkCleanupSummary);
        setDuplicateNotice(data.deleteCount ? `Có ${data.deleteCount} bản Shopee độc lập dư có thể dọn.` : 'Không có bản Shopee độc lập dư đủ điều kiện để dọn.');
      }
    } catch (err) {
      setDuplicateError(err instanceof Error ? err.message : 'Không thể dọn SKU toàn kho.');
    } finally {
      deletingRef.current = false;
      setBulkCleanupBusy(false);
      setBulkAutoCleanupState('idle');
    }
  };

  const toggleDuplicateRow = (row: DuplicateSelection) => {
    const key = duplicateSelectionKey(row);
    setDuplicateReview(null);
    setDuplicateSelection((previous) => {
      const next = new Map(previous);
      if (next.has(key)) next.delete(key);
      else next.set(key, { id: row.id, parentId: row.parentId, sku: row.sku });
      return next;
    });
  };

  const keepDuplicateRow = (group: InventorySkuGroup, keptRow: DuplicateSelection) => {
    const normalizedSku = keptRow.sku.trim().replace(/\s+/g, ' ').toLowerCase();
    setDuplicateReview(null);
    setDuplicateSelection((previous) => {
      const next = new Map(previous);
      for (const row of group.rows) {
        next.delete(duplicateSelectionKey(row));
      }
      for (const row of group.rows) {
        if (row.id === keptRow.id && row.parentId === keptRow.parentId) continue;
        const target = { id: row.id, parentId: row.parentId, sku: row.sku };
        if (target.sku.trim().replace(/\s+/g, ' ').toLowerCase() === normalizedSku) {
          next.set(duplicateSelectionKey(target), target);
        }
      }
      return next;
    });
  };

  const cleanupDuplicateSku = async (sku: string) => {
    if (deletingRef.current || !confirm(`Tự động dọn SKU ${sku}? Bản trong sản phẩm cha sẽ được giữ lại; chỉ bản độc lập dư mới bị xóa.`)) return;
    deletingRef.current = true;
    setDuplicateReview(null);
    setDuplicateCleanupSku(sku);
    setDuplicateError('');
    try {
      const token = localStorage.getItem('admin_token');
      if (!token) throw new Error('Vui lòng đăng nhập lại để dọn SKU trùng.');
      const res = await fetch('/api/products/duplicates/cleanup', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku }),
      });
      const data = await parseJsonResponse<{ success?: boolean; deletedCount?: number; skipped?: number; message?: string }>(res);
      if (!res.ok || data?.success !== true) throw new Error(data?.message || 'Không thể dọn SKU trùng.');
      alert(data.deletedCount ? `Đã xóa ${data.deletedCount} bản độc lập của SKU ${sku}.` : `Không có bản độc lập dư để xóa cho SKU ${sku}.`);
      await loadDuplicateGroups(duplicatePage.page);
    } catch (err) {
      setDuplicateError(err instanceof Error ? err.message : 'Không thể dọn SKU trùng.');
    } finally {
      deletingRef.current = false;
      setDuplicateCleanupSku(null);
    }
  };

  const deleteInventoryRow = async (id: string, target: InventoryDeleteTarget, label: string) => {
    if (deletingRef.current || !confirm(`Xóa ${label} khỏi Kho gốc? Liên kết sàn trỏ tới bản ghi bị xóa có thể mất đích.`)) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      setDuplicateReview(null);
      await onDeleteProduct(id, target);
      if (duplicateGroups !== null) await loadDuplicateGroups(duplicatePage.page, { id, parentId: target.parentId });
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Không xác nhận được kết quả xóa.');
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };
  const [importResult, setImportResult] = useState<{
    isOpen: boolean;
    message: string;
    type: 'success' | 'error' | '';
  }>({ isOpen: false, message: '', type: '' });

  const initPlatformShops = useMemo(
    () => shops.filter((s) => s.platform === initPlatform),
    [shops, initPlatform]
  );

  useEffect(() => {
    if (initPlatformShops.length === 0) {
      setInitShopId('');
      return;
    }
    if (!initPlatformShops.some((s) => s.id === initShopId)) {
      setInitShopId(initPlatformShops[0].id);
    }
  }, [initPlatformShops, initShopId]);

  // Search & Filter state
  const [search, setSearch] = useState('');
  const [serverSearch, setServerSearch] = useState('');
  const searchDebounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchInitRef = React.useRef(true);
  const onRefreshProductsRef = React.useRef(onRefreshProducts);
  onRefreshProductsRef.current = onRefreshProducts;
  const [channelFilter, setChannelFilter] = useState<'all' | 'shopee' | 'tiktok' | 'none'>('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [stockFilter, setStockFilter] = useState<'all' | 'low' | 'out'>('all');
  const [sortField, setSortField] = useState<'stock' | 'sellingPrice' | null>(null);
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc' | null>(null);

  const runProductSearch = (raw: string) => {
    const q = raw.replace(/\s+/g, ' ').trim();
    setServerSearch(q);
    void onRefreshProductsRef.current?.({ page: 1, append: false, search: q });
  };

  const triggerSearchNow = () => {
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    runProductSearch(search);
  };

  // Server-side search: debounce 300ms, luôn reset page về 1 khi đổi từ khóa.
  useEffect(() => {
    if (searchInitRef.current) {
      searchInitRef.current = false;
      return;
    }
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => {
      runProductSearch(search);
    }, 300);
    return () => {
      if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    };
  }, [search]);

  // Image zoom overlay
  const [selectedImage, setSelectedImage] = useState<string | null>(null);

  // Detail Modal state
  const [activeProduct, setActiveProduct] = useState<Product | null>(null);
  const [syncingProductId, setSyncingProductId] = useState<string | null>(null);
  const [savingImportPriceId, setSavingImportPriceId] = useState<string | null>(null);
  const [savingAllVariantsParentId, setSavingAllVariantsParentId] = useState<string | null>(null);
  const [actionToast, setActionToast] = useState<string | null>(null);
  const [actionToastOk, setActionToastOk] = useState(false);
  const [shopeeSyncError, setShopeeSyncError] = useState<string[] | null>(null);
  const actionToastTimerRef = useRef<number | null>(null);

  const showActionToast = (message: string, ok = false, durationMs = 4500) => {
    setActionToastOk(ok);
    setActionToast(message);
    if (actionToastTimerRef.current) window.clearTimeout(actionToastTimerRef.current);
    actionToastTimerRef.current = window.setTimeout(() => {
      setActionToast(null);
      actionToastTimerRef.current = null;
    }, durationMs);
  };

  const handleSaveImportPrice = async (productInput: Product) => {
    const product = (() => {
      for (const item of productsRef.current) {
        if (item.id === productInput.id) return item;
        const child = getProductChildren(item).find((entry) => entry.id === productInput.id);
        if (child) return child;
      }
      return productInput;
    })();
    const token = localStorage.getItem('admin_token');
    if (!token) {
      showActionToast('Chưa đăng nhập.');
      return;
    }
    const importPrice = Math.max(0, Math.round(Number(product.importPrice) || 0));
    const sellingPrice = Math.max(0, Math.round(Number(product.sellingPrice) || 0));
    const stock = Math.max(0, Math.round(Number(product.stock) || 0));
    const sku = String(product.sku ?? '').trim();
    setSavingImportPriceId(product.id);
    try {
      // Chỉ lưu kho nội bộ — đồng bộ Shopee dùng nút Refresh riêng.
      const response = await fetch(`/api/products/${encodeURIComponent(product.id)}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          importPrice,
          sellingPrice,
          stock,
          sku,
          shopeeItemId: product.shopeeItemId,
          shopeeModelId: product.shopeeModelId,
          shopeeId: product.shopeeId,
        }),
      });
      const data = await parseJsonResponse(response);
      if (!response.ok || data?.success === false) {
        throw new Error(String(
          data?.message || data?.error || `Cập nhật phân loại thất bại (HTTP ${response.status})`
        ));
      }
      const savedPrice = Math.max(0, Math.round(Number(data?.importPrice ?? importPrice) || 0));
      const savedSelling = Math.max(0, Math.round(Number(data?.sellingPrice ?? sellingPrice) || 0));
      const savedStock = Math.max(0, Math.round(Number(data?.stock ?? stock) || 0));
      const savedSku = String(data?.sku ?? sku);
      onUpdateProduct({
        ...product,
        importPrice: savedPrice,
        sellingPrice: savedSelling,
        stock: savedStock,
        sku: savedSku,
      });
      showActionToast('Lưu thành công', true);
    } catch (err: any) {
      showActionToast(`Lỗi: ${err?.message || 'Lưu phân loại thất bại.'}`);
    } finally {
      setSavingImportPriceId(null);
    }
  };

  /** Lưu hàng loạt toàn bộ SKU con của 1 sản phẩm cha (không ảnh hưởng lưu lẻ từng dòng). */
  const handleSaveAllVariants = async (parentId: string, variantsInput?: Product[]) => {
    const token = localStorage.getItem('admin_token');
    if (!token) {
      showActionToast('Chưa đăng nhập.');
      return;
    }

    let variants: Product[] = Array.isArray(variantsInput) ? variantsInput : [];
    if (variants.length === 0) {
      const parent = products.find((p) => p.id === parentId);
      variants = parent ? getProductChildren(parent) : [];
    }

    if (variants.length === 0) {
      showActionToast('Không có phân loại nào để lưu.');
      return;
    }

    const updates: BulkSaveProductUpdate[] = variants.map((v) => ({
      id: v.id,
      importPrice: Math.max(0, Math.round(Number(v.importPrice) || 0)),
      sellingPrice: Math.max(0, Math.round(Number(v.sellingPrice) || 0)),
      stock: Math.max(0, Math.round(Number(v.stock) || 0)),
      sku: String(v.sku ?? '').trim(),
    }));

    setSavingAllVariantsParentId(parentId);
    try {
      if (onBulkSave) {
        const ok = await onBulkSave(updates);
        if (!ok) throw new Error('Lưu hàng loạt thất bại.');
      } else {
        // Fallback: gọi PATCH song song từng SKU (giới hạn batch + delay chống rate limit).
        const BATCH = 10;
        for (let i = 0; i < variants.length; i += BATCH) {
          const chunk = variants.slice(i, i + BATCH);
          await Promise.all(
            chunk.map(async (product) => {
              const importPrice = Math.max(0, Math.round(Number(product.importPrice) || 0));
              const sellingPrice = Math.max(0, Math.round(Number(product.sellingPrice) || 0));
              const stock = Math.max(0, Math.round(Number(product.stock) || 0));
              const sku = String(product.sku ?? '').trim();
              const response = await fetch(`/api/products/${encodeURIComponent(product.id)}`, {
                method: 'PATCH',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  importPrice,
                  sellingPrice,
                  stock,
                  sku,
                  shopeeItemId: product.shopeeItemId,
                  shopeeModelId: product.shopeeModelId,
                  shopeeId: product.shopeeId,
                }),
              });
              const data = await parseJsonResponse(response);
              if (!response.ok || data?.success === false) {
                throw new Error(String(
                  data?.error || data?.message || `Lưu thất bại: ${product.sku || product.id}`
                ));
              }
              onUpdateProduct({
                ...product,
                importPrice: Math.max(0, Math.round(Number(data?.importPrice ?? importPrice) || 0)),
                sellingPrice: Math.max(0, Math.round(Number(data?.sellingPrice ?? sellingPrice) || 0)),
                stock: Math.max(0, Math.round(Number(data?.stock ?? stock) || 0)),
                sku: String(data?.sku ?? sku),
              });
            })
          );
          if (i + BATCH < variants.length) {
            await new Promise((r) => setTimeout(r, 200));
          }
        }
      }
      setExpandedParentIds((prev) => {
        const next = new Set(prev);
        next.add(parentId);
        return next;
      });
      showActionToast(`Đã lưu thành công ${updates.length} phân loại!`, true);
    } catch (err: any) {
      showActionToast(`Lỗi: ${err?.message || 'Lưu toàn bộ phân loại thất bại.'}`);
    } finally {
      setSavingAllVariantsParentId(null);
    }
  };

  const productsRef = useRef(products);
  productsRef.current = products;

  const commitInlineField = (
    product: Product,
    patch: Partial<Pick<Product, 'stock' | 'importPrice' | 'sellingPrice'>>,
  ) => {
    const next: Product = { ...product, ...patch };
    productsRef.current = productsRef.current.map((item) => {
      if (item.id === next.id) return next;
      const children = getProductChildren(item);
      if (!children.some((child) => child.id === next.id)) return item;
      return {
        ...item,
        children: children.map((child) => (child.id === next.id ? next : child)),
      };
    });
    void onUpdateProduct(next, { save: true });
  };

  const handleQuickSyncShopee = async (productId: string) => {
    const token = localStorage.getItem('admin_token');
    if (!token) {
      showActionToast('Chưa đăng nhập.');
      return;
    }
    setSyncingProductId(productId);
    setShopeeSyncError(null);
    if (actionToastTimerRef.current) {
      window.clearTimeout(actionToastTimerRef.current);
      actionToastTimerRef.current = null;
    }
    setActionToastOk(false);
    setActionToast('Đang đồng bộ giá và tồn kho lên Shopee...');
    try {
      const payload = buildShopeeSyncPayload(productId);
      console.log('PAYLOAD TỪ NÚT NGOÀI:', payload);
      const response = await fetch('/api/products/sync-shopee', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = await parseJsonResponse(response);
      if (!response.ok || data?.success === false) {
        throw new Error(String(data?.error || data?.message || data?.shopeeMessage || `Đồng bộ Shopee thất bại (HTTP ${response.status})`));
      }
      const shopeeMessage = data?.shopeeMessage == null ? undefined : String(data.shopeeMessage);
      showActionToast(formatShopeeSyncSuccessToast(shopeeMessage), true, 3000);
      onAddLog({
        id: `sync-${Date.now()}`,
        timestamp: new Date().toISOString(),
        channel: 'shopee',
        type: 'stock_sync',
        status: 'success',
        message: shopeeMessage || `Đồng bộ nhanh sản phẩm ${productId} lên Shopee thành công.`,
      });
    } catch (err: any) {
      const msg = err?.message || 'Đồng bộ Shopee thất bại.';
      setActionToast(null);
      const lines = formatShopeeSyncAlertLines(msg);
      setShopeeSyncError(lines.length > 0 ? lines : [msg]);
      onAddLog({
        id: `sync-${Date.now()}`,
        timestamp: new Date().toISOString(),
        channel: 'shopee',
        type: 'stock_sync',
        status: 'failed',
        message: (lines.length > 0 ? lines : [msg]).join(' | '),
      });
    } finally {
      setSyncingProductId(null);
    }
  };

  // Bulk edit modal (Sapo-style)
  const [showBulkModal, setShowBulkModal] = useState(false);
  const [showBulkPriceModal, setShowBulkPriceModal] = useState(false);
  /** Parent đã mở — chỉ render children khi expand. */
  const [expandedParentIds, setExpandedParentIds] = useState<Set<string>>(new Set());

  const toggleParentExpand = (parentId: string) => {
    setExpandedParentIds((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };

  const handleBulkSave = async (updates: BulkSaveProductUpdate[]) => {
    if (!onBulkSave) return false;
    const ok = await onBulkSave(updates);
    if (ok) {
      onAddLog({
        id: `log-${Date.now()}`,
        timestamp: new Date().toISOString(),
        channel: 'all',
        type: 'stock_sync',
        status: 'success',
        message: `Cập nhật hàng loạt ${updates.length} sản phẩm vào kho gốc thành công.`,
      });
      onBulkSelect([]);
    }
    return ok;
  };

  const handleBulkPriceApply = async (
    updates: { id: string; new_price: number }[],
  ): Promise<boolean> => {
    const token = localStorage.getItem('admin_token');
    if (!token) {
      showActionToast('Chưa đăng nhập.');
      return false;
    }
    try {
      const response = await fetch('/api/products/bulk-update-prices', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ updates }),
      });
      const data = await parseJsonResponse<{
        success?: boolean;
        message?: string;
        error?: string;
        products?: Product[];
      }>(response);
      if (!response.ok || data?.success === false) {
        throw new Error(data?.message || data?.error || 'Cập nhật giá hàng loạt thất bại.');
      }
      if (Array.isArray(data.products) && onProductsUpdated) {
        onProductsUpdated(data.products);
      }
      await onRefreshProducts?.({ page: 1, append: false, forceRefresh: true });
      onAddLog({
        id: `log-${Date.now()}`,
        timestamp: new Date().toISOString(),
        channel: 'shopee',
        type: 'price_update',
        status: 'success',
        message: data.message || `Cập nhật giá hàng loạt cho ${updates.length} sản phẩm thành công.`,
      });
      showActionToast(
        data.message || `Đã cập nhật giá cho ${updates.length} sản phẩm và đồng bộ Shopee.`,
      );
      onBulkSelect([]);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Cập nhật giá hàng loạt thất bại.';
      showActionToast(message);
      return false;
    }
  };

  const openProductDetail = (prod: Product) => {
    setActiveProduct(prod);
  };

  const handleProductsRefresh = (updated: Product[]) => {
    const current = activeProduct;
    if (!current) return;
    const key = current.shopeeItemId || current.id.match(/^shopee-item-(\d+)/)?.[1];
    if (key) {
      const siblings = updated.filter(
        p => p.shopeeItemId === key || p.id.startsWith(`shopee-item-${key}`)
      );
      const prefer = siblings.find(p => p.shopeeModelId) || siblings[0];
      if (prefer) setActiveProduct(prefer);
    } else {
      const match = updated.find(p => p.id === current.id);
      if (match) setActiveProduct(match);
    }
    onRefreshProducts?.();
  };

  // Add Product Modal — form nằm trong AddProductModal.tsx
  const [showAddModal, setShowAddModal] = useState(false);

  // Bulk operation check state
  const handleToggleSelectGroup = (group: ProductGroupRow) => {
    const ids = group.variants.map((v) => v.id);
    const allSelected = ids.every((id) => selectedIds.includes(id));
    if (allSelected) {
      onBulkSelect(selectedIds.filter((id) => !ids.includes(id)));
    } else {
      onBulkSelect([...new Set([...selectedIds, ...ids])]);
    }
  };

  const isGroupSelected = (group: ProductGroupRow) =>
    group.variants.length > 0 && group.variants.every((v) => selectedIds.includes(v.id));

  // FE gom nhóm theo item_id (API trả flat để server ổn định) — hiển thị Parent + >> children
  const productGroups = useMemo((): ProductGroupRow[] => {
    try {
      return buildProductGroups(products);
    } catch (err) {
      console.error('[ProductList] buildProductGroups failed, fallback flat:', err);
      return products.map((p) => ({
        groupId: p.id,
        representative: p,
        variants: [p],
        variantCount: 1,
        hasVariants: false,
        displayTitle: p.title,
        totalStock: Number(p.stock) || 0,
        minSellingPrice: Number(p.sellingPrice) || 0,
        maxSellingPrice: Number(p.sellingPrice) || 0,
      }));
    }
  }, [products]);

  // Filter Categories
  const categories = useMemo(
    () => ['all', ...Array.from(new Set(products.map((p) => p.category).filter((c) => !isJunkCategoryLabel(c))))],
    [products],
  );

  const filteredGroups = useMemo(() => {
    const filtered = productGroups.filter((group) => {
      const rep = group.representative;
      // Search đã lọc server-side (toàn DB) — không filter lại theo search trên trang hiện tại.
      const channels = Array.isArray(rep.channels) ? rep.channels : [];

      const matchesChannel =
        channelFilter === 'all' ? true :
        channelFilter === 'shopee' ? channels.includes('shopee') :
        channelFilter === 'tiktok' ? channels.includes('tiktok') :
        channels.length === 0;

      const matchesCategory = categoryFilter === 'all' ? true : rep.category === categoryFilter;

      const matchesStock =
        stockFilter === 'all' ? true :
        stockFilter === 'low' ? group.totalStock > 0 && group.totalStock <= 10 :
        group.totalStock === 0;

      return matchesChannel && matchesCategory && matchesStock;
    });

    return filtered;
  }, [productGroups, channelFilter, categoryFilter, stockFilter]);

  const displayGroups = useMemo(() => {
    if (!sortField || !sortOrder) return filteredGroups;
    // Thứ tự đã sort trên toàn kho từ server. Không sort lại theo số đang gõ.
    const rank = new Map<string, number>();
    for (let i = 0; i < products.length; i++) {
      const id = products[i]?.id;
      if (id) rank.set(String(id), i);
    }
    const rankOf = (group: ProductGroupRow) => {
      let best = Number.MAX_SAFE_INTEGER;
      const ids = [group.groupId, group.representative?.id, ...group.variants.map((v) => v.id)];
      for (const id of ids) {
        if (!id) continue;
        const idx = rank.get(String(id));
        if (idx != null && idx < best) best = idx;
      }
      return best;
    };
    return [...filteredGroups].sort((a, b) => rankOf(a) - rankOf(b));
  }, [filteredGroups, products, sortField, sortOrder]);

  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const apply = () => setNarrow(mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);

  const expandedKey = [...expandedParentIds].join('|');
  const mobileRange = useWindowVirtualRange({
    count: displayGroups.length,
    enabled: narrow,
    revision: expandedKey,
    overscan: 3,
    getSize: (index) => {
      const group = displayGroups[index];
      if (!group) return 248;
      const open = expandedParentIds.has(group.groupId) && group.hasVariants;
      return 248 + (open ? group.variants.length * 84 : 0);
    },
  });
  const desktopRange = useWindowVirtualRange({
    count: displayGroups.length,
    enabled: !narrow,
    revision: expandedKey,
    overscan: 4,
    getSize: (index) => {
      const group = displayGroups[index];
      if (!group) return 76;
      const open = expandedParentIds.has(group.groupId) && group.hasVariants;
      return 76 + (open ? group.variants.length * 56 : 0);
    },
  });
  const mobileGroups = narrow ? displayGroups.slice(mobileRange.start, mobileRange.end) : [];
  const desktopGroups = narrow ? [] : displayGroups.slice(desktopRange.start, desktopRange.end);

  const handleToggleSort = (field: 'stock' | 'sellingPrice') => {
    let nextField: 'stock' | 'sellingPrice' | null = field;
    let nextOrder: 'asc' | 'desc' | null = 'asc';
    if (sortField !== field) {
      nextField = field;
      nextOrder = 'asc';
    } else if (sortOrder === 'asc') {
      nextField = field;
      nextOrder = 'desc';
    } else {
      nextField = null;
      nextOrder = null;
    }
    setSortField(nextField);
    setSortOrder(nextOrder);
    void onRefreshProducts?.({
      page: 1,
      append: false,
      search: serverSearch,
      sortBy: nextField ?? '',
      order: nextOrder ?? '',
    });
  };

  const allFilteredIds = useMemo(
    () => filteredGroups.flatMap((g) => g.variants.map((v) => v.id)),
    [filteredGroups],
  );
  const allFilteredSelected = allFilteredIds.length > 0 && allFilteredIds.every((id) => selectedIds.includes(id));

  const estimatedProfitById = useMemo(() => {
    const map = new Map<string, number>();
    const groupCap = Math.min(filteredGroups.length, 2000);
    for (let i = 0; i < groupCap; i++) {
      const group = filteredGroups[i];
      const variants = group.variants || [];
      const variantCap = Math.min(variants.length, 200);
      for (let j = 0; j < variantCap; j++) {
        const v = variants[j];
        if (v?.id) map.set(v.id, calculateEstimatedProductProfit(v, systemFees));
      }
      const prod = group.representative;
      if (prod?.id && !map.has(prod.id)) {
        map.set(prod.id, calculateEstimatedProductProfit(prod, systemFees));
      }
    }
    return map;
  }, [filteredGroups, systemFees]);

  const handleSelectAll = () => {
    if (allFilteredSelected) {
      onBulkSelect([]);
    } else {
      onBulkSelect(allFilteredIds);
    }
  };

  const handleClearAllInventory = async () => {
    const ok = window.confirm(
      'CẢNH BÁO: Bạn sắp XÓA TOÀN BỘ Kho gốc và dữ liệu Liên kết (Mapping).\n\nThao tác này không thể hoàn tác. Bạn có chắc chắn muốn tiếp tục?'
    );
    if (!ok) return;

    const ok2 = window.confirm('Xác nhận lần cuối: Xóa sạch toàn bộ sản phẩm kho và mapping?');
    if (!ok2) return;

    setIsClearingInventory(true);
    try {
      const token = localStorage.getItem('admin_token');
      const res = await fetch('/api/inventory/clear-all', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ confirmation: 'CLEAR_INVENTORY' }),
      });
      const data = await parseJsonResponse<{ success?: boolean; message?: string; error?: string }>(res);
      if (!res.ok || data.success === false) {
        throw new Error(data?.message || data?.error || 'Xóa toàn bộ kho thất bại.');
      }
      onBulkSelect([]);
      setExpandedParentIds(new Set());
      warehouseLoadedRef.current = false;
      clearInventoryBrowserCache();
      await onRefreshProducts?.({ page: 1, append: false, forceRefresh: true });
      setInitToast(data.message || 'Đã xóa toàn bộ Kho gốc và Mapping.');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Xóa toàn bộ kho thất bại.';
      alert(message);
    } finally {
      setIsClearingInventory(false);
    }
  };

  const handleConfirmMarketplaceInit = async () => {
    if (initPlatform === 'tiktok') return;

    setIsInitializing(true);
    setInitProgress(["🔌 Đang kết nối API sàn để khởi tạo Kho chính..."]);

    const shop =
      initPlatformShops.find((s) => s.id === initShopId) ||
      shops.find((s) => s.platform === initPlatform && s.connected);
    if (!shop?.shopId) {
      alert(`Chưa có gian hàng ${initPlatform === 'shopee' ? 'Shopee' : 'TikTok'} nào được kết nối.`);
      setIsInitializing(false);
      return;
    }

    try {
      const token = localStorage.getItem('admin_token');
      const endpoint =
        initPlatform === 'shopee' ? '/api/shopee/products/sync' : '/api/tiktok/products/sync';
      let offset = 0;
      let hasMore = true;
      let pageIndex = 0;
      let total = 0;
      let variantCount = 0;
      let shouldForceRefresh = false;
      const initStartedAt = Date.now();
      // #region agent log
      const agentLog = (hypothesisId: string, location: string, message: string, data: Record<string, unknown>) => {
        const body = { sessionId: '556dce', runId: 'post-fix', hypothesisId, location, message, data, timestamp: Date.now() };
        fetch('http://127.0.0.1:7554/ingest/bc993c61-1b63-4f42-8c97-c42133e3ec03', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Debug-Session-Id': '556dce' }, body: JSON.stringify(body) }).catch(() => {});
        fetch('/api/debug/client-log', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).catch(() => {});
      };
      agentLog('A,B,C,D,E', 'ProductList.tsx:init-start', 'marketplace init started', { shopId: shop.shopId, endpoint, timeoutPerPageMs: 300000 });
      // #endregion

      while (hasMore) {
        // Giới hạn cho từng trang, không phải toàn bộ phiên khởi tạo. Catalog nhiều
        // trang có thể cần hơn 5 phút nhưng các trang đã lưu vẫn tiếp tục được xử lý.
        const pageController = new AbortController();
        const pageTimeoutId = setTimeout(() => pageController.abort(), 300000);
        const pageStartedAt = Date.now();
        const requestOffset = offset;
        let res: Response;
        try {
          res = await fetch(endpoint, {
            method: 'POST',
            signal: pageController.signal,
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            // Trang đầu: reset=true để thay toàn bộ Kho gốc bằng dữ liệu mới từ sàn.
            body: JSON.stringify({
              shopId: shop.shopId,
              offset,
              reset: offset === 0,
            }),
          });
        } finally {
          clearTimeout(pageTimeoutId);
        }
        const pageElapsedMs = Date.now() - pageStartedAt;
        const data = await parseJsonResponse<{
          success?: boolean;
          productCount?: number;
          stats?: {
            rowCount?: number;
            variantItemCount?: number;
            pageCount?: number;
            itemsInPage?: number;
            savedCount?: number;
            skippedCount?: number;
          };
          shopId?: string;
          message?: string;
          error?: string;
          snippet?: string;
          forceRefresh?: boolean;
          refresh?: { forceRefresh?: boolean };
          nextOffset?: number;
          hasMore?: boolean;
          pageIndex?: number;
          _debug?: {
            durationMs?: number;
            existingCount?: number;
            upsertCount?: number;
            batchRows?: number;
            loadMs?: number;
            upsertMs?: number;
          };
        }>(res);

        // #region agent log
        agentLog('A,B,C,D,E', 'ProductList.tsx:init-page', 'marketplace init page response', {
          httpStatus: res.status,
          ok: res.ok,
          success: data?.success,
          requestOffset,
          pageElapsedMs,
          serverDebug: data?._debug || null,
          pageIndex: data?.pageIndex,
          hasMore: data?.hasMore,
          nextOffset: data?.nextOffset,
          itemsInPage: data?.stats?.itemsInPage,
          savedCount: data?.stats?.savedCount,
          productCount: data?.productCount,
          error: data?.error || null,
          message: data?.message || null,
          elapsedTotalMs: Date.now() - initStartedAt,
        });
        // #endregion

        if (!res.ok || data.success === false) {
          const detail = [data?.message, data?.error, data?.snippet]
            .filter(Boolean)
            .map(String)
            .join(' — ');
          throw new Error(detail || `Khởi tạo sản phẩm thất bại (HTTP ${res.status}).`);
        }

        pageIndex = Number(data.pageIndex ?? pageIndex + 1);
        total = Number(data.productCount ?? total);
        variantCount += Number(data.stats?.variantItemCount ?? 0);
        shouldForceRefresh =
          data.forceRefresh === true || data.refresh?.forceRefresh === true || shouldForceRefresh;
        const dbg = data._debug;
        setInitProgress((prev) => [
          ...prev,
          `📄 Đã xử lý trang ${pageIndex}: ${Number(data.stats?.itemsInPage ?? 0)} sản phẩm, lưu ${Number(data.stats?.savedCount ?? 0)} dòng (${pageElapsedMs}ms, upsert ${dbg?.upsertCount ?? '?'}/${dbg?.batchRows ?? '?'} batch, catalog ${dbg?.existingCount ?? '?'})`,
        ]);

        const prevOffset = offset;
        hasMore = data.hasMore === true;
        offset = Number(data.nextOffset ?? offset);
        // #region agent log
        if (hasMore && (!Number.isFinite(offset) || offset === prevOffset)) {
          agentLog('D', 'ProductList.tsx:init-offset-stuck', 'hasMore true but offset did not advance', {
            prevOffset,
            nextOffset: offset,
            hasMore,
            pageIndex,
          });
        }
        // #endregion
      }

      setInitProgress((prev) => [
        ...prev,
        "🔄 Đang tải lại Kho chính từ Database...",
      ]);

      // Sync xong có thể đọc DB chậm — thử lại vài lần thay vì đóng modal với bảng trống.
      let refreshed = false;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          await onRefreshProducts?.({ page: 1, append: false, forceRefresh: shouldForceRefresh || true });
          refreshed = true;
          break;
        } catch (refreshErr) {
          setInitProgress((prev) => [
            ...prev,
            `⚠️ Tải lại kho lần ${attempt}/3 thất bại, thử lại...`,
          ]);
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 800 * attempt));
          } else {
            console.error('Refresh after init failed:', refreshErr);
          }
        }
      }

      setInitProgress((prev) => [
        ...prev,
        `📦 ${variantCount} sản phẩm có phân loại (children).`,
        refreshed
          ? `🎉 HOÀN TẤT: ${total} sản phẩm đã được khởi tạo vào Kho chính!`
          : `🎉 Đã lưu ${total} sản phẩm. Nếu bảng còn trống, bấm F5 để tải lại.`,
      ]);
      // #region agent log
      agentLog('C', 'ProductList.tsx:init-success', 'marketplace init completed', {
        total,
        variantCount,
        refreshed,
        elapsedTotalMs: Date.now() - initStartedAt,
      });
      // #endregion
      setInitToast(
        refreshed
          ? `Khởi tạo kho thành công! ${total} sản phẩm (${variantCount} có phân loại).`
          : `Đã lưu ${total} sản phẩm. Hãy tải lại trang nếu danh sách chưa hiện.`
      );

      onAddLog({
        id: `log-${Date.now()}`,
        timestamp: new Date().toISOString(),
        channel: initPlatform,
        type: 'product_sync',
        status: 'success',
        message: `Khởi tạo ${total} sản phẩm từ ${shop.shopName} vào Kho chính thành công.`,
      });

      setShowInitModal(false);
    } catch (err: any) {
      const message =
        err?.name === 'AbortError'
          ? `Một trang dữ liệu đã quá thời gian chờ (5 phút) khi khởi tạo từ ${
              initPlatform === 'shopee' ? 'Shopee' : 'TikTok'
            }.`
          : err?.message || 'Khởi tạo sản phẩm thất bại.';
      // #region agent log
      {
        const token = localStorage.getItem('admin_token');
        const body = { sessionId: '556dce', runId: 'post-fix', hypothesisId: 'A,B,E', location: 'ProductList.tsx:init-error', message: 'marketplace init failed', data: { errName: err?.name || null, errMessage: String(err?.message || message), isAbort: err?.name === 'AbortError' }, timestamp: Date.now() };
        fetch('http://127.0.0.1:7554/ingest/bc993c61-1b63-4f42-8c97-c42133e3ec03', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Debug-Session-Id': '556dce' }, body: JSON.stringify(body) }).catch(() => {});
        fetch('/api/debug/client-log', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).catch(() => {});
      }
      // #endregion
      setInitProgress((prev) => [...prev, `❌ Lỗi: ${message}`]);
      alert(`Khởi tạo sản phẩm thất bại: ${message}`);

      onAddLog({
        id: `log-${Date.now()}`,
        timestamp: new Date().toISOString(),
        channel: initPlatform,
        type: 'product_sync',
        status: 'failed',
        message: `Khởi tạo sản phẩm thất bại: ${message}`,
      });
    } finally {
      setIsInitializing(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Toast Notification for Shopee Import */}
      {initToast && (
        <div className="fixed top-5 right-5 z-50 bg-slate-900 text-white font-bold text-xs px-5 py-3 rounded-2xl shadow-2xl border border-slate-700 animate-bounce flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          <span>{initToast}</span>
          <button onClick={() => setInitToast(null)} className="ml-1 text-gray-400 hover:text-white cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {actionToast && (
        <div
          className={`fixed top-5 right-5 z-[80] text-white font-bold text-xs px-5 py-3 rounded-2xl shadow-2xl flex items-center gap-2 max-w-sm ${
            actionToastOk
              ? 'bg-blue-600 border border-blue-500'
              : 'bg-slate-900 border border-slate-700'
          }`}
        >
          {actionToastOk ? (
            <CheckCircle2 className="w-4 h-4 text-white shrink-0" />
          ) : (
            <RefreshCw className={`w-4 h-4 shrink-0 ${syncingProductId || savingImportPriceId ? 'animate-spin text-orange-400' : 'text-orange-400'}`} />
          )}
          <span>{actionToast}</span>
          <button
            onClick={() => {
              if (actionToastTimerRef.current) {
                window.clearTimeout(actionToastTimerRef.current);
                actionToastTimerRef.current = null;
              }
              setActionToast(null);
            }}
            className="ml-1 text-white/70 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {shopeeSyncError && shopeeSyncError.length > 0 && (
        <div
          role="alert"
          className="w-full flex items-start gap-3 bg-white text-red-600 border border-red-500 rounded-lg px-4 py-3.5 shadow-md"
        >
          <AlertCircle className="w-5 h-5 shrink-0 mt-0.5 text-red-600" />
          <ul className="flex-1 min-w-0 list-disc pl-5 space-y-1 text-[15px] sm:text-base font-semibold leading-snug">
            {shopeeSyncError.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => setShopeeSyncError(null)}
            className="shrink-0 p-1 rounded text-red-500 hover:bg-red-50 hover:text-red-700 cursor-pointer"
            aria-label="Đóng thông báo lỗi"
            title="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      )}

      {/* TOP NAVIGATION SUB-TABS */}
      <div className="flex border-b border-gray-150 overflow-x-auto">
        <button
          onClick={() => setSubTab('warehouse')}
          className={`flex items-center gap-2 px-6 py-3.5 border-b-2 transition-all cursor-pointer text-xs font-black uppercase tracking-wider whitespace-nowrap ${
            subTab === 'warehouse'
              ? 'border-blue-600 text-blue-600 font-extrabold'
              : 'border-transparent text-gray-500 hover:text-gray-950 hover:border-gray-300'
          }`}
        >
          <Database className="w-4 h-4" />
          <span>Kho sản phẩm chính (Kho gốc)</span>
        </button>

        <button
          onClick={() => { setSubTab('audit'); onBulkSelect([]); }}
          className={`flex items-center gap-2 px-6 py-3.5 border-b-2 transition-all cursor-pointer text-xs font-black uppercase tracking-wider whitespace-nowrap ${
            subTab === 'audit'
              ? 'border-blue-600 text-blue-600 font-extrabold'
              : 'border-transparent text-gray-500 hover:text-gray-950 hover:border-gray-300'
          }`}
        >
          <ClipboardList className="w-4 h-4" />
          <span>Kiểm hàng</span>
        </button>

        <button
          onClick={() => { setSubTab('linking'); onBulkSelect([]); }}
          className={`flex items-center gap-2 px-6 py-3.5 border-b-2 transition-all cursor-pointer text-xs font-black uppercase tracking-wider whitespace-nowrap ${
            subTab === 'linking'
              ? 'border-blue-600 text-blue-600 font-extrabold'
              : 'border-transparent text-gray-500 hover:text-gray-950 hover:border-gray-300'
          }`}
        >
          <ArrowRightLeft className="w-4 h-4" />
          <span>Liên kết sản phẩm (Mapping)</span>
        </button>
      </div>

      <div className={subTab === 'linking' ? 'block' : 'hidden'}>
        <ProductLinking 
          products={products}
          shops={shops}
          onAddLog={onAddLog}
          onUpdateProduct={onUpdateProduct}
          onAddProduct={onAddProduct}
          onRefreshProducts={onRefreshProducts}
        />
      </div>

      <div className={subTab === 'audit' ? 'block' : 'hidden'}>
        <InventoryAudit
          products={products}
          shopId={shops.find(s => s.platform === 'shopee' && s.connected)?.shopId}
          onRefreshProducts={onRefreshProducts}
        />
      </div>

      <div className={subTab === 'warehouse' ? 'block space-y-6' : 'hidden'}>
          {/* Main Warehouse explanation & API integration banner */}
          <div className="max-md:hidden md:flex md:flex-row md:items-center bg-slate-50 border border-gray-150 p-4 rounded-2xl justify-between gap-4">
            <div className="space-y-1">
              <h4 className="text-xs font-black text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-blue-500" />
                <span>CƠ SỞ DỮ LIỆU KHO SẢN PHẨM GỐC</span>
              </h4>
              <p className="text-[11px] text-gray-500 leading-relaxed font-semibold">
                Kho gốc (Master Inventory): chỉ tạo / sửa / xóa thông tin, giá và tồn kho. Liên kết sàn được thực hiện riêng tại tab &quot;Liên kết sản phẩm&quot;. Đồng bộ giá &amp; tồn là 1 chiều: Kho gốc → Sàn.
              </p>
            </div>
            
            <div className="flex items-center gap-2 shrink-0 flex-nowrap">
              <button
                onClick={() => void handleClearAllInventory()}
                type="button"
                disabled={isClearingInventory}
                className="px-4 py-2.5 bg-red-600 hover:bg-red-700 disabled:bg-red-300 text-white text-xs font-extrabold rounded-xl transition-all shadow-md shadow-red-500/10 flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Trash2 className={`w-3.5 h-3.5 ${isClearingInventory ? 'animate-pulse' : ''}`} />
                <span>{isClearingInventory ? 'Đang xóa...' : 'Xóa toàn bộ Kho'}</span>
              </button>
              <button
                type="button"
                disabled={duplicateLoading || deleting || bulkCleanupBusy || duplicateCleanupSku !== null}
                onClick={() => {
                  if (duplicateGroups !== null) {
                    setDuplicateGroups(null);
                    setDuplicateSelection(new Map());
                    setDuplicateReview(null);
                    setDuplicateNotice('');
                  }
                  else void loadDuplicateGroups();
                }}
                className="px-4 py-2.5 bg-amber-500 hover:bg-amber-600 text-white text-xs font-extrabold rounded-xl flex items-center gap-1.5 disabled:opacity-60"
              >
                <Filter className="w-3.5 h-3.5" />
                <span>{duplicateLoading ? 'Đang quét SKU…' : duplicateGroups !== null ? 'Hủy lọc SKU trùng' : 'Lọc sản phẩm trùng SKU'}</span>
              </button>
              <button
                onClick={() => {
                  if (!isImportingPrice) setShowImportPriceModal(true);
                }}
                type="button"
                disabled={isImportingPrice}
                className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white text-xs font-extrabold rounded-xl transition-all shadow-md shadow-emerald-500/10 flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap disabled:cursor-not-allowed"
              >
                {isImportingPrice ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : null}
                <span>{isImportingPrice ? 'Đang xử lý...' : '📥 Import Giá Nhập'}</span>
              </button>
              <button
                onClick={() => setShowInitModal(true)}
                type="button"
                className="px-4 py-2.5 bg-orange-500 hover:bg-orange-600 text-white text-xs font-extrabold rounded-xl transition-all shadow-md shadow-orange-500/10 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 text-white" style={{ animationDuration: isInitializing ? '2s' : '0s' }} />
                <span>Khởi tạo từ sàn</span>
              </button>
            </div>
          </div>

          {duplicateError && <p role="alert" className="text-sm text-rose-700">{duplicateError}</p>}
          {duplicateGroups !== null ? (
            <section aria-label="SKU trùng trong toàn Kho gốc" className="space-y-3 rounded-2xl border border-gray-100 bg-white p-4">
              <h3 className="font-bold">SKU trùng trong toàn Kho gốc</h3>
              <p className="text-sm text-gray-600">{duplicateGroups.length ? `${duplicatePage.totalGroups} nhóm SKU trùng, ${duplicatePage.totalRows} bản ghi. Chọn đúng bản ghi cần xóa.` : 'Không tìm thấy SKU trùng.'}</p>
              {duplicateNotice && <p role="status" className="text-sm text-emerald-800">{duplicateNotice}</p>}
              <fieldset disabled={bulkCleanupBusy || duplicateLoading || deleting || duplicateCleanupSku !== null} className="flex flex-wrap items-center gap-3 text-sm disabled:opacity-60">
                <span>Đã chọn {duplicateSelection.size} dòng trên toàn kho</span>
                <button type="button" className="rounded-lg bg-orange-700 px-3 py-1 font-semibold text-white disabled:opacity-50" onClick={() => void runBulkAutoCleanup()} disabled={bulkCleanupBusy || duplicateLoading || deleting || duplicateCleanupSku !== null}>
                  {bulkAutoCleanupState === 'previewing' ? 'Đang xem trước…' : 'Xem trước dọn SKU toàn kho'}
                </button>
                {bulkAutoCleanup && bulkAutoCleanup.deleteCount > 0 && (
                  <>
                    <button type="button" className="rounded-lg bg-rose-700 px-3 py-1 font-semibold text-white disabled:opacity-50" onClick={() => void runBulkAutoCleanup(true)} disabled={bulkCleanupBusy || !bulkAutoCleanup.canApply}>
                      {bulkAutoCleanupState === 'applying' ? 'Đang dọn…' : `Xác nhận dọn ${bulkAutoCleanup.deleteCount} bản`}
                    </button>
                    {!bulkAutoCleanup.canApply && (
                      <span className="text-xs font-semibold text-amber-800">Cần bật chế độ bảo trì Kho gốc trước khi xác nhận.</span>
                    )}
                  </>
                )}
                <button type="button" className="rounded-lg border px-3 py-1" onClick={() => void runDuplicateSelection('suggest')}>Chọn đề xuất toàn kho</button>
                <button type="button" disabled={!duplicateSelection.size} className="rounded-lg border px-3 py-1 disabled:opacity-50" onClick={() => { setDuplicateSelection(new Map()); setDuplicateReview(null); }}>Bỏ chọn tất cả</button>
                <button type="button" disabled={!duplicateSelection.size} className="rounded-lg bg-amber-700 px-3 py-1 font-semibold text-white disabled:opacity-50" onClick={() => void runDuplicateSelection('preview')}>Xem trước xóa {duplicateSelection.size} dòng</button>
              </fieldset>
              {bulkCleanupBusy && <p role="status" className="text-sm">Đang xử lý danh sách…</p>}
              {duplicateReview && (
                <section aria-label="Xem trước xóa SKU" className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm">
                  <h4 className="font-bold">Xem trước: xóa {duplicateSelection.size} dòng trong {duplicateReview.review.length} nhóm</h4>
                  <p>Không gộp tồn, giá hoặc tự chuyển liên kết. Dòng còn lại giữ dữ liệu hiện tại; sản phẩm cha được tính lại tồn nếu xóa biến thể.</p>
                  <ul className="max-h-96 space-y-2 overflow-auto">
                    {duplicateReview.review.slice(duplicateReviewPage * 20, (duplicateReviewPage + 1) * 20).map(({ sku, chosen, kept }) => (
                      <li key={sku} className="rounded-lg border bg-white p-2">
                        <strong>SKU: {sku}</strong>
                        {[...chosen, ...kept].map((row, index) => (
                          <div key={`${duplicateSelectionKey(row)}:${index}`} className="break-words">
                            <span className={index < chosen.length ? 'font-semibold text-rose-700' : 'font-semibold text-emerald-800'}>{index < chosen.length ? 'Xóa: ' : 'Giữ: '}</span>
                            {row.parentTitle ? `${row.parentTitle} — ` : ''}{row.modelName || row.title || row.id} · {row.id} · Tồn: {row.stock ?? '—'} · Giá bán: {row.sellingPrice ?? '—'} · Giá nhập: {row.importPrice ?? '—'}
                            {row.mappingRisk && <span className="font-semibold text-rose-700"> · Có thể mất đích liên kết sàn</span>}
                            {index < chosen.length && <button type="button" className="ml-2 underline" onClick={() => toggleDuplicateRow(row)}>Bỏ chọn dòng</button>}
                          </div>
                        ))}
                      </li>
                    ))}
                  </ul>
                  {duplicateReview.review.length > 20 && <div className="flex items-center gap-3">
                    <button type="button" className="rounded border px-2 disabled:opacity-50" disabled={duplicateReviewPage === 0} onClick={() => setDuplicateReviewPage(duplicateReviewPage - 1)}>Trang trước</button>
                    <span>{duplicateReviewPage + 1}/{Math.ceil(duplicateReview.review.length / 20)}</span>
                    <button type="button" className="rounded border px-2 disabled:opacity-50" disabled={(duplicateReviewPage + 1) * 20 >= duplicateReview.review.length} onClick={() => setDuplicateReviewPage(duplicateReviewPage + 1)}>Trang sau</button>
                  </div>}
                  <div className="flex flex-wrap gap-3">
                    <button type="button" className="rounded-lg border px-3 py-1" onClick={() => setDuplicateReview(null)}>Quay lại chọn</button>
                    <button type="button" disabled={bulkCleanupBusy || duplicateLoading || deleting || duplicateCleanupSku !== null} className="rounded-lg bg-rose-700 px-3 py-1 font-semibold text-white disabled:opacity-50" onClick={() => void runDuplicateSelection('apply')}>Xác nhận xóa {duplicateSelection.size} dòng</button>
                  </div>
                </section>
              )}
              {duplicateGroups.map(({ sku, rows, totalRows = rows.length }) => (
                <div key={sku} className="rounded-xl border border-gray-200 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <h4 className="font-bold">SKU: {rows[0].sku} ({rows.length === totalRows ? totalRows : `${rows.length}/${totalRows}`} bản ghi)</h4>
                    <button type="button" disabled={deleting || duplicateLoading || duplicateCleanupSku !== null}
                      className="shrink-0 rounded-lg bg-amber-600 px-3 py-1 text-sm font-semibold text-white disabled:opacity-50"
                      onClick={() => void cleanupDuplicateSku(sku)}>
                      {duplicateCleanupSku === sku ? 'Đang dọn…' : 'Tự động dọn SKU'}
                    </button>
                  </div>
                  <ul className="divide-y divide-gray-100">
                    {rows.map((row, index) => {
                      const impact = row.removesParent ? ' và sản phẩm cha không còn phân loại'
                        : row.variantCount ? ` và ${row.variantCount} phân loại đi kèm` : '';
                      return (
                        <li key={JSON.stringify([row.parentId, row.id, index])} className="flex items-center justify-between gap-3 py-2">
                          <div className="min-w-0 text-sm">
                            <p>{row.parentTitle ? `${row.parentTitle} — ` : ''}{row.modelName || row.title}</p>
                            <p className="break-all text-xs text-gray-500">Mã nội bộ: {row.id}{row.parentId ? ` · Cha: ${row.parentId}` : ''}{impact ? ` · Xóa dòng này sẽ xóa thêm${impact.slice(3)}` : ''}</p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              disabled={bulkCleanupBusy || duplicateLoading || deleting || duplicateCleanupSku !== null}
                              className="rounded-lg border border-emerald-200 px-3 py-1 text-sm text-emerald-700 disabled:opacity-50"
                              onClick={() => keepDuplicateRow({ sku, rows }, row)}
                            >
                              Giữ dòng này
                            </button>
                            <label className="flex items-center gap-2 text-sm text-rose-700">
                              <input type="checkbox" disabled={bulkCleanupBusy || duplicateLoading || deleting || duplicateCleanupSku !== null} checked={duplicateSelection.has(duplicateSelectionKey(row))} onChange={() => toggleDuplicateRow(row)} />
                              Chọn xóa
                            </label>
                          </div>
                          <button type="button" disabled={deleting || duplicateLoading || bulkCleanupBusy}
                            className="shrink-0 rounded-lg border border-rose-200 px-3 py-1 text-sm text-rose-700 disabled:opacity-50"
                            onClick={() => void deleteInventoryRow(row.id, {
                              parentId: row.parentId, expectedSku: row.sku, removesParent: row.removesParent, variantCount: row.variantCount,
                            }, `bản ghi "${row.modelName || row.title}" (SKU ${row.sku}, mã ${row.id})${impact}`)}>
                            Xóa dòng này
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
              {duplicatePage.totalPages > 1 && (
                <nav aria-label="Trang kết quả SKU trùng" className="flex items-center justify-between gap-3 text-sm">
                  <button type="button" disabled={duplicateLoading || deleting || duplicatePage.page <= 1}
                    className="rounded-lg border px-3 py-1 disabled:opacity-50"
                    onClick={() => void loadDuplicateGroups(duplicatePage.page - 1)}>Trang trước</button>
                  <span>Trang {duplicatePage.page}/{duplicatePage.totalPages}</span>
                  <button type="button" disabled={duplicateLoading || deleting || duplicatePage.page >= duplicatePage.totalPages}
                    className="rounded-lg border px-3 py-1 disabled:opacity-50"
                    onClick={() => void loadDuplicateGroups(duplicatePage.page + 1)}>Trang sau</button>
                </nav>
              )}
            </section>
          ) : <>
          {/* Search and Filters Bar */}
          <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex-1 flex flex-col sm:flex-row gap-3">
          {/* Search input */}
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-gray-400 absolute left-3 top-3.5" />
            <input 
              type="text" 
              placeholder="Tìm kiếm theo Tên sản phẩm, SKU..." 
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  triggerSearchNow();
                }
              }}
              className="pl-9 pr-4 py-2.5 w-full bg-gray-50/50 hover:bg-gray-50 focus:bg-white text-sm rounded-xl border border-gray-100 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none transition-all"
            />
          </div>

          {/* Channel selector */}
          <div className="relative max-md:hidden md:block">
            <select
              value={channelFilter}
              onChange={(e) => setChannelFilter(e.target.value as any)}
              className="pl-3 pr-8 py-2.5 bg-gray-50/50 hover:bg-gray-50 text-sm rounded-xl border border-gray-100 outline-none cursor-pointer appearance-none min-w-[140px]"
            >
              <option value="all">Sàn: Tất cả</option>
              <option value="shopee">Sàn Shopee</option>
              <option value="tiktok">Sàn TikTok</option>
              <option value="none">Sàn: Chưa đăng</option>
            </select>
            <Filter className="w-3.5 h-3.5 text-gray-400 absolute right-3 top-3.5 pointer-events-none" />
          </div>

          {/* Stock selector */}
          <div className="relative max-md:hidden md:block">
            <select
              value={stockFilter}
              onChange={(e) => setStockFilter(e.target.value as any)}
              className="pl-3 pr-8 py-2.5 bg-gray-50/50 hover:bg-gray-50 text-sm rounded-xl border border-gray-100 outline-none cursor-pointer appearance-none min-w-[140px]"
            >
              <option value="all">Tồn kho: Tất cả</option>
              <option value="low">Sắp hết hàng (≤10)</option>
              <option value="out">Đã hết hàng (0)</option>
            </select>
            <Filter className="w-3.5 h-3.5 text-gray-400 absolute right-3 top-3.5 pointer-events-none" />
          </div>
        </div>

        {/* Add Product Button */}
        <button 
          onClick={() => setShowAddModal(true)}
          className="max-md:hidden md:flex px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-sm font-semibold transition-all items-center justify-center gap-2 shadow-sm shrink-0"
          id="add-new-product-btn"
        >
          <Plus className="w-4.5 h-4.5" /> Thêm Sản Phẩm Mới
        </button>
      </div>

      {/* Selected floating actions */}
      {selectedIds.length > 0 && (
        <div className="max-md:hidden md:flex bg-indigo-50 border border-indigo-100 rounded-xl p-4 items-center justify-between gap-4 text-indigo-900 animate-in fade-in slide-in-from-bottom-2">
          <div className="flex items-center gap-2">
            <Package className="w-5 h-5 text-indigo-600" />
            <span className="text-sm font-semibold">Đang chọn {selectedIds.length} sản phẩm</span>
          </div>
          <div className="flex gap-2">
            <button 
              onClick={() => setShowBulkPriceModal(true)}
              className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs rounded-lg transition-all flex items-center gap-1.5"
            >
              <TrendingUp className="w-3.5 h-3.5" /> 📈 Sửa giá hàng loạt
            </button>
            <button 
              onClick={() => setShowBulkModal(true)}
              className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs rounded-lg transition-all flex items-center gap-1.5"
            >
              <Edit3 className="w-3.5 h-3.5" /> Sửa hàng loạt
            </button>
            <button 
              onClick={() => onBulkSelect([])}
              className="px-3 py-1.5 bg-white border border-indigo-200 hover:bg-indigo-100 text-indigo-700 font-medium text-xs rounded-lg transition-all"
            >
              Bỏ chọn
            </button>
          </div>
        </div>
      )}

      {/* Products Table - Desktop Only */}
      <div className="max-md:hidden md:block bg-white rounded-2xl border border-gray-100 shadow-xs overflow-hidden">
        {!productsLoading && products.length === 0 && !serverSearch && (
          <div className="p-8 text-center space-y-3 border-b border-gray-50">
            <p className="text-sm text-gray-500 font-semibold">
              Chưa có dữ liệu trong Kho gốc. Hãy dùng nút "Khởi tạo từ sàn" để lấy dữ liệu.
            </p>
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-50/50 border-b border-gray-100 text-xs font-bold text-gray-500 uppercase tracking-wider">
                <th className="p-4 w-12 text-center">
                  <input 
                    type="checkbox" 
                    checked={allFilteredSelected}
                    onChange={handleSelectAll}
                    className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 w-4 h-4 cursor-pointer"
                  />
                </th>
                <th className="p-4">Sản phẩm</th>
                <th className="p-4">SKU / Phân loại</th>
                <th className="p-4">
                  <button
                    type="button"
                    onClick={() => handleToggleSort('stock')}
                    className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-indigo-600 transition-colors"
                    title="Sắp xếp theo tồn kho"
                  >
                    Tồn Kho
                    {sortField === 'stock' && sortOrder === 'asc' ? (
                      <ArrowUp className="w-3.5 h-3.5 text-indigo-600" />
                    ) : sortField === 'stock' && sortOrder === 'desc' ? (
                      <ArrowDown className="w-3.5 h-3.5 text-indigo-600" />
                    ) : (
                      <ArrowUpDown className="w-3.5 h-3.5 text-gray-400" />
                    )}
                  </button>
                </th>
                <th className="p-4 text-right">Giá Nhập</th>
                <th className="p-4 text-right">
                  <button
                    type="button"
                    onClick={() => handleToggleSort('sellingPrice')}
                    className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-indigo-600 transition-colors ml-auto"
                    title="Sắp xếp theo giá bán"
                  >
                    Giá Bán
                    {sortField === 'sellingPrice' && sortOrder === 'asc' ? (
                      <ArrowUp className="w-3.5 h-3.5 text-indigo-600" />
                    ) : sortField === 'sellingPrice' && sortOrder === 'desc' ? (
                      <ArrowDown className="w-3.5 h-3.5 text-indigo-600" />
                    ) : (
                      <ArrowUpDown className="w-3.5 h-3.5 text-gray-400" />
                    )}
                  </button>
                </th>
                <th className="p-4">Đăng Kênh</th>
                <th className="p-4 text-center">Thao tác</th>
              </tr>
            </thead>
            <tbody ref={desktopRange.anchorRef as React.Ref<HTMLTableSectionElement>} className="divide-y divide-gray-50 text-sm">
              {displayGroups.length === 0 ? (
                <tr>
                  <td colSpan={8} className="p-16 text-center">
                    <p className="text-sm font-semibold text-gray-400 tracking-wide">
                      {productsLoading
                        ? 'Đang tải...'
                          : 'Không tìm thấy sản phẩm'}
                    </p>
                  </td>
                </tr>
              ) : (
                <>
                {desktopRange.top > 0 && (
                  <tr aria-hidden="true">
                    <td colSpan={8} style={{ height: desktopRange.top, padding: 0, border: 0, lineHeight: 0 }} />
                  </tr>
                )}
                {desktopGroups.flatMap((group) => {
                  const prod = group.representative;
                  const parentShopeeItemId = resolveShopeeItemId(prod, group.variants);
                  const priceLabel = formatPriceRange(group.minSellingPrice, group.maxSellingPrice);
                  const estimatedProfit = estimatedProfitById.get(prod.id) ?? 0;
                  const isExpanded = expandedParentIds.has(group.groupId);
                  const rows: React.ReactNode[] = [];

                  rows.push(
                    <tr
                      key={group.groupId}
                      className="hover:bg-gray-50/50 transition-colors cursor-pointer"
                      onClick={(e) => {
                        const tag = (e.target as HTMLElement).tagName;
                        if (tag === 'INPUT' || tag === 'BUTTON' || tag === 'A' || (e.target as HTMLElement).closest('button, input, a')) return;
                        if (group.hasVariants) {
                          toggleParentExpand(group.groupId);
                          return;
                        }
                        openProductDetail(prod);
                      }}
                    >
                      <td className="p-4 text-center">
                        <input
                          type="checkbox"
                          checked={isGroupSelected(group)}
                          onChange={() => handleToggleSelectGroup(group)}
                          className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 w-4 h-4 cursor-pointer"
                        />
                      </td>
                      <td className="p-4 max-w-xs">
                        <div className="flex items-center gap-2">
                          {group.hasVariants ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleParentExpand(group.groupId);
                              }}
                              className="w-7 h-7 flex items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 hover:text-indigo-700 font-black text-sm shrink-0"
                              title={isExpanded ? 'Thu gọn phân loại' : 'Mở phân loại'}
                            >
                              {isExpanded ? '▼' : '>>'}
                            </button>
                          ) : (
                            <span className="w-7 shrink-0" />
                          )}
                          {(prod.avatarUrl || prod.imageUrl) ? (
                            <img
                              src={prod.avatarUrl || prod.imageUrl}
                              alt={group.displayTitle}
                              className="w-11 h-11 rounded-lg object-cover border border-gray-100 shrink-0 cursor-zoom-in hover:opacity-90 transition-opacity"
                              referrerPolicy="no-referrer"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedImage(prod.avatarUrl || prod.imageUrl || null);
                              }}
                              title="Nhấn để phóng to"
                            />
                          ) : (
                            <div className="w-11 h-11 rounded-lg bg-gray-100 text-gray-400 flex items-center justify-center text-xs font-bold shrink-0">SP</div>
                          )}
                          <div className="space-y-0.5 min-w-0">
                            <button
                              onClick={(e) => { e.stopPropagation(); openProductDetail(prod); }}
                              className="font-bold text-gray-900 hover:text-blue-600 transition-colors text-left line-clamp-1 block text-sm"
                            >
                              {group.displayTitle}
                            </button>
                            {!isJunkCategoryLabel(prod.category) && (
                              <span className="text-[11px] text-gray-400 px-1.5 py-0.2 bg-gray-100 rounded">
                                {prod.category}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="p-4">
                        {group.hasVariants ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-100">
                            {group.variantCount} phân loại
                          </span>
                        ) : (
                          <span className="font-mono text-xs text-gray-600 font-semibold">{prod.sku}</span>
                        )}
                      </td>
                      <td className="p-4">
                        <div className="flex items-center gap-2">
                          {group.hasVariants ? (
                            <span className="font-mono text-xs font-semibold text-gray-800 px-1.5 py-1 bg-gray-50 rounded border border-gray-100">
                              {group.totalStock}
                            </span>
                          ) : (
                            <InlineCommitInput
                              kind="integer"
                              value={prod.stock}
                              onClick={(e) => e.stopPropagation()}
                              onCommit={(stock) => commitInlineField(prod, { stock })}
                              className="w-16 px-1.5 py-1 text-center bg-gray-50 hover:bg-gray-100 focus:bg-white rounded border border-gray-100 outline-none text-xs focus:border-blue-500 font-mono"
                            />
                          )}
                          {group.totalStock === 0 && <span className="w-2 h-2 bg-rose-500 rounded-full" title="Hết hàng"></span>}
                          {group.totalStock > 0 && group.totalStock <= 10 && <span className="w-2 h-2 bg-amber-500 rounded-full" title="Sắp hết hàng"></span>}
                        </div>
                      </td>
                      <td className="p-4 text-right font-mono font-medium text-gray-600">
                        {group.hasVariants ? (
                          <span className="text-xs text-gray-500">
                            {prod.importPrice.toLocaleString('vi-VN')} đ
                          </span>
                        ) : (
                          <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                            <InlineCommitInput
                              kind="vnd"
                              value={Math.max(0, Number(prod.importPrice) || 0)}
                              onCommit={(importPrice) => commitInlineField(prod, { importPrice })}
                              onClick={(e) => e.stopPropagation()}
                              className="w-28 px-1.5 py-1 text-right bg-gray-50 hover:bg-gray-100 focus:bg-white rounded border border-gray-100 outline-none text-xs focus:border-blue-500 font-mono"
                              title="Giá nhập"
                            />
                            <span className="text-[10px] text-gray-400">đ</span>
                          </div>
                        )}
                      </td>
                      <td className="p-4 text-right font-mono font-bold text-gray-900">
                        {group.hasVariants ? (
                          <>
                            <div className="text-xs font-bold text-gray-900">{priceLabel}</div>
                            <div className={`text-[10px] flex items-center justify-end gap-0.5 mt-0.5 ${estimatedProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                              <TrendingUp className="w-3 h-3" /> Lãi: {estimatedProfit.toLocaleString('vi-VN')}đ
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="flex items-center justify-end gap-1.5">
                              <InlineCommitInput
                                kind="vnd"
                                value={prod.sellingPrice}
                                onClick={(e) => e.stopPropagation()}
                                onCommit={(sellingPrice) => commitInlineField(prod, { sellingPrice })}
                                className="w-28 px-1.5 py-1 text-right bg-gray-50 hover:bg-gray-100 focus:bg-white rounded border border-gray-100 outline-none text-xs focus:border-blue-500 font-bold font-mono"
                                title="Giá bán"
                              />
                              <span className="text-[10px] text-gray-400">đ</span>
                            </div>
                            <div className={`text-[10px] flex items-center justify-end gap-0.5 mt-0.5 ${estimatedProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                              <TrendingUp className="w-3 h-3" /> Lãi: {estimatedProfit.toLocaleString('vi-VN')}đ
                            </div>
                          </>
                        )}
                      </td>
                      <td className="p-4">
                        <div className="flex gap-1">
                          <span className={`inline-flex items-center text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded ${
                            prod.channels.includes('shopee') ? 'bg-orange-50 text-orange-600 border border-orange-100' : 'bg-gray-100 text-gray-400'
                          }`}>
                            Shopee
                          </span>
                          <span className={`inline-flex items-center text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded ${
                            prod.channels.includes('tiktok') ? 'bg-zinc-950 text-white' : 'bg-gray-100 text-gray-400'
                          }`}>
                            TikTok
                          </span>
                        </div>
                      </td>
                      <td className="p-4 text-center whitespace-nowrap">
                        <div className="flex items-center justify-center gap-1 flex-nowrap">
                          <ShopeeSellerEditLink itemId={parentShopeeItemId} iconClassName="w-4 h-4" />
                          <button
                            onClick={(e) => { e.stopPropagation(); openProductDetail(prod); }}
                            className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-all shrink-0"
                            title="Sửa sản phẩm"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          {group.hasVariants && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleSaveAllVariants(group.groupId, group.variants);
                              }}
                              disabled={savingAllVariantsParentId === group.groupId}
                              className="p-1.5 text-gray-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-all disabled:opacity-60"
                              title="Lưu toàn bộ phân loại"
                              aria-label="Lưu toàn bộ"
                            >
                              {savingAllVariantsParentId === group.groupId ? (
                                <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                              ) : (
                                <Save className="w-4 h-4" />
                              )}
                            </button>
                          )}
                          {!group.hasVariants && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleSaveImportPrice(prod);
                              }}
                              disabled={savingImportPriceId === prod.id}
                              className="p-1.5 text-gray-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-all disabled:opacity-60"
                              title="Lưu giá nhập"
                            >
                              <Save className={`w-4 h-4 ${savingImportPriceId === prod.id ? 'animate-pulse text-emerald-600' : ''}`} />
                            </button>
                          )}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleQuickSyncShopee(prod.id);
                            }}
                            disabled={syncingProductId === prod.id}
                            className="p-1.5 text-gray-400 hover:text-orange-600 hover:bg-orange-50 rounded-lg transition-all disabled:opacity-60"
                            title="Cập nhật / Đồng bộ lên Shopee"
                          >
                            <RefreshCw className={`w-4 h-4 ${syncingProductId === prod.id ? 'animate-spin text-orange-600' : ''}`} />
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              const variantCount = Math.max(prod.children?.length ?? 0, prod.children_models?.length ?? 0);
                              void deleteInventoryRow(prod.id, { parentId: null, expectedSku: String(prod.sku ?? ''), variantCount },
                                `sản phẩm "${prod.title}"${variantCount ? ` và ${variantCount} phân loại đi kèm` : ''}`);
                            }}
                            className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-all"
                            title="Xóa sản phẩm"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );

                  if (group.hasVariants && isExpanded) {
                    for (const child of group.variants) {
                      rows.push(
                        <tr key={`${group.groupId}-${child.id}`} className="bg-slate-50/80 hover:bg-slate-100/80">
                          <td className="p-3 pl-4 text-center">
                            <input
                              type="checkbox"
                              checked={selectedIds.includes(child.id)}
                              onChange={() => {
                                if (selectedIds.includes(child.id)) {
                                  onBulkSelect(selectedIds.filter((id) => id !== child.id));
                                } else {
                                  onBulkSelect([...selectedIds, child.id]);
                                }
                              }}
                              className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 w-4 h-4 cursor-pointer"
                            />
                          </td>
                          <td className="p-3 pl-12 max-w-xs">
                            <div className="flex items-center gap-2 border-l-2 border-indigo-200 pl-3">
                              {(child.avatarUrl || child.imageUrl) ? (
                                <img
                                  src={child.avatarUrl || child.imageUrl}
                                  alt={child.modelName || child.title}
                                  className="w-8 h-8 rounded-md object-cover border border-gray-100 shrink-0 cursor-zoom-in hover:opacity-90 transition-opacity"
                                  referrerPolicy="no-referrer"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedImage(child.avatarUrl || child.imageUrl || null);
                                  }}
                                  title="Nhấn để phóng to"
                                />
                              ) : (
                                <div className="w-8 h-8 rounded-md bg-indigo-50 text-indigo-400 flex items-center justify-center text-[10px] font-bold shrink-0">SK</div>
                              )}
                              <div className="min-w-0">
                                <button
                                  type="button"
                                  onClick={() => openProductDetail(child)}
                                  className="text-xs font-semibold text-gray-800 hover:text-blue-600 line-clamp-1 text-left"
                                >
                                  {child.modelName || child.title}
                                </button>
                              </div>
                            </div>
                          </td>
                          <td className="p-3">
                            <div className="space-y-0.5">
                              <input
                                type="text"
                                value={child.sku || ''}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => onUpdateProduct({ ...child, sku: e.target.value })}
                                className="w-full max-w-[140px] px-1.5 py-1 font-mono text-xs text-indigo-700 font-semibold bg-white hover:bg-indigo-50/50 focus:bg-white rounded border border-indigo-100 outline-none focus:border-indigo-400"
                                title="Sửa SKU"
                              />
                              {child.modelName && (
                                <span className="text-[10px] text-gray-400 block">{child.modelName}</span>
                              )}
                            </div>
                          </td>
                          <td className="p-3">
                            <InlineCommitInput
                              kind="integer"
                              value={child.stock}
                              onCommit={(stock) => commitInlineField(child, { stock })}
                              className="w-16 px-1.5 py-1 text-center bg-white hover:bg-gray-50 focus:bg-white rounded border border-gray-200 outline-none text-xs focus:border-blue-500 font-mono"
                            />
                          </td>
                          <td className="p-3 text-right">
                            <div className="flex items-center justify-end gap-1">
                              <InlineCommitInput
                                kind="vnd"
                                value={Math.max(0, Number(child.importPrice) || 0)}
                                onCommit={(importPrice) => commitInlineField(child, { importPrice })}
                                className="w-28 px-1.5 py-1 text-right bg-white hover:bg-gray-50 focus:bg-white rounded border border-gray-200 outline-none text-xs focus:border-blue-500 font-mono"
                                title="Giá nhập"
                              />
                              <span className="text-[10px] text-gray-400">đ</span>
                            </div>
                          </td>
                          <td className="p-3 text-right">
                            {(() => {
                              const childProfit = estimatedProfitById.get(child.id) ?? 0;
                              return (
                                <>
                                  <div className="flex items-center justify-end gap-1">
                                    <InlineCommitInput
                                      kind="vnd"
                                      value={child.sellingPrice}
                                      onCommit={(sellingPrice) => commitInlineField(child, { sellingPrice })}
                                      className="w-28 px-1.5 py-1 text-right bg-white rounded border border-gray-200 outline-none text-xs focus:border-blue-500 font-bold font-mono"
                                      title="Giá bán"
                                    />
                                    <span className="text-[10px] text-gray-400">đ</span>
                                  </div>
                                  <div className={`text-[10px] flex items-center justify-end gap-0.5 mt-0.5 ${childProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                                    <TrendingUp className="w-3 h-3" /> Lãi: {childProfit.toLocaleString('vi-VN')}đ
                                  </div>
                                </>
                              );
                            })()}
                          </td>
                          <td className="p-3">
                            <span className="inline-flex items-center text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-orange-50 text-orange-600 border border-orange-100">
                              Shopee
                            </span>
                          </td>
                          <td className="p-3 text-center whitespace-nowrap">
                            <div className="flex items-center justify-center gap-1 flex-nowrap">
                              <ShopeeSellerEditLink itemId={resolveShopeeItemId(child, [prod])} iconClassName="w-3.5 h-3.5" />
                              <button
                                onClick={() => openProductDetail(child)}
                                className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-all shrink-0"
                                title="Sửa phân loại"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => void handleSaveImportPrice(child)}
                                disabled={savingImportPriceId === child.id}
                                className="p-1.5 text-gray-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-all disabled:opacity-60"
                                title="Lưu phân loại (SKU / giá nhập)"
                              >
                                <Save className={`w-3.5 h-3.5 ${savingImportPriceId === child.id ? 'animate-pulse text-emerald-600' : ''}`} />
                              </button>
                              <button
                                onClick={() => void handleQuickSyncShopee(child.id)}
                                disabled={syncingProductId === child.id}
                                className="p-1.5 text-gray-400 hover:text-orange-600 hover:bg-orange-50 rounded-lg transition-all disabled:opacity-60"
                                title="Cập nhật / Đồng bộ lên Shopee"
                              >
                                <RefreshCw className={`w-3.5 h-3.5 ${syncingProductId === child.id ? 'animate-spin text-orange-600' : ''}`} />
                              </button>
                              <button
                                onClick={() => {
                                  const nested = !!(prod.children?.length || prod.children_models?.length);
                                  const removesParent = nested && [prod.children, prod.children_models].every((list) =>
                                    !list?.length || (list.length === 1 && String(list[0].id).trim() === String(child.id).trim()));
                                  void deleteInventoryRow(child.id, {
                                    parentId: nested ? prod.id : null, expectedSku: String(child.sku ?? ''), removesParent,
                                  }, `phân loại "${child.modelName || child.sku}"${removesParent ? ' và sản phẩm cha không còn phân loại' : ''}`);
                                }}
                                className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-all"
                                title="Xóa phân loại"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    }
                  }

                  return rows;
                })}
                {desktopRange.bottom > 0 && (
                  <tr aria-hidden="true">
                    <td colSpan={8} style={{ height: desktopRange.bottom, padding: 0, border: 0, lineHeight: 0 }} />
                  </tr>
                )}
                </>
              )}
            </tbody>
          </table>
        </div>
        {(productsMeta?.total != null && productsMeta.total > 0) && (
          <div className="px-4 py-3 bg-gray-50/80 border-t border-gray-100 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-600">
            <span>
              Trang <b>{productsMeta.page}</b>/{productsMeta.totalPages} — hiển thị {products.length}/{productsMeta.total} sản phẩm mẹ
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={productsLoading || productsMeta.page <= 1}
                onClick={() => onRefreshProducts?.({ page: productsMeta.page - 1, append: false, search: serverSearch, sortBy: sortField ?? '', order: sortOrder ?? '' })}
                className="px-3 py-1.5 rounded-lg border border-gray-200 bg-white disabled:opacity-40 font-semibold"
              >
                Trang trước
              </button>
              <button
                type="button"
                disabled={productsLoading || !productsMeta.hasMore}
                onClick={() => onRefreshProducts?.({ page: productsMeta.page + 1, append: false, search: serverSearch, sortBy: sortField ?? '', order: sortOrder ?? '' })}
                className="px-3 py-1.5 rounded-lg border border-gray-200 bg-white disabled:opacity-40 font-semibold"
              >
                Trang sau
              </button>
              {productsMeta.hasMore && (
                <button
                  type="button"
                  disabled={productsLoading}
                  onClick={() => onRefreshProducts?.({ page: productsMeta.page + 1, append: true, search: serverSearch, sortBy: sortField ?? '', order: sortOrder ?? '' })}
                  className="px-3 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-100 font-semibold"
                >
                  Tải thêm
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Products Card List - Mobile-First */}
      <div ref={mobileRange.anchorRef as React.Ref<HTMLDivElement>} className="max-md:block md:hidden">
        {displayGroups.length === 0 ? (
          <div className="bg-white rounded-2xl border border-gray-150 p-16 text-center">
            <p className="text-sm font-semibold text-gray-400 tracking-wide">
              {productsLoading
                ? 'Đang tải...'
                  : 'Không tìm thấy sản phẩm'}
            </p>
          </div>
        ) : (
          <>
          {mobileRange.top > 0 && <div aria-hidden="true" style={{ height: mobileRange.top }} />}
          {mobileGroups.map((group) => {
            const prod = group.representative;
            const isLowStock = group.totalStock > 0 && group.totalStock <= 10;
            const isOutStock = group.totalStock === 0;
            const priceLabel = formatPriceRange(group.minSellingPrice, group.maxSellingPrice);
            const isExpanded = expandedParentIds.has(group.groupId);
            const estimatedProfit = estimatedProfitById.get(prod.id) ?? 0;

            return (
              <div key={group.groupId} className="bg-white rounded-2xl border border-gray-150 p-4 shadow-xs space-y-3 mb-4">
                <div className="flex items-center gap-3">
                  {group.hasVariants && (
                    <button
                      type="button"
                      onClick={() => toggleParentExpand(group.groupId)}
                      className="w-8 h-8 flex items-center justify-center rounded-lg bg-gray-50 text-gray-600 font-black text-sm shrink-0"
                    >
                      {isExpanded ? '▼' : '>>'}
                    </button>
                  )}
                  {(prod.avatarUrl || prod.imageUrl) ? (
                    <img 
                      src={prod.avatarUrl || prod.imageUrl} 
                      alt={group.displayTitle} 
                      className="w-12 h-12 rounded-xl object-cover border border-gray-100 shrink-0 cursor-zoom-in active:opacity-80" 
                      referrerPolicy="no-referrer"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedImage(prod.avatarUrl || prod.imageUrl || null);
                      }}
                      title="Nhấn để phóng to"
                    />
                  ) : (
                    <div className="w-12 h-12 rounded-xl bg-gray-100 text-gray-400 flex items-center justify-center text-xs font-bold shrink-0">
                      SP
                    </div>
                  )}
                  <div className="space-y-0.5 flex-1 min-w-0">
                    <button 
                      onClick={() => openProductDetail(prod)}
                      className="font-black text-slate-900 hover:text-blue-600 transition-colors text-left block text-sm truncate w-full"
                    >
                      {group.displayTitle}
                    </button>
                    {group.hasVariants ? (
                      <span className="text-[10px] font-bold text-indigo-600 block">
                        {group.variantCount} phân loại
                      </span>
                    ) : (
                      <span className="text-[10px] text-gray-400 font-mono font-bold block">
                        SKU: {prod.sku}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => openProductDetail(prod)}
                    className="w-9 h-9 flex items-center justify-center rounded-xl bg-blue-50 text-blue-600 hover:bg-blue-100 border border-blue-100 shrink-0 transition-all"
                    title="Sửa sản phẩm"
                    aria-label="Sửa sản phẩm"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                  {group.hasVariants && (
                    <button
                      type="button"
                      onClick={() => void handleSaveAllVariants(group.groupId, group.variants)}
                      disabled={savingAllVariantsParentId === group.groupId}
                      className="w-9 h-9 flex items-center justify-center rounded-xl bg-emerald-50 text-emerald-600 hover:bg-emerald-100 border border-emerald-100 shrink-0 transition-all disabled:opacity-60"
                      title="Lưu toàn bộ phân loại"
                      aria-label="Lưu toàn bộ"
                    >
                      {savingAllVariantsParentId === group.groupId ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Save className="w-4 h-4" />
                      )}
                    </button>
                  )}
                </div>

                {group.hasVariants && isExpanded && (
                  <div className="space-y-2 border-t border-gray-50 pt-2">
                    {group.variants.map((child) => {
                      const childProfit = estimatedProfitById.get(child.id) ?? 0;
                      return (
                      <div key={child.id} className="flex items-center gap-2 bg-slate-50 rounded-xl p-2.5">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-semibold text-gray-800 truncate">{child.modelName || child.title}</p>
                          <p className="text-[10px] font-mono text-indigo-600 flex items-center gap-1">
                            <span className="shrink-0">SKU:</span>
                            <input
                              type="text"
                              value={child.sku || ''}
                              onChange={(e) => onUpdateProduct({ ...child, sku: e.target.value })}
                              className="flex-1 min-w-0 px-1 py-0.5 font-mono text-[10px] text-indigo-700 font-semibold bg-white rounded border border-indigo-100 outline-none focus:border-indigo-400"
                              title="Sửa SKU"
                            />
                          </p>
                          <p className={`text-[10px] font-semibold mt-0.5 ${childProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                            Lãi: {childProfit.toLocaleString('vi-VN')}đ
                          </p>
                          <div className="flex items-center gap-1 mt-1">
                            <InlineCommitInput
                              kind="vnd"
                              value={Math.max(0, Number(child.importPrice) || 0)}
                              onCommit={(importPrice) => commitInlineField(child, { importPrice })}
                              className="w-24 px-1 py-0.5 text-right bg-white rounded border border-gray-200 outline-none text-[10px] focus:border-blue-500 font-mono"
                            />
                            <span className="text-[9px] text-gray-400">đ</span>
                          </div>
                        </div>
                        <span className="text-xs font-mono font-bold text-slate-700">{child.stock}</span>
                        <button
                          type="button"
                          onClick={() => void handleSaveImportPrice(child)}
                          disabled={savingImportPriceId === child.id}
                          className="w-8 h-8 flex items-center justify-center rounded-lg bg-white text-emerald-600 hover:bg-emerald-50 border border-emerald-100 shrink-0 transition-all disabled:opacity-60"
                          title="Lưu phân loại (SKU / giá nhập)"
                          aria-label="Lưu phân loại"
                        >
                          <Save className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openProductDetail(child)}
                          className="w-8 h-8 flex items-center justify-center rounded-lg bg-white text-blue-600 hover:bg-blue-50 border border-blue-100 shrink-0 transition-all"
                          title="Sửa phân loại"
                          aria-label="Sửa phân loại"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      );
                    })}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2 pt-2.5 border-t border-gray-50 text-xs font-semibold">
                  <div>
                    <span className="text-gray-400 text-[9px] block uppercase font-bold tracking-wider">Giá nhập:</span>
                    {group.hasVariants ? (
                      <span className="font-mono font-bold text-gray-700 text-[11px]">
                        {prod.importPrice.toLocaleString('vi-VN')} đ
                      </span>
                    ) : (
                      <div className="flex items-center gap-1 mt-0.5">
                        <InlineCommitInput
                          kind="vnd"
                          value={Math.max(0, Number(prod.importPrice) || 0)}
                          onCommit={(importPrice) => commitInlineField(prod, { importPrice })}
                          className="w-full px-1.5 py-1 text-right bg-gray-50 rounded border border-gray-100 outline-none text-[11px] focus:border-blue-500 font-mono"
                        />
                        <button
                          type="button"
                          onClick={() => void handleSaveImportPrice(prod)}
                          disabled={savingImportPriceId === prod.id}
                          className="p-1 text-emerald-600 hover:bg-emerald-50 rounded disabled:opacity-60 shrink-0"
                          title="Lưu giá nhập"
                        >
                          <Save className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                  <div>
                    <span className="text-gray-400 text-[9px] block uppercase font-bold tracking-wider">Giá bán:</span>
                    <span className="font-mono font-black text-blue-600 text-[11px]">
                      {priceLabel}
                    </span>
                    <span className={`text-[10px] font-semibold mt-0.5 block ${estimatedProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                      Lãi: {estimatedProfit.toLocaleString('vi-VN')}đ
                    </span>
                  </div>
                  <div>
                    <span className="text-gray-400 text-[9px] block uppercase font-bold tracking-wider">Tồn kho:</span>
                    <div className="flex items-center gap-1">
                      <span className={`font-mono font-bold text-[11px] ${isOutStock ? 'text-rose-600 font-black' : isLowStock ? 'text-amber-600 font-black' : 'text-slate-800'}`}>
                        {group.totalStock}
                      </span>
                      {isOutStock && (
                        <span title="Hết hàng"><AlertCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" /></span>
                      )}
                      {isLowStock && (
                        <span title="Sắp hết hàng"><AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" /></span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-end pt-2 border-t border-gray-50">
                  <button 
                    onClick={() => openProductDetail(prod)}
                    className="w-full min-h-11 px-3 py-3 bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold text-xs rounded-xl flex items-center justify-center gap-1 transition-all border border-blue-100"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Xem chi tiết</span>
                  </button>
                </div>
              </div>
            );
          })}
          {mobileRange.bottom > 0 && <div aria-hidden="true" style={{ height: mobileRange.bottom }} />}
          </>
        )}
      </div>

          </>}

      {activeProduct && (
        <ProductDetailModal
          product={activeProduct}
          allProducts={products}
          onClose={() => setActiveProduct(null)}
          onUpdateProduct={onUpdateProduct}
          onSyncItemVariants={onSyncItemVariants}
          onProductsRefresh={handleProductsRefresh}
          systemFees={systemFees}
        />
      )}

      {showBulkPriceModal && (
        <BulkPriceEditModal
          products={products}
          selectedIds={selectedIds}
          onClose={() => setShowBulkPriceModal(false)}
          onApply={handleBulkPriceApply}
        />
      )}

      {showBulkModal && onBulkSave && (
        <BulkEditModal
          products={products}
          selectedIds={selectedIds}
          suppliers={suppliers}
          onClose={() => setShowBulkModal(false)}
          onSave={handleBulkSave}
        />
      )}

      </div>

      <AddProductModal
        open={showAddModal}
        onClose={() => setShowAddModal(false)}
        onAddProduct={onAddProduct}
        onToast={showActionToast}
      />

      {/* Image Zoom Overlay */}
      {selectedImage && (
        <div
          className="fixed inset-0 z-[9999] bg-black/80 flex items-center justify-center p-4"
          onClick={() => setSelectedImage(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Phóng to ảnh sản phẩm"
        >
          <button
            type="button"
            onClick={() => setSelectedImage(null)}
            className="absolute top-4 right-4 z-[10000] w-10 h-10 flex items-center justify-center rounded-full bg-white/15 hover:bg-white/25 text-white transition-colors cursor-pointer"
            aria-label="Đóng"
            title="Đóng"
          >
            <X className="w-6 h-6" />
          </button>
          <img
            src={selectedImage}
            alt="Ảnh sản phẩm phóng to"
            className="max-w-full max-h-[90vh] w-auto h-auto object-contain rounded-lg shadow-2xl"
            style={{ objectFit: 'contain' }}
            referrerPolicy="no-referrer"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      <ImportPriceModal
        open={showImportPriceModal}
        onClose={() => setShowImportPriceModal(false)}
        onBusyChange={setIsImportingPrice}
        onError={(message) => {
          setShowImportPriceModal(false);
          setImportResult({ isOpen: true, type: 'error', message });
        }}
        onImported={({ updatedCount, notFoundCount }) => {
          setShowImportPriceModal(false);
          const message = [
            `Đã cập nhật giá nhập cho ${updatedCount} sản phẩm.`,
            notFoundCount > 0
              ? `${notFoundCount} SKU không tìm thấy trong kho và không được cập nhật.`
              : 'Không có SKU lỗi.',
          ].join('\n');
          setImportResult({ isOpen: true, type: 'success', message });
          void onRefreshProducts?.({ page: 1, append: false, forceRefresh: true });
        }}
      />

      {importResult.isOpen && (
        <div
          className="fixed inset-0 z-[200] bg-black/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="import-result-title"
        >
          <div className="bg-white rounded-3xl max-w-2xl w-full shadow-2xl border border-gray-100 overflow-hidden">
            <div
              className={`p-5 border-b flex items-center justify-between gap-4 ${
                importResult.type === 'error' ? 'bg-red-50 border-red-100' : 'bg-emerald-50 border-emerald-100'
              }`}
            >
              <h3
                id="import-result-title"
                className={`text-base font-black uppercase tracking-wider flex items-center gap-2 ${
                  importResult.type === 'error' ? 'text-red-800' : 'text-emerald-800'
                }`}
              >
                {importResult.type === 'error' ? (
                  <AlertTriangle className="w-5 h-5 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-5 h-5 shrink-0" />
                )}
                {importResult.type === 'error' ? 'Import giá nhập thất bại' : 'Kết quả import giá nhập'}
              </h3>
              <button
                type="button"
                onClick={() => setImportResult({ isOpen: false, message: '', type: '' })}
                className="w-11 h-11 flex items-center justify-center rounded-full bg-white border border-gray-200 hover:bg-gray-100 text-gray-700 cursor-pointer shrink-0"
                aria-label="Đóng"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="p-8">
              <p className="text-lg font-semibold text-gray-800 whitespace-pre-line leading-relaxed">
                {importResult.message}
              </p>
            </div>
            <div className="p-5 border-t border-gray-100 bg-slate-50 flex justify-end">
              <button
                type="button"
                onClick={() => setImportResult({ isOpen: false, message: '', type: '' })}
                className="px-8 py-3 bg-slate-900 hover:bg-slate-800 text-white text-sm font-extrabold rounded-xl cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: INITIALIZE MAIN WAREHOUSE FROM MARKETPLACE */}
      {/* ========================================================================= */}
      {showInitModal && (
        <div className="fixed inset-0 bg-gray-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-lg w-full overflow-hidden shadow-2xl flex flex-col border border-gray-100">
            {/* Header with 'X' close button */}
            <div className="p-5 border-b border-gray-100 flex items-center justify-between bg-orange-50">
              <h3 className="text-sm font-black text-orange-700 uppercase tracking-wider flex items-center gap-2">
                <Store className="w-4 h-4 text-orange-600" />
                <span>Khởi tạo Kho chính từ sàn</span>
              </h3>
              <button
                onClick={() => { if (!isInitializing) setShowInitModal(false); }}
                className="p-1 hover:bg-orange-100 rounded-full transition-all text-orange-500 hover:text-orange-800 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 space-y-5">
              <div className="bg-orange-50/70 border border-orange-200/50 p-4 rounded-xl text-xs text-orange-800 leading-relaxed font-semibold">
                Hệ thống sẽ kết nối tới sàn bạn chọn để lấy dữ liệu sản phẩm và lưu trực tiếp vào Kho gốc.
                Sau khi khởi tạo thành công, bảng Kho gốc sẽ được tải lại ngay mà không cần làm mới trang.
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-700">Chọn sàn khởi tạo</label>
                <div className="relative">
                  <select
                    value={initPlatform}
                    onChange={(e) => setInitPlatform(e.target.value as 'shopee' | 'tiktok')}
                    disabled={isInitializing}
                    className="w-full pl-4 pr-10 py-3 bg-white border border-gray-250 rounded-xl text-xs font-bold text-gray-700 focus:outline-none focus:border-blue-500 cursor-pointer disabled:bg-gray-50"
                  >
                    <option value="shopee">Shopee</option>
                    <option value="tiktok">TikTok</option>
                  </select>
                  <Store className="w-4 h-4 text-gray-400 absolute right-3 top-3.5 pointer-events-none" />
                </div>
              </div>

              {/* Shop Selector */}
              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-700">
                  {`Lựa chọn gian hàng ${initPlatform === 'shopee' ? 'Shopee' : 'TikTok'} nguồn`}
                </label>
                <div className="relative">
                  <select
                    value={initShopId}
                    onChange={(e) => setInitShopId(e.target.value)}
                    disabled={isInitializing}
                    className="w-full pl-4 pr-10 py-3 bg-white border border-gray-250 rounded-xl text-xs font-bold text-gray-700 focus:outline-none focus:border-blue-500 cursor-pointer disabled:bg-gray-50"
                  >
                    {initPlatformShops.map((shop) => (
                      <option key={shop.id} value={shop.id}>
                        {shop.shopName} (Mã shop: {shop.shopId})
                      </option>
                    ))}
                    {initPlatformShops.length === 0 && (
                      <option value="" disabled>{`Chưa có gian hàng ${initPlatform === 'shopee' ? 'Shopee' : 'TikTok'}`}</option>
                    )}
                  </select>
                  <Store className="w-4 h-4 text-gray-400 absolute right-3 top-3.5 pointer-events-none" />
                </div>
              </div>

              {initPlatform === 'tiktok' && (
                <div className="bg-amber-50 border border-amber-200 p-4 rounded-xl text-xs text-amber-800 font-semibold">
                  Tính năng chưa tích hợp API
                </div>
              )}

              {/* Progress Logger during import */}
              {isInitializing && (
                <div className="p-4 bg-slate-950 rounded-2xl text-xs font-mono text-orange-400 space-y-1.5 max-h-40 overflow-y-auto shadow-inner border border-slate-800">
                  <div className="flex items-center gap-2 mb-1.5">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-orange-400" />
                    <span className="font-bold">{`TIẾN TRÌNH KẾT NỐI ${initPlatform.toUpperCase()} API:`}</span>
                  </div>
                  {initProgress.map((p, idx) => (
                    <p key={idx} className="animate-pulse">{p}</p>
                  ))}
                </div>
              )}
            </div>

            {/* Footer Buttons */}
            <div className="p-4 bg-slate-50 border-t border-gray-100 flex justify-end gap-3.5">
              <button
                type="button"
                onClick={() => { if (!isInitializing) setShowInitModal(false); }}
                disabled={isInitializing}
                className="px-5 py-2.5 bg-white hover:bg-gray-100 border border-gray-200 text-gray-700 font-extrabold text-xs rounded-xl transition-all cursor-pointer disabled:opacity-50"
              >
                Thoát
              </button>
              
              <button
                type="button"
                onClick={handleConfirmMarketplaceInit}
                disabled={isInitializing || initPlatform === 'tiktok' || !initShopId}
                className="px-5 py-2.5 bg-orange-600 hover:bg-orange-700 text-white font-extrabold text-xs rounded-xl transition-all shadow-md shadow-orange-500/15 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isInitializing ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Đang khởi tạo...</span>
                  </>
                ) : (
                  <span>Xác nhận khởi tạo</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
