export async function register() {
  // เซิร์ฟเวอร์จริงขาดตัวแปรสำคัญ → หยุดพร้อมบอกชื่อ (config/required-env.ts)
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { assertRequiredEnv } = await import('./config/required-env');
    assertRequiredEnv();
  }
  if (process.env.NEXT_RUNTIME !== 'nodejs' || process.env.NODE_ENV !== 'development') return;
  const { isLocalSupabase } = await import('./database/supabase-admin');
  if (!isLocalSupabase()) return;

  const local = globalThis as typeof globalThis & { nethinatRatesTimer?: ReturnType<typeof setInterval> };
  if (local.nethinatRatesTimer) return;
  const [{ refreshLineStickerRates }, { runOutbox }, { runLocalLineOrderAlerts }, { runLineStickerPriceChecks }, { AppError }, { logger }] = await Promise.all([
    import('./modules/line-stickers/line-stickers.service'),
    import('./modules/premium/premium.outbox'),
    import('./modules/line-stickers/line-order-alerts'),
    import('./modules/line-stickers/line-sticker-price-checks'),
    import('./common/http/http'),
    import('./common/logger/logger'),
  ]);
  const refresh = () => {
    void runLineStickerPriceChecks().catch(() => logger.warn('line_sticker.price_checks_failed'));
    void refreshLineStickerRates({ checkCredit: true })
      .then(async ({ telegramRef }) => {
        // บนเครื่องไม่มี Vercel Cron ให้ส่งเฉพาะข้อความเตือนของรอบนี้
        if (telegramRef) await runOutbox({ ref: telegramRef });
      })
      .catch((error) => logger.warn('line_sticker.rate_refresh_failed', { code: error instanceof AppError ? error.code : 'internal_error' }));
  };
  local.nethinatRatesTimer = setInterval(refresh, 5 * 60_000).unref();
  const flushLineAlerts = () => {
    void runLocalLineOrderAlerts().catch(() => logger.warn('line_sticker.order_alerts_failed'));
  };
  setInterval(flushLineAlerts, 60_000).unref();
  refresh();
  flushLineAlerts();
}
