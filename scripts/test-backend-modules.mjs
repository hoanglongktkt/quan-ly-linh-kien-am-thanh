import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebhookJob from "../models/WebhookJob.js";
import mongoose from "mongoose";
import { processShopeeWebhookPayload } from "../controllers/shopeeWebhookController.js";
import { webhookObservation } from "../modules/operations/telemetry.js";
import * as oldWebhook from "../src/webhooks/shopeeWebhookHandler.ts";
import * as webhook from "../modules/webhooks/shopeeWebhookHandler.ts";
import * as oldQueue from "../services/webhookJobQueue.js";
import * as queue from "../modules/jobs/webhookJobQueue.js";
import * as oldPdf from "../services/orderSync/labelPdfQueue.js";
import * as pdf from "../modules/logistics/pdfQueue.js";
import { verifyShopeeWebhookSignature } from "../modules/webhooks/shopeeSignature.ts";
import { parseWebhookBody } from "../modules/webhooks/payload.ts";
import { readShopeePushData, extractShopeeWebhookRawStatus } from "../modules/webhooks/pushData.ts";
import { normalizeScannedCode } from "../modules/orders/scanCode.ts";
import { isValidTrackingNo, coerceShopeeWatermarkDate } from "../modules/orders/repositoryValues.ts";
import * as oldTracking from "../src/utils/orderTracking.ts";
import * as tracking from "../modules/logistics/tracking.ts";
import * as oldHandover from "../src/utils/orderHandover.ts";
import * as handover from "../modules/logistics/handover.ts";
import * as oldScheduler from "../cron/index.js";
import * as scheduler from "../modules/shopee-sync/scheduler.js";
import { findOrderRecord, resolveOrdersFromRequest } from "../modules/orders/lookupService.js";
import { shouldCreateProcessedCancelAlert } from "../modules/orders/processedCancelAlert.ts";
import { createProduct, deleteProduct, initProductsController } from "../controllers/productsController.js";

import { buildCancelReturnCarrierFilter } from "../src/utils/shippingCarrier.ts";
import { compareStockAlertPage } from "../modules/shopee-sync/stockAlerts.ts";

test('đối soát tồn phân biệt số 0, thiếu dữ liệu và cùng SKU ở nhiều shop', async () => {
  const listings = [1, 2, 3, 4].map((shopId) => ({ shopId, itemId: 9, linkedProductId: 'local', sku: 'SKU-1' }));
  const products = [{ id: 'local', stock: 7 }];
  const report = await compareStockAlertPage(listings, products, {
    token: async (shopId) => ({ token: `test-${shopId}`, apiShopId: shopId, fileKey: shopId }),
    items: async (shopId) => {
      if (shopId === '4') throw new Error('timeout');
      const stock = { '1': 0, '2': 7 }[shopId];
      return { response: { item_list: [{ item_id: 9, has_model: false,
        stock_info_v2: { summary_info: { total_available_stock: stock } } }] } };
    },
    models: async () => { assert.fail('Sản phẩm đơn không cần gọi danh sách phân loại'); },
  });
  assert.equal(report.scanned, 4);
  assert.deepEqual(report.alerts.map(({ shopId, shopeeStock }) => [shopId, shopeeStock]), [['1', 0]]);
  assert.deepEqual(report.issues.map(({ shopId, shopeeStock }) => [shopId, shopeeStock]), [['3', null], ['4', null]]);
  assert.equal(products[0].stock, 7);
});

test('đối soát tiếp tục khi sai shop, thiếu dữ liệu hoặc có liên kết hỏng', async () => {
  const listings = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21].map((itemId) => ({
    shopId: itemId === 21 ? 2 : 1, shopName: 'Gian hàng đã lưu', itemId,
    modelId: itemId >= 12 && itemId <= 16 ? 9 : 0,
    linkBroken: itemId === 20, linkedProductId: itemId === 19 || itemId === 20 ? '' : 'local',
  }));
  const calls = [];
  const report = await compareStockAlertPage(listings, [{ id: 'local', stock: 7 }], {
    token: async () => ({ token: 'test', apiShopId: 1, fileKey: '1' }),
    items: async (shopId, token, ids) => {
      calls.push([shopId, token]);
      return { response: { item_list: ids.filter((id) => id !== '17').map((id) => ({
        item_id: id, has_model: Number(id) >= 12 && Number(id) <= 16 ? 1 : 0, stock: id === '10' ? 0 : 7,
      })) } };
    },
    models: async (_shopId, _token, id) => {
      if (id === '16') return { error: 'product.error_item_not_found' };
      if (id === '15') return { error: 'error_rate_limit' };
      const model = { model_id: id === '14' ? 99 : 9, stock: 0 };
      return { response: id === '12' ? { model_list: [model] } : { model: [model] } };
    },
  });
  assert.deepEqual(calls, [['1', 'test']]);
  assert.equal(report.scanned, 12);
  assert.deepEqual(report.alerts.map(({ itemId, shopName, shopeeStock }) => [itemId, shopName, shopeeStock]),
    ['10', '12', '13'].map((id) => [id, 'Gian hàng đã lưu', 0]));
  assert.deepEqual(report.issues.map(({ itemId }) => itemId).sort(), ['15', '17', '21']);
  assert.deepEqual(report.brokenLinks.map(({ itemId }) => itemId).sort(), ['14', '16', '19', '20']);
});

function matchesCarrierQuery(doc, filter) {
  return Object.entries(filter).every(([path, condition]) => {
    if (path === '$and') return condition.every((part) => matchesCarrierQuery(doc, part));
    if (path === '$or') return condition.some((part) => matchesCarrierQuery(doc, part));
    if (path === '$nor') return !condition.some((part) => matchesCarrierQuery(doc, part));
    const value = path.split('.').reduce((parent, field) => parent?.[field], doc);
    return typeof value === 'string' && condition.$regex.test(value);
  });
}

test('bộ lọc hủy/hoàn xếp đúng GHN, Viettel và không trùng nhóm Khác', () => {
  const groups = ['ghn', 'viettel', 'instant', 'spx', 'other'];
  for (const [doc, expected] of [
    [{ shipping_carrier: 'Giao Hàng Nhanh' }, 'ghn'],
    [{ data: { package_list: [{ tracking_number: 'GYTEST01' }] } }, 'ghn'],
    [{ data: { return_tracking_no: 'GYTEST02' } }, 'ghn'],
    [{ data: { carrier: 'Viettel Post' } }, 'viettel'],
    [{ checkoutShippingCarrier: 'VTP' }, 'viettel'],
    [{ shipping_carrier: 'SPX Express' }, 'spx'],
    [{ shipping_carrier: 'SPX Express', shipping_type: 'Hỏa tốc' }, 'instant'],
    [{ shipping_carrier: 'J&T Express' }, 'other'],
    [{ channel: 'shopee' }, 'other'],
  ]) {
    assert.deepEqual(groups.filter((group) => matchesCarrierQuery(doc, buildCancelReturnCarrierFilter(group))), [expected]);
  }
  assert.equal(buildCancelReturnCarrierFilter('all'), null);
});

// Mô phỏng trạng thái sàn cập nhật chậm sau xác nhận/in, không đụng dữ liệu thật.
test("đơn đã xác nhận hoặc in chỉ thuộc tab đã xử lý khi sàn còn chờ lấy hàng", () => {
  for (const raw of ["READY_TO_SHIP", "RETRY_SHIP", "PROCESSED"]) {
    for (const flags of [{}, { isPrepared: true }, { isPrinted: true }, { isPrepared: true, isPrinted: true }]) {
      const order = { channel: "shopee", status: "unprocessed", shopee_order_status: raw, trackingNumber: "SPX123456", ...flags };
      const packed = flags.isPrepared === true || flags.isPrinted === true;
      assert.equal(handover.matchesProcessedPickupTab(order), packed);
      assert.equal(handover.matchesUnprocessedPickupTab(order), !packed);
      for (const patch of [{ is_handed_over: true }, { status: "shipping" }, { status: "cancelled" }, { status: "completed" }]) {
        assert.equal(handover.matchesProcessedPickupTab({ ...order, ...patch }), false);
        assert.equal(handover.matchesUnprocessedPickupTab({ ...order, ...patch }), false);
      }
    }
  }
});

// Kiểm tra compatibility và singleton để import cũ/mới không tạo hai worker.
test("import cũ/mới cùng hàm và cùng trạng thái", () => {
  for (const key of Object.keys(oldWebhook)) assert.equal(oldWebhook[key], webhook[key]);
  for (const key of Object.keys(oldQueue)) assert.equal(oldQueue[key], queue[key]);
  for (const key of Object.keys(oldPdf)) assert.equal(oldPdf[key], pdf[key]);
  for (const [oldModule, newModule] of [[oldTracking, tracking], [oldHandover, handover], [oldScheduler, scheduler]]) {
    assert.deepEqual(Object.keys(oldModule), Object.keys(newModule));
    for (const key of Object.keys(oldModule)) assert.equal(oldModule[key], newModule[key]);
  }
});

test("cảnh báo đơn đã xử lý rồi bị hủy chỉ phát đúng điều kiện", () => {
  const now = new Date('2026-11-30T05:00:00.000Z');
  const sameDay = new Date('2026-11-30T04:00:00.000Z');
  const previous = {
    shopee_order_status: 'READY_TO_SHIP',
    isPrinted: true,
    lastPrintedAt: sameDay,
  };
  assert.equal(shouldCreateProcessedCancelAlert({
    current: previous,
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), true);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: { ...previous, lastPrintedAt: new Date('2026-11-29T14:00:00.000Z') },
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), false);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: { shopee_order_status: 'READY_TO_SHIP' },
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), false);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: previous,
    incoming: { shopee_order_status: 'IN_CANCEL' },
    eventAt: now,
    now,
  }), false);
  assert.equal(shouldCreateProcessedCancelAlert({
    current: { ...previous, shopee_order_status: 'CANCELLED' },
    incoming: { shopee_order_status: 'CANCELLED' },
    eventAt: now,
    now,
  }), false);
});

test("lookup giữ fallback ID, chuẩn hóa mã và loại đơn trùng", () => {
  const orders = [{ id: "shopee-ABC-123", orderSn: "ABC-123" }, { id: "local-2", orderSn: "XYZ" }];
  assert.equal(findOrderRecord(orders, " abc123 ").order, orders[0]);
  assert.equal(findOrderRecord(orders, "SHOPEE-ABC-123").index, 0);
  assert.equal(findOrderRecord(orders, "unknown"), null);
  assert.deepEqual(resolveOrdersFromRequest(orders, ["shopee-ABC-123"], ["ABC-123", "XYZ"]).map((hit) => hit.index), [0, 1]);
});

test("payload giữ uint64, data dạng chuỗi và fallback trạng thái", () => {
  const body = Buffer.from('{"shop_id":1234567890123456789,"data":"{\\"ordersn\\":\\"ABC\\",\\"status\\":\\"ready_to_ship\\"}"}');
  const payload = parseWebhookBody(body);
  assert.equal(payload.shop_id, "1234567890123456789");
  assert.equal(webhook.webhookOrderKey(payload), "1234567890123456789:ABC");
  assert.equal(extractShopeeWebhookRawStatus(payload), "READY_TO_SHIP");
  assert.deepEqual(readShopeePushData({ data: "invalid", status: "UNPAID" }), { data: "invalid", status: "UNPAID" });
  assert.equal(parseWebhookBody("[]"), null);
  assert.equal(parseWebhookBody(""), null);
  assert.equal(normalizeScannedCode(" ab-c "), "AB-C");
  assert.equal(isValidTrackingNo("0FG123"), false);
  assert.equal(isValidTrackingNo("GHN123456"), true);
  assert.equal(coerceShopeeWatermarkDate(1700000000).getTime(), 1700000000000);
  assert.equal(coerceShopeeWatermarkDate("invalid"), null);
});

// HTTP local + Mongo giả: không gọi API sàn hoặc ghi dữ liệu thật.
test("webhook ACK trước Mongo, enqueue, lỗi queue và HMAC giữ hành vi cũ", async (t) => {
  const previous = { key: process.env.SHOPEE_PARTNER_KEY, id: process.env.SHOPEE_PARTNER_ID };
  process.env.SHOPEE_PARTNER_KEY = "local-test-key";
  process.env.SHOPEE_PARTNER_ID = "123";
  t.after(() => {
    for (const [name, value] of [["SHOPEE_PARTNER_KEY", previous.key], ["SHOPEE_PARTNER_ID", previous.id]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const rows = [];
  let releaseWrite;
  let failQueue = false;
  let overflow = 0;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  t.mock.method(WebhookJob, "create", async (row) => {
    if (failQueue) throw new Error("test_queue_failure");
    await writeGate;
    rows.push(row);
    return row;
  });
  const app = express();
  app.use("/api/shopee", webhook.createShopeeWebhookRouter(async () => {}, "/webhook", {
    onQueueOverflow: () => { overflow += 1; },
  }));
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => { releaseWrite(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/shopee/webhook`;
  assert.equal((await fetch(url)).status, 200);
  const body = JSON.stringify({ shop_id: "123", data: { ordersn: "ABC", status: "UNPAID", update_time: Math.floor(Date.now() / 1000) } });
  const signature = crypto.createHmac("sha256", "local-test-key").update(url + "|" + body).digest("hex");
  assert.equal(verifyShopeeWebhookSignature(Buffer.from(body), signature, url), true);
  assert.equal(verifyShopeeWebhookSignature(Buffer.from(body), "bad", url), false);
  const response = await fetch(url, { method: "POST", headers: { authorization: signature }, body });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "OK");
  assert.equal(rows.length, 0);
  releaseWrite();
  const waitUntil = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i += 1) await delay(10);
    assert.ok(condition(), "Xử lý nền phải hoàn tất trong thời gian kiểm thử");
  };
  await waitUntil(() => rows.length === 1);
  assert.equal(rows[0].orderKey, "123:ABC");
  assert.equal(rows[0].state, "pending");
  assert.deepEqual(oldWebhook.getShopeeWebhookStats(), webhook.getShopeeWebhookStats());
  // HMAC sai vẫn tiếp tục như trước; refactor không sửa chính sách xác thực.
  await fetch(url, { method: "POST", body });
  await waitUntil(() => rows.length === 2);
  failQueue = true;
  assert.equal((await fetch(url, { method: "POST", body })).status, 200);
  await waitUntil(() => overflow === 1);
});

test("createProduct bỏ qua đọc inventory khi được yêu cầu nhưng giữ tương thích mặc định", async () => {
  let upsertCalls = 0;
  let cacheCalls = 0;
  initProductsController({
    searchProductsFromStore: async () => [],
    upsertProductsToStoreAsync: async () => { upsertCalls += 1; },
    loadLocalInventoryCache: async () => {
      cacheCalls += 1;
      return { products: [{ id: "cached-1" }], listings: [], updatedAt: "cached-at" };
    },
  });

  const invoke = async (body) => {
    const result = {};
    const res = {
      status(code) { result.status = code; return this; },
      json(payload) { result.body = payload; return payload; },
    };
    await createProduct({ body }, res);
    return result;
  };

  const fast = await invoke({ title: "Mic nhanh", sku: "FAST-1", includeInventory: false });
  assert.equal(fast.status, 201);
  assert.equal(fast.body.success, true);
  assert.equal(fast.body.product.sku, "FAST-1");
  assert.equal("localInventory" in fast.body, false);
  assert.equal("cacheUpdatedAt" in fast.body, false);
  assert.equal(cacheCalls, 0);
  assert.equal(upsertCalls, 1);

  const legacy = await invoke({ title: "Mic cũ", sku: "LEGACY-1" });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.body.localInventory[0].id, "cached-1");
  assert.equal(legacy.body.cacheUpdatedAt, "cached-at");
  assert.equal(cacheCalls, 1);

  const stringFlag = await invoke({ title: "Mic chuỗi", sku: "STRING-1", includeInventory: "false" });
  assert.equal(stringFlag.status, 201);
  assert.equal(stringFlag.body.localInventory[0].id, "cached-1");
  assert.equal(cacheCalls, 2);
});

test('Xóa một dòng kho gốc và giữ kiểm tra định danh', async () => {
  const { planInventoryRowDelete } = await import('../utils/inventorySkuDuplicates.js');
  const first = { id: 'p1', title: 'Cùng tên', children: [{ id: 'c1', sku: ' BT440 ', stock: 4 }, { id: 'keep', sku: 'KHAC', stock: 7 }] };
  const second = { id: 'p2', title: 'Cùng tên', children_models: [{ id: 'c2', sku: 'bt440', stock: 9 }] };
  const result = planInventoryRowDelete([first, second], { id: 'c1', parentId: 'p1', expectedSku: 'bt440', removesParent: false });
  assert.equal(result.status, 200);
  assert.equal(result.before, first);
  assert.deepEqual(result.next.children, [first.children[1]]);
  assert.equal(result.next.stock, 7);
  const duplicateInOtherParent = planInventoryRowDelete([first, { ...second, children_models: [{ id: 'c1', sku: 'bt440' }] }], { id: 'c1', parentId: 'p1', expectedSku: 'bt440', removesParent: false });
  assert.equal(duplicateInOtherParent.status, 200);
  assert.equal(duplicateInOtherParent.before, first);
  assert.equal(planInventoryRowDelete([first, second], { id: 'c1', parentId: 'p1', expectedSku: 'SKU-CŨ' }).status, 409);
  assert.equal(planInventoryRowDelete([first, { ...first }], { id: 'p1', parentId: null }).status, 409);
  assert.equal(planInventoryRowDelete([first, second], { id: 'c2', parentId: 'p2', removesParent: false }).status, 409);
  assert.equal(planInventoryRowDelete([first, second], { id: 'c2', parentId: 'p2', removesParent: true }).next, null);
});

test('Kho gốc không báo xóa thành công nếu nguồn lưu trữ vẫn thấy bản ghi', async () => {
  let storageStatus = 503;
  initProductsController({ mutateInventoryRowInStore: async () => storageStatus });
  const invoke = async () => {
    const result = { status: 200 };
    await deleteProduct({ params: { id: 'row-1' }, body: { parentId: null } }, {
      status(code) { result.status = code; return this; },
      json(body) { result.body = body; return body; },
    });
    return result;
  };
  const unconfirmed = await invoke();
  assert.equal(unconfirmed.status, 503);
  assert.match(unconfirmed.body.message, /vẫn xuất hiện/);
  assert.notEqual(unconfirmed.body.success, true);

  storageStatus = 200;
  assert.deepEqual(await invoke(), { status: 200, body: { success: true, deleted: 'row-1' } });
});

test('controller accepts a fresh-at-arrival queued push after 20 minutes, but rejects an old direct push', async () => {
  const oldDb = mongoose.connection.db;
  const oldState = mongoose.connection.readyState;
  mongoose.connection.db = { collection: () => ({
    findOne: async () => null, insertOne: async () => {}, deleteOne: async () => {},
  }) };
  mongoose.connection.readyState = 1;
  const previous = process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED;
  process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED = '0';
  try {
    const receivedAt = new Date(Date.now() - 20 * 60_000);
    const payload = { shop_id: '123', data: { ordersn: 'WAITED', update_time: Math.floor(receivedAt.getTime() / 1000) } };
    await webhookObservation.run({ receivedAt }, () => processShopeeWebhookPayload(payload));
    await assert.rejects(processShopeeWebhookPayload(payload), /stale_webhook_event/);
  } finally {
    mongoose.connection.db = oldDb;
    mongoose.connection.readyState = oldState;
    if (previous == null) delete process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED;
    else process.env.SHOPEE_WEBHOOK_ORDERS_ENABLED = previous;
  }
});
