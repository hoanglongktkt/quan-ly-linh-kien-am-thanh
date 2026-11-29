// Shared by webhook snippets and the chat UI, including previously stored messages.
export function safeChatUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value.trim());
    return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}

function scalar(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() !== '[object Object]' ? value.trim() : '';
}

function urlsIn(value) {
  if (typeof value !== 'string') return [];
  const matches = value.match(/https?:\/\/[^\s<>"']+/gi) || [];
  return matches
    .map((candidate) => safeChatUrl(candidate.replace(/[),.;!?]+$/g, '')))
    .filter(Boolean);
}

function shopeeUrlKind(value) {
  try {
    const pathname = new URL(value).pathname.toLowerCase();
    if (/\/(?:product|item)\/\d+\/\d+/.test(pathname)) return 'product';
    if (/\/(?:order|orders?)\//.test(pathname)) return 'order';
  } catch { /* URL đã được kiểm tra trước đó */ }
  return '';
}

export function parseChatContent(content, messageType = '') {
  const nodes = [];
  const seen = new Set();
  function visit(value, depth = 0, captureText = false) {
    if (value == null || depth > 12 || nodes.length >= 400) return;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^[{\[]/.test(trimmed) && trimmed.length <= 100000) {
        try { visit(JSON.parse(trimmed), depth + 1, true); return; } catch { /* plain text */ }
      }
      if (captureText || /https?:\/\//i.test(value)) nodes.push({ __chatText: value, captureText });
    } else if (typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      if (Array.isArray(value)) { value.slice(0, 100).forEach(v => visit(v, depth + 1, captureText)); return; }
      nodes.push(value);
      // Rich message của Shopee thay đổi lớp bọc giữa các loại payload; duyệt mọi
      // trường với giới hạn độ sâu/số node để không bỏ sót chuỗi JSON lồng nhau.
      Object.entries(value).forEach(([key, nested]) => {
        const textField = /^(?:text|caption|description|message|content|source_content|message_content|plain_text|body|value)$/i.test(key);
        visit(nested, depth + 1, textField);
      });
    }
  }
  visit(content, 0, typeof content === 'string');
  let orderSn = '', orderId = '', itemId = '', shopId = '', itemName = '', imageUrl = '', url = '', orderUrl = '', text = '';
  let orderStatus = '', orderDate = '', totalAmount = '', orderItemCount = 0;
  let urlKindFromText = '';
  const types = new Set([String(messageType).toLowerCase()]);
  for (const node of nodes) {
    if (node && node.__chatText) {
      if (node.captureText && !text) text = scalar(node.__chatText);
      for (const candidate of urlsIn(node.__chatText)) {
        url ||= candidate;
        const urlKind = shopeeUrlKind(candidate);
        if (urlKind && node.captureText) {
          types.add(urlKind);
          urlKindFromText ||= urlKind;
        }
      }
      continue;
    }
    for (const hint of [node.message_type, node.messageType, node.type, node.content_type, node.contentType]) {
      if (scalar(hint)) types.add(scalar(hint).toLowerCase());
    }
    if (node.item_name || node.itemName || node.product_name || node.item_info || node.product_info || node.item_card || node.product_card) types.add('product');
    if (node.order_info || node.order_card) types.add('order');
    if (node.sticker || node.sticker_id || node.sticker_package_id) types.add('sticker');
    orderSn ||= scalar(node.order_sn) || scalar(node.ordersn) || scalar(node.orderSn);
    orderId ||= scalar(node.order_id) || scalar(node.orderId);
    orderStatus ||= scalar(node.order_status) || scalar(node.orderStatus) || scalar(node.status) || scalar(node.shopee_order_status);
    orderDate ||= scalar(node.create_time) || scalar(node.created_at) || scalar(node.order_date) || scalar(node.date);
    totalAmount ||= scalar(node.total_amount) || scalar(node.totalAmount) || scalar(node.order_amount) || scalar(node.amount);
    if (!orderItemCount) {
      const rawCount = node.item_count ?? node.itemCount ?? node.quantity ?? node.item_quantity;
      if (typeof rawCount === 'number' && Number.isFinite(rawCount)) orderItemCount = rawCount;
      else if (Array.isArray(node.item_list) || Array.isArray(node.items)) orderItemCount = (node.item_list || node.items).length;
    }
    itemId ||= scalar(node.item_id) || scalar(node.itemId) || scalar(node.product_id) || scalar(node.productId);
    shopId ||= scalar(node.shop_id) || scalar(node.shopid) || scalar(node.shopId);
    itemName ||= scalar(node.item_name) || scalar(node.itemName) || scalar(node.product_name) || scalar(node.productName) || scalar(node.name) || scalar(node.title);
    imageUrl ||= safeChatUrl(node.image_url) || safeChatUrl(node.imageUrl) || safeChatUrl(node.thumb_url) || safeChatUrl(node.thumbnail_url) || safeChatUrl(node.image) || safeChatUrl(node.thumb);
    const nodeUrls = Object.values(node).flatMap(urlsIn);
    url ||= safeChatUrl(node.item_url) || safeChatUrl(node.product_url) || safeChatUrl(node.order_url) || safeChatUrl(node.link) || safeChatUrl(node.url) || nodeUrls[0] || '';
    orderUrl ||= safeChatUrl(node.order_url);
    if (node.order_sn || node.order_id || ['order', 'order_card'].includes(scalar(node.message_type || node.type).toLowerCase())) {
      orderUrl ||= safeChatUrl(node.url) || safeChatUrl(node.link);
    }
    text ||= scalar(node.text) || scalar(node.caption) || scalar(node.description);
  }
  const urlKind = shopeeUrlKind(url);
  const hasType = (...names) => names.some(name => types.has(name));
  let kind = 'empty';
  if (orderSn || orderId || hasType('order', 'order_card')) kind = 'order';
  else if (itemId || hasType('item', 'product', 'item_card', 'product_card')) kind = 'product';
  else if (urlKindFromText) kind = urlKindFromText;
  else if (hasType('image') || imageUrl) kind = 'image';
  else if (text || url) kind = 'text';
  else if (hasType('sticker')) kind = 'sticker';
  if (kind === 'image' && !imageUrl) imageUrl = url;
  if (kind === 'order') url = orderUrl || (urlKindFromText === 'order' ? url : '');
  if (kind === 'product' && (!url || urlKind !== 'product') && /^\d+$/.test(itemId) && /^\d+$/.test(shopId)) {
    url = `https://shopee.vn/product/${shopId}/${itemId}`;
  }
  const label = kind === 'order' ? `[Đơn hàng] ${orderSn || orderId}`.trim()
    : kind === 'product' ? `[Sản phẩm] ${itemName || itemId}`.trim()
    : kind === 'image' ? '[Hình ảnh]' : kind === 'sticker' ? '[Sticker]' : text || url;
  return {
    kind,
    text: label,
    orderSn,
    orderId,
    itemId,
    itemName,
    imageUrl,
    url,
    orderStatus,
    orderDate,
    totalAmount,
    orderItemCount,
  };
}
