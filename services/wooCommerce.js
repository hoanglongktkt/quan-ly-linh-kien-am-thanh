/**
 * WooCommerce REST API Service
 * Handles: fetch orders, publish product, update stock/price
 */
import crypto from "crypto";

/**
 * Build Basic Auth header for WooCommerce REST API v3.
 * Uses Consumer Key (ck_...) as username, Consumer Secret (cs_...) as password.
 */
export function buildWooAuthHeader(consumerKey, consumerSecret) {
  return "Basic " + Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64");
}

/**
 * Build WooCommerce REST API URL with query params.
 */
function buildWooUrl(baseUrl, endpoint, params = {}) {
  const base = String(baseUrl).replace(/\/$/, "");
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  }
  const qsStr = qs.toString() ? `?${qs.toString()}` : "";
  return `${base}/wp-json/wc/v3/${endpoint}${qsStr}`;
}

/**
 * Generic WooCommerce REST API request.
 */
async function wooFetch(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { ok: res.ok, status: res.status, data: json, headers: res.headers };
  } catch (e) {
    if (e?.name === "AbortError") {
      throw new Error(`WooCommerce API timeout (>${timeoutMs}ms)`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ─── ORDERS ─────────────────────────────────────────────────────────────────

/**
 * WooCommerce order status → internal order status mapping.
 */
function mapWooOrderStatus(wooStatus) {
  const s = String(wooStatus || "").toLowerCase();
  const map = {
    "pending": "pending_confirm",
    "on-hold": "pending_confirm",
    "processing": "pending_pack",
    "completed": "completed",
    "cancelled": "cancelled",
    "refunded": "return_pending",
    "failed": "failed",
    "any": "pending_confirm",
  };
  return map[s] || "pending_confirm";
}

/**
 * Map WooCommerce order line item → internal line item structure.
 */
function mapWooLineItem(item) {
  return {
    productId: String(item.product_id || ""),
    name: item.name || "",
    productTitle: item.name || "",
    modelName: item.name || "",
    quantity: Number(item.quantity || 0),
    price: Number(item.price || item.subtotal / (item.quantity || 1) || 0),
    total: Number(item.total || 0),
    sku: item.sku || "",
    productImage: item.image?.src || item.image_url || "",
  };
}

/**
 * Convert a WooCommerce order object → internal order structure.
 *
 * Mapping từ WooCommerce REST API v3 → Schema Database nội bộ.
 * Đảm bảo TẤT CẢ trường bắt buộc của OrderSchema (mongoStore.ts) đều có mặt.
 */
export function mapWooOrderToInternal(wooOrder, shopConfig) {
  // WooCommerce REST API v3 trả billing/shipping trực tiếp (không phải billing_address)
  const billing = wooOrder.billing || {};
  const shipping = wooOrder.shipping || {};

  // ── Nguồn gốc: BẮT BUỘC ───────────────────────────────────────────────────
  const source = "woocommerce";
  const channel = "woocommerce";

  // ── Mã đơn hàng ───────────────────────────────────────────────────────────
  // _id trong MongoDB phải là String. Dùng String() để cover cả trường hợp id=0
  const wooOrderIdRaw = wooOrder.id != null ? String(wooOrder.id) : "";
  const wooOrderId = wooOrderIdRaw.trim() || String(wooOrder.number || "").trim();
  const id = `woo-${wooOrderId}`;
  const orderSn = `WOO-${wooOrder.number || wooOrderId}`;

  // ── Trạng thái: map từ wooStatus sang internal status ───────────────────────
  const internalStatus = mapWooOrderStatus(wooOrder.status);
  const wooStatus = String(wooOrder.status || "").trim();

  // ── Thông tin khách hàng (BẮT BUỘC) ────────────────────────────────────────
  // Tên: gộp first_name + last_name (billing ưu tiên, shipping fallback)
  const customerName =
    [billing.first_name, billing.last_name].filter(Boolean).join(" ").trim() ||
    [shipping.first_name, shipping.last_name].filter(Boolean).join(" ").trim() ||
    "Khách WooCommerce";

  const customerPhone = String(billing.phone || shipping.phone || "").trim();
  const customerEmail = String(billing.email || "").trim();

  const shippingAddressStr = [
    shipping.address_1,
    shipping.address_2,
    shipping.city,
    shipping.state,
    shipping.postcode,
    shipping.country,
  ].filter(Boolean).join(", ");
  const billingAddressStr = [
    billing.address_1,
    billing.address_2,
    billing.city,
    billing.state,
    billing.postcode,
    billing.country,
  ].filter(Boolean).join(", ");
  const customerAddress = shippingAddressStr || billingAddressStr || "";

  // ── Danh sách sản phẩm (Line Items) ────────────────────────────────────────
  const rawLineItems = Array.isArray(wooOrder.line_items) ? wooOrder.line_items : [];
  const lineItems = rawLineItems.map(mapWooLineItem);

  // ── Tổng tiền ─────────────────────────────────────────────────────────────
  const totalAmount = Number(wooOrder.total || 0);
  const subtotal = Number(wooOrder.subtotal || wooOrder.total || 0);
  const shippingFee = Number(wooOrder.shipping_total || 0);
  const discount = Number(wooOrder.discount_total || 0);

  // ── Shop config ────────────────────────────────────────────────────────────
  const shopIdValue = String(shopConfig.shopId || shopConfig.consumerKey || "").trim();
  const shopNameValue = String(shopConfig.shopName || shopConfig.consumerKey || "WooCommerce").trim();

  // ── Ngày tháng ────────────────────────────────────────────────────────────
  const orderDate = wooOrder.date_created
    ? new Date(wooOrder.date_created).toISOString()
    : new Date().toISOString();
  const dateModified = wooOrder.date_modified
    ? new Date(wooOrder.date_modified).toISOString()
    : orderDate;

  const mappedOrder = {
    // ── Schema fields (MongoDB _id là required) ────────────────────────────
    _id: id,
    id,
    orderSn,
    order_sn: orderSn,
    source,
    channel,

    // ── Shop ─────────────────────────────────────────────────────────────────
    shopId: shopIdValue || null,
    shopName: shopNameValue,

    // ── WooCommerce IDs ───────────────────────────────────────────────────────
    wooOrderId,
    wooOrderNumber: String(wooOrder.number || wooOrderId),

    // ── Status: internal status + raw WooCommerce status ──────────────────────
    status: internalStatus,
    wooStatus,
    // Schema dùng order_status/woo_order_status làm alias — gán tường minh
    order_status: wooStatus,
    woo_order_status: wooStatus,
    // Tránh Shopee-specific field bị ghi đè nhầm
    shopee_order_status: null,

    // ── Khách hàng (BẮT BUỘC — UI dùng trực tiếp) ───────────────────────────
    customerName,
    customerPhone,
    customerEmail,
    customerAddress,

    // ── Địa chỉ đầy đủ ──────────────────────────────────────────────────────
    shippingAddress: shippingAddressStr,
    billingAddress: billingAddressStr,
    billing: {
      first_name: billing.first_name || "",
      last_name: billing.last_name || "",
      phone: billing.phone || "",
      email: billing.email || "",
      address_1: billing.address_1 || "",
      address_2: billing.address_2 || "",
      city: billing.city || "",
      state: billing.state || "",
      postcode: billing.postcode || "",
      country: billing.country || "",
    },
    shipping: {
      first_name: shipping.first_name || "",
      last_name: shipping.last_name || "",
      phone: shipping.phone || "",
      address_1: shipping.address_1 || "",
      address_2: shipping.address_2 || "",
      city: shipping.city || "",
      state: shipping.state || "",
      postcode: shipping.postcode || "",
      country: shipping.country || "",
    },

    // ── Sản phẩm ─────────────────────────────────────────────────────────────
    lineItems,
    items: lineItems,
    itemsCount: lineItems.reduce((s, i) => s + i.quantity, 0),

    // ── Tiền ──────────────────────────────────────────────────────────────────
    totalAmount,
    total: totalAmount,
    revenue: totalAmount,
    subtotal,
    shippingFee,
    discount,
    paymentMethod: wooOrder.payment_method_title || wooOrder.payment_method || "",
    paymentStatus: wooOrder.date_paid ? "paid" : "pending",

    // ── Ngày ──────────────────────────────────────────────────────────────────
    date: orderDate,
    _orderPushCreatedAt: wooOrder.date_created_gmt
      ? String(wooOrder.date_created_gmt).replace(/(?<!Z|[+-]\d{2}:?\d{2})$/i, 'Z')
      : undefined,
    orderDate,
    dateModified,
    createdAt: orderDate,
    updatedAt: dateModified,

    // ── Meta ──────────────────────────────────────────────────────────────────
    currency: wooOrder.currency || "VND",
    currencySymbol: wooOrder.currency_symbol || "₫",
    notes: wooOrder.customer_note || "",
    last_synced_at: new Date().toISOString(),
  };

  return mappedOrder;
}

/**
 * Fetch orders from WooCommerce store.
 * @param {object} shopConfig - { wooUrl, shopId (consumerKey), apiSecret (consumerSecret), shopName }
 * @param {object} opts - { after (ISO date), before, perPage (default 100), page }
 * @returns {Promise<{orders: object[], totalPages: number, totalOrders: number}>}
 */
/**
 * Resolve credentials from shop config.
 * Settings stores: shopId = Consumer Key (ck_...), apiKey = Consumer Secret (cs_...),
 * apiSecret = optional secondary secret.
 */
export function resolveWooCredentials(shopConfig) {
  const wooUrl = String(shopConfig?.wooUrl || "").replace(/\/$/, "");
  const consumerKey = String(shopConfig?.shopId || shopConfig?.consumerKey || "").trim();
  const consumerSecret = String(
    shopConfig?.apiSecret || shopConfig?.apiKey || shopConfig?.consumerSecret || ""
  ).trim();
  return { wooUrl, consumerKey, consumerSecret };
}

export async function fetchWooCommerceOrders(shopConfig, opts = {}) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  const shopName = shopConfig?.shopName || "";

  if (!wooUrl || !consumerKey) {
    throw new Error("Thiếu wooUrl hoặc Consumer Key (shopId) của WooCommerce");
  }
  if (!consumerSecret) {
    throw new Error("Thiếu Consumer Secret (apiKey/apiSecret) của WooCommerce");
  }

  const page = Math.max(1, Number(opts.page || 1));
  const perPage = Math.min(100, Math.max(1, Number(opts.perPage || 100)));

  const params = {
    per_page: perPage,
    page,
    orderby: opts.orderby || "date",
    order: opts.order || "desc",
  };
  if (opts.after) params.after = opts.after;
  if (opts.before) params.before = opts.before;
  if (opts.modifiedAfter) params.modified_after = opts.modifiedAfter;
  if (opts.modifiedBefore) params.modified_before = opts.modifiedBefore;
  if (opts.datesAreGmt != null) params.dates_are_gmt = opts.datesAreGmt;
  if (opts.status) params.status = opts.status;

  const url = buildWooUrl(wooUrl, "orders", params);
  // Prefer Basic Auth; also append query keys as fallback for hosts that strip Authorization
  const authUrl = `${url}${url.includes("?") ? "&" : "?"}consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);

  const result = await wooFetch(authUrl, {
    method: "GET",
    headers: { Authorization: auth },
  });

  if (!result.ok) {
    const errMsg = result.data?.message || result.data?.code || `HTTP ${result.status}`;
    throw new Error(`WooCommerce Orders API lỗi: ${errMsg}`);
  }

  // Never advance the checkpoint for an HTML login/error page with HTTP 200.
  if (!Array.isArray(result.data)) throw new Error("WooCommerce Orders API returned an invalid order list");
  const orders = result.data;
  const headerPages = Number(result.headers?.get("x-wp-totalpages"));
  const headerTotal = Number(result.headers?.get("x-wp-total"));
  const totalPages = headerPages > 0 ? headerPages : orders.length < perPage ? page : page + 1;
  const totalOrders = headerTotal >= orders.length ? headerTotal : orders.length;

  return {
    orders: orders.map((o) => mapWooOrderToInternal(o, { ...shopConfig, shopName, shopId: consumerKey })),
    totalPages,
    totalOrders,
  };
}

// ─── PRODUCT PUBLISHING ─────────────────────────────────────────────────────

/**
 * Build image payload for WooCommerce product.
 */
function buildWooImages(images = []) {
  return images
    .filter((img) => img && (img.src || img.url))
    .map((img, idx) => ({
      src: img.src || img.url,
      position: idx,
      ...(img.name ? { name: img.name } : {}),
    }));
}

/**
 * Build categories payload for WooCommerce product.
 */
function buildWooCategories(categories = []) {
  return categories
    .filter((c) => c && (c.id || c.name))
    .map((c) => ({
      id: c.id ? Number(c.id) : undefined,
      name: c.name,
      ...(c.slug ? { slug: c.slug } : {}),
    }));
}

/**
 * Publish / create a product on WooCommerce.
 * Returns { success, wooProductId, wooUrl, message }
 */
export async function publishProductToWooCommerce(shopConfig, productData) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);

  if (!wooUrl || !consumerKey) {
    return { success: false, message: "Thiếu wooUrl hoặc Consumer Key" };
  }
  if (!consumerSecret) {
    return { success: false, message: "Thiếu Consumer Secret" };
  }

  const {
    name = "Sản phẩm không tên",
    sku = "",
    description = "",
    shortDescription = "",
    regular_price = "",
    sale_price = "",
    stock_quantity = null,
    manage_stock = true,
    stock_status = "instock",
    categories = [],
    images = [],
    weight = "",
    dimensions = {},
    status = "publish",
    attributes = [],
    tags = [],
    virtual = false,
    downloadable = false,
  } = productData;

  const payload = {
    name,
    type: "simple",
    status,
    sku,
    description,
    short_description: shortDescription,
    regular_price: String(regular_price),
    ...(sale_price ? { sale_price: String(sale_price) } : {}),
    stock_quantity: stock_quantity != null ? Math.max(0, Math.round(Number(stock_quantity))) : undefined,
    manage_stock,
    stock_status: stock_quantity === 0 ? "outofstock" : (stock_status || "instock"),
    categories: buildWooCategories(categories),
    images: buildWooImages(images),
    ...(weight ? { weight: String(weight) } : {}),
    ...(dimensions?.length || dimensions?.width || dimensions?.height
      ? {
          dimensions: {
            length: dimensions.length || "",
            width: dimensions.width || "",
            height: dimensions.height || "",
          },
        }
      : {}),
    ...(attributes.length > 0
      ? {
          attributes: attributes.map((a) => ({
            id: a.id ? Number(a.id) : undefined,
            name: a.name,
            options: Array.isArray(a.options) ? a.options : [a.options].filter(Boolean),
            visible: a.visible !== false,
            variation: a.variation || false,
          })),
        }
      : {}),
    ...(tags.length > 0
      ? { tags: tags.map((t) => (typeof t === "string" ? { name: t } : t)) }
      : {}),
    virtual,
    downloadable,
  };

  const baseUrl = buildWooUrl(wooUrl, "products");
  const url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);

  const result = await wooFetch(url, {
    method: "POST",
    headers: { Authorization: auth },
    body: JSON.stringify(payload),
  });

  if (!result.ok) {
    const errMsg = result.data?.message || result.data?.code || `HTTP ${result.status}`;
    return { success: false, message: `WooCommerce từ chối tạo sản phẩm: ${errMsg}` };
  }

  const created = result.data;
  return {
    success: true,
    wooProductId: String(created.id || ""),
    wooProductUrl: created.permalink || `${wooUrl}/?p=${created.id}`,
    message: `Đăng bán WooCommerce thành công (ID: ${created.id})`,
  };
}

/**
 * Update stock & price of an existing WooCommerce product.
 * Returns { success, message }
 */
export async function updateWooProductStockPrice(shopConfig, wooProductId, updateData) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);

  if (!wooUrl || !consumerKey) {
    return { success: false, message: "Thiếu wooUrl hoặc Consumer Key" };
  }
  if (!consumerSecret) {
    return { success: false, message: "Thiếu Consumer Secret" };
  }

  const payload = {};
  if (updateData.regular_price != null) {
    payload.regular_price = String(Math.max(0, Number(updateData.regular_price)));
  }
  if (updateData.sale_price != null) {
    payload.sale_price = String(Math.max(0, Number(updateData.sale_price)));
  }
  if (updateData.stock_quantity != null) {
    payload.stock_quantity = Math.max(0, Math.round(Number(updateData.stock_quantity)));
    payload.manage_stock = true;
    payload.stock_status = payload.stock_quantity === 0 ? "outofstock" : "instock";
  }
  if (updateData.status != null) {
    payload.status = updateData.status;
  }

  const baseUrl = buildWooUrl(wooUrl, `products/${wooProductId}`);
  const url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);

  const result = await wooFetch(url, {
    method: "PUT",
    headers: { Authorization: auth },
    body: JSON.stringify(payload),
  });

  if (!result.ok) {
    const errMsg = result.data?.message || result.data?.code || `HTTP ${result.status}`;
    return { success: false, message: `WooCommerce cập nhật thất bại: ${errMsg}` };
  }

  return { success: true, message: `Cập nhật WooCommerce ID ${wooProductId} thành công` };
}

/**
 * Update WooCommerce order status via REST API.
 * @param {object} shopConfig - { wooUrl, shopId/consumerKey, apiSecret/apiKey }
 * @param {string|number} wooOrderId - WooCommerce order ID
 * @param {string} status - Woo status: completed | on-hold | cancelled | processing | pending
 * @returns {Promise<{success: boolean, message: string, wooStatus?: string}>}
 */
export async function updateWooOrderStatus(shopConfig, wooOrderId, status) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  const orderId = String(wooOrderId || "").trim();
  const nextStatus = String(status || "").trim().toLowerCase();

  if (!wooUrl || !consumerKey) {
    return { success: false, message: "Thiếu wooUrl hoặc Consumer Key" };
  }
  if (!consumerSecret) {
    return { success: false, message: "Thiếu Consumer Secret" };
  }
  if (!orderId) {
    return { success: false, message: "Thiếu WooCommerce order ID" };
  }
  if (!nextStatus) {
    return { success: false, message: "Thiếu trạng thái WooCommerce" };
  }

  const baseUrl = buildWooUrl(wooUrl, `orders/${orderId}`);
  const url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);

  const result = await wooFetch(url, {
    method: "PUT",
    headers: { Authorization: auth },
    body: JSON.stringify({ status: nextStatus }),
  });

  if (!result.ok) {
    const errMsg = result.data?.message || result.data?.code || `HTTP ${result.status}`;
    return { success: false, message: `Cập nhật trạng thái WooCommerce thất bại: ${errMsg}` };
  }

  return {
    success: true,
    wooStatus: result.data?.status || nextStatus,
    message: `Đã cập nhật đơn Woo #${orderId} → ${result.data?.status || nextStatus}`,
  };
}

/**
 * Test WooCommerce connection.
 * Returns { success, storeName, version }
 */
export async function testWooCommerceConnection(shopConfig) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);

  if (!wooUrl || !consumerKey) {
    return { success: false, message: "Thiếu wooUrl hoặc Consumer Key" };
  }
  if (!consumerSecret) {
    return { success: false, message: "Thiếu Consumer Secret" };
  }

  const baseUrl = buildWooUrl(wooUrl, "system_status");
  const url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);

  const result = await wooFetch(url, {
    method: "GET",
    headers: { Authorization: auth },
  });

  if (!result.ok) {
    const errMsg = result.data?.message || result.data?.code || `HTTP ${result.status}`;
    return { success: false, message: `Kết nối thất bại: ${errMsg}` };
  }

  const data = result.data?.environment || {};
  return {
    success: true,
    storeName: data.site_title || data.name || shopConfig.shopName || "",
    version: data.version || "",
    message: `Kết nối thành công (WooCommerce ${data.version || "?"})`,
  };
}

// ─── PRODUCT SYNC (SHOPEE -> WOOCOMMERCE, VARIATIONS & BATCH) ──────────────

/**
 * Compute WooCommerce regular_price (Shopee original/selling) and sale_price (discounted).
 * Default: 25% off, rounded to nearest 1,000 VND.
 */
export function computeWooPrices(shopeePrice, pricingConfig = {}) {
  const rawBase = Math.max(0, Math.round(Number(shopeePrice) || 0));
  const discountPercent = Math.min(99, Math.max(0, Number(pricingConfig.discountPercent ?? 25) || 0));
  const roundUnit = Math.max(1, Math.round(Number(pricingConfig.roundUnit ?? 1000) || 1000));
  const showStrikePrice = pricingConfig.showStrikePrice !== false;

  if (rawBase <= 0) {
    return { regularPrice: "0", salePrice: "" };
  }

  if (discountPercent <= 0) {
    return { regularPrice: String(rawBase), salePrice: "" };
  }

  const rawDiscounted = rawBase * (1 - discountPercent / 100);
  let discounted = Math.round(rawDiscounted / roundUnit) * roundUnit;
  if (discounted <= 0 && rawBase > 0) {
    discounted = Math.max(1, Math.round(rawDiscounted));
  }
  if (discounted >= rawBase) {
    discounted = Math.max(1, Math.round(rawDiscounted));
  }

  if (!showStrikePrice) {
    return { regularPrice: String(discounted), salePrice: "" };
  }

  return {
    regularPrice: String(rawBase),
    salePrice: discounted < rawBase ? String(discounted) : "",
  };
}

function buildAuthWooUrl(wooUrl, endpoint, consumerKey, consumerSecret, params = {}) {
  const baseUrl = buildWooUrl(wooUrl, endpoint, params);
  return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}consumer_key=${encodeURIComponent(consumerKey)}&consumer_secret=${encodeURIComponent(consumerSecret)}`;
}

/**
 * Ensure a WooCommerce category exists by name and return its numeric ID.
 */
export async function ensureWooCategory(shopConfig, categoryName = "Tất cả sản phẩm") {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  if (!wooUrl || !consumerKey || !consumerSecret) {
    throw new Error("Thiếu thông tin kết nối WooCommerce");
  }
  const targetName = String(categoryName || "Tất cả sản phẩm").trim() || "Tất cả sản phẩm";
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);

  const searchUrl = buildAuthWooUrl(wooUrl, "products/categories", consumerKey, consumerSecret, {
    search: targetName,
    per_page: 50,
  });
  const searchRes = await wooFetch(searchUrl, { method: "GET", headers: { Authorization: auth } }, 20000);
  if (searchRes.ok && Array.isArray(searchRes.data)) {
    const exact = searchRes.data.find(
      (c) => String(c?.name || "").trim().toLowerCase() === targetName.toLowerCase(),
    );
    if (exact?.id) return Number(exact.id);
  }

  const createUrl = buildAuthWooUrl(wooUrl, "products/categories", consumerKey, consumerSecret);
  const createRes = await wooFetch(
    createUrl,
    {
      method: "POST",
      headers: { Authorization: auth },
      body: JSON.stringify({ name: targetName }),
    },
    20000,
  );
  if (createRes.ok && createRes.data?.id) {
    return Number(createRes.data.id);
  }
  // If term_exists, WooCommerce returns data.resource_id
  if (createRes.data?.data?.resource_id) {
    return Number(createRes.data.data.resource_id);
  }
  throw new Error(createRes.data?.message || `Không tạo được danh mục "${targetName}" trên WooCommerce`);
}

/**
 * Move all non-draft published/pending/private products on WooCommerce to status="draft".
 */
export async function draftAllWooProducts(shopConfig, opts = {}) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  if (!wooUrl || !consumerKey || !consumerSecret) {
    return { success: false, updatedCount: 0, message: "Thiếu thông tin kết nối WooCommerce" };
  }
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);
  const perPage = Math.min(100, Math.max(10, Number(opts.perPage || 50)));
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;

  let updatedCount = 0;
  let pageGuard = 0;
  const maxPages = 200;

  while (pageGuard < maxPages) {
    pageGuard++;
    // Always fetch page=1 for status=publish because moving them to draft removes them from publish list.
    const listUrl = buildAuthWooUrl(wooUrl, "products", consumerKey, consumerSecret, {
      status: "publish",
      per_page: perPage,
      page: 1,
      _fields: "id,status",
    });
    const listRes = await wooFetch(listUrl, { method: "GET", headers: { Authorization: auth } }, 25000);
    if (!listRes.ok || !Array.isArray(listRes.data)) {
      const errMsg = listRes.data?.message || listRes.data?.code || `HTTP ${listRes.status}`;
      return {
        success: false,
        updatedCount,
        message: `Lỗi lấy danh sách sản phẩm WooCommerce: ${errMsg}`,
      };
    }
    if (listRes.data.length === 0) break;

    const batchUrl = buildAuthWooUrl(wooUrl, "products/batch", consumerKey, consumerSecret);
    const batchPayload = {
      update: listRes.data.map((p) => ({ id: p.id, status: "draft" })),
    };
    const batchRes = await wooFetch(
      batchUrl,
      {
        method: "POST",
        headers: { Authorization: auth },
        body: JSON.stringify(batchPayload),
      },
      30000,
    );
    if (!batchRes.ok) {
      const errMsg = batchRes.data?.message || batchRes.data?.code || `HTTP ${batchRes.status}`;
      return {
        success: false,
        updatedCount,
        message: `Lỗi đưa sản phẩm về Nháp: ${errMsg}`,
      };
    }

    const updatedArr = Array.isArray(batchRes.data?.update) ? batchRes.data.update : listRes.data;
    updatedCount += updatedArr.length;
    onProgress?.({ updatedCount, batchSize: updatedArr.length });
  }

  return {
    success: true,
    updatedCount,
    message:
      updatedCount > 0
        ? `Đã đưa ${updatedCount} sản phẩm cũ trên WooCommerce về Nháp.`
        : "Không còn sản phẩm đang hiển thị (publish) nào trên WooCommerce.",
  };
}

/**
 * Derive WooCommerce variable attributes + per-child option values from internal product + children.
 */
function buildWooVariantAttributes(children) {
  const splitValues = children.map((c) => {
    if (Array.isArray(c.tierLabels) && c.tierLabels.length > 0) {
      return c.tierLabels.map((v) => String(v || "").trim()).filter(Boolean);
    }
    const raw = String(c.modelName || c.title || c.sku || "").trim();
    if (!raw) return ["Mặc định"];
    const parts = raw.split(/\s*[-,|/]\s*/).map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 ? parts.slice(0, 2) : [raw];
  });

  const maxTiers = Math.max(1, ...splitValues.map((arr) => arr.length));
  const tierNames = maxTiers === 1 ? ["Phân loại"] : Array.from({ length: maxTiers }, (_, i) => `Phân loại ${i + 1}`);
  const optionSets = Array.from({ length: maxTiers }, () => new Set());

  const normalizedPerChild = splitValues.map((arr) => {
    const padded = [...arr];
    while (padded.length < maxTiers) padded.push("Mặc định");
    padded.forEach((val, idx) => optionSets[idx].add(val));
    return padded;
  });

  const attributes = tierNames.map((name, idx) => ({
    name,
    visible: true,
    variation: true,
    options: Array.from(optionSets[idx]),
  }));

  return { attributes, tierNames, normalizedPerChild };
}

async function findWooProductBySku(wooUrl, consumerKey, consumerSecret, auth, sku, includeTrash = false) {
  const cleanSku = String(sku || "").trim();
  if (!cleanSku) return null;
  const statuses = includeTrash ? ["any", "trash"] : ["any"];
  for (const status of statuses) {
    const url = buildAuthWooUrl(wooUrl, "products", consumerKey, consumerSecret, {
      sku: cleanSku,
      status,
      per_page: 5,
      _fields: "id,sku,type,status,parent_id",
    });
    const res = await wooFetch(url, { method: "GET", headers: { Authorization: auth } }, 15000);
    if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
      return res.data[0];
    }
  }
  return null;
}

async function releaseConflictingWooSku(wooUrl, consumerKey, consumerSecret, auth, sku, currentParentWooId) {
  const conflict = await findWooProductBySku(wooUrl, consumerKey, consumerSecret, auth, sku, true);
  if (!conflict?.id) return false;
  const conflictId = String(conflict.id);
  const parentId = conflict.parent_id ? String(conflict.parent_id) : "";

  // If it belongs to the same variable product, don't delete — caller can update it
  if (parentId && parentId === String(currentParentWooId)) {
    return { sameParentVariationId: conflictId };
  }

  // If it's a draft or trashed old product/variation, force-delete it to free the SKU
  if (conflict.status === "draft" || conflict.status === "trash") {
    const delEndpoint = parentId
      ? `products/${parentId}/variations/${conflictId}`
      : `products/${conflictId}`;
    const delUrl = buildAuthWooUrl(wooUrl, delEndpoint, consumerKey, consumerSecret, { force: true });
    const delRes = await wooFetch(delUrl, { method: "DELETE", headers: { Authorization: auth } }, 20000);
    if (delRes.ok) return { freed: true };
  }

  // Fallback: clear SKU on conflicting product
  const putEndpoint = parentId
    ? `products/${parentId}/variations/${conflictId}`
    : `products/${conflictId}`;
  const putUrl = buildAuthWooUrl(wooUrl, putEndpoint, consumerKey, consumerSecret);
  const putRes = await wooFetch(
    putUrl,
    { method: "PUT", headers: { Authorization: auth }, body: JSON.stringify({ sku: "" }) },
    20000,
  );
  return putRes.ok ? { freed: true } : false;
}

export const DEFAULT_SHOPEE_DESCRIPTION_FILTER_RULES = [
  {
    name: "Nội quy chung của shop",
    start: "📌 QUY ĐỊNH MUA HÀNG",
    end: "Xin cảm ơn quý khách",
    active: true,
  },
];

/**
 * Xóa các đoạn nội quy nằm giữa câu bắt đầu và câu kết thúc trong mô tả Shopee.
 * Giữ nguyên thông số sản phẩm; lặp tối đa 20 lần mỗi mẫu để tránh vòng lặp vô hạn.
 */
export function cleanShopeeDescription(rawText, rules = DEFAULT_SHOPEE_DESCRIPTION_FILTER_RULES, enabled = true) {
  const input = String(rawText ?? "");
  if (!enabled || !input) return { text: input, removedCount: 0 };
  const activeRules = Array.isArray(rules) ? rules : [];
  let text = input;
  let removedCount = 0;

  for (const rule of activeRules) {
    if (!rule || rule.active === false) continue;
    const start = String(rule.start || "").trim();
    const end = String(rule.end || "").trim();
    if (!start || !end) continue;

    const lowerStart = start.toLowerCase();
    const lowerEnd = end.toLowerCase();
    for (let guard = 0; guard < 20; guard++) {
      const lowerText = text.toLowerCase();
      const startPos = lowerText.indexOf(lowerStart);
      if (startPos < 0) break;
      const endPos = lowerText.indexOf(lowerEnd, startPos + lowerStart.length);
      if (endPos < 0) break;
      text = text.slice(0, startPos) + text.slice(endPos + lowerEnd.length);
      removedCount++;
    }
  }

  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return { text, removedCount };
}

/**
 * Normalize image URL (if transformImageUrl is provided, e.g., proxy with .jpg extension).
 */
function resolveWooImageSrc(rawUrl, transformImageUrl) {
  const clean = String(rawUrl || "").trim();
  if (!/^https?:\/\//i.test(clean)) return "";
  return typeof transformImageUrl === "function" ? transformImageUrl(clean) : clean;
}

/**
 * Download Shopee image in Node.js and upload directly to WordPress Media Library (/wp-json/wp/v2/media)
 * so WordPress never has to fetch remote URLs itself (bypasses cPanel loopback/hotlink/MIME blocks).
 */
async function uploadImagesToWpMedia(shopConfig, imageUrls = []) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  if (!wooUrl || !consumerKey || !consumerSecret || !imageUrls.length) return [];
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);
  const mediaEndpoint = `${String(wooUrl).replace(/\/$/, "")}/wp-json/wp/v2/media`;

  const uploadedIds = [];
  for (let idx = 0; idx < imageUrls.length; idx++) {
    const rawUrl = String(imageUrls[idx] || "").trim();
    if (!/^https?:\/\//i.test(rawUrl)) continue;

    try {
      const candidates = [rawUrl];
      if (/^https:\/\/cf\.shopee\.vn\/file\//i.test(rawUrl)) {
        candidates.push(
          rawUrl.replace(/^https:\/\/cf\.shopee\.vn\/file\//i, "https://down-vn.img.susercontent.com/file/"),
        );
      }

      let imgRes = null;
      for (const cUrl of candidates) {
        const attempt = await fetch(cUrl, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            Accept: "image/jpeg,image/png,image/webp,image/*,*/*;q=0.8",
            Referer: "https://shopee.vn/",
          },
        });
        if (attempt.ok) {
          imgRes = attempt;
          break;
        }
      }
      if (!imgRes) continue;

      const rawCt = String(imgRes.headers.get("content-type") || "image/jpeg").toLowerCase();
      const ct = rawCt.startsWith("image/") ? rawCt.split(";")[0].trim() : "image/jpeg";
      const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
      const buf = Buffer.from(await imgRes.arrayBuffer());
      if (buf.length === 0) continue;

      const uploadRes = await fetch(mediaEndpoint, {
        method: "POST",
        headers: {
          Authorization: auth,
          "Content-Type": ct,
          "Content-Disposition": `attachment; filename="shopee-${Date.now()}-${idx}.${ext}"`,
        },
        body: buf,
      });
      if (!uploadRes.ok) continue;
      const json = await uploadRes.json().catch(() => null);
      if (json?.id) uploadedIds.push(Number(json.id));
    } catch {
      /* skip single failed image */
    }
  }
  return uploadedIds;
}

/**
 * Create or update a product (simple or variable with all variations) on WooCommerce.
 */
export async function upsertShopeeProductToWoo(shopConfig, product, opts = {}) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  if (!wooUrl || !consumerKey || !consumerSecret) {
    return { success: false, message: "Thiếu thông tin kết nối WooCommerce" };
  }
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);
  const pricingConfig = opts.pricingConfig || {};
  const includeImages = opts.includeImages !== false;
  const transformImageUrl = opts.transformImageUrl;
  const categoryIds = Array.isArray(opts.categoryIds) ? opts.categoryIds : [];
  const children = Array.isArray(product?.children) && product.children.length > 0
    ? product.children
    : Array.isArray(product?.children_models) && product.children_models.length > 0
      ? product.children_models
      : [];

  const images = [];
  let uniqueUrls = [];
  if (includeImages) {
    const childUrls = children.flatMap((c) => [c?.imageUrl, c?.avatarUrl]);
    const rawUrls = [
      ...(Array.isArray(product?.images) ? product.images : []),
      product?.imageUrl,
      product?.avatarUrl,
      ...childUrls,
    ]
      .map((u) => (typeof u === "string" ? u.trim() : String(u?.src || u?.url || "").trim()))
      .filter((u) => /^https?:\/\//i.test(u));
    uniqueUrls = [...new Set(rawUrls)].slice(0, 10);
    uniqueUrls.forEach((src, position) => {
      const mapped = resolveWooImageSrc(src, transformImageUrl);
      if (mapped) images.push({ src: mapped, position });
    });
  }

  const cleanedDescription = cleanShopeeDescription(
    String(product?.description || ""),
    pricingConfig.descriptionFilterRules,
    pricingConfig.enableDescriptionFilter !== false,
  ).text;

  const basePayload = {
    name: String(product?.title || product?.name || "Sản phẩm chưa đặt tên").trim(),
    status: product?.status === "draft" ? "draft" : "publish",
    description: cleanedDescription,
    ...(categoryIds.length > 0 ? { categories: categoryIds.map((id) => ({ id: Number(id) })) } : {}),
    ...(images.length > 0 ? { images } : {}),
  };

  let wooId = String(product?.wooId || "").trim();

  if (children.length === 0) {
    // Simple product
    const { regularPrice, salePrice } = computeWooPrices(product?.sellingPrice, pricingConfig);
    const stockQty = Math.max(0, Math.round(Number(product?.stock) || 0));
    const sku = String(product?.sku || "").trim();

    if (!wooId && sku) {
      const existing = await findWooProductBySku(wooUrl, consumerKey, consumerSecret, auth, sku);
      if (existing?.id) wooId = String(existing.id);
    }

    const simplePayload = {
      ...basePayload,
      type: "simple",
      ...(sku ? { sku } : {}),
      regular_price: regularPrice,
      sale_price: salePrice,
      manage_stock: true,
      stock_quantity: stockQty,
      stock_status: stockQty > 0 ? "instock" : "outofstock",
    };

    const endpoint = wooId ? `products/${wooId}` : "products";
    const method = wooId ? "PUT" : "POST";
    const url = buildAuthWooUrl(wooUrl, endpoint, consumerKey, consumerSecret);
    let res = await wooFetch(
      url,
      { method, headers: { Authorization: auth }, body: JSON.stringify(simplePayload) },
      60000,
    );
    if (!res.ok && simplePayload.images?.length) {
      const msg = String(res.data?.message || "");
      if (/image|ảnh|remote|từ xa|upload/i.test(msg)) {
        // Fallback 1: upload images directly via WP Media REST API (/wp-json/wp/v2/media)
        const uploadedIds = await uploadImagesToWpMedia(shopConfig, uniqueUrls);
        if (uploadedIds.length > 0) {
          res = await wooFetch(
            url,
            {
              method,
              headers: { Authorization: auth },
              body: JSON.stringify({
                ...simplePayload,
                images: uploadedIds.map((id, position) => ({ id, position })),
              }),
            },
            60000,
          );
        }
        // Fallback 2: raw Shopee URLs directly
        if (!res.ok) {
          const rawFallbackImages = uniqueUrls
            .slice(0, 10)
            .map((src, position) => ({ src, position }));
          res = await wooFetch(
            url,
            {
              method,
              headers: { Authorization: auth },
              body: JSON.stringify({ ...simplePayload, images: rawFallbackImages }),
            },
            60000,
          );
        }
        // Fallback 3: strip images so product still syncs
        if (!res.ok) {
          const noImgPayload = { ...simplePayload };
          delete noImgPayload.images;
          res = await wooFetch(
            url,
            { method, headers: { Authorization: auth }, body: JSON.stringify(noImgPayload) },
            45000,
          );
        }
      }
    }
    if (!res.ok) {
      const errMsg = res.data?.message || res.data?.code || `HTTP ${res.status}`;
      return { success: false, message: `WooCommerce lỗi (${method} ${endpoint}): ${errMsg}` };
    }
    return {
      success: true,
      wooId: String(res.data.id),
      variationIds: {},
      type: "simple",
    };
  }

  // Variable product
  const { attributes, tierNames, normalizedPerChild } = buildWooVariantAttributes(children);
  const parentSku = String(product?.sku || product?.parentSku || "").trim();
  if (!wooId && parentSku) {
    const existing = await findWooProductBySku(wooUrl, consumerKey, consumerSecret, auth, parentSku);
    if (existing?.id) wooId = String(existing.id);
  }

  const variablePayload = {
    ...basePayload,
    type: "variable",
    ...(parentSku ? { sku: parentSku } : {}),
    attributes,
  };

  const parentEndpoint = wooId ? `products/${wooId}` : "products";
  const parentMethod = wooId ? "PUT" : "POST";
  const parentUrl = buildAuthWooUrl(wooUrl, parentEndpoint, consumerKey, consumerSecret);
  let parentRes = await wooFetch(
    parentUrl,
    { method: parentMethod, headers: { Authorization: auth }, body: JSON.stringify(variablePayload) },
    60000,
  );
  if (!parentRes.ok && variablePayload.images?.length) {
    const msg = String(parentRes.data?.message || "");
    if (/image|ảnh|remote|từ xa|upload/i.test(msg)) {
      const uploadedIds = await uploadImagesToWpMedia(shopConfig, uniqueUrls);
      if (uploadedIds.length > 0) {
        parentRes = await wooFetch(
          parentUrl,
          {
            method: parentMethod,
            headers: { Authorization: auth },
            body: JSON.stringify({
              ...variablePayload,
              images: uploadedIds.map((id, position) => ({ id, position })),
            }),
          },
          60000,
        );
      }
      if (!parentRes.ok) {
        const rawFallbackImages = uniqueUrls
          .slice(0, 10)
          .map((src, position) => ({ src, position }));
        if (rawFallbackImages.length > 0) {
          parentRes = await wooFetch(
            parentUrl,
            {
              method: parentMethod,
              headers: { Authorization: auth },
              body: JSON.stringify({ ...variablePayload, images: rawFallbackImages }),
            },
            60000,
          );
        }
      }
      if (!parentRes.ok) {
        const noImgPayload = { ...variablePayload };
        delete noImgPayload.images;
        parentRes = await wooFetch(
          parentUrl,
          { method: parentMethod, headers: { Authorization: auth }, body: JSON.stringify(noImgPayload) },
          45000,
        );
      }
    }
  }
  if (!parentRes.ok || !parentRes.data?.id) {
    const errMsg = parentRes.data?.message || parentRes.data?.code || `HTTP ${parentRes.status}`;
    return { success: false, message: `WooCommerce lỗi tạo sản phẩm cha: ${errMsg}` };
  }

  wooId = String(parentRes.data.id);

  // Map uploaded parent image URLs -> WordPress Media IDs so variations reuse them instantly
  const mediaIdByRawUrl = new Map();
  const parentRespImages = Array.isArray(parentRes.data?.images) ? parentRes.data.images : [];
  if (parentRespImages.length > 0 && uniqueUrls.length > 0) {
    uniqueUrls.forEach((rawUrl, idx) => {
      const imgObj = parentRespImages[idx];
      if (imgObj?.id) {
        mediaIdByRawUrl.set(rawUrl, Number(imgObj.id));
      }
    });
  }

  // Pre-upload any unique variation images not already on WordPress Media Library
  if (includeImages) {
    const missingChildUrls = [];
    for (const child of children) {
      const raw = String(child?.imageUrl || child?.avatarUrl || "").trim();
      if (raw && /^https?:\/\//i.test(raw) && !mediaIdByRawUrl.has(raw) && !missingChildUrls.includes(raw)) {
        missingChildUrls.push(raw);
      }
    }
    if (missingChildUrls.length > 0) {
      const uploadedIds = await uploadImagesToWpMedia(shopConfig, missingChildUrls.slice(0, 12));
      uploadedIds.forEach((id, idx) => {
        if (id && missingChildUrls[idx]) {
          mediaIdByRawUrl.set(missingChildUrls[idx], Number(id));
        }
      });
    }
  }

  // Fetch existing variations on this parent product so we update instead of creating duplicate SKUs
  const existingVarBySku = new Map();
  const existingVarByOpts = new Map();
  try {
    const existingVarsUrl = buildAuthWooUrl(wooUrl, `products/${wooId}/variations`, consumerKey, consumerSecret, {
      per_page: 100,
      _fields: "id,sku,attributes",
    });
    const existingVarsRes = await wooFetch(existingVarsUrl, { method: "GET", headers: { Authorization: auth } }, 20000);
    if (existingVarsRes.ok && Array.isArray(existingVarsRes.data)) {
      for (const v of existingVarsRes.data) {
        if (!v?.id) continue;
        const vSku = String(v.sku || "").trim();
        if (vSku) existingVarBySku.set(vSku, String(v.id));
        const optKey = Array.isArray(v.attributes)
          ? v.attributes.map((a) => String(a?.option || "").trim().toLowerCase()).join("|")
          : "";
        if (optKey) existingVarByOpts.set(optKey, String(v.id));
      }
    }
  } catch {
    /* ignore lookup error */
  }

  // Build variation batch items
  const variationIds = {};
  const toCreate = [];
  const toUpdate = [];

  children.forEach((child, idx) => {
    const { regularPrice, salePrice } = computeWooPrices(child?.sellingPrice, pricingConfig);
    const stockQty = Math.max(0, Math.round(Number(child?.stock) || 0));
    const varAttrs = tierNames.map((name, tIdx) => ({
      name,
      option: normalizedPerChild[idx][tIdx],
    }));
    const childRawImg = String(child?.imageUrl || child?.avatarUrl || "").trim();
    let childImage;
    if (includeImages && childRawImg) {
      const cachedMediaId = mediaIdByRawUrl.get(childRawImg);
      if (cachedMediaId) {
        childImage = { id: cachedMediaId };
      } else {
        const childMappedImg = resolveWooImageSrc(childRawImg, transformImageUrl);
        if (childMappedImg) childImage = { src: childMappedImg };
      }
    }

    const childSku = String(child?.sku || "").trim();
    const varPayload = {
      ...(childSku ? { sku: childSku } : {}),
      regular_price: regularPrice,
      sale_price: salePrice,
      manage_stock: true,
      stock_quantity: stockQty,
      stock_status: stockQty > 0 ? "instock" : "outofstock",
      attributes: varAttrs,
      ...(childImage ? { image: childImage } : {}),
    };

    const optKey = varAttrs.map((a) => String(a.option || "").trim().toLowerCase()).join("|");
    const existingVarId =
      String(child?.wooVariationId || "").trim() ||
      (childSku ? existingVarBySku.get(childSku) || "" : "") ||
      (optKey ? existingVarByOpts.get(optKey) || "" : "");
    if (existingVarId) {
      toUpdate.push({ child, payload: { id: Number(existingVarId), ...varPayload } });
    } else {
      toCreate.push({ child, payload: varPayload });
    }
  });

  // Chunk variations batch (max 50 per call to prevent WordPress timeout)
  const CHUNK_SIZE = 50;
  const batchEndpoint = `products/${wooId}/variations/batch`;
  const batchUrl = buildAuthWooUrl(wooUrl, batchEndpoint, consumerKey, consumerSecret);
  const varErrors = [];

  for (let i = 0; i < Math.max(toCreate.length, toUpdate.length); i += CHUNK_SIZE) {
    const createSlice = toCreate.slice(i, i + CHUNK_SIZE);
    const updateSlice = toUpdate.slice(i, i + CHUNK_SIZE);
    if (createSlice.length === 0 && updateSlice.length === 0) break;

    const body = {
      ...(createSlice.length > 0 ? { create: createSlice.map((x) => x.payload) } : {}),
      ...(updateSlice.length > 0 ? { update: updateSlice.map((x) => x.payload) } : {}),
    };
    let varRes = await wooFetch(
      batchUrl,
      { method: "POST", headers: { Authorization: auth }, body: JSON.stringify(body) },
      60000,
    );

    // Handle SKU conflicts (product_invalid_sku) by freeing conflicting draft/trash/old SKUs and retrying
    const hasSkuConflict = (respData) => {
      const allItems = [
        ...(Array.isArray(respData?.create) ? respData.create : []),
        ...(Array.isArray(respData?.update) ? respData.update : []),
      ];
      return allItems.some((item) => item?.error && /sku|product_invalid_sku/i.test(String(item.error?.code || item.error?.message || "")));
    };

    if (varRes.ok && hasSkuConflict(varRes.data)) {
      const retryCreate = [];
      const retryUpdate = [];
      for (let cIdx = 0; cIdx < (varRes.data?.create || []).length; cIdx++) {
        const item = varRes.data.create[cIdx];
        const entry = createSlice[cIdx];
        if (!entry) continue;
        if (item?.id && !item?.error) {
          const key = String(entry.child?.id || entry.child?.sku || "").trim();
          if (key) variationIds[key] = String(item.id);
        } else if (item?.error && /sku|product_invalid_sku/i.test(String(item.error?.code || item.error?.message || ""))) {
          const freed = await releaseConflictingWooSku(wooUrl, consumerKey, consumerSecret, auth, entry.payload?.sku, wooId);
          if (freed && freed.sameParentVariationId) {
            retryUpdate.push({ child: entry.child, payload: { id: Number(freed.sameParentVariationId), ...entry.payload } });
          } else {
            retryCreate.push(entry);
          }
        }
      }
      for (let uIdx = 0; uIdx < (varRes.data?.update || []).length; uIdx++) {
        const item = varRes.data.update[uIdx];
        const entry = updateSlice[uIdx];
        if (!entry) continue;
        if (item?.id && !item?.error) {
          const key = String(entry.child?.id || entry.child?.sku || "").trim();
          if (key) variationIds[key] = String(item.id);
        } else if (item?.error && /sku|product_invalid_sku/i.test(String(item.error?.code || item.error?.message || ""))) {
          await releaseConflictingWooSku(wooUrl, consumerKey, consumerSecret, auth, entry.payload?.sku, wooId);
          retryUpdate.push(entry);
        }
      }
      if (retryCreate.length > 0 || retryUpdate.length > 0) {
        const retryBody = {
          ...(retryCreate.length > 0 ? { create: retryCreate.map((x) => x.payload) } : {}),
          ...(retryUpdate.length > 0 ? { update: retryUpdate.map((x) => x.payload) } : {}),
        };
        const retryRes = await wooFetch(
          batchUrl,
          { method: "POST", headers: { Authorization: auth }, body: JSON.stringify(retryBody) },
          60000,
        );
        if (retryRes.ok) {
          (retryRes.data?.create || []).forEach((item, idx) => {
            const targetChild = retryCreate[idx]?.child;
            if (targetChild && item?.id && !item?.error) {
              const key = String(targetChild.id || targetChild.sku || "").trim();
              if (key) variationIds[key] = String(item.id);
            } else if (item?.error) {
              varErrors.push(item.error?.message || "Lỗi tạo biến thể");
            }
          });
          (retryRes.data?.update || []).forEach((item, idx) => {
            const targetChild = retryUpdate[idx]?.child;
            if (targetChild && item?.id && !item?.error) {
              const key = String(targetChild.id || targetChild.sku || "").trim();
              if (key) variationIds[key] = String(item.id);
            } else if (item?.error) {
              varErrors.push(item.error?.message || "Lỗi cập nhật biến thể");
            }
          });
        }
        // Final fallback: if any variations still failed SKU uniqueness (e.g. locked by an un-deletable product), create without SKU
        const stillFailed = [
          ...retryCreate.filter((_, idx) => retryRes.data?.create?.[idx]?.error),
        ];
        if (stillFailed.length > 0) {
          const noSkuBody = {
            create: stillFailed.map((x) => {
              const p = { ...x.payload };
              delete p.sku;
              return p;
            }),
          };
          const noSkuRes = await wooFetch(
            batchUrl,
            { method: "POST", headers: { Authorization: auth }, body: JSON.stringify(noSkuBody) },
            60000,
          );
          if (noSkuRes.ok) {
            (noSkuRes.data?.create || []).forEach((item, idx) => {
              const targetChild = stillFailed[idx]?.child;
              if (targetChild && item?.id && !item?.error) {
                const key = String(targetChild.id || targetChild.sku || "").trim();
                if (key) variationIds[key] = String(item.id);
              }
            });
          }
        }
      }
      // Keep original varRes only for remaining non-SKU items if needed; skip duplicate processing below
      continue;
    }

    // WooCommerce variations/batch returns HTTP 200 even when individual items have `.error`
    const hasItemImageError = (respData) => {
      const allItems = [
        ...(Array.isArray(respData?.create) ? respData.create : []),
        ...(Array.isArray(respData?.update) ? respData.update : []),
      ];
      return allItems.some((item) => item?.error && /image|ảnh|remote|từ xa|upload/i.test(String(item.error?.message || "")));
    };

    if ((!varRes.ok && /image|ảnh|remote|từ xa|upload/i.test(String(varRes.data?.message || ""))) || (varRes.ok && hasItemImageError(varRes.data))) {
      // Retry only failed items (or full slice if HTTP failed) without image
      const failedCreate = [];
      const failedUpdate = [];
      if (varRes.ok) {
        (varRes.data?.create || []).forEach((item, cIdx) => {
          const targetChild = createSlice[cIdx]?.child;
          if (item?.id && !item?.error) {
            const key = String(targetChild?.id || targetChild?.sku || "").trim();
            if (key) variationIds[key] = String(item.id);
          } else if (createSlice[cIdx]) {
            const p = { ...createSlice[cIdx].payload };
            delete p.image;
            failedCreate.push({ child: targetChild, payload: p });
          }
        });
        (varRes.data?.update || []).forEach((item, uIdx) => {
          const targetChild = updateSlice[uIdx]?.child;
          if (item?.id && !item?.error) {
            const key = String(targetChild?.id || targetChild?.sku || "").trim();
            if (key) variationIds[key] = String(item.id);
          } else if (updateSlice[uIdx]) {
            const p = { ...updateSlice[uIdx].payload };
            delete p.image;
            failedUpdate.push({ child: targetChild, payload: p });
          }
        });
      } else {
        createSlice.forEach((x) => {
          const p = { ...x.payload };
          delete p.image;
          failedCreate.push({ child: x.child, payload: p });
        });
        updateSlice.forEach((x) => {
          const p = { ...x.payload };
          delete p.image;
          failedUpdate.push({ child: x.child, payload: p });
        });
      }

      if (failedCreate.length > 0 || failedUpdate.length > 0) {
        const retryBody = {
          ...(failedCreate.length > 0 ? { create: failedCreate.map((x) => x.payload) } : {}),
          ...(failedUpdate.length > 0 ? { update: failedUpdate.map((x) => x.payload) } : {}),
        };
        const retryRes = await wooFetch(
          batchUrl,
          { method: "POST", headers: { Authorization: auth }, body: JSON.stringify(retryBody) },
          60000,
        );
        if (retryRes.ok) {
          (retryRes.data?.create || []).forEach((item, cIdx) => {
            const targetChild = failedCreate[cIdx]?.child;
            if (item?.id && !item?.error) {
              const key = String(targetChild?.id || targetChild?.sku || "").trim();
              if (key) variationIds[key] = String(item.id);
            } else if (item?.error) {
              varErrors.push(item.error?.message || "Lỗi tạo biến thể");
            }
          });
          (retryRes.data?.update || []).forEach((item, uIdx) => {
            const targetChild = failedUpdate[uIdx]?.child;
            if (item?.id && !item?.error) {
              const key = String(targetChild?.id || targetChild?.sku || "").trim();
              if (key) variationIds[key] = String(item.id);
            } else if (item?.error) {
              varErrors.push(item.error?.message || "Lỗi cập nhật biến thể");
            }
          });
        } else {
          varErrors.push(retryRes.data?.message || `HTTP ${retryRes.status}`);
        }
      }
      continue;
    }

    if (!varRes.ok) {
      const errMsg = varRes.data?.message || varRes.data?.code || `HTTP ${varRes.status}`;
      return {
        success: false,
        wooId,
        variationIds,
        message: `Tạo cha OK (ID: ${wooId}) nhưng lỗi biến thể: ${errMsg}`,
      };
    }

    const createdList = Array.isArray(varRes.data?.create) ? varRes.data.create : [];
    createdList.forEach((createdItem, cIdx) => {
      const targetChild = createSlice[cIdx]?.child;
      if (targetChild && createdItem?.id && !createdItem?.error) {
        const key = String(targetChild.id || targetChild.sku || "").trim();
        if (key) variationIds[key] = String(createdItem.id);
      } else if (createdItem?.error) {
        varErrors.push(createdItem.error?.message || "Lỗi tạo biến thể");
      }
    });
    const updatedList = Array.isArray(varRes.data?.update) ? varRes.data.update : [];
    updatedList.forEach((updatedItem, uIdx) => {
      const targetChild = updateSlice[uIdx]?.child;
      if (targetChild && updatedItem?.id && !updatedItem?.error) {
        const key = String(targetChild.id || targetChild.sku || "").trim();
        if (key) variationIds[key] = String(updatedItem.id);
      } else if (updatedItem?.error) {
        varErrors.push(updatedItem.error?.message || "Lỗi cập nhật biến thể");
      }
    });
  }

  if (Object.keys(variationIds).length === 0 && varErrors.length > 0) {
    return {
      success: false,
      wooId,
      variationIds,
      message: `Tạo cha OK (ID: ${wooId}) nhưng lỗi biến thể: ${varErrors[0]}`,
    };
  }

  return {
    success: true,
    wooId,
    variationIds,
    type: "variable",
  };
}

/**
 * Find an existing published/draft WooCommerce product ID by parent SKU, child variation SKU, or title.
 */
async function resolveExistingWooProductId(wooUrl, consumerKey, consumerSecret, auth, product, children = []) {
  const skuCandidates = [
    String(product?.sku || "").trim(),
    String(product?.parentSku || "").trim(),
    ...children.slice(0, 3).map((c) => String(c?.sku || "").trim()),
  ].filter(Boolean);

  for (const sku of [...new Set(skuCandidates)]) {
    const found = await findWooProductBySku(wooUrl, consumerKey, consumerSecret, auth, sku, false);
    if (!found?.id) continue;
    // Nếu SKU khớp với một biến thể (variation), lấy parent_id của sản phẩm cha
    if (found.parent_id && Number(found.parent_id) > 0) {
      return String(found.parent_id);
    }
    return String(found.id);
  }

  // Fallback theo tên sản phẩm chính xác nếu SKU trên web khác (ví dụ SKU cũ bị giải phóng)
  const title = String(product?.title || product?.name || "").trim();
  if (title) {
    const searchUrl = buildAuthWooUrl(wooUrl, "products", consumerKey, consumerSecret, {
      search: title,
      status: "publish",
      per_page: 10,
      _fields: "id,name,sku,status",
    });
    const searchRes = await wooFetch(searchUrl, { method: "GET", headers: { Authorization: auth } }, 15000);
    if (searchRes.ok && Array.isArray(searchRes.data)) {
      const normTitle = title.toLowerCase();
      const exact = searchRes.data.find((p) => String(p?.name || "").trim().toLowerCase() === normTitle);
      if (exact?.id) return String(exact.id);
    }
  }

  return "";
}

/**
 * Only update product gallery images on WooCommerce (does not touch price, stock, title, or variations).
 */
export async function updateWooProductImages(shopConfig, product, opts = {}) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  if (!wooUrl || !consumerKey || !consumerSecret) {
    return { success: false, message: "Thiếu thông tin kết nối WooCommerce" };
  }
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);
  const transformImageUrl = opts.transformImageUrl;
  const children = Array.isArray(product?.children) && product.children.length > 0
    ? product.children
    : Array.isArray(product?.children_models) && product.children_models.length > 0
      ? product.children_models
      : [];

  const childUrls = children.flatMap((c) => [c?.imageUrl, c?.avatarUrl]);
  const rawUrls = [
    ...(Array.isArray(product?.images) ? product.images : []),
    product?.imageUrl,
    product?.avatarUrl,
    ...childUrls,
  ]
    .map((u) => (typeof u === "string" ? u.trim() : String(u?.src || u?.url || "").trim()))
    .filter((u) => /^https?:\/\//i.test(u));

  const uniqueUrls = [...new Set(rawUrls)].slice(0, 10);
  if (uniqueUrls.length === 0) {
    return { success: false, skipped: true, message: "Không có URL ảnh hợp lệ để cập nhật" };
  }

  let wooId = String(product?.wooId || "").trim();
  if (!wooId) {
    wooId = await resolveExistingWooProductId(wooUrl, consumerKey, consumerSecret, auth, product, children);
  }
  if (!wooId) {
    return { success: false, skipped: true, message: "Sản phẩm chưa có trên WooCommerce" };
  }

  const images = [];
  uniqueUrls.forEach((src, position) => {
    const mapped = resolveWooImageSrc(src, transformImageUrl);
    if (mapped) images.push({ src: mapped, position });
  });
  if (images.length === 0) {
    return { success: false, skipped: true, message: "Không tạo được URL ảnh hợp lệ" };
  }

  const putImages = async (targetWooId) => {
    const endpoint = `products/${targetWooId}`;
    const url = buildAuthWooUrl(wooUrl, endpoint, consumerKey, consumerSecret);
    let res = await wooFetch(
      url,
      { method: "PUT", headers: { Authorization: auth }, body: JSON.stringify({ images }) },
      60000,
    );

    if (!res.ok) {
      const msg = String(res.data?.message || "");
      if (/image|ảnh|remote|từ xa|upload/i.test(msg)) {
        // Fallback 1: upload trực tiếp lên WP Media Library để tránh lỗi WordPress tải URL từ xa
        const uploadedIds = await uploadImagesToWpMedia(shopConfig, uniqueUrls);
        if (uploadedIds.length > 0) {
          res = await wooFetch(
            url,
            {
              method: "PUT",
              headers: { Authorization: auth },
              body: JSON.stringify({
                images: uploadedIds.map((id, position) => ({ id, position })),
              }),
            },
            60000,
          );
        }
        // Fallback 2: gửi URL ảnh gốc Shopee
        if (!res.ok) {
          const rawFallbackImages = uniqueUrls.map((src, position) => ({ src, position }));
          res = await wooFetch(
            url,
            {
              method: "PUT",
              headers: { Authorization: auth },
              body: JSON.stringify({ images: rawFallbackImages }),
            },
            60000,
          );
        }
      }
    }
    return { res, endpoint };
  };

  let { res, endpoint } = await putImages(wooId);

  // Nếu wooId đã lưu trong OMS bị cũ/đã xóa (400/404 Invalid ID), tự tìm lại ID thật trên Woo theo SKU/biến thể/tên rồi thử lại
  if (!res.ok) {
    const code = String(res.data?.code || "");
    const msg = String(res.data?.message || "");
    const isInvalidId =
      res.status === 404 ||
      /invalid_id/i.test(code) ||
      /ID không hợp lệ|Invalid ID/i.test(msg);
    if (isInvalidId) {
      const resolvedId = await resolveExistingWooProductId(wooUrl, consumerKey, consumerSecret, auth, product, children);
      if (resolvedId && resolvedId !== wooId) {
        wooId = resolvedId;
        ({ res, endpoint } = await putImages(wooId));
      } else if (!resolvedId) {
        return { success: false, skipped: true, message: "Sản phẩm cũ đã bị xóa trên WooCommerce (không tìm thấy SP mới)" };
      }
    }
  }

  if (!res.ok) {
    const errMsg = res.data?.message || res.data?.code || `HTTP ${res.status}`;
    return { success: false, message: `WooCommerce lỗi cập nhật ảnh (PUT ${endpoint}): ${errMsg}` };
  }

  const savedImages = Array.isArray(res.data?.images) ? res.data.images : [];
  return {
    success: true,
    wooId: String(res.data?.id || wooId),
    imageCount: savedImages.length || images.length,
  };
}

/**
 * Only clean & update product description on WooCommerce (does not touch images, price, stock, or variations).
 */
export async function updateWooProductDescription(shopConfig, product, opts = {}) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  if (!wooUrl || !consumerKey || !consumerSecret) {
    return { success: false, message: "Thiếu thông tin kết nối WooCommerce" };
  }
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);
  const pricingConfig = opts.pricingConfig || {};
  const children = Array.isArray(product?.children) && product.children.length > 0
    ? product.children
    : Array.isArray(product?.children_models) && product.children_models.length > 0
      ? product.children_models
      : [];

  let wooId = String(product?.wooId || "").trim();
  if (!wooId) {
    wooId = await resolveExistingWooProductId(wooUrl, consumerKey, consumerSecret, auth, product, children);
  }
  if (!wooId) {
    return { success: false, skipped: true, message: "Sản phẩm chưa có trên WooCommerce" };
  }

  const getProduct = async (targetWooId) => {
    const url = buildAuthWooUrl(wooUrl, `products/${targetWooId}`, consumerKey, consumerSecret, {
      _fields: "id,description",
    });
    return wooFetch(url, { method: "GET", headers: { Authorization: auth } }, 30000);
  };

  let getRes = await getProduct(wooId);
  if (!getRes.ok) {
    const code = String(getRes.data?.code || "");
    const msg = String(getRes.data?.message || "");
    const isInvalidId =
      getRes.status === 404 ||
      /invalid_id/i.test(code) ||
      /ID không hợp lệ|Invalid ID/i.test(msg);
    if (isInvalidId) {
      const resolvedId = await resolveExistingWooProductId(wooUrl, consumerKey, consumerSecret, auth, product, children);
      if (resolvedId && resolvedId !== wooId) {
        wooId = resolvedId;
        getRes = await getProduct(wooId);
      } else {
        return { success: false, skipped: true, message: "Sản phẩm cũ đã bị xóa trên WooCommerce" };
      }
    }
  }
  if (!getRes.ok) {
    const errMsg = getRes.data?.message || getRes.data?.code || `HTTP ${getRes.status}`;
    return { success: false, message: `WooCommerce lỗi đọc mô tả (GET products/${wooId}): ${errMsg}` };
  }

  const currentDesc = String(getRes.data?.description ?? product?.description ?? "");
  const { text: cleanedDesc, removedCount } = cleanShopeeDescription(
    currentDesc,
    pricingConfig.descriptionFilterRules,
    pricingConfig.enableDescriptionFilter !== false,
  );
  if (removedCount === 0 || cleanedDesc === currentDesc.trim()) {
    return { success: true, skipped: true, wooId, removedCount: 0 };
  }

  const putUrl = buildAuthWooUrl(wooUrl, `products/${wooId}`, consumerKey, consumerSecret);
  const putRes = await wooFetch(
    putUrl,
    { method: "PUT", headers: { Authorization: auth }, body: JSON.stringify({ description: cleanedDesc }) },
    45000,
  );
  if (!putRes.ok) {
    const errMsg = putRes.data?.message || putRes.data?.code || `HTTP ${putRes.status}`;
    return { success: false, message: `WooCommerce lỗi cập nhật mô tả (PUT products/${wooId}): ${errMsg}` };
  }
  return { success: true, wooId: String(putRes.data?.id || wooId), removedCount };
}

/**
 * Fast batch stock & price update (no images) for simple products & variations.
 */
export async function batchUpdateWooStockPrice(shopConfig, products = [], pricingConfig = {}) {
  const { wooUrl, consumerKey, consumerSecret } = resolveWooCredentials(shopConfig);
  if (!wooUrl || !consumerKey || !consumerSecret) {
    return { success: false, updated: 0, errors: ["Thiếu thông tin kết nối WooCommerce"] };
  }
  const auth = buildWooAuthHeader(consumerKey, consumerSecret);

  const simpleUpdates = [];
  const variationsByParent = new Map();

  for (const product of products) {
    const wooId = String(product?.wooId || "").trim();
    if (!wooId) continue;
    const children = Array.isArray(product?.children) && product.children.length > 0
      ? product.children
      : Array.isArray(product?.children_models) && product.children_models.length > 0
        ? product.children_models
        : [];

    if (children.length === 0) {
      const { regularPrice, salePrice } = computeWooPrices(product?.sellingPrice, pricingConfig);
      const stockQty = Math.max(0, Math.round(Number(product?.stock) || 0));
      simpleUpdates.push({
        id: Number(wooId),
        regular_price: regularPrice,
        sale_price: salePrice,
        manage_stock: true,
        stock_quantity: stockQty,
        stock_status: stockQty > 0 ? "instock" : "outofstock",
      });
    } else {
      const list = variationsByParent.get(wooId) || [];
      for (const child of children) {
        const varId = String(child?.wooVariationId || "").trim();
        if (!varId) continue;
        const { regularPrice, salePrice } = computeWooPrices(child?.sellingPrice, pricingConfig);
        const stockQty = Math.max(0, Math.round(Number(child?.stock) || 0));
        list.push({
          id: Number(varId),
          regular_price: regularPrice,
          sale_price: salePrice,
          manage_stock: true,
          stock_quantity: stockQty,
          stock_status: stockQty > 0 ? "instock" : "outofstock",
        });
      }
      if (list.length > 0) variationsByParent.set(wooId, list);
    }
  }

  let updated = 0;
  const errors = [];
  const CHUNK_SIZE = 50;

  for (let i = 0; i < simpleUpdates.length; i += CHUNK_SIZE) {
    const chunk = simpleUpdates.slice(i, i + CHUNK_SIZE);
    const url = buildAuthWooUrl(wooUrl, "products/batch", consumerKey, consumerSecret);
    const res = await wooFetch(
      url,
      { method: "POST", headers: { Authorization: auth }, body: JSON.stringify({ update: chunk }) },
      30000,
    );
    if (res.ok) {
      updated += chunk.length;
    } else {
      errors.push(res.data?.message || `products/batch HTTP ${res.status}`);
    }
  }

  for (const [parentWooId, varList] of variationsByParent.entries()) {
    for (let i = 0; i < varList.length; i += CHUNK_SIZE) {
      const chunk = varList.slice(i, i + CHUNK_SIZE);
      const url = buildAuthWooUrl(wooUrl, `products/${parentWooId}/variations/batch`, consumerKey, consumerSecret);
      const res = await wooFetch(
        url,
        { method: "POST", headers: { Authorization: auth }, body: JSON.stringify({ update: chunk }) },
        30000,
      );
      if (res.ok) {
        updated += chunk.length;
      } else {
        errors.push(`Parent ${parentWooId}: ${res.data?.message || `HTTP ${res.status}`}`);
      }
    }
  }

  return { success: errors.length === 0, updated, errors };
}
