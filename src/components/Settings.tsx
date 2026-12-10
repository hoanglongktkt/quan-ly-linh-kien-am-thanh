import React, { useState, useEffect } from 'react';
import { ChannelSettings, SyncLog, ConnectedShop } from '../types';
import { getPublicAppOrigin, apiFetch, parseJsonResponse } from '../utils/apiClient';
import { safeGetJson, safeSetItem } from '../utils/safeStorage';
import { 
  Key, 
  Settings, 
  Terminal, 
  Globe, 
  ArrowRight, 
  CheckCircle, 
  HelpCircle, 
  ShieldAlert,
  Server,
  Download,
  Plus,
  Trash2,
  Edit,
  RefreshCw,
  Store,
  Check,
  AlertTriangle,
  Lock,
  PlusCircle,
  Activity,
  Truck,
  Copy,
  Sparkles,
  Loader2
} from 'lucide-react';

type ShopConnState = 'online' | 'expired' | 'missing' | 'offline' | 'checking' | 'unknown';

interface SettingsProps {
  settings: ChannelSettings;
  onUpdateSettings: (settings: ChannelSettings) => void | Promise<boolean>;
  logs: SyncLog[];
  onClearLogs: () => void;
}

export default function SettingsView({ settings, onUpdateSettings, logs, onClearLogs }: SettingsProps) {
  const shops = settings.shops || [];

  // Modal / Form States
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingShop, setEditingShop] = useState<ConnectedShop | null>(null);

  // Form Fields
  const [platform, setPlatform] = useState<'shopee' | 'tiktok' | 'woocommerce'>('shopee');
  const [shopName, setShopName] = useState('');
  const [shopId, setShopId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [appKey, setAppKey] = useState('');
  const [wooUrl, setWooUrl] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [connected, setConnected] = useState(true);

  // Diagnostic states
  const [testingAPI, setTestingAPI] = useState<string | null>(null); // shop.id, 'all-shops' or null
  const [terminalLogs, setTerminalLogs] = useState<string[]>([]);
  const [shopConnectionStatus, setShopConnectionStatus] = useState<Record<string, ShopConnState>>({});
  const [shopConnectionMessages, setShopConnectionMessages] = useState<Record<string, string>>({});

  // Shopee Open Platform callback URLs — lấy từ backend (OAuth trỏ thẳng cPanel)
  const appOrigin = getPublicAppOrigin();
  const [shopeeRedirectUrl, setShopeeRedirectUrl] = useState(`${appOrigin}/api/shopee/callback`);
  const [shopeeWebhookUrl, setShopeeWebhookUrl] = useState(`${appOrigin}/api/shopee/webhook`);
  const [copiedUrlField, setCopiedUrlField] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await apiFetch('/api/config/public');
        const data = await parseJsonResponse<{ shopeeCallbackUrl?: string; shopeeWebhookUrl?: string }>(res);
        if (res.ok && data.shopeeCallbackUrl) {
          setShopeeRedirectUrl(data.shopeeCallbackUrl);
        }
        if (res.ok && data.shopeeWebhookUrl) {
          setShopeeWebhookUrl(data.shopeeWebhookUrl);
        }
      } catch {
        /* giữ fallback */
      }
    })();
  }, []);

  type CpanelHealthState = 'unknown' | 'checking' | 'online' | 'offline';
  const [cpanelHealth, setCpanelHealth] = useState<CpanelHealthState>('unknown');
  const [cpanelHealthMessage, setCpanelHealthMessage] = useState('');
  const [cpanelHealthDetail, setCpanelHealthDetail] = useState<Record<string, unknown> | null>(null);

  const checkCpanelBackend = async (opts?: { appendTerminal?: boolean }) => {
    setCpanelHealth('checking');
    setCpanelHealthMessage('Đang kiểm tra kết nối cPanel...');
    try {
      const res = await apiFetch('/api/health/cpanel');
      const data = await parseJsonResponse<{
        ok?: boolean;
        connected?: boolean;
        message?: string;
        cpanelBackendUrl?: string;
        latencyMs?: number;
        error?: string;
        errorCode?: string;
        hint?: string;
        dns?: { ipv4?: string[]; error?: string };
      }>(res);
      setCpanelHealthDetail(data as Record<string, unknown>);
      const online = Boolean(data.connected ?? data.ok);
      setCpanelHealth(online ? 'online' : 'offline');
      const msg =
        data.message ||
        data.hint ||
        (online
          ? `Backend OK${data.latencyMs != null ? ` (${data.latencyMs}ms)` : ''}`
          : [data.errorCode, data.error].filter(Boolean).join(': ') || 'Không kết nối được backend cPanel');
      setCpanelHealthMessage(msg);
      if (opts?.appendTerminal) {
        setTerminalLogs((prev) => [
          ...prev,
          `[LOG ${new Date().toLocaleTimeString('vi-VN')}] Backend cPanel: ${online ? '✅' : '❌'} ${msg}${data.cpanelBackendUrl ? ` — ${data.cpanelBackendUrl}` : ''}`,
        ]);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setCpanelHealth('offline');
      setCpanelHealthMessage(message);
      if (opts?.appendTerminal) {
        setTerminalLogs((prev) => [
          ...prev,
          `[LOG ${new Date().toLocaleTimeString('vi-VN')}] ❌ Backend cPanel: ${message}`,
        ]);
      }
    }
  };

  useEffect(() => {
    void checkCpanelBackend();
  }, []);

  const handleCopyUrl = (field: string, value: string) => {
    navigator.clipboard.writeText(value).then(() => {
      setCopiedUrlField(field);
      setTimeout(() => setCopiedUrlField(null), 1500);
    });
  };

  // Shipping Carrier configs (persist to localStorage)
  const [ghnConfig, setGhnConfig] = useState(() => {
    const saved = safeGetJson('omni_ghn_config', {
      connected: false,
      token: '',
      shopId: '',
      shopId1: '',
      shopId2: '',
      shopId3: '',
      ghnShopId1: '',
      ghnShopId2: '',
      ghnShopId3: '',
      service: 'standard',
    });
    const id1 = String(saved.shopId1 || saved.ghnShopId1 || saved.shopId || '').trim();
    const id2 = String(saved.shopId2 || saved.ghnShopId2 || '').trim();
    const id3 = String(saved.shopId3 || saved.ghnShopId3 || '').trim();
    return {
      connected: Boolean(saved.connected),
      token: String(saved.token || ''),
      shopId: id1 || id2 || id3,
      shopId1: id1,
      shopId2: id2,
      shopId3: id3,
      service: saved.service || 'standard',
    };
  });

  const [spxConfig, setSpxConfig] = useState(() =>
    safeGetJson('omni_spx_config', {
      connected: false,
      clientId: '',
      clientSecret: '',
      merchantId: '',
      apiUrl: 'https://spx.vn',
      createPath: '/open/api/v1/order/batch_create_order',
    }),
  );

  const [isTestingLogistics, setIsTestingLogistics] = useState<'ghn' | 'spx' | null>(null);

  // WooCommerce Product Sync Config & Job States
  const DEFAULT_DESC_FILTER_RULES = [
    {
      name: 'Nội quy chung của shop',
      start: '📌 QUY ĐỊNH MUA HÀNG',
      end: 'Xin cảm ơn quý khách',
      active: true,
    },
  ];
  const [wooSyncConfig, setWooSyncConfig] = useState(() => ({
    discountPercent: settings.wooSyncConfig?.discountPercent ?? 25,
    roundUnit: settings.wooSyncConfig?.roundUnit ?? 1000,
    showStrikePrice: settings.wooSyncConfig?.showStrikePrice !== false,
    defaultCategoryName: settings.wooSyncConfig?.defaultCategoryName || 'Tất cả sản phẩm',
    autoSyncEnabled: settings.wooSyncConfig?.autoSyncEnabled !== false,
    enableDescriptionFilter: settings.wooSyncConfig?.enableDescriptionFilter !== false,
    descriptionFilterRules:
      Array.isArray(settings.wooSyncConfig?.descriptionFilterRules) && settings.wooSyncConfig.descriptionFilterRules.length > 0
        ? settings.wooSyncConfig.descriptionFilterRules
        : DEFAULT_DESC_FILTER_RULES,
  }));
  const [newDescRuleStart, setNewDescRuleStart] = useState('📌 QUY ĐỊNH MUA HÀNG');
  const [newDescRuleEnd, setNewDescRuleEnd] = useState('Xin cảm ơn quý khách');
  const [showDescFilterTester, setShowDescFilterTester] = useState(false);
  const [sampleRawDesc, setSampleRawDesc] = useState(
    'Mạch công suất TPA3255 chính hãng.\nCông suất: 2 x 260W.\nĐiện áp: 36V–48V.\n\n📌 QUY ĐỊNH MUA HÀNG\n- Vui lòng quay video khi mở hàng.\n- Shop không giải quyết khi không có video.\nXin cảm ơn quý khách\n\nBảo hành sản phẩm 6 tháng.',
  );
  const [wooSyncJob, setWooSyncJob] = useState<{
    running: boolean;
    phase?: string;
    total?: number;
    processed?: number;
    succeeded?: number;
    failed?: number;
    message?: string;
    errors?: Array<{ sku?: string; title?: string; message?: string }>;
  } | null>(null);
  const [isDraftingWoo, setIsDraftingWoo] = useState(false);
  const [isSavingWooConfig, setIsSavingWooConfig] = useState(false);

  // Gemini AI config
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [geminiConfigured, setGeminiConfigured] = useState(false);
  const [geminiMaskedKey, setGeminiMaskedKey] = useState('');
  const [isSavingGemini, setIsSavingGemini] = useState(false);
  const [isTestingGemini, setIsTestingGemini] = useState(false);
  const [geminiToast, setGeminiToast] = useState<string | null>(null);

  useEffect(() => {
    const token = localStorage.getItem('admin_token');
    fetch('/api/settings/gemini-status', {
      headers: { Authorization: token ? `Bearer ${token}` : '' },
    })
      .then((r) => r.json())
      .then((data) => {
        if (data.configured) {
          setGeminiConfigured(true);
          setGeminiMaskedKey(data.maskedKey || '');
        }
      })
      .catch(() => {});
    fetch('/api/settings/logistics', {
      headers: { Authorization: token ? `Bearer ${token}` : '' },
    })
      .then((r) => r.json())
      .then((data) => {
        if (!data?.success) return;
        if (data.ghn) {
          setGhnConfig((prev) => {
            const prevToken = String(prev.token || '');
            const isFakeToken = !prevToken || prevToken.includes('••••') || prevToken.startsWith('ghn-tok-');
            const id1 = String(
              data.ghn.ghnShopId1 || data.ghn.ghnShopIds?.[0] || data.ghn.shopId || '',
            ).trim();
            const id2 = String(data.ghn.ghnShopId2 || data.ghn.ghnShopIds?.[1] || '').trim();
            const id3 = String(data.ghn.ghnShopId3 || data.ghn.ghnShopIds?.[2] || '').trim();
            const fallbackId = prev.shopId === '1938210' ? '' : String(prev.shopId1 || prev.shopId || '');
            return {
              ...prev,
              connected: Boolean(data.ghn.connected),
              shopId: id1 || id2 || id3 || fallbackId,
              shopId1: id1 || (id2 || id3 ? '' : fallbackId),
              shopId2: id2,
              shopId3: id3,
              token: isFakeToken ? '' : prevToken,
              service: data.ghn.service || prev.service || 'standard',
            };
          });
        }
        if (data.spx) {
          setSpxConfig((prev) => ({
            ...prev,
            connected: Boolean(data.spx.connected),
            clientId: data.spx.clientId || data.spx.userId || (prev.clientId === 'spx-client-id-demo' ? '' : prev.clientId),
            merchantId: data.spx.merchantId || prev.merchantId,
            clientSecret: String(prev.clientSecret || '').includes('••••') ? '' : prev.clientSecret,
            apiUrl: data.spx.apiUrl || prev.apiUrl || 'https://spx.vn',
            createPath: data.spx.createPath || prev.createPath || '/open/api/v1/order/batch_create_order',
          }));
        }
      })
      .catch(() => {});
  }, []);

  const showGeminiToast = (msg: string) => {
    setGeminiToast(msg);
    setTimeout(() => setGeminiToast(null), 3500);
  };

  const handleSaveGeminiKey = async () => {
    if (!geminiApiKey.trim()) {
      alert('Vui lòng nhập Gemini API Key!');
      return;
    }
    setIsSavingGemini(true);
    try {
      const token = localStorage.getItem('admin_token');
      const res = await fetch('/api/settings/update-gemini-key', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify({ apiKey: geminiApiKey.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Lưu thất bại');
      setGeminiConfigured(true);
      setGeminiMaskedKey(geminiApiKey.trim().slice(0, 4) + '••••' + geminiApiKey.trim().slice(-4));
      setGeminiApiKey('');
      showGeminiToast(data.message || 'Đã cập nhật API Key thành công!');
    } catch (err: any) {
      showGeminiToast(err.message || 'Lưu API Key thất bại');
    } finally {
      setIsSavingGemini(false);
    }
  };

  const handleTestGeminiKey = async () => {
    setIsTestingGemini(true);
    try {
      const token = localStorage.getItem('admin_token');
      const res = await fetch('/api/settings/test-gemini-key', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify({ apiKey: geminiApiKey.trim() || undefined }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'API Key không hợp lệ');
      showGeminiToast('Kết nối thành công!');
    } catch (err: any) {
      showGeminiToast(err.message || 'API Key không hợp lệ');
    } finally {
      setIsTestingGemini(false);
    }
  };

  const handleSaveLogistics = async (carrier: 'ghn' | 'spx', updated: any) => {
    if (carrier === 'ghn') {
      setGhnConfig(updated);
      safeSetItem('omni_ghn_config', JSON.stringify(updated));
    } else {
      setSpxConfig(updated);
      safeSetItem('omni_spx_config', JSON.stringify(updated));
    }
    try {
      const token = localStorage.getItem('admin_token');
      const res = await fetch('/api/settings/logistics', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify(
          carrier === 'ghn'
            ? {
                ghn: {
                  token: updated.token,
                  shopId: String(updated.shopId1 || updated.shopId2 || updated.shopId3 || updated.shopId || '').trim(),
                  ghnShopId1: String(updated.shopId1 || '').trim(),
                  ghnShopId2: String(updated.shopId2 || '').trim(),
                  ghnShopId3: String(updated.shopId3 || '').trim(),
                  ghnShopIds: [
                    String(updated.shopId1 || '').trim(),
                    String(updated.shopId2 || '').trim(),
                    String(updated.shopId3 || '').trim(),
                  ],
                  service: updated.service,
                },
              }
            : {
                spx: {
                  clientId: updated.clientId,
                  userId: updated.clientId,
                  clientSecret: updated.clientSecret,
                  secret: updated.clientSecret,
                  merchantId: updated.merchantId,
                  apiUrl: updated.apiUrl,
                  createPath: updated.createPath,
                },
              },
        ),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) {
        throw new Error(data.error || 'Lưu server thất bại');
      }
      alert(
        `Đã lưu cấu hình ${carrier === 'ghn' ? 'Giao Hàng Nhanh (GHN)' : 'Shopee SPX Express'} trên server.`,
      );
    } catch (err: any) {
      alert(
        `Đã lưu local nhưng server: ${err?.message || 'lỗi'}. Kiểm tra Token/Shop ID trên Cài đặt.`,
      );
    }
  };

  const runLogisticsDiagnostics = async (carrier: 'ghn' | 'spx') => {
    setIsTestingLogistics(carrier);
    setTerminalLogs([]);
    const stamp = () => new Date().toLocaleTimeString('vi-VN');
    const pushLog = (line: string) => {
      setTerminalLogs((prev) => [...prev, `[LOG ${stamp()}] ${line}`]);
    };

    try {
      const authToken = localStorage.getItem('admin_token');
      const headers = {
        'Content-Type': 'application/json',
        Authorization: authToken ? `Bearer ${authToken}` : '',
      };

      if (carrier === 'ghn') {
        const token = String(ghnConfig.token || '').trim();
        const shopId = String(
          ghnConfig.shopId1 || ghnConfig.shopId2 || ghnConfig.shopId3 || ghnConfig.shopId || '',
        ).trim();
        if (!token || !shopId || token.includes('••••') || token.startsWith('ghn-tok-')) {
          pushLog('THẤT BẠI: Vui lòng nhập Token và ít nhất 1 Shop ID');
          alert('Vui lòng nhập Token và ít nhất 1 Shop ID');
          return;
        }
        pushLog('[1/2] Gửi HTTP request thật tới máy chủ GHN (online-gateway.ghn.vn)...');
        const res = await fetch('/api/settings/test-ghn', {
          method: 'POST',
          headers,
          body: JSON.stringify({ token, shopId }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success !== true) {
          const msg = data.message || data.error || 'Token GHN không hợp lệ!';
          pushLog(`THẤT BẠI HTTP ${res.status}: ${msg}`);
          alert(msg);
          return;
        }
        pushLog('[2/2] HOÀN TẤT: Máy chủ GHN trả HTTP 200 — Kết nối thành công!');
        setGhnConfig((prev) => ({ ...prev, connected: true }));
        alert(data.message || 'Kết nối GHN thành công!');
        return;
      }

      const userId = String(spxConfig.clientId || '').trim();
      const secret = String(spxConfig.clientSecret || '').trim();
      if (!userId || !secret || secret.includes('••••')) {
        pushLog('THẤT BẠI: Vui lòng nhập Mã người dùng (User ID) và Secret Key');
        alert('Vui lòng nhập Mã người dùng (User ID) và Secret Key.');
        return;
      }
      pushLog('[1/2] Gọi SPX Open API với app-id = User ID (không dùng Account ID shop)...');
      const res = await fetch('/api/settings/test-spx', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          userId,
          clientId: userId,
          secret,
          clientSecret: secret,
          apiUrl: String(spxConfig.apiUrl || '').trim(),
          createPath: String(spxConfig.createPath || '').trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success !== true) {
        const msg = data.message || data.error || 'Kiểm tra kết nối SPX thất bại';
        pushLog(`THẤT BẠI HTTP ${res.status}: ${msg}`);
        alert(msg);
        return;
      }
      pushLog('[2/2] HOÀN TẤT: Máy chủ SPX trả HTTP 200 — Kết nối thành công!');
      setSpxConfig((prev) => ({ ...prev, connected: true }));
      alert(data.message || 'Kết nối SPX thành công!');
    } catch (err: any) {
      const msg = err?.message || 'Không kết nối được máy chủ vận chuyển';
      pushLog(`THẤT BẠI: ${msg}`);
      alert(msg);
    } finally {
      setIsTestingLogistics(null);
    }
  };

  const handleOpenAddModal = () => {
    setPlatform('shopee');
    setShopName('');
    setShopId('');
    setApiKey('');
    setAppKey('');
    setWooUrl('');
    setApiSecret('');
    setConnected(true);
    setEditingShop(null);
    setShowAddModal(true);
  };

  const handleOpenEditModal = (shop: ConnectedShop) => {
    setEditingShop(shop);
    setPlatform(shop.platform);
    setShopName(shop.shopName);
    setShopId(shop.shopId);
    setApiKey(shop.accessToken || shop.apiKey);
    setAppKey(shop.appKey || '');
    setWooUrl(shop.wooUrl || '');
    setApiSecret(shop.apiSecret || '');
    setConnected(shop.connected);
    setShowAddModal(true);
  };

  const handleSaveShop = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shopName.trim() || !shopId.trim() || !apiKey.trim()) {
      alert('Vui lòng điền đầy đủ các thông tin bắt buộc!');
      return;
    }
    if (platform === 'woocommerce' && !wooUrl.trim()) {
      alert('Vui lòng nhập URL website WordPress/WooCommerce!');
      return;
    }

    let nextSettings: ChannelSettings;

    const tiktokFields =
      platform === 'tiktok'
        ? {
            appKey: appKey.trim() || undefined,
            apiSecret: apiSecret.trim() || undefined,
            accessToken: apiKey.trim(),
            apiKey: apiKey.trim(),
          }
        : {
            apiKey: apiKey.trim(),
            apiSecret: platform === 'woocommerce' ? apiSecret.trim() : undefined,
          };

    if (editingShop) {
      const updatedShops = shops.map(s => s.id === editingShop.id ? {
        ...s,
        platform,
        shopName: shopName.trim(),
        shopId: shopId.trim(),
        ...tiktokFields,
        wooUrl: platform === 'woocommerce' ? wooUrl.trim() : undefined,
        connected
      } : s);
      nextSettings = { ...settings, shops: updatedShops };
    } else {
      const newShop: ConnectedShop = {
        id: `shop-${Date.now()}`,
        platform,
        shopName: shopName.trim(),
        shopId: shopId.trim(),
        ...tiktokFields,
        wooUrl: platform === 'woocommerce' ? wooUrl.trim() : undefined,
        connected,
        lastSynced: new Date().toISOString()
      };
      nextSettings = { ...settings, shops: [...shops, newShop] };
    }

    const ok = await onUpdateSettings(nextSettings);
    if (!ok) {
      alert('Lưu gian hàng thất bại — dữ liệu chưa được ghi lên máy chủ. Vui lòng thử lại.');
      return;
    }

    alert(editingShop
      ? `Đã cập nhật thông tin gian hàng: ${shopName}`
      : `Đã liên kết thành công gian hàng mới: ${shopName}`);

    setShowAddModal(false);
    setEditingShop(null);
  };

  const handleDeleteShop = async (id: string, name: string) => {
    if (confirm(`Bạn có chắc chắn muốn ngắt kết nối và xóa gian hàng "${name}" khỏi danh sách quản lý?`)) {
      const updatedShops = shops.filter(s => s.id !== id);
      const ok = await onUpdateSettings({ ...settings, shops: updatedShops });
      if (!ok) alert('Xóa gian hàng thất bại — dữ liệu chưa được cập nhật trên máy chủ.');
    }
  };

  useEffect(() => {
    setWooSyncConfig({
      discountPercent: settings.wooSyncConfig?.discountPercent ?? 25,
      roundUnit: settings.wooSyncConfig?.roundUnit ?? 1000,
      showStrikePrice: settings.wooSyncConfig?.showStrikePrice !== false,
      defaultCategoryName: settings.wooSyncConfig?.defaultCategoryName || 'Tất cả sản phẩm',
      autoSyncEnabled: settings.wooSyncConfig?.autoSyncEnabled !== false,
      enableDescriptionFilter: settings.wooSyncConfig?.enableDescriptionFilter !== false,
      descriptionFilterRules:
        Array.isArray(settings.wooSyncConfig?.descriptionFilterRules) && settings.wooSyncConfig.descriptionFilterRules.length > 0
          ? settings.wooSyncConfig.descriptionFilterRules
          : DEFAULT_DESC_FILTER_RULES,
    });
  }, [settings.wooSyncConfig]);

  const previewCleanedDescription = (() => {
    if (!wooSyncConfig.enableDescriptionFilter) {
      return { text: sampleRawDesc, removedCount: 0 };
    }
    let text = sampleRawDesc;
    let removedCount = 0;
    for (const rule of wooSyncConfig.descriptionFilterRules) {
      if (!rule.active) continue;
      const start = rule.start.trim();
      const end = rule.end.trim();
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
    return { text: text.replace(/\n{3,}/g, '\n\n').trim(), removedCount };
  })();

  const handleAddDescFilterRule = () => {
    const start = newDescRuleStart.trim();
    const end = newDescRuleEnd.trim();
    if (!start || !end) {
      alert('Vui lòng nhập đủ Câu bắt đầu và Câu kết thúc đoạn cần xóa.');
      return;
    }
    setWooSyncConfig((prev) => {
      const exists = prev.descriptionFilterRules.some(
        (r) => r.start.trim().toLowerCase() === start.toLowerCase() && r.end.trim().toLowerCase() === end.toLowerCase(),
      );
      if (exists) return prev;
      return {
        ...prev,
        descriptionFilterRules: [
          ...prev.descriptionFilterRules,
          { name: `Mẫu lọc ${prev.descriptionFilterRules.length + 1}`, start, end, active: true },
        ],
      };
    });
    setNewDescRuleStart('');
    setNewDescRuleEnd('');
  };

  const handleToggleDescFilterRule = (idx: number) => {
    setWooSyncConfig((prev) => ({
      ...prev,
      descriptionFilterRules: prev.descriptionFilterRules.map((r, i) => (i === idx ? { ...r, active: !r.active } : r)),
    }));
  };

  const handleRemoveDescFilterRule = (idx: number) => {
    setWooSyncConfig((prev) => ({
      ...prev,
      descriptionFilterRules: prev.descriptionFilterRules.filter((_, i) => i !== idx),
    }));
  };

  useEffect(() => {
    if (!wooSyncJob?.running) return;
    const timer = window.setInterval(async () => {
      try {
        const token = localStorage.getItem('admin_token');
        const res = await apiFetch('/api/woocommerce/products/sync-status', {
          headers: { Authorization: token ? `Bearer ${token}` : '' },
        });
        const data = await parseJsonResponse<any>(res);
        if (data?.success) {
          setWooSyncJob(data);
        }
      } catch {
        /* ignore polling error */
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [wooSyncJob?.running]);

  const handleSaveWooSyncConfig = async () => {
    setIsSavingWooConfig(true);
    try {
      const ok = await onUpdateSettings({
        ...settings,
        wooSyncConfig: {
          discountPercent: Math.min(99, Math.max(0, Number(wooSyncConfig.discountPercent) || 0)),
          roundUnit: Math.max(1, Number(wooSyncConfig.roundUnit) || 1000),
          showStrikePrice: Boolean(wooSyncConfig.showStrikePrice),
          defaultCategoryName: wooSyncConfig.defaultCategoryName.trim() || 'Tất cả sản phẩm',
          autoSyncEnabled: Boolean(wooSyncConfig.autoSyncEnabled),
          enableDescriptionFilter: Boolean(wooSyncConfig.enableDescriptionFilter),
          descriptionFilterRules: wooSyncConfig.descriptionFilterRules
            .map((r, idx) => ({
              name: r.name.trim() || `Mẫu lọc ${idx + 1}`,
              start: r.start.trim(),
              end: r.end.trim(),
              active: r.active !== false,
            }))
            .filter((r) => r.start && r.end),
        },
      });
      if (ok) {
        alert('Đã lưu cấu hình đồng bộ sản phẩm WooCommerce!');
      } else {
        alert('Lưu cấu hình thất bại, vui lòng thử lại.');
      }
    } finally {
      setIsSavingWooConfig(false);
    }
  };

  const handleDraftAllWooProducts = async () => {
    if (
      !confirm(
        'Thao tác này sẽ chuyển TOÀN BỘ sản phẩm đang hiển thị (publish) trên WooCommerce về trạng thái Nháp (Draft). Bạn chắc chắn muốn thực hiện?',
      )
    ) {
      return;
    }
    setIsDraftingWoo(true);
    try {
      const token = localStorage.getItem('admin_token');
      const res = await apiFetch('/api/woocommerce/products/draft-all', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify({}),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.status) {
        setWooSyncJob(data.status);
      } else if (!res.ok) {
        alert(data?.message || 'Đưa sản phẩm về Nháp thất bại.');
      }
    } catch (err: any) {
      alert(err?.message || 'Lỗi kết nối khi đưa sản phẩm về Nháp.');
    } finally {
      setIsDraftingWoo(false);
    }
  };

  const handleStartWooFullSync = async (forceResync: boolean) => {
    if (
      forceResync &&
      !confirm(
        'Đồng bộ lại toàn bộ từ đầu sẽ đẩy lại toàn bộ sản phẩm Shopee sang WooCommerce (kèm ảnh và biến thể). Quá trình chạy nền và có thể mất vài phút với >1.000 SKU. Tiếp tục?',
      )
    ) {
      return;
    }
    try {
      const token = localStorage.getItem('admin_token');
      const res = await apiFetch('/api/woocommerce/products/full-sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify({ forceResync, pricingConfig: wooSyncConfig }),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.status) {
        setWooSyncJob(data.status);
      } else if (!res.ok) {
        alert(data?.message || 'Không thể bắt đầu đồng bộ WooCommerce.');
      }
    } catch (err: any) {
      alert(err?.message || 'Lỗi khởi chạy đồng bộ WooCommerce.');
    }
  };

  const handleStartWooImagesSync = async () => {
    if (
      !confirm(
        'Hệ thống sẽ lấy đủ bộ ảnh gallery từ Shopee và chỉ cập nhật phần ảnh cho các sản phẩm đã có trên WooCommerce (giữ nguyên giá, tồn kho, biến thể và link SP). Tiếp tục?',
      )
    ) {
      return;
    }
    try {
      const token = localStorage.getItem('admin_token');
      const res = await apiFetch('/api/woocommerce/products/sync-images', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify({}),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.status) {
        setWooSyncJob(data.status);
      } else if (!res.ok) {
        alert(data?.message || 'Không thể bắt đầu cập nhật ảnh WooCommerce.');
      }
    } catch (err: any) {
      alert(err?.message || 'Lỗi khởi chạy cập nhật ảnh WooCommerce.');
    }
  };

  const handleStartWooCleanDescriptions = async () => {
    const activeRules = wooSyncConfig.descriptionFilterRules.filter((r) => r.active && r.start.trim() && r.end.trim());
    if (!wooSyncConfig.enableDescriptionFilter || activeRules.length === 0) {
      alert('Vui lòng bật "Tự động lọc nội quy khỏi mô tả" và có ít nhất 1 mẫu lọc đang dùng.');
      return;
    }
    if (
      !confirm(
        `Hệ thống sẽ quét và xóa các đoạn nội quy khớp ${activeRules.length} mẫu lọc trong mô tả của toàn bộ sản phẩm đang có trên WooCommerce (giữ nguyên ảnh, giá, tồn kho, biến thể). Tiếp tục?`,
      )
    ) {
      return;
    }
    try {
      const token = localStorage.getItem('admin_token');
      const res = await apiFetch('/api/woocommerce/products/clean-descriptions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify({ pricingConfig: wooSyncConfig }),
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.status) {
        setWooSyncJob(data.status);
      } else if (!res.ok) {
        alert(data?.message || 'Không thể bắt đầu lọc mô tả WooCommerce.');
      }
    } catch (err: any) {
      alert(err?.message || 'Lỗi khởi chạy lọc mô tả WooCommerce.');
    }
  };

  const handleStopWooFullSync = async () => {
    try {
      const token = localStorage.getItem('admin_token');
      const res = await apiFetch('/api/woocommerce/products/stop-sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
      });
      const data = await parseJsonResponse<any>(res);
      if (data?.status) {
        setWooSyncJob(data.status);
      }
    } catch (err: any) {
      alert(err?.message || 'Lỗi khi gửi lệnh dừng.');
    }
  };

  const handleShopeeOAuth = async (shop: ConnectedShop) => {
    const targetId = String(shop.shopId || '').trim();
    if (!targetId) {
      alert('Shop ID trống — hãy sửa gian hàng và nhập Shop ID (VD: 241215004) trước khi OAuth.');
      return;
    }
    if (
      !window.confirm(
        `OAuth Shopee cho shop ID: ${targetId}\n\n` +
          'Trên trang Shopee, bạn PHẢI authorize đúng shop này.\n' +
          'Nếu Shopee hiện shop khác (VD: 831052930), hãy đăng xuất tài khoản Shopee Seller và thử lại.',
      )
    ) {
      return;
    }
    try {
      const token = localStorage.getItem('admin_token');
      const res = await apiFetch(`/api/shopee/auth-url?shop_id=${encodeURIComponent(shop.shopId)}`, {
        headers: { Authorization: token ? `Bearer ${token}` : '' },
      });
      const data = await parseJsonResponse<{ success?: boolean; url?: string; error?: string; message?: string }>(res);
      if (!res.ok || !data.success || !data.url) {
        throw new Error(data.message || data.error || 'Không tạo được link OAuth Shopee');
      }
      window.location.href = data.url;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      alert(`OAuth Shopee thất bại: ${message}`);
    }
  };

  const handleToggleSync = async (shop: ConnectedShop) => {
    const updatedShops = shops.map(s => s.id === shop.id ? {
      ...s,
      connected: !s.connected
    } : s);

    const ok = await onUpdateSettings({ ...settings, shops: updatedShops });
    if (!ok) {
      alert('Cập nhật trạng thái đồng bộ thất bại.');
      return;
    }

    const toggled = updatedShops.find(s => s.id === shop.id);
    if (toggled) {
      void checkShopConnections([toggled], { silent: true });
    }
  };

  const applyConnectionResults = (
    statuses: Record<string, { online: boolean; connection_status?: string; message: string }>,
    targetShops: ConnectedShop[],
    opts?: { appendTerminal?: boolean },
  ) => {
    setShopConnectionStatus((prev) => {
      const next = { ...prev };
      for (const shop of targetShops) {
        const result = statuses[shop.id];
        if (!result) continue;
        const cs = String(result.connection_status || '').toLowerCase();
        if (cs === 'online' || cs === 'expired' || cs === 'missing') {
          next[shop.id] = cs as ShopConnState;
        } else {
          next[shop.id] = result.online ? 'online' : 'offline';
        }
      }
      return next;
    });
    setShopConnectionMessages((prev) => {
      const next = { ...prev };
      for (const shop of targetShops) {
        const result = statuses[shop.id];
        if (result) next[shop.id] = result.message;
      }
      return next;
    });

    if (opts?.appendTerminal) {
      const time = new Date().toLocaleTimeString('vi-VN');
      const lines = targetShops.flatMap((shop) => {
        const result = statuses[shop.id];
        if (!result) return [];
        const cs = String(result.connection_status || (result.online ? 'online' : 'offline'));
        const icon = cs === 'online' ? '✅' : cs === 'expired' ? '⚠️' : '❌';
        return [
          `[LOG ${time}] ${shop.shopName} (${shop.platform.toUpperCase()}): ${icon} ${cs} — ${result.message}`,
        ];
      });
      if (lines.length) {
        setTerminalLogs((prev) => [...prev, ...lines]);
      }
    }
  };

  const checkShopConnections = async (
    targetShops: ConnectedShop[],
    opts?: { silent?: boolean; appendTerminal?: boolean; testingId?: string | null },
  ) => {
    if (!targetShops.length) return;

    const testingId = opts?.testingId ?? (targetShops.length === 1 ? targetShops[0].id : 'all-shops');
    setTestingAPI(testingId);
    setShopConnectionStatus((prev) => {
      const next = { ...prev };
      for (const shop of targetShops) next[shop.id] = 'checking';
      return next;
    });

    try {
      const token = localStorage.getItem('admin_token');
      const res = await apiFetch('/api/settings/shop-connection-status', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: token ? `Bearer ${token}` : '',
        },
        body: JSON.stringify({ shops: targetShops }),
      });
      const data = await parseJsonResponse<{
        success?: boolean;
        statuses?: Record<string, { online: boolean; connection_status?: string; message: string }>;
        error?: string;
        message?: string;
      }>(res);
      if (!res.ok || !data.success || !data.statuses) {
        throw new Error(data.message || data.error || 'Kiểm tra kết nối thất bại');
      }
      applyConnectionResults(data.statuses, targetShops, { appendTerminal: opts?.appendTerminal });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      setShopConnectionStatus((prev) => {
        const next = { ...prev };
        for (const shop of targetShops) {
          // Fallback theo connection_status từ settings nếu API lỗi
          const fromSettings = shop.connection_status;
          next[shop.id] = fromSettings === 'online' || fromSettings === 'expired' || fromSettings === 'missing'
            ? fromSettings
            : 'offline';
        }
        return next;
      });
      if (!opts?.silent) {
        setTerminalLogs((prev) => [
          ...prev,
          `[LOG ${new Date().toLocaleTimeString('vi-VN')}] ❌ Lỗi kiểm tra kết nối: ${message}`,
        ]);
      }
    } finally {
      setTestingAPI(null);
    }
  };

  // Đồng bộ trạng thái từ connection_status trên settings (API /channels đã tính sẵn).
  useEffect(() => {
    if (!shops.length) return;
    setShopConnectionStatus((prev) => {
      const next = { ...prev };
      for (const shop of shops) {
        const cs = shop.connection_status;
        if ((cs === 'online' || cs === 'expired' || cs === 'missing') && next[shop.id] !== 'checking') {
          next[shop.id] = cs;
        }
      }
      return next;
    });
    setShopConnectionMessages((prev) => {
      const next = { ...prev };
      for (const shop of shops) {
        if (shop.connection_message) next[shop.id] = shop.connection_message;
      }
      return next;
    });
  }, [shops.map((s) => `${s.id}:${s.connection_status || ''}:${s.connection_message || ''}`).join('|')]);

  useEffect(() => {
    if (!shops.length) return;
    let cancelled = false;
    let timer: number | null = null;
    let pausedForHidden = false;
    const tick = async () => {
      if (cancelled) return;
      // Dừng hẳn khi tab ẩn — không dùng setInterval thô (tránh dồn ứ khi tab ngủ lâu),
      // resume có kiểm soát qua onVisible bên dưới.
      if (document.visibilityState === 'hidden') {
        pausedForHidden = true;
        return;
      }
      await checkShopConnections(shops, { silent: true });
      if (!cancelled) timer = window.setTimeout(tick, 120_000);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && pausedForHidden) {
        pausedForHidden = false;
        if (timer != null) {
          window.clearTimeout(timer);
          timer = null;
        }
        void tick();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    void tick();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (timer != null) window.clearTimeout(timer);
    };
  }, [shops.length, settings.shops?.map((s) => `${s.id}:${s.connected}:${s.platform}:${s.shopId}`).join('|')]);

  const renderShopConnectionStatus = (shop: ConnectedShop) => {
    const status = shopConnectionStatus[shop.id] ?? shop.connection_status ?? 'unknown';
    const isChecking = status === 'checking' || status === 'unknown' || testingAPI === shop.id || testingAPI === 'all-shops';
    const tooltip =
      shopConnectionMessages[shop.id] ||
      shop.connection_message ||
      'Kiểm tra kết nối API';

    let label = 'Offline';
    let colorClass = 'text-red-600';
    let btnClass = 'border-red-100 bg-red-50 text-red-600 hover:bg-red-100';

    if (isChecking) {
      label = '...';
      colorClass = 'text-gray-400';
      btnClass = 'border-gray-200 bg-gray-50 text-gray-400';
    } else if (status === 'online') {
      label = 'Online';
      colorClass = 'text-blue-600';
      btnClass = 'border-blue-100 bg-blue-50 text-blue-600 hover:bg-blue-100';
    } else if (status === 'expired') {
      label = 'Token Hết Hạn';
      colorClass = 'text-amber-600';
      btnClass = 'border-amber-200 bg-amber-50 text-amber-600 hover:bg-amber-100';
    } else if (status === 'missing') {
      label = 'Chưa kết nối';
      colorClass = 'text-gray-500';
      btnClass = 'border-gray-200 bg-gray-50 text-gray-500 hover:bg-gray-100';
    }

    return (
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => checkShopConnections([shop], { appendTerminal: true, testingId: shop.id })}
          disabled={testingAPI !== null}
          className={`p-1.5 rounded-lg border transition-all disabled:opacity-50 ${btnClass}`}
          title={tooltip}
        >
          <RefreshCw className={`w-4 h-4 ${isChecking ? 'animate-spin' : ''}`} />
        </button>
        <span className={`text-[11px] font-bold min-w-[52px] whitespace-nowrap ${colorClass}`} title={tooltip}>
          {label}
        </span>
      </div>
    );
  };

  // Run connection diagnostics for a single shop
  const runDiagnostics = (shop: ConnectedShop) => {
    setTerminalLogs([
      `[LOG ${new Date().toLocaleTimeString('vi-VN')}] Bắt đầu kiểm tra kết nối: ${shop.shopName}...`,
    ]);
    void checkShopConnections([shop], { appendTerminal: true, testingId: shop.id });
  };

  // Run connection diagnostics for ALL active shops simultaneously!
  const runDiagnosticsAll = () => {
    const activeShops = shops.filter(s => s.connected);
    if (activeShops.length === 0) {
      alert('Không có gian hàng nào đang được kích hoạt kết nối để kiểm tra đồng bộ!');
      return;
    }
    setTerminalLogs([
      `[LOG ${new Date().toLocaleTimeString('vi-VN')}] Đang kiểm tra ${activeShops.length} gian hàng...`,
    ]);
    void checkShopConnections(activeShops, { appendTerminal: true, testingId: 'all-shops' });
  };

  const shopeeShops = shops.filter(s => s.platform === 'shopee');
  const tiktokShops = shops.filter(s => s.platform === 'tiktok');
  const woocommerceShops = shops.filter(s => s.platform === 'woocommerce');
  const activeShopsCount = shops.filter(s => s.connected).length;
  const onlineShopsCount = shops.filter((s) => shopConnectionStatus[s.id] === 'online').length;
  const uiBuildId = String(import.meta.env.VITE_BUILD_ID || 'dev').slice(0, 19);

  return (
    <div className="space-y-6">
      {/* Multi-Shop Statistics Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-xs flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-orange-50 text-orange-600 flex items-center justify-center font-bold">
            <Store className="w-6 h-6" />
          </div>
          <div>
            <span className="text-[11px] text-gray-400 uppercase font-bold tracking-wide">Gian hàng Shopee</span>
            <h3 className="text-xl font-extrabold text-gray-900 mt-0.5">{shopeeShops.length} gian hàng</h3>
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-xs flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-zinc-900 text-white flex items-center justify-center font-bold">
            <Store className="w-6 h-6" />
          </div>
          <div>
            <span className="text-[11px] text-gray-400 uppercase font-bold tracking-wide">Gian hàng TikTok Shop</span>
            <h3 className="text-xl font-extrabold text-gray-900 mt-0.5">{tiktokShops.length} gian hàng</h3>
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-xs flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
            <Globe className="w-6 h-6" />
          </div>
          <div>
            <span className="text-[11px] text-gray-400 uppercase font-bold tracking-wide">Web WooCommerce</span>
            <h3 className="text-xl font-extrabold text-gray-900 mt-0.5">{woocommerceShops.length} trang web</h3>
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-xs flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold">
            <Activity className="w-6 h-6" />
          </div>
          <div>
            <span className="text-[11px] text-gray-400 uppercase font-bold tracking-wide">Trạng thái đồng bộ</span>
            <h3 className="text-xl font-extrabold text-emerald-600 mt-0.5">{onlineShopsCount} / {shops.length} Online</h3>
          </div>
        </div>
      </div>

      {/* Connection Manager Actions Bar */}
      <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h3 className="text-base font-bold text-gray-900 flex items-center gap-2">
            <Key className="w-5 h-5 text-blue-600" /> Quản Lý Đa Gian Hàng Đồng Bộ API
          </h3>
          <p className="text-xs text-gray-400 mt-1">Cấu hình kết nối API API Partner, phân tách từng gian hàng độc lập để đồng bộ cùng lúc.</p>
          <p className="text-[10px] text-gray-300 font-mono mt-0.5" title="Dùng để xác nhận bản UI đã deploy">UI build: {uiBuildId}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-2 py-1 rounded-lg border ${
                cpanelHealth === 'checking' || cpanelHealth === 'unknown'
                  ? 'bg-gray-50 border-gray-200 text-gray-500'
                  : cpanelHealth === 'online'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : 'bg-red-50 border-red-200 text-red-700'
              }`}
              title={cpanelHealthDetail ? JSON.stringify(cpanelHealthDetail) : cpanelHealthMessage}
            >
              <Server className="w-3.5 h-3.5" />
              Backend cPanel:{' '}
              {cpanelHealth === 'checking' || cpanelHealth === 'unknown'
                ? 'Đang kiểm tra...'
                : cpanelHealth === 'online'
                  ? 'Online'
                  : 'Offline'}
            </span>
            <button
              type="button"
              onClick={() => void checkCpanelBackend({ appendTerminal: true })}
              disabled={cpanelHealth === 'checking'}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-bold rounded-lg border border-gray-200 bg-white hover:bg-gray-50 disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${cpanelHealth === 'checking' ? 'animate-spin' : ''}`} />
              Test cPanel
            </button>
            {cpanelHealthMessage ? (
              <span className="text-[10px] text-gray-400 truncate max-w-md">{cpanelHealthMessage}</span>
            ) : null}
          </div>
        </div>

        <div className="flex gap-2 shrink-0">
          <button 
            onClick={runDiagnosticsAll}
            disabled={testingAPI !== null}
            className="px-4 py-2.5 bg-gray-50 hover:bg-gray-100 disabled:opacity-50 text-gray-700 border border-gray-200 rounded-xl text-xs font-bold transition-all flex items-center gap-2"
          >
            <RefreshCw className={`w-4 h-4 ${testingAPI === 'all-shops' ? 'animate-spin' : ''}`} /> Đồng bộ tất cả gian hàng
          </button>
          <button 
            onClick={handleOpenAddModal}
            className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition-all flex items-center gap-2 shadow-sm"
          >
            <PlusCircle className="w-4.5 h-4.5" /> Kết Nối Gian Hàng Mới
          </button>
        </div>
      </div>

      {/* Shops Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Shopee Channel Card */}
        <div className="bg-white rounded-2xl border border-gray-100 shadow-xs overflow-hidden flex flex-col">
          <div className="bg-orange-50/50 p-4 border-b border-orange-100/50 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="p-1 px-2.5 bg-orange-500 text-white text-xs font-extrabold rounded-lg uppercase">Shopee</span>
              <span className="text-xs font-bold text-orange-800">Cổng Kết Nối Shopee API ({shopeeShops.length})</span>
            </div>
            <span className="text-xs font-mono font-bold text-orange-600 bg-orange-50 px-2 py-0.5 rounded-full border border-orange-100">Active</span>
          </div>

          <div className="p-4 flex-1 space-y-4">
            {shopeeShops.length === 0 ? (
              <div className="py-8 text-center text-gray-400 text-xs">
                Chưa có gian hàng Shopee nào được kết nối. Nhấp "Kết Nối Gian Hàng Mới" để thêm.
              </div>
            ) : (
              <div className="divide-y divide-gray-50">
                {shopeeShops.map(shop => (
                  <div key={shop.id} className="py-3.5 flex items-center justify-between gap-4 first:pt-0 last:pb-0">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Store className="w-4 h-4 text-gray-400 shrink-0" />
                        <span className="font-bold text-gray-800 text-sm">{shop.shopName}</span>
                      </div>
                      <div className="text-xs text-gray-400 font-mono flex items-center gap-4">
                        <span>Shop ID: {shop.shopId}</span>
                        <span className="text-[10px] bg-slate-100 text-slate-500 px-1.5 py-0.2 rounded font-sans flex items-center gap-1">
                          <Lock className="w-3 h-3" /> Token ẩn
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {renderShopConnectionStatus(shop)}

                      <button
                        type="button"
                        onClick={() => handleShopeeOAuth(shop)}
                        className="px-2 py-1.5 rounded-lg border border-orange-200 bg-orange-50 text-orange-700 text-[10px] font-bold uppercase tracking-wide hover:bg-orange-100 transition-all"
                        title={`Ủy quyền OAuth Shopee cho shop ${shop.shopId}`}
                      >
                        OAuth
                      </button>

                      <button
                        onClick={() => handleToggleSync(shop)}
                        className={`px-2 py-1.5 rounded-lg border text-[10px] font-bold uppercase tracking-wide transition-all ${
                          shop.connected
                            ? 'bg-blue-50 border-blue-100 text-blue-700 hover:bg-blue-100'
                            : 'bg-gray-50 border-gray-200 text-gray-400 hover:bg-gray-100'
                        }`}
                        title={shop.connected ? 'Tắt tự động đồng bộ' : 'Bật tự động đồng bộ'}
                      >
                        {shop.connected ? 'Sync ON' : 'Sync OFF'}
                      </button>

                      <button
                        onClick={() => handleOpenEditModal(shop)}
                        className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-all"
                        title="Sửa"
                      >
                        <Edit className="w-4 h-4" />
                      </button>

                      <button
                        onClick={() => handleDeleteShop(shop.id, shop.shopName)}
                        className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-all"
                        title="Xóa gian hàng"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* TikTok Shop Channel Card */}
        <div className="bg-white rounded-2xl border border-gray-100 shadow-xs overflow-hidden flex flex-col">
          <div className="bg-zinc-50 p-4 border-b border-zinc-200/50 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="p-1 px-2.5 bg-zinc-900 text-white text-xs font-extrabold rounded-lg uppercase">TikTok</span>
              <span className="text-xs font-bold text-zinc-800">Cổng Kết Nối TikTok Shop API ({tiktokShops.length})</span>
            </div>
            <span className="text-xs font-mono font-bold text-zinc-600 bg-zinc-100 px-2 py-0.5 rounded-full border border-zinc-200">Active</span>
          </div>

          <div className="p-4 flex-1 space-y-4">
            {tiktokShops.length === 0 ? (
              <div className="py-8 text-center text-gray-400 text-xs">
                Chưa có gian hàng TikTok Shop nào được kết nối. Nhấp "Kết Nối Gian Hàng Mới" để thêm.
              </div>
            ) : (
              <div className="divide-y divide-gray-50">
                {tiktokShops.map(shop => (
                  <div key={shop.id} className="py-3.5 flex items-center justify-between gap-4 first:pt-0 last:pb-0">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Store className="w-4 h-4 text-gray-400 shrink-0" />
                        <span className="font-bold text-gray-800 text-sm">{shop.shopName}</span>
                      </div>
                      <div className="text-xs text-gray-400 font-mono flex items-center gap-4">
                        <span>Seller ID: {shop.shopId}</span>
                        <span className="text-[10px] bg-slate-100 text-slate-500 px-1.5 py-0.2 rounded font-sans flex items-center gap-1">
                          <Lock className="w-3 h-3" /> Token ẩn
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {renderShopConnectionStatus(shop)}

                      <button
                        onClick={() => handleToggleSync(shop)}
                        className={`px-2 py-1.5 rounded-lg border text-[10px] font-bold uppercase tracking-wide transition-all ${
                          shop.connected
                            ? 'bg-blue-50 border-blue-100 text-blue-700 hover:bg-blue-100'
                            : 'bg-gray-50 border-gray-200 text-gray-400 hover:bg-gray-100'
                        }`}
                        title={shop.connected ? 'Tắt tự động đồng bộ' : 'Bật tự động đồng bộ'}
                      >
                        {shop.connected ? 'Sync ON' : 'Sync OFF'}
                      </button>

                      <button
                        onClick={() => handleOpenEditModal(shop)}
                        className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-all"
                        title="Sửa"
                      >
                        <Edit className="w-4 h-4" />
                      </button>

                      <button
                        onClick={() => handleDeleteShop(shop.id, shop.shopName)}
                        className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-all"
                        title="Xóa gian hàng"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* WooCommerce Website Channel Card */}
        <div className="bg-white rounded-2xl border border-gray-100 shadow-xs overflow-hidden flex flex-col">
          <div className="bg-indigo-50/50 p-4 border-b border-indigo-100/50 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="p-1 px-2.5 bg-indigo-600 text-white text-xs font-extrabold rounded-lg uppercase">WooCommerce</span>
              <span className="text-xs font-bold text-indigo-800">Đồng bộ Web WordPress ({woocommerceShops.length})</span>
            </div>
            <span className="text-xs font-mono font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-full border border-indigo-100">Active</span>
          </div>

          <div className="p-4 flex-1 space-y-4">
            {woocommerceShops.length === 0 ? (
              <div className="py-8 text-center text-gray-400 text-xs">
                Chưa kết nối website WooCommerce nào. Nhấp "Kết Nối Gian Hàng Mới" và chọn WooCommerce để thêm.
              </div>
            ) : (
              <div className="divide-y divide-gray-50">
                {woocommerceShops.map(shop => (
                  <div key={shop.id} className="py-3.5 flex items-center justify-between gap-4 first:pt-0 last:pb-0">
                    <div className="space-y-1 max-w-[65%]">
                      <div className="flex items-center gap-2">
                        <Globe className="w-4 h-4 text-indigo-500 shrink-0" />
                        <span className="font-bold text-gray-800 text-sm truncate">{shop.shopName}</span>
                      </div>
                      <div className="text-xs text-gray-400 font-mono flex flex-col gap-1">
                        <span className="truncate text-indigo-600 font-semibold">{shop.wooUrl}</span>
                        <div className="flex items-center gap-2">
                          <span>Key: {shop.shopId.substring(0, 10)}...</span>
                          <span className="text-[10px] bg-slate-100 text-slate-500 px-1.5 py-0.2 rounded font-sans flex items-center gap-1">
                            <Lock className="w-3 h-3" /> REST API Secret ẩn
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {renderShopConnectionStatus(shop)}

                      <button
                        onClick={() => handleToggleSync(shop)}
                        className={`px-2 py-1.5 rounded-lg border text-[10px] font-bold uppercase tracking-wide transition-all ${
                          shop.connected
                            ? 'bg-blue-50 border-blue-100 text-blue-700 hover:bg-blue-100'
                            : 'bg-gray-50 border-gray-200 text-gray-400 hover:bg-gray-100'
                        }`}
                        title={shop.connected ? 'Tắt tự động đồng bộ' : 'Bật tự động đồng bộ'}
                      >
                        {shop.connected ? 'Sync ON' : 'Sync OFF'}
                      </button>

                      <button
                        onClick={() => handleOpenEditModal(shop)}
                        className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-all"
                        title="Sửa"
                      >
                        <Edit className="w-4 h-4" />
                      </button>

                      <button
                        onClick={() => handleDeleteShop(shop.id, shop.shopName)}
                        className="p-1.5 text-gray-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-all"
                        title="Xóa website"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {woocommerceShops.length > 0 && (
              <div className="mt-4 pt-4 border-t border-indigo-100 space-y-3 bg-indigo-50/30 p-3.5 rounded-xl">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-indigo-900">
                    Cấu hình & Đồng bộ Sản phẩm Shopee → WooCommerce
                  </span>
                  <button
                    type="button"
                    onClick={handleSaveWooSyncConfig}
                    disabled={isSavingWooConfig}
                    className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[11px] font-bold transition-all disabled:opacity-60 cursor-pointer"
                  >
                    {isSavingWooConfig ? 'Đang lưu...' : 'Lưu cài đặt'}
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="text-[11px] font-semibold text-gray-600">Giảm giá web (%)</label>
                    <input
                      type="number"
                      min={0}
                      max={99}
                      value={wooSyncConfig.discountPercent}
                      onChange={(e) =>
                        setWooSyncConfig((prev) => ({ ...prev, discountPercent: Number(e.target.value) }))
                      }
                      className="w-full mt-1 px-2.5 py-1.5 bg-white rounded-lg border border-indigo-200 text-xs font-semibold outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-semibold text-gray-600">Làm tròn giá (VNĐ)</label>
                    <input
                      type="number"
                      min={1}
                      step={100}
                      value={wooSyncConfig.roundUnit}
                      onChange={(e) =>
                        setWooSyncConfig((prev) => ({ ...prev, roundUnit: Number(e.target.value) }))
                      }
                      className="w-full mt-1 px-2.5 py-1.5 bg-white rounded-lg border border-indigo-200 text-xs font-semibold outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-semibold text-gray-600">Danh mục mặc định</label>
                    <input
                      type="text"
                      value={wooSyncConfig.defaultCategoryName}
                      onChange={(e) =>
                        setWooSyncConfig((prev) => ({ ...prev, defaultCategoryName: e.target.value }))
                      }
                      className="w-full mt-1 px-2.5 py-1.5 bg-white rounded-lg border border-indigo-200 text-xs font-semibold outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs text-gray-700">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={wooSyncConfig.showStrikePrice}
                      onChange={(e) =>
                        setWooSyncConfig((prev) => ({ ...prev, showStrikePrice: e.target.checked }))
                      }
                      className="rounded border-gray-300 text-indigo-600"
                    />
                    <span>Hiện giá gốc Shopee gạch ngang + giá giảm</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={wooSyncConfig.autoSyncEnabled}
                      onChange={(e) =>
                        setWooSyncConfig((prev) => ({ ...prev, autoSyncEnabled: e.target.checked }))
                      }
                      className="rounded border-gray-300 text-indigo-600"
                    />
                    <span>Tự động đẩy giá/tồn sang Web khi sync Shopee</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={wooSyncConfig.enableDescriptionFilter}
                      onChange={(e) =>
                        setWooSyncConfig((prev) => ({ ...prev, enableDescriptionFilter: e.target.checked }))
                      }
                      className="rounded border-gray-300 text-indigo-600"
                    />
                    <span>Tự động lọc nội quy khỏi mô tả khi đẩy lên Web</span>
                  </label>
                </div>

                {/* Bộ lọc xóa đoạn nội quy trong mô tả sản phẩm */}
                <div className="p-3 bg-amber-50/70 rounded-xl border border-amber-200/80 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[11px] font-bold text-amber-900">
                      Bộ lọc xóa đoạn nội quy trong mô tả Shopee ({wooSyncConfig.descriptionFilterRules.length} mẫu)
                    </p>
                    <button
                      type="button"
                      onClick={() => setShowDescFilterTester((v) => !v)}
                      className="text-[11px] font-semibold text-indigo-700 hover:underline cursor-pointer"
                    >
                      {showDescFilterTester ? 'Ẩn thử nghiệm lọc' : 'Thử nghiệm lọc'}
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2 items-end">
                    <div>
                      <label className="text-[10px] font-semibold text-gray-600">Câu bắt đầu đoạn cần xóa</label>
                      <input
                        type="text"
                        value={newDescRuleStart}
                        onChange={(e) => setNewDescRuleStart(e.target.value)}
                        placeholder="VD: 📌 QUY ĐỊNH MUA HÀNG"
                        className="w-full mt-0.5 px-2.5 py-1.5 bg-white rounded-lg border border-amber-200 text-xs outline-none focus:border-indigo-500"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-semibold text-gray-600">Câu kết thúc đoạn cần xóa</label>
                      <input
                        type="text"
                        value={newDescRuleEnd}
                        onChange={(e) => setNewDescRuleEnd(e.target.value)}
                        placeholder="VD: Xin cảm ơn quý khách"
                        className="w-full mt-0.5 px-2.5 py-1.5 bg-white rounded-lg border border-amber-200 text-xs outline-none focus:border-indigo-500"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleAddDescFilterRule}
                      className="px-3 py-1.5 bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-lg text-[11px] font-bold transition-all cursor-pointer"
                    >
                      + Lưu mẫu
                    </button>
                  </div>

                  {wooSyncConfig.descriptionFilterRules.length > 0 && (
                    <div className="space-y-1.5">
                      {wooSyncConfig.descriptionFilterRules.map((rule, idx) => (
                        <div
                          key={`${rule.start}-${rule.end}-${idx}`}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-white rounded-lg border border-amber-100 text-[11px]"
                        >
                          <div className="min-w-0 flex-1 text-gray-700 break-words">
                            <span className="font-bold text-gray-900">{rule.name}</span> · Từ “{rule.start}” đến “{rule.end}”
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleToggleDescFilterRule(idx)}
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold cursor-pointer ${
                                rule.active ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-500'
                              }`}
                            >
                              {rule.active ? 'Đang dùng' : 'Đã tắt'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveDescFilterRule(idx)}
                              className="px-1.5 py-0.5 text-rose-600 hover:bg-rose-50 rounded text-[11px] font-bold cursor-pointer"
                              title="Xóa mẫu lọc"
                            >
                              ×
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {showDescFilterTester && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                      <div>
                        <div className="text-[10px] font-semibold text-gray-600 mb-1">Mô tả gốc từ Shopee (thử nghiệm lọc)</div>
                        <textarea
                          rows={5}
                          value={sampleRawDesc}
                          onChange={(e) => setSampleRawDesc(e.target.value)}
                          className="w-full p-2 bg-white rounded-lg border border-gray-200 text-[11px] outline-none focus:border-indigo-500"
                        />
                      </div>
                      <div>
                        <div className="flex items-center justify-between text-[10px] font-semibold mb-1">
                          <span className="text-gray-600">Mô tả sạch sau khi lọc</span>
                          <span className="text-emerald-700">
                            {!wooSyncConfig.enableDescriptionFilter
                              ? 'Bộ lọc đang tắt'
                              : previewCleanedDescription.removedCount > 0
                                ? `Đã xóa ${previewCleanedDescription.removedCount} đoạn nội quy`
                                : 'Không tìm thấy đoạn cần xóa'}
                          </span>
                        </div>
                        <textarea
                          rows={5}
                          readOnly
                          value={previewCleanedDescription.text}
                          className="w-full p-2 bg-gray-50 rounded-lg border border-gray-200 text-[11px] text-gray-700"
                        />
                      </div>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleDraftAllWooProducts}
                    disabled={isDraftingWoo || Boolean(wooSyncJob?.running)}
                    className="px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg text-[11px] font-bold transition-all disabled:opacity-50 cursor-pointer"
                  >
                    {isDraftingWoo ? 'Đang đưa về Nháp...' : 'Đưa toàn bộ SP Woo cũ về Nháp'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleStartWooFullSync(false)}
                    disabled={Boolean(wooSyncJob?.running)}
                    className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[11px] font-bold transition-all disabled:opacity-50 cursor-pointer"
                  >
                    {wooSyncJob?.running ? 'Đang đồng bộ...' : 'Đẩy SP chưa liên kết lên Woo'}
                  </button>
                  <button
                    type="button"
                    onClick={handleStartWooImagesSync}
                    disabled={Boolean(wooSyncJob?.running)}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-bold transition-all disabled:opacity-50 cursor-pointer"
                  >
                    Chỉ cập nhật thêm ảnh SP
                  </button>
                  <button
                    type="button"
                    onClick={handleStartWooCleanDescriptions}
                    disabled={Boolean(wooSyncJob?.running)}
                    className="px-3 py-1.5 bg-sky-600 hover:bg-sky-700 text-white rounded-lg text-[11px] font-bold transition-all disabled:opacity-50 cursor-pointer"
                  >
                    Lọc xóa mô tả SP trên Web
                  </button>
                  <button
                    type="button"
                    onClick={() => handleStartWooFullSync(true)}
                    disabled={Boolean(wooSyncJob?.running)}
                    className="px-3 py-1.5 bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg text-[11px] font-bold transition-all disabled:opacity-50 cursor-pointer"
                  >
                    Đồng bộ lại từ đầu (Full)
                  </button>
                  {wooSyncJob?.running && (
                    <button
                      type="button"
                      onClick={handleStopWooFullSync}
                      className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[11px] font-bold transition-all cursor-pointer"
                    >
                      Dừng đồng bộ
                    </button>
                  )}
                </div>

                {wooSyncJob && (
                  <div className="p-2.5 bg-white rounded-lg border border-indigo-100 text-[11px] space-y-1">
                    <div className="flex items-center justify-between font-bold text-indigo-900">
                      <span>{wooSyncJob.message || 'Đang xử lý...'}</span>
                      <span>
                        {wooSyncJob.processed ?? 0}/{wooSyncJob.total ?? 0} (OK: {wooSyncJob.succeeded ?? 0}, Lỗi:{' '}
                        {wooSyncJob.failed ?? 0})
                      </span>
                    </div>
                    {Array.isArray(wooSyncJob.errors) && wooSyncJob.errors.length > 0 && (
                      <div className="text-rose-600 max-h-20 overflow-y-auto space-y-0.5 pt-1 border-t border-rose-50">
                        {wooSyncJob.errors.slice(0, 5).map((e, i) => (
                          <div key={i} className="break-words">
                            • [{e.sku}] {e.message}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 4. CARRIER INTEGRATION PANEL (GHN & Shopee SPX) */}
      <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-6">
        <div>
          <h3 className="text-base font-bold text-gray-900 flex items-center gap-2">
            <Truck className="w-5 h-5 text-emerald-600 animate-pulse" /> Liên Kết Đơn Vị Vận Chuyển Ngoài Sàn (API Logistics)
          </h3>
          <p className="text-xs text-gray-400 mt-1">Cấu hình kết nối API của các đối tác bưu cục vận chuyển ngoài để hệ thống tự động lên đơn, xuất nhãn in và lấy mã vận đơn (tracking number) real-time.</p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Giao Hang Nhanh (GHN) */}
          <div className="border border-emerald-100 rounded-2xl p-5 bg-emerald-50/10 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="p-1 px-2.5 bg-emerald-600 text-white text-[11px] font-bold rounded-lg">GHN</span>
                <span className="text-xs font-bold text-emerald-800">Giao Hàng Nhanh API</span>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input 
                  type="checkbox" 
                  checked={ghnConfig.connected}
                  onChange={(e) => handleSaveLogistics('ghn', { ...ghnConfig, connected: e.target.checked })}
                  className="sr-only peer" 
                />
                <div className="w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-emerald-600"></div>
                <span className="ml-2 text-xs font-semibold text-gray-700">{ghnConfig.connected ? 'Bật' : 'Tắt'}</span>
              </label>
            </div>

            <div className="space-y-3 pt-1">
              <div>
                <label className="text-[11px] font-semibold text-gray-600">API Token Khách Hàng</label>
                <input 
                  type="password"
                  value={ghnConfig.token}
                  onChange={(e) => setGhnConfig({ ...ghnConfig, token: e.target.value })}
                  placeholder="Nhập Token kết nối cổng GHN..."
                  className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-emerald-500 focus:outline-none text-xs font-mono font-medium"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-[11px] font-semibold text-gray-600">Shop ID 1 (Kho hàng nhẹ)</label>
                  <input
                    type="text"
                    value={ghnConfig.shopId1 || ''}
                    onChange={(e) => {
                      const shopId1 = e.target.value;
                      setGhnConfig({ ...ghnConfig, shopId1, shopId: shopId1 || ghnConfig.shopId2 || ghnConfig.shopId3 });
                    }}
                    placeholder="VD: 1938210"
                    className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-emerald-500 focus:outline-none text-xs font-mono font-medium"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-semibold text-gray-600">Shop ID 2 (Kho hàng vừa)</label>
                  <input
                    type="text"
                    value={ghnConfig.shopId2 || ''}
                    onChange={(e) => setGhnConfig({ ...ghnConfig, shopId2: e.target.value })}
                    placeholder="VD: Shop hàng vừa"
                    className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-emerald-500 focus:outline-none text-xs font-mono font-medium"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-semibold text-gray-600">Shop ID 3 (Kho hàng nặng)</label>
                  <input
                    type="text"
                    value={ghnConfig.shopId3 || ''}
                    onChange={(e) => setGhnConfig({ ...ghnConfig, shopId3: e.target.value })}
                    placeholder="VD: Shop hàng nặng"
                    className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-emerald-500 focus:outline-none text-xs font-mono font-medium"
                  />
                </div>
              </div>
              <div>
                <label className="text-[11px] font-semibold text-gray-600">Dịch vụ mặc định</label>
                <select
                  value={ghnConfig.service}
                  onChange={(e) => setGhnConfig({ ...ghnConfig, service: e.target.value })}
                  className="w-full mt-1 px-2.5 py-2 bg-white rounded-xl border border-gray-200 focus:border-emerald-500 focus:outline-none text-xs font-semibold text-gray-700"
                >
                  <option value="standard">Chuẩn (Standard)</option>
                  <option value="fast">Nhanh (Fast)</option>
                </select>
              </div>
            </div>

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => handleSaveLogistics('ghn', ghnConfig)}
                className="flex-grow py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl transition-all cursor-pointer"
              >
                Lưu cấu hình GHN
              </button>
              <button
                type="button"
                onClick={() => runLogisticsDiagnostics('ghn')}
                disabled={isTestingLogistics !== null}
                className="px-4 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold text-xs rounded-xl border border-emerald-200 transition-all disabled:opacity-50 cursor-pointer"
              >
                {isTestingLogistics === 'ghn' ? 'Đang test...' : 'Kiểm tra API'}
              </button>
            </div>
          </div>

          {/* Shopee SPX Express */}
          <div className="border border-orange-100 rounded-2xl p-5 bg-orange-50/10 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="p-1 px-2.5 bg-orange-500 text-white text-[11px] font-bold rounded-lg">SPX</span>
                <span className="text-xs font-bold text-orange-800">Shopee SPX Express API</span>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input 
                  type="checkbox" 
                  checked={spxConfig.connected}
                  onChange={(e) => handleSaveLogistics('spx', { ...spxConfig, connected: e.target.checked })}
                  className="sr-only peer" 
                />
                <div className="w-9 h-5 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-orange-500"></div>
                <span className="ml-2 text-xs font-semibold text-gray-700">{spxConfig.connected ? 'Bật' : 'Tắt'}</span>
              </label>
            </div>

            <div className="space-y-3 pt-1">
              <div>
                <label className="text-[11px] font-semibold text-gray-600">Mã người dùng (User ID)</label>
                <input 
                  type="text"
                  value={spxConfig.clientId}
                  onChange={(e) => setSpxConfig({ ...spxConfig, clientId: e.target.value })}
                  placeholder="User ID ~15 số trên Hồ sơ shop SPX..."
                  className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-orange-500 focus:outline-none text-xs font-mono font-medium"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-semibold text-gray-600">SPX Secret Key</label>
                  <input 
                    type="password"
                    value={spxConfig.clientSecret}
                    onChange={(e) => setSpxConfig({ ...spxConfig, clientSecret: e.target.value })}
                    placeholder="Secret Key trên portal SPX..."
                    className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-orange-500 focus:outline-none text-xs font-mono font-medium"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-semibold text-gray-600">Partner App ID (Open API) — nếu có trong tài liệu SPX</label>
                  <input
                    type="text"
                    value={spxConfig.merchantId}
                    onChange={(e) => setSpxConfig({ ...spxConfig, merchantId: e.target.value })}
                    placeholder="Để trống = dùng User ID. Account ID shop thường bị Invalid app-id"
                    className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-orange-500 focus:outline-none text-xs font-mono font-medium"
                  />
                </div>
              </div>
              <p className="text-[10px] text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-2 py-1.5">
                Lưu ý: Sapo/Haravan kết nối chỉ bằng User ID + Secret vì họ đã có Partner App ID riêng.
                Gọi trực tiếp Open API (`spx.vn/open/api/...`) cần App ID được SPX cấp — Account ID trên Hồ sơ shop thường không dùng được.
              </p>

              <div>
                <label className="text-[11px] font-semibold text-gray-600">API Gateway URL (tài liệu đối tác SPX)</label>
                <input
                  type="text"
                  value={spxConfig.apiUrl || ''}
                  onChange={(e) => setSpxConfig({ ...spxConfig, apiUrl: e.target.value })}
                  placeholder="https://spx.vn hoặc full URL gateway trong tài liệu SPX"
                  className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-orange-500 focus:outline-none text-xs font-mono font-medium"
                />
              </div>
              <div>
                <label className="text-[11px] font-semibold text-gray-600">Path tạo đơn Open API</label>
                <input
                  type="text"
                  value={spxConfig.createPath || ''}
                  onChange={(e) => setSpxConfig({ ...spxConfig, createPath: e.target.value })}
                  placeholder="/open/api/v1/order/batch_create_order"
                  className="w-full mt-1 px-3 py-2 bg-white rounded-xl border border-gray-200 focus:border-orange-500 focus:outline-none text-xs font-mono font-medium"
                />
                <p className="text-[10px] text-gray-400 mt-1">Không dùng /open/api/v1/order/create_order (path này không tồn tại trên website spx.vn).</p>
              </div>
            </div>

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => handleSaveLogistics('spx', spxConfig)}
                className="flex-grow py-2 bg-orange-500 hover:bg-orange-600 text-white font-bold text-xs rounded-xl transition-all cursor-pointer"
              >
                Lưu cấu hình SPX
              </button>
              <button
                type="button"
                onClick={() => runLogisticsDiagnostics('spx')}
                disabled={isTestingLogistics !== null}
                className="px-4 py-2 bg-orange-50 hover:bg-orange-100 text-orange-700 font-bold text-xs rounded-xl border border-orange-200 transition-all disabled:opacity-50 cursor-pointer"
              >
                {isTestingLogistics === 'spx' ? 'Đang test...' : 'Kiểm tra API'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Gemini AI Configuration */}
      <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-4">
        <div>
          <h3 className="text-base font-bold text-gray-900 flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-indigo-600" /> Cấu hình AI (Gemini)
          </h3>
          <p className="text-xs text-gray-400 mt-1">
            Nhập API Key từ Google AI Studio để kích hoạt tính năng viết mô tả tự động.
          </p>
        </div>

        {geminiToast && (
          <div className="px-4 py-2.5 bg-slate-900 text-white text-xs font-bold rounded-xl flex items-center gap-2">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{geminiToast}</span>
          </div>
        )}

        <div className="border border-indigo-100 rounded-2xl p-5 bg-indigo-50/10 space-y-3 max-w-2xl">
          {geminiConfigured && (
            <div className="flex items-center gap-2 text-xs text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-lg px-3 py-2 font-semibold">
              <CheckCircle className="w-4 h-4 shrink-0" />
              <span>Đã cấu hình: <span className="font-mono">{geminiMaskedKey}</span></span>
            </div>
          )}
          <div>
            <label className="text-[11px] font-semibold text-gray-600">Gemini API Key</label>
            <input
              type="password"
              value={geminiApiKey}
              onChange={(e) => setGeminiApiKey(e.target.value)}
              placeholder="AIzaSy..."
              className="w-full mt-1 px-3 py-2.5 bg-white rounded-xl border border-gray-200 focus:border-indigo-500 focus:outline-none text-xs font-mono font-medium"
            />
            <p className="text-[10px] text-gray-400 mt-1.5">
              Nhập API Key từ Google AI Studio để kích hoạt tính năng viết mô tả tự động.
            </p>
          </div>
          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onClick={handleSaveGeminiKey}
              disabled={isSavingGemini}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-xl transition-all disabled:opacity-60 flex items-center gap-2"
            >
              {isSavingGemini ? <Loader2 className="w-4 h-4 animate-spin" /> : <Key className="w-4 h-4" />}
              Lưu cấu hình Gemini
            </button>
            <button
              type="button"
              onClick={handleTestGeminiKey}
              disabled={isTestingGemini || (!geminiApiKey.trim() && !geminiConfigured)}
              className="px-4 py-2.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold text-xs rounded-xl border border-indigo-200 transition-all disabled:opacity-50"
            >
              {isTestingGemini ? 'Đang kiểm tra...' : 'Kiểm tra kết nối'}
            </button>
          </div>
        </div>
      </div>

      {/* Terminal log panel */}
      {terminalLogs.length > 0 && (
        <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
              <Terminal className="w-4 h-4 text-emerald-400" /> Console Kiểm Tra Liên Kết Gian Hàng Đồng Thời
            </div>
            <button 
              onClick={() => setTerminalLogs([])}
              className="text-xs text-gray-500 hover:text-gray-300"
            >
              Dọn dẹp log
            </button>
          </div>
          <div className="font-mono text-[11px] text-emerald-400 bg-black/50 p-4 rounded-xl leading-relaxed space-y-1 max-h-[300px] overflow-y-auto">
            {terminalLogs.map((log, index) => (
              <div key={`${index}-${log.slice(0, 24)}`} className={log.includes('THẤT BẠI') || log.includes('không hợp lệ') ? 'text-red-400 font-bold' : log.includes('HOÀN TẤT') || log.includes('Thành công') ? 'text-emerald-300 font-bold' : log.includes('KẾT NỐI') ? 'text-blue-300 font-bold' : 'text-emerald-500/80'}>
                {log}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Modal: Connect / Edit Shop */}
      {showAddModal && (
        <div className="fixed inset-0 bg-gray-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-lg w-full overflow-hidden shadow-2xl flex flex-col">
            <div className="p-6 border-b border-gray-100 flex items-start justify-between">
              <div>
                <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                  <Store className="w-5 h-5 text-blue-600" /> {editingShop ? 'Sửa Gian Hàng Liên Kết' : 'Kết Nối Gian Hàng Mới'}
                </h3>
                <p className="text-xs text-gray-400 mt-1">Cung cấp thông tin kết nối và API Key được cấp từ Shopee Partner Console hoặc TikTok Shop Seller Center.</p>
              </div>
              <button 
                onClick={() => {
                  setShowAddModal(false);
                  setEditingShop(null);
                }}
                className="p-1.5 hover:bg-gray-100 rounded-full transition-all text-gray-400 hover:text-gray-600"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveShop} className="p-6 space-y-4">
              <div className="space-y-1">
                <label className="text-xs font-semibold text-gray-700">Chọn Sàn Thương Mại Điện Tử</label>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setPlatform('shopee')}
                    className={`p-2.5 rounded-xl border text-xs font-bold flex items-center justify-center gap-2 transition-all ${
                      platform === 'shopee' 
                        ? 'border-orange-500 bg-orange-50/50 text-orange-600' 
                        : 'border-gray-200 hover:bg-gray-50 text-gray-600'
                    }`}
                  >
                    Shopee
                  </button>
                  <button
                    type="button"
                    onClick={() => setPlatform('tiktok')}
                    className={`p-2.5 rounded-xl border text-xs font-bold flex items-center justify-center gap-2 transition-all ${
                      platform === 'tiktok' 
                        ? 'border-zinc-900 bg-zinc-50 text-zinc-900' 
                        : 'border-gray-200 hover:bg-gray-50 text-gray-600'
                    }`}
                  >
                    TikTok Shop
                  </button>
                  <button
                    type="button"
                    onClick={() => setPlatform('woocommerce')}
                    className={`p-2.5 rounded-xl border text-xs font-bold flex items-center justify-center gap-2 transition-all ${
                      platform === 'woocommerce' 
                        ? 'border-indigo-600 bg-indigo-50 text-indigo-700' 
                        : 'border-gray-200 hover:bg-gray-50 text-gray-600'
                    }`}
                  >
                    WooCommerce
                  </button>
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-semibold text-gray-700">Tên Gợi Nhớ Gian Hàng (Ví dụ: Sunhouse Miền Nam, Teelab HN...)</label>
                <input 
                  type="text" 
                  required
                  placeholder="Nhập tên để phân biệt với các gian hàng khác..."
                  value={shopName}
                  onChange={(e) => setShopName(e.target.value)}
                  className="w-full px-3 py-2.5 bg-gray-50/50 rounded-xl border border-gray-100 focus:border-blue-500 focus:bg-white text-sm outline-none transition-all font-medium"
                />
              </div>

              {platform === 'woocommerce' && (
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-gray-700">URL Website WordPress / WooCommerce (Cần HTTPS)</label>
                  <input 
                    type="url" 
                    required
                    placeholder="Ví dụ: https://my-woocommerce-site.com"
                    value={wooUrl}
                    onChange={(e) => setWooUrl(e.target.value)}
                    className="w-full px-3 py-2.5 bg-gray-50/50 rounded-xl border border-gray-100 focus:border-blue-500 focus:bg-white text-sm outline-none transition-all font-mono"
                  />
                </div>
              )}

              <div className="space-y-1">
                <label className="text-xs font-semibold text-gray-700">
                  {platform === 'shopee' 
                    ? 'Mã Định Danh Shop (Shopee Shop ID)' 
                    : platform === 'tiktok' 
                    ? 'Mã Nhà Bán Hàng (TikTok Seller ID)' 
                    : 'Mã Khách Hàng (WooCommerce Consumer Key)'}
                </label>
                <input 
                  type="text" 
                  required
                  placeholder={
                    platform === 'shopee' 
                      ? 'Ví dụ: 124589212' 
                      : platform === 'tiktok' 
                      ? 'Ví dụ: 7421893120' 
                      : 'Ví dụ: ck_a1b2c3d4e5f6g7h8...'
                  }
                  value={shopId}
                  onChange={(e) => setShopId(e.target.value)}
                  className="w-full px-3 py-2.5 bg-gray-50/50 rounded-xl border border-gray-100 focus:border-blue-500 focus:bg-white text-sm outline-none transition-all font-mono"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-semibold text-gray-700">
                  {platform === 'woocommerce'
                    ? 'Mật Mã Khách Hàng (WooCommerce Consumer Secret)'
                    : platform === 'tiktok'
                      ? 'Authorization Code / Access Token (TikTok)'
                      : 'API Partner Key / Access Token'}
                </label>
                <input 
                  type="password" 
                  required
                  placeholder={
                    platform === 'woocommerce'
                      ? 'Ví dụ: cs_a1b2c3d4e5f6g7h8...'
                      : platform === 'tiktok'
                        ? 'Dán Authorization Code (sau authorize) — hệ thống tự đổi lấy Access Token'
                        : 'Nhập Token kết nối API...'
                  }
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  className="w-full px-3 py-2.5 bg-gray-50/50 rounded-xl border border-gray-100 focus:border-blue-500 focus:bg-white text-sm outline-none transition-all font-mono"
                />
              </div>

              {platform === 'tiktok' && (
                <div className="space-y-3 p-3.5 bg-zinc-50 border border-zinc-200 rounded-xl">
                  <p className="text-[11px] font-semibold text-zinc-800">
                    TikTok Custom App — App Key / App Secret (Seller Center). Có thể để trống nếu đã cấu hình TIKTOK_APP_KEY / TIKTOK_APP_SECRET trên .env server.
                  </p>
                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-gray-700">App Key</label>
                    <input
                      type="text"
                      placeholder="App Key từ TikTok Custom App"
                      value={appKey}
                      onChange={(e) => setAppKey(e.target.value)}
                      className="w-full px-3 py-2.5 bg-white rounded-xl border border-gray-200 focus:border-blue-500 text-sm outline-none font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-gray-700">App Secret</label>
                    <input
                      type="password"
                      placeholder="App Secret từ TikTok Custom App"
                      value={apiSecret}
                      onChange={(e) => setApiSecret(e.target.value)}
                      className="w-full px-3 py-2.5 bg-white rounded-xl border border-gray-200 focus:border-blue-500 text-sm outline-none font-mono"
                    />
                  </div>
                </div>
              )}

              {platform === 'shopee' && (
                <div className="space-y-2.5 p-3.5 bg-orange-50/50 border border-orange-100 rounded-xl">
                  <p className="text-[11px] font-semibold text-orange-800 flex items-center gap-1.5">
                    <Globe className="w-3.5 h-3.5" /> Dán 2 đường dẫn sau vào Shopee Open Platform (Partner App Settings)
                  </p>

                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-gray-600">Redirect URL (OAuth Callback)</label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        readOnly
                        value={shopeeRedirectUrl}
                        onClick={(e) => (e.target as HTMLInputElement).select()}
                        className="w-full px-3 py-2 bg-white rounded-lg border border-orange-200 text-[11px] font-mono text-gray-600 outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleCopyUrl('redirect', shopeeRedirectUrl)}
                        title="Sao chép Redirect URL"
                        className="p-2 bg-white hover:bg-orange-100 border border-orange-200 rounded-lg text-orange-600 transition-all cursor-pointer shrink-0"
                      >
                        {copiedUrlField === 'redirect' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-gray-600">Webhook URL (Push Notification)</label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        readOnly
                        value={shopeeWebhookUrl}
                        onClick={(e) => (e.target as HTMLInputElement).select()}
                        className="w-full px-3 py-2 bg-white rounded-lg border border-orange-200 text-[11px] font-mono text-gray-600 outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleCopyUrl('webhook', shopeeWebhookUrl)}
                        title="Sao chép Webhook URL"
                        className="p-2 bg-white hover:bg-orange-100 border border-orange-200 rounded-lg text-orange-600 transition-all cursor-pointer shrink-0"
                      >
                        {copiedUrlField === 'webhook' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </div>

                  <p className="text-[10px] text-orange-700/80 leading-relaxed">
                    Hệ thống tự động sinh 2 đường dẫn trên theo đúng miền (domain) đang chạy và chuẩn định tuyến <code>/api/...</code> của dự án, đảm bảo Shopee gọi callback/webhook đúng vào server Express hiện tại.
                  </p>
                </div>
              )}

              {platform === 'woocommerce' && (
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-gray-700">Mật Mã Khách Hàng Phụ (Tùy chọn - API Secret)</label>
                  <input 
                    type="password" 
                    placeholder="Nhập Mật mã API phụ nếu có..."
                    value={apiSecret}
                    onChange={(e) => setApiSecret(e.target.value)}
                    className="w-full px-3 py-2.5 bg-gray-50/50 rounded-xl border border-gray-100 focus:border-blue-500 focus:bg-white text-sm outline-none transition-all font-mono"
                  />
                </div>
              )}

              <div className="flex items-center gap-2 pt-2">
                <input 
                  type="checkbox"
                  id="connected-sync-toggle"
                  checked={connected}
                  onChange={(e) => setConnected(e.target.checked)}
                  className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500 cursor-pointer"
                />
                <label htmlFor="connected-sync-toggle" className="text-xs font-semibold text-gray-700 cursor-pointer">
                  Kích hoạt tự động đồng bộ hàng loạt ngay sau khi liên kết
                </label>
              </div>

              <div className="p-4 bg-gray-50 border-t border-gray-100 flex justify-end gap-3 pt-4">
                <button 
                  type="button"
                  onClick={() => {
                    setShowAddModal(false);
                    setEditingShop(null);
                  }}
                  className="px-5 py-2 bg-white hover:bg-gray-100 border border-gray-200 text-gray-700 font-semibold text-sm rounded-xl transition-all"
                >
                  Hủy bỏ
                </button>
                <button 
                  type="submit"
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm rounded-xl transition-all shadow-sm"
                >
                  {editingShop ? 'Lưu thay đổi' : 'Kết nối ngay'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
