export interface Logger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export function createLogger(service: string): Logger {
  const emit = (level: string, msg: string, meta?: Record<string, unknown>) => {
    if (process.env.NODE_ENV === 'test' && process.env.LOG_TESTS !== 'true') return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      service,
      msg,
      ...meta,
    });
    if (level === 'error') console.error(line);
    else console.log(line);
  };

  return {
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}
