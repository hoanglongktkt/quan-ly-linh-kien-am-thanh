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
import ProductLinking, { findProductInTree } from './ProductLinking';
import InventoryAudit from './InventoryAudit';
import AddProductModal from './AddProductModal';
import { parseJsonResponse, formatShopeeSyncAlertLines } from '../utils/apiClient';
import { calculateProfitWithSystemFees } from '../utils/profitCalculator';
import { buildShopeeSyncPayload } from '../utils/shopeeSyncPayload';
import { clearInventoryBrowserCache } from '../utils/catalogStorage';
import { useWindowVirtualRange } from '../hooks/useWindowVirtualRange';
import InlineCommitInput from './InlineCommitInput';
import ShopeeStockAlerts from './ShopeeStockAlerts';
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

  // Import giá nhập / xóa kho state
  const [showImportPriceModal, setShowImportPriceModal] = useState(false);
  const [isClearingInventory, setIsClearingInventory] = useState(false);
  const [isImportingPrice, setIsImportingPrice] = useState(false);
  const deletingRef = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const deleteInventoryRow = async (id: string, target: InventoryDeleteTarget, label: string) => {
    if (deletingRef.current || !confirm(`Xóa ${label} khỏi Kho gốc? Liên kết sàn trỏ tới bản ghi bị xóa có thể mất đích.`)) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      await onDeleteProduct(id, target);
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
  const [isSyncingAllStock, setIsSyncingAllStock] = useState(false);
  const [stockPushJob, setStockPushJob] = useState<{
    jobId: string; status: 'queued' | 'running' | 'finished' | 'interrupted';
    sent: number; skipped: number; failed: number; uncertain: number; totalRows?: number; processedRows?: number; notes: string[]; restartAfter?: string;
  } | null>(null);
  const [stockPushReadError, setStockPushReadError] = useState(false);
  // Chỉ hiện bảng kết quả sau khi người dùng bấm đồng bộ; có thể đóng lại
  const [showStockPushPanel, setShowStockPushPanel] = useState(false);
  const stockPushActive = stockPushJob?.status === 'queued' || stockPushJob?.status === 'running';

  useEffect(() => {
    if (isSyncingAllStock) return;
    const token = localStorage.getItem('admin_token');
    if (!token) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      let delay = 15_000;
      try {
        const response = await fetch('/api/sync-stock/jobs/current', {
          signal: controller.signal, cache: 'no-store', headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok) throw new Error('Không đọc được tiến độ.');
        const data = await parseJsonResponse<{ job: typeof stockPushJob }>(response);
        if (!data || !('job' in data)) throw new Error('Phản hồi tiến độ không hợp lệ.');
        if (controller.signal.aborted) return;
        setStockPushJob(data.job);
        setStockPushReadError(false);
        if (data.job?.status === 'queued' || data.job?.status === 'running') delay = 3000;
      } catch {
        if (!controller.signal.aborted) setStockPushReadError(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, delay);
      }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [isSyncingAllStock]);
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

  const handleSyncAllStock = async () => {
    const token = localStorage.getItem('admin_token');
    if (!token) {
      showActionToast('Chưa đăng nhập.');
      return;
    }
    if (isSyncingAllStock || stockPushActive) return;
    const interrupted = stockPushJob?.status === 'interrupted' ? stockPushJob : null;
    if (interrupted) {
      if (Date.parse(interrupted.restartAfter ?? '') > Date.now()) {
        showActionToast('Chưa thể chạy lại. Hãy kiểm tra tồn trên Shopee và đợi hết thời gian khóa.');
        return;
      }
      if (!window.confirm('Lượt trước bị gián đoạn. Chỉ chạy lượt mới sau khi đã kiểm tra tồn trên Shopee. Bạn xác nhận chạy lại?')) return;
    }
    setIsSyncingAllStock(true);
    setShopeeSyncError(null);
    setShowStockPushPanel(true);
    try {
      const response = await fetch('/api/sync-stock/jobs', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(interrupted ? { confirmedJobId: interrupted.jobId } : {}),
      });
      const data = await parseJsonResponse<{ job?: typeof stockPushJob; error?: string }>(response);
      if (data?.job) setStockPushJob(data.job);
      if (response.status !== 202 || !data?.job) {
        throw new Error(data?.error || 'Chưa xác nhận được yêu cầu. Hãy xem trạng thái trước khi thử lại.');
      }
      setStockPushReadError(false);
      showActionToast('Đã nhận yêu cầu đẩy tồn kho. Xem tiến độ ngay bên dưới.', true);
    } catch (err: unknown) {
      setShopeeSyncError([err instanceof Error ? err.message : 'Chưa xác nhận được yêu cầu đẩy tồn kho.']);
    } finally {
      setIsSyncingAllStock(false);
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
      showActionToast(data.message || 'Đã xóa toàn bộ Kho gốc và Mapping.', true);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Xóa toàn bộ kho thất bại.';
      alert(message);
    } finally {
      setIsClearingInventory(false);
    }
  };

  return (
    <div className="space-y-6">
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
          onOpenMasterProduct={async (productId, sku) => {
            let target = findProductInTree(products, productId);
            if (!target && sku) {
              // Sản phẩm không nằm trong trang kho đang tải: tra theo SKU từ server.
              try {
                const token = localStorage.getItem('admin_token');
                const res = await fetch(`/api/products?page=1&pageSize=50&search=${encodeURIComponent(sku)}`, {
                  cache: 'no-store',
                  headers: token ? { Authorization: `Bearer ${token}` } : {},
                });
                const data = await res.json();
                const rows: Product[] = Array.isArray(data) ? data : Array.isArray(data?.products) ? data.products : [];
                target = findProductInTree(rows, productId);
              } catch (err) {
                console.warn('[ProductList] Không tải được sản phẩm kho:', err);
              }
            }
            if (!target) {
              alert('Không tìm thấy sản phẩm này trong kho hệ thống.');
              return;
            }
            setSubTab('warehouse');
            setActiveProduct(target);
          }}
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
              <ShopeeStockAlerts onSyncNow={handleSyncAllStock} syncNowBusy={isSyncingAllStock || stockPushActive} />
            </div>
          </div>
          {showStockPushPanel && (stockPushJob || stockPushReadError) && (
            <div role="status" className="relative rounded-xl border border-slate-200 bg-white px-4 py-3 pr-10 text-sm text-slate-700">
              {!stockPushActive && !isSyncingAllStock && (
                <button
                  type="button"
                  onClick={() => setShowStockPushPanel(false)}
                  aria-label="Đóng thông báo"
                  className="absolute right-3 top-2 text-lg leading-none text-slate-400 hover:text-slate-700 cursor-pointer"
                >×</button>
              )}
              {stockPushJob && (
                <>
                  <p><strong>Đẩy tồn lên Shopee: </strong>
                    {stockPushJob.status === 'queued' ? 'Đang chờ chạy' : stockPushJob.status === 'running' ? 'Đang xử lý' :
                      stockPushJob.status === 'interrupted' ? 'Đã gián đoạn — kiểm tra tồn Shopee trước khi chạy lại' :
                      stockPushJob.failed || stockPushJob.skipped ? 'Đã kết thúc, có dòng lỗi hoặc bỏ qua' : 'Đã kết thúc'}
                  </p>
                  <p>Shopee đã xác nhận {stockPushJob.sent}{Number.isSafeInteger(stockPushJob.totalRows) && stockPushJob.totalRows > 0 ? ` / ${stockPushJob.totalRows}` : ''} dòng · Đã xử lý {stockPushJob.processedRows ?? 0} · Bỏ qua {stockPushJob.skipped} · Lỗi {stockPushJob.failed} · Chưa xác định {stockPushJob.uncertain}</p>
                  {!!stockPushJob.notes?.length && (
                    <ul className="mt-1 max-h-28 list-disc overflow-auto pl-5">
                      {stockPushJob.notes.map((note, index) => <li key={index}>{note}</li>)}
                    </ul>
                  )}
                </>
              )}
              {stockPushReadError && <p>Chưa đọc được tiến độ mới. Hệ thống sẽ tự kiểm tra lại.</p>}
            </div>
          )}

          <>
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
              Chưa có dữ liệu trong Kho gốc. Hãy thêm sản phẩm hoặc dùng nút "Tải sản phẩm từ sàn" / "Khởi tạo về Kho" tại tab "Liên kết sản phẩm".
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

          </>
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

    </div>
  );
}
