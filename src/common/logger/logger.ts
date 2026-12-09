/**
 * Logger แบบ JSON บรรทัดเดียว (Vercel/Log drain อ่านได้ทันที)
 * ต่อ Sentry: เรียก Sentry.captureException ใน onError ของแต่ละแอป
 */
type Level = 'debug' | 'info' | 'warn' | 'error';

function serialize(value: unknown): unknown {
  if (value instanceof Error)
    return { name: value.name, message: value.message, stack: value.stack };
  return value;
}

function write(level: Level, msg: string, ctx?: Record<string, unknown>) {
  const entry: Record<string, unknown> = {
    level,
    msg,
    time: new Date().toISOString(),
  };
  if (ctx) for (const [k, v] of Object.entries(ctx)) entry[k] = serialize(v);
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export const logger = {
  debug: (msg: string, ctx?: Record<string, unknown>) =>
    process.env.NODE_ENV !== 'production' && write('debug', msg, ctx),
  info: (msg: string, ctx?: Record<string, unknown>) => write('info', msg, ctx),
  warn: (msg: string, ctx?: Record<string, unknown>) => write('warn', msg, ctx),
  error: (msg: string, ctx?: Record<string, unknown>) =>
    write('error', msg, ctx),
};
