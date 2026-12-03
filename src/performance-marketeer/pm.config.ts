import { registerAs } from '@nestjs/config';

/**
 * Performance Marketeer — everything this module needs from the environment.
 * Kept separate from the app-wide configuration.ts on purpose: the module is
 * self-contained and reads 91astro's own data (OpenPanel ClickHouse + the
 * product Mongo through Metabase), not Meridian's.
 */
export const pmEnv = registerAs('pm', () => ({
  // Which Meridian tenant these rows belong to (the 91astro workspace).
  tenantId: process.env.PM_TENANT_ID ?? '91astrology',
  // Crons are off unless explicitly enabled, so deploying never starts
  // reading production data by surprise.
  syncEnabled: (process.env.PM_SYNC_ENABLED ?? '').toLowerCase() === 'true',
  clickhouse: {
    url: process.env.CLICKHOUSE_URL ?? '',
    username: process.env.CLICKHOUSE_USER ?? '',
    password: process.env.CLICKHOUSE_PASSWORD ?? '',
    project: process.env.OPENPANEL_PROJECT_ID ?? '91astro-website',
  },
  meta: {
    // System User token with ads_read only (read-only).
    accessToken: process.env.META_ACCESS_TOKEN ?? '',
    apiVersion: process.env.PM_META_API_VERSION ?? 'v21.0',
    // 91Astrology ad accounts: JFM24, Account Shift, Mayank (docs/performance-marketeer/06-decisions.md D-10).
    accountIds: (
      process.env.PM_META_ACCOUNT_IDS ??
      '6995951240481576,549390260260950,692074691787119'
    )
      .split(',')
      .map((s) => s.trim().replace(/^act_/, ''))
      .filter(Boolean),
  },
  metabase: {
    url: process.env.METABASE_URL ?? '',
    apiKey: process.env.METABASE_API_KEY ?? '',
    // Metabase's id for the 91astrology-prod Mongo database.
    databaseId: parseInt(process.env.METABASE_DATABASE_ID ?? '2', 10),
  },
  // Hourly watcher → Telegram alerts (D-45). Off unless true, like the syncs.
  watcherEnabled:
    (process.env.PM_WATCHER_ENABLED ?? '').toLowerCase() === 'true',
  telegram: {
    botToken: process.env.PM_TELEGRAM_BOT_TOKEN ?? '',
    // The team group's chat id (negative number for groups).
    chatId: process.env.PM_TELEGRAM_CHAT_ID ?? '',
  },
  // Telegram bot answering questions (D-45 B2). Listen in ONE process only.
  bot: {
    listen: (process.env.PM_TELEGRAM_LISTEN ?? '').toLowerCase() === 'true',
    openaiApiKey: process.env.OPENAI_API_KEY ?? '',
    model: process.env.PM_BOT_MODEL || 'gpt-6-luna',
    // USD per 1M tokens (gpt-6-luna standard tier, up to 272K input, 30 Nov 2026).
    price: {
      input: Number(process.env.PM_BOT_PRICE_INPUT || 0.1),
      cachedInput: Number(process.env.PM_BOT_PRICE_CACHED_INPUT || 0.01),
      output: Number(process.env.PM_BOT_PRICE_OUTPUT || 0.5),
    },
    // Quick answers stop for the day once this much is spent (USD).
    maxUsdPerDay: Number(process.env.PM_BOT_MAX_USD_PER_DAY || 2),
    // One investigation stops calling tools after this many model turns or this cost (USD).
    agent: {
      maxTurns: Number(process.env.PM_BOT_MAX_TURNS || 12),
      maxUsdPerQuestion: Number(
        process.env.PM_BOT_MAX_USD_PER_QUESTION || 0.25,
      ),
      // One tool call (page load test ~15 s) gets this long before the agent moves on.
      toolTimeoutSec: Number(process.env.PM_BOT_TOOL_TIMEOUT_SEC || 45),
    },
    // For report links in /deep results.
    dashboardUrl: (
      process.env.PM_DASHBOARD_URL || 'https://marketing.91astrology.com'
    ).replace(/\/$/, ''),
  },
}));

export type PmEnv = ReturnType<typeof pmEnv>;

/** A funnel step counted per visitor-day: an event, optionally only on some paths. */
export interface PmStep {
  key: PmStepKey;
  event: string;
  /** Regex on the event's page path. Needed when the event also fires on other products' pages. */
  pathRe?: string;
}

export type PmStepKey =
  | 'productView'
  | 'ctaClick'
  | 'addToCart'
  | 'formSubmit'
  | 'beginCheckout'
  | 'couponApplied'
  | 'paymentInitiated';

export interface PmProduct {
  id: string;
  label: string;
  /** Landing page, any locale prefix (/hi/, /ta/ …). */
  landingRe: string;
  /** Cart / checkout pages. */
  cartRe: string;
  steps: PmStep[];
  /**
   * Browser event fired just before the gateway. Its `order_id` property holds
   * the order's transactionId (Nadi Premium) or the order id — match both.
   */
  paymentEvent: string;
  /**
   * Server-side purchase event. Only listed where its device_id is the buyer's
   * browser device (sent with the client's IP + UA); for Golu Devta it is not.
   */
  purchaseEvent?: string;
  /** How to find this product's orders in 91astro Mongo (same as astro_be product-insights). */
  orderMatch: Record<string, unknown>;
}

const anyLocale = (path: string) => `^(/[a-z]{2})?${path}/?$`;

export const PM_PRODUCTS: PmProduct[] = [
  {
    id: 'nadi-report-premium',
    label: 'Nadi Report Premium',
    landingRe: anyLocale('/nadi-report-premium'),
    cartRe: anyLocale('/nadi-report-premium/cart'),
    steps: [
      { key: 'ctaClick', event: 'nadi_report_premium_cta_click' },
      {
        key: 'formSubmit',
        event: 'nadi_report_form_submit',
        pathRe: 'nadi-report-premium',
      },
      {
        key: 'couponApplied',
        event: 'cart_coupon_applied',
        pathRe: 'nadi-report-premium',
      },
      { key: 'paymentInitiated', event: 'nadi_report_premium_order_attempted' },
    ],
    paymentEvent: 'nadi_report_premium_order_attempted',
    purchaseEvent: 'nadi_report_premium_purchase',
    orderMatch: {
      'products.0.title': 'Nadi Report Premium',
      'additionalInfo.comboId': { $exists: false },
    },
  },
  {
    id: 'nadi-report',
    label: 'Nadi Report',
    landingRe: anyLocale('/nadi-report'),
    cartRe: '^(/[a-z]{2})?/nadi-report/cart(-v2)?/?$',
    steps: [
      {
        key: 'ctaClick',
        event: 'nadi_report_cta_click',
        pathRe: '^(/[a-z]{2})?/nadi-report(/|$)',
      },
      { key: 'addToCart', event: 'nadi_report_add_to_cart' },
      {
        key: 'formSubmit',
        event: 'nadi_report_form_submit',
        pathRe: '/nadi-report/cart',
      },
      {
        key: 'couponApplied',
        event: 'cart_coupon_applied',
        pathRe: '/nadi-report/cart',
      },
      { key: 'paymentInitiated', event: 'nadi_report_payment_initiated' },
    ],
    paymentEvent: 'nadi_report_payment_initiated',
    purchaseEvent: 'nadi_report_purchase',
    orderMatch: {
      'products.0.title': 'Nadi Report',
      'additionalInfo.comboId': { $exists: false },
    },
  },
  {
    id: 'golu-devta-arzi',
    label: 'Golu Devta Wish',
    landingRe: anyLocale('/golu-devta-arzi'),
    cartRe: anyLocale('/golu-devta-arzi/cart'),
    steps: [
      { key: 'productView', event: 'golu_devta_arzi_view' },
      { key: 'ctaClick', event: 'golu_devta_arzi_cta_click' },
      { key: 'beginCheckout', event: 'golu_devta_arzi_begin_checkout' },
      { key: 'formSubmit', event: 'golu_devta_arzi_form_submit' },
      { key: 'paymentInitiated', event: 'golu_devta_arzi_payment_initiated' },
    ],
    paymentEvent: 'golu_devta_arzi_payment_initiated',
    orderMatch: { 'products.0.productId': 'golu-devta-arzi' },
  },
  {
    id: 'career-report',
    label: 'Career Report',
    landingRe: anyLocale('/career-report'),
    cartRe: anyLocale('/career-report/cart'),
    steps: [
      { key: 'ctaClick', event: 'career_report_cta_clicked' },
      { key: 'beginCheckout', event: 'career_report_begin_checkout' },
      {
        key: 'couponApplied',
        event: 'cart_coupon_applied',
        pathRe: '/career-report/cart',
      },
      { key: 'paymentInitiated', event: 'career_report_payment_initiated' },
    ],
    paymentEvent: 'career_report_payment_initiated',
    purchaseEvent: 'career_report_purchase',
    // ₹0 and ₹1 orders are internal tests (confirmed by the owner, 2026-11-03).
    orderMatch: {
      'products.0.title': 'Career Report',
      orderTotal: { $nin: ['0', '1', 0, 1] },
    },
  },
  {
    id: 'partner-report',
    label: 'Future Partner Report',
    landingRe: anyLocale('/future-partner-report'),
    cartRe: anyLocale('/future-partner-report/cart'),
    steps: [
      { key: 'productView', event: 'partner_report_view' },
      { key: 'ctaClick', event: 'partner_report_cta_click' },
      { key: 'beginCheckout', event: 'partner_report_begin_checkout' },
      { key: 'formSubmit', event: 'partner_report_form_submit' },
      {
        key: 'couponApplied',
        event: 'cart_coupon_applied',
        pathRe: '/future-partner-report/cart',
      },
      { key: 'paymentInitiated', event: 'partner_report_payment_initiated' },
    ],
    paymentEvent: 'partner_report_payment_initiated',
    // Server-side, sent with the buyer's browser device_id (checked 2026-12-03).
    purchaseEvent: 'partner_report_purchase',
    // ₹0 / ₹1 orders are internal tests, same as Career Report.
    orderMatch: {
      'products.0.title': 'Partner Report',
      orderTotal: { $nin: ['0', '1', 0, 1] },
    },
  },
  // Dhan Vriddhi and Karz Mukti share one page template and its
  // dhan_vriddhi_report_* events (checked 2026-12-03), so steps are split by
  // path. Payment/purchase events can't be, but they link to orders by order
  // id, so each product still only gets its own orders.
  {
    id: 'dhan-vriddhi-report',
    label: 'Dhan Vriddhi Report',
    landingRe: '^(/[a-z]{2})?/dhan-vriddhi-report(/v[0-9]+)?/?$',
    cartRe: anyLocale('/dhan-vriddhi-report/cart'),
    steps: [
      {
        key: 'productView',
        event: 'dhan_vriddhi_report_view',
        pathRe: '/dhan-vriddhi-report',
      },
      {
        key: 'ctaClick',
        event: 'dhan_vriddhi_report_cta_click',
        pathRe: '/dhan-vriddhi-report',
      },
      {
        key: 'beginCheckout',
        event: 'dhan_vriddhi_report_begin_checkout',
        pathRe: '/dhan-vriddhi-report',
      },
      {
        key: 'formSubmit',
        event: 'dhan_vriddhi_report_form_submit',
        pathRe: '/dhan-vriddhi-report',
      },
      {
        key: 'paymentInitiated',
        event: 'dhan_vriddhi_report_payment_initiated',
        pathRe: '/dhan-vriddhi-report',
      },
    ],
    paymentEvent: 'dhan_vriddhi_report_payment_initiated',
    purchaseEvent: 'dhan_vriddhi_report_purchase',
    orderMatch: {
      'products.0.title': 'Dhan Vriddhi Report',
      orderTotal: { $nin: ['0', '1', 0, 1] },
    },
  },
  {
    id: 'karz-mukti-report',
    label: 'Karz Mukti Report',
    landingRe: '^(/[a-z]{2})?/karz-mukti-report(/v[0-9]+)?/?$',
    cartRe: anyLocale('/karz-mukti-report/cart'),
    steps: [
      {
        key: 'productView',
        event: 'dhan_vriddhi_report_view',
        pathRe: '/karz-mukti-report',
      },
      {
        key: 'ctaClick',
        event: 'dhan_vriddhi_report_cta_click',
        pathRe: '/karz-mukti-report',
      },
      {
        key: 'beginCheckout',
        event: 'dhan_vriddhi_report_begin_checkout',
        pathRe: '/karz-mukti-report',
      },
      {
        key: 'formSubmit',
        event: 'dhan_vriddhi_report_form_submit',
        pathRe: '/karz-mukti-report',
      },
      {
        key: 'paymentInitiated',
        event: 'dhan_vriddhi_report_payment_initiated',
        pathRe: '/karz-mukti-report',
      },
    ],
    paymentEvent: 'dhan_vriddhi_report_payment_initiated',
    purchaseEvent: 'dhan_vriddhi_report_purchase',
    orderMatch: {
      'products.0.title': 'Karz Mukti Report',
      orderTotal: { $nin: ['0', '1', 0, 1] },
    },
  },
  {
    id: 'rahu-ketu-rahasya-report',
    label: 'Rahu Ketu Rahasya Report',
    landingRe: anyLocale('/rahu-ketu-rahasya-report'),
    cartRe: anyLocale('/rahu-ketu-rahasya-report/cart'),
    // Only the payment step is tracked on this page (no server purchase event).
    steps: [
      { key: 'paymentInitiated', event: 'rahu_ketu_report_payment_initiated' },
    ],
    paymentEvent: 'rahu_ketu_report_payment_initiated',
    orderMatch: {
      'products.0.title': 'Rahu Ketu Rahasya Report',
      orderTotal: { $nin: ['0', '1', 0, 1] },
    },
  },
  {
    id: 'saathi-report',
    label: 'Saathi Marriage Report',
    // /saathi-report, /v2/saathi-report and /saathi-premium-report all sell it.
    landingRe: '^(/[a-z]{2})?(/v[0-9]+)?/saathi-(premium-)?report/?$',
    cartRe: '^(/[a-z]{2})?(/v[0-9]+)?/saathi-(premium-)?report/cart/?$',
    // Generic report_landing_* events, shared with other report pages.
    steps: [
      {
        key: 'productView',
        event: 'report_landing_view',
        pathRe: '/saathi-',
      },
      {
        key: 'ctaClick',
        event: 'report_landing_cta_click',
        pathRe: '/saathi-',
      },
      {
        key: 'beginCheckout',
        event: 'report_landing_begin_checkout',
        pathRe: '/saathi-',
      },
    ],
    // No payment or purchase event on this page: orders are counted but can't
    // be tied to a device, so none get Meta-ad attribution.
    paymentEvent: '',
    orderMatch: {
      'products.0.title': 'Saathi - The Marriage Report',
      orderTotal: { $nin: ['0', '1', 0, 1] },
    },
  },
];

export const findPmProduct = (id: string) =>
  PM_PRODUCTS.find((p) => p.id === id);

/**
 * Products sold inside the mobile app. Kept apart from PM_PRODUCTS because they
 * have no web funnel or orders we can tie to a campaign: Meta is the only
 * per-campaign source, so these stay out of the first-party views.
 */
export interface PmAppProduct {
  id: string;
  label: string;
  /** The app an ad set promotes (promoted_object.application_id). */
  metaAppId: string;
  /** What the campaign sells, shown to the analyst. */
  offer: string;
}

export const PM_APP_PRODUCTS: PmAppProduct[] = [
  {
    id: 'app-chat',
    label: 'App Chat',
    metaAppId: '935762695083961',
    offer: '₹50 for 5 chats',
  },
];

export const findPmAppProduct = (id: string | undefined) =>
  PM_APP_PRODUCTS.find((p) => p.id === id);

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Agreed definitions — docs/performance-marketeer/07-definitions.md. */
export const GST_RATE = 0.18;
export const ATTRIBUTION_WINDOW_DAYS = 7;
/** A Meta ad id in utm_content (Meta ids are 15+ digit numbers; some ads send slugs instead). */
export const META_AD_ID_RE = '^[0-9]{15,}$';
/** First day of OpenPanel history; Meta backfills start here too (D-11). */
export const PM_HISTORY_START = '2026-04-10';

/**
 * Transactions that are a customer paying 91astro. ASTROLOGER_* rows are
 * payouts/adjustments to astrologers and DEDUCTED_BALANCE is wallet spend,
 * so neither counts as a customer payment.
 */
export const CUSTOMER_PAYMENT_TYPES = [
  'ECOMMERCE',
  'ADD_BALANCE',
  'CHAT_PACK',
  'CONSULTATION',
];
