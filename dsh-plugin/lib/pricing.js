/**
 * 模型单价表（人民币元 / 每百万 token）。
 *
 * 单价来源：公开标价粗填，待核对。
 * 这里**不是**官方口径，也没有跟着账单逐条核对过；只用于「每日预算」这类
 * 量级拦截，不能拿来对账。新增模型时在对应 provider 下补一行
 * { input, output } 即可（input = 未命中缓存的输入，output = 输出）。
 *
 * 计数口径与宿主 TokenUsage 一致：inputTokens 只算**未命中缓存**的输入，
 * 缓存读取/写入单独计数（见 lib/usage.js 的 billedInputTokens）。
 */
export const PRICE_UNIT = "CNY/百万 token";

export const PRICING = {
  "deepseek-official": {
    "deepseek-v4-flash": { input: 1, output: 2 },
    "deepseek-v4-pro": { input: 2, output: 8 },
    "deepseek-flash": { input: 1, output: 2 },
  },
  xiaomi: {
    "mimo-v2.6-flash": { input: 1, output: 4 },
    "mimo-v2.6-pro": { input: 2, output: 8 },
  },
};

function norm(v) {
  return String(v === undefined || v === null ? "" : v).trim().toLowerCase();
}

/**
 * 查单价。provider / model 逐字（忽略大小写与首尾空白）匹配；
 * 找不到返回 null（**不是** 0 元：0 表示免费，null 表示不知道）。
 * @returns {provider, model, input, output, unit, currency}|null
 */
export function priceOf(provider, model) {
  const table = PRICING[norm(provider)];
  if (!table) return null;
  const key = Object.keys(table).find((k) => norm(k) === norm(model));
  if (!key) return null;
  const entry = table[key];
  if (!entry || !Number.isFinite(entry.input) || !Number.isFinite(entry.output)) return null;
  if (entry.input < 0 || entry.output < 0) return null;
  return {
    provider: norm(provider),
    model: key,
    input: entry.input,
    output: entry.output,
    unit: PRICE_UNIT,
    currency: "CNY",
  };
}

/**
 * 估算一次调用的费用（人民币元）。找不到单价返回 null，绝不返回 0 冒充免费。
 * 调用方传入的 inputTokens 应是**计费输入**（未命中缓存 + 缓存读取 + 缓存写入），
 * 见 lib/usage.js 的 billedInputTokens。
 * @returns {number|null}
 */
export function estimateCost(input) {
  const args = input && typeof input === "object" ? input : {};
  const price = priceOf(args.provider, args.model);
  if (!price) return null;
  const i = Number(args.inputTokens);
  const o = Number(args.outputTokens);
  if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return null;
  const yuan = (i / 1e6) * price.input + (o / 1e6) * price.output;
  return Math.round(yuan * 1e6) / 1e6;
}
