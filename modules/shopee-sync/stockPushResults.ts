export type StockPushOutcome = 'sent' | 'skipped' | 'failed' | 'uncertain';

type StockReply = {
  error?: string;
  response?: {
    success_list?: unknown;
    failure_list?: unknown;
    stock_list?: unknown;
  };
};

export function classifyStockPush(modelId: string | number | undefined, reply: StockReply | null | undefined, status?: number): StockPushOutcome {
  if ((status != null && (status >= 500 || status < 200 || (status >= 300 && status < 400))) || reply?.error === 'json_parse_error') return 'uncertain';
  if ((status != null && status >= 400) || reply?.error) return 'failed';
  const key = (id: unknown) => String(id ?? '').replace(/^0$/, '');
  const matches = (entry: unknown) => !!entry && typeof entry === 'object' && key((entry as { model_id?: unknown }).model_id) === key(modelId);
  const { success_list: successes, failure_list: failures, stock_list: rows } = reply?.response ?? {};
  const sent = Array.isArray(successes) && successes.some(matches);
  const failed = (Array.isArray(failures) && failures.some(matches)) ||
    (Array.isArray(rows) && rows.some((row) => matches(row) && row.failed_reason));
  if (sent && failed) return 'uncertain';
  return sent ? 'sent' : failed ? 'failed' : 'uncertain';
}
