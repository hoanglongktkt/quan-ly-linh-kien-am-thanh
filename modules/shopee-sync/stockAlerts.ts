export const STOCK_ALERT_PAGE_SIZE = 12;
export const STOCK_ALERT_SAMPLE_SIZE = 50;

export type StockAlert = {
  shopId: string;
  itemId: string;
  modelId: string;
  sku: string;
  localStock: number | null;
  shopeeStock: number | null;
  reason?: string;
};

export type StockAlertReport = {
  scanned: number;
  mismatches: number;
  unreadable: number;
  alerts: StockAlert[];
  issues: StockAlert[];
};

export const emptyStockAlertReport = (): StockAlertReport => ({
  scanned: 0, mismatches: 0, unreadable: 0, alerts: [], issues: [],
});

type StockRow = { id?: unknown; stock?: unknown; children?: StockRow[]; children_models?: StockRow[] };
type Listing = { shopId?: unknown; itemId?: unknown; modelId?: unknown; linkedProductId?: unknown; sku?: unknown };

function stockNumber(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function numericId(value: unknown): string {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return '';
  const id = String(value ?? '').trim();
  return /^[1-9]\d*$/.test(id) ? id : '';
}

type ShopeeStockRow = {
  item_id?: unknown;
  model_id?: unknown;
  has_model?: boolean;
  stock_info_v2?: { summary_info?: { total_available_stock?: unknown }; seller_stock?: { stock?: unknown }[] };
  stock_info?: { current_stock?: unknown }[];
  stock?: unknown;
  normal_stock?: unknown;
};

export function readShopeeAvailableStock(row: ShopeeStockRow): number | null {
  // Dùng tồn khả dụng tổng; không lấy kho đầu tiên nếu Shopee trả nhiều kho.
  const v2 = row.stock_info_v2;
  if (v2?.summary_info?.total_available_stock != null) return stockNumber(v2.summary_info.total_available_stock);
  if (v2?.seller_stock?.length) return v2.seller_stock.length === 1 ? stockNumber(v2.seller_stock[0]?.stock) : null;
  if (row.stock_info?.length) return row.stock_info.length === 1 ? stockNumber(row.stock_info[0]?.current_stock) : null;
  return stockNumber(row.stock ?? row.normal_stock);
}

type ReadApi = {
  token: (shopId: string) => Promise<string | null | undefined>;
  items: (shopId: string, token: string, ids: string[]) => Promise<{ error?: unknown; response?: { item_list?: ShopeeStockRow[] } }>;
  models: (shopId: string, token: string, id: string) => Promise<{ error?: unknown; response?: { model?: ShopeeStockRow[]; model_list?: ShopeeStockRow[] } }>;
};

function childrenOf(row: StockRow): StockRow[] {
  return Array.isArray(row.children) && row.children.length ? row.children
    : Array.isArray(row.children_models) ? row.children_models : [];
}

export async function compareStockAlertPage(listings: Listing[], products: StockRow[], api: ReadApi): Promise<StockAlertReport> {
  const result = emptyStockAlertReport();
  result.scanned = listings.length;
  const localById = new Map<string, StockRow | null>();
  for (const product of products) {
    for (const row of [product, ...childrenOf(product)]) {
      const id = String(row.id ?? '').trim();
      if (id) localById.set(id, localById.has(id) ? null : row);
    }
  }
  const byShop = new Map<string, Map<string, StockAlert[]>>();
  for (const listing of listings) {
    const shopId = numericId(listing.shopId);
    const itemId = numericId(listing.itemId);
    const modelId = numericId(listing.modelId);
    const hasInvalidModel = !['', '0'].includes(String(listing.modelId ?? '').trim()) && !modelId;
    const local = localById.get(String(listing.linkedProductId ?? '').trim());
    const localStock = local && childrenOf(local).length === 0 ? stockNumber(local.stock) : null;
    const alert: StockAlert = { shopId, itemId, modelId, localStock, shopeeStock: null, sku: String(listing.sku ?? '').slice(0, 100) };
    if (!shopId || !itemId || hasInvalidModel || localStock === null) {
      result.issues.push({ ...alert, reason: 'Thiếu thông tin liên kết hoặc tồn Kho gốc hợp lệ.' });
      continue;
    }
    if (!byShop.has(shopId)) byShop.set(shopId, new Map());
    const byItem = byShop.get(shopId)!;
    if (!byItem.has(itemId)) byItem.set(itemId, []);
    byItem.get(itemId)!.push(alert);
  }
  for (const [shopId, byItem] of byShop) {
    let token: string | null | undefined;
    let items: ShopeeStockRow[] = [];
    try {
      token = await api.token(shopId);
      if (token) {
        const response = await api.items(shopId, token, [...byItem.keys()]);
        if (!response?.error && Array.isArray(response?.response?.item_list)) items = response.response.item_list;
      }
    } catch {
      // Kết quả thiếu được báo riêng theo dòng, không biến lỗi thành tồn 0.
    }
    for (const [itemId, rows] of byItem) {
      const item = items.find((entry) => numericId(entry?.item_id) === itemId);
      let models: ShopeeStockRow[] = [];
      if (token && item && rows.some((row) => row.modelId)) {
        try {
          const response = await api.models(shopId, token, itemId);
          const list = response?.response?.model ?? response?.response?.model_list;
          if (!response?.error && Array.isArray(list)) models = list;
        } catch {
          // Không dùng tồn của sản phẩm cha thay cho tồn biến thể khi API lỗi.
        }
      }
      for (const row of rows) {
        const remote = row.modelId
          ? models.find((model) => numericId(model?.model_id) === row.modelId)
          : item?.has_model === false ? item : undefined;
        const shopeeStock = remote ? readShopeeAvailableStock(remote) : null;
        if (shopeeStock === null) result.issues.push({ ...row, reason: 'Không đọc được tồn Shopee cho đúng shop, sản phẩm hoặc phân loại.' });
        else if (shopeeStock !== row.localStock) result.alerts.push({ ...row, shopeeStock });
      }
    }
  }
  result.mismatches = result.alerts.length;
  result.unreadable = result.issues.length;
  return result;
}

export function mergeStockAlertReports(previous: StockAlertReport, page: StockAlertReport): StockAlertReport {
  return {
    scanned: previous.scanned + page.scanned,
    mismatches: previous.mismatches + page.mismatches,
    unreadable: previous.unreadable + page.unreadable,
    alerts: [...previous.alerts, ...page.alerts].slice(0, STOCK_ALERT_SAMPLE_SIZE),
    issues: [...previous.issues, ...page.issues].slice(0, STOCK_ALERT_SAMPLE_SIZE),
  };
}
