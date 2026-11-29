import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChatContent, safeChatUrl } from '../utils/chatContent.js';

test('reads product cards inside serialized and nested content, including old text wrappers', () => {
  const parsed = parseChatContent({ type: 'text', text: JSON.stringify({
    message_type: 'item', content: { item_info: { item_id: '123456789012345678', shop_id: '456', item_name: 'Mạch âm thanh', image_url: 'https://example.com/item.jpg' } },
  }) });
  assert.equal(parsed.kind, 'product');
  assert.equal(parsed.itemName, 'Mạch âm thanh');
  assert.equal(parsed.url, 'https://shopee.vn/product/456/123456789012345678');
  assert.equal(parsed.imageUrl, 'https://example.com/item.jpg');
  assert.equal(parsed.text, '[Sản phẩm] Mạch âm thanh');
});

test('order cards keep priority over the products and images they contain', () => {
  const parsed = parseChatContent({ message_type: 'order', content: JSON.stringify({ order_info: {
    order_sn: '261022ABC', order_url: 'https://shopee.vn/order/123', order_status: 'CANCELLED',
    create_time: '2026-11-29T13:37:00+07:00', total_amount: 125000,
    item_list: [{ item_id: 123, item_name: 'Sản phẩm', image_url: 'https://example.com/item.jpg' }],
  } }) });
  assert.equal(parsed.kind, 'order');
  assert.equal(parsed.orderSn, '261022ABC');
  assert.equal(parsed.url, 'https://shopee.vn/order/123');
  assert.equal(parsed.orderStatus, 'CANCELLED');
  assert.equal(parsed.orderDate, '2026-11-29T13:37:00+07:00');
  assert.equal(parsed.totalAmount, '125000');
  assert.equal(parsed.orderItemCount, 1);
  assert.equal(parsed.text, '[Đơn hàng] 261022ABC');
});

test('supports order IDs, direct links and ordinary text without inventing order links', () => {
  assert.equal(parseChatContent({ order_id: '987' }).orderId, '987');
  assert.equal(parseChatContent({ type: 'order' }).url, '');
  assert.equal(parseChatContent({ type: 'order', content: { item_list: [{ item_url: 'https://shopee.vn/product/1/2' }] } }).url, '');
  assert.equal(parseChatContent({ item_name: 'Mạch âm thanh' }).kind, 'product');
  assert.equal(parseChatContent({ content: { url: 'https://shopee.vn/product/1/2' } }).text, 'https://shopee.vn/product/1/2');
  assert.equal(parseChatContent({ text: 'Bạn còn hàng không?' }).text, 'Bạn còn hàng không?');
});

test('reads plain order and product links from message text', () => {
  const order = parseChatContent('Khách gửi https://shopee.vn/order/261022ABC');
  assert.equal(order.kind, 'order');
  assert.equal(order.url, 'https://shopee.vn/order/261022ABC');

  const product = parseChatContent('https://shopee.vn/product/456/123456789012345678');
  assert.equal(product.kind, 'product');
  assert.equal(product.url, 'https://shopee.vn/product/456/123456789012345678');
});

test('finds rich links and identifiers below unknown wrapper keys', () => {
  const parsed = parseChatContent({
    payload: {
      rich_message: {
        contentType: 'product',
        productId: '123456789012345678',
        shopId: '456',
        metadata: { href: 'https://shopee.vn/product/456/123456789012345678' },
      },
    },
  });
  assert.equal(parsed.kind, 'product');
  assert.equal(parsed.itemId, '123456789012345678');
  assert.equal(parsed.url, 'https://shopee.vn/product/456/123456789012345678');
});

test('reads seller messages from alternate Shopee text wrappers', () => {
  assert.equal(
    parseChatContent({ content: { message: 'ngang nhau thôi a, nếu cần mạnh anh thay 8 sò 1 bên' } }).text,
    'ngang nhau thôi a, nếu cần mạnh anh thay 8 sò 1 bên',
  );
  assert.equal(
    parseChatContent({ source_content: 'nâng tụ nữa', sender_type: 'shop' }).text,
    'nâng tụ nữa',
  );
  assert.equal(
    parseChatContent({ body: JSON.stringify({ message_content: 'Shop đã kiểm tra giúp anh.' }) }).text,
    'Shop đã kiểm tra giúp anh.',
  );
});

test('preserves image and sticker messages and rejects unsafe links', () => {
  assert.equal(parseChatContent({ type: 'image', content: { url: 'https://example.com/photo.jpg' } }).imageUrl, 'https://example.com/photo.jpg');
  assert.equal(parseChatContent({ type: 'sticker' }).kind, 'sticker');
  assert.equal(parseChatContent({ sticker_id: '123' }).kind, 'sticker');
  assert.equal(safeChatUrl('javascript:alert(1)'), '');
  assert.equal(parseChatContent({ type: 'item', item_url: 'javascript:alert(1)' }).url, '');
  const circular = {}; circular.content = circular;
  assert.doesNotThrow(() => parseChatContent(circular));
});
