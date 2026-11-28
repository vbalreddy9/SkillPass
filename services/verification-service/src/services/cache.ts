import { Redis } from 'ioredis';

export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  delPrefix(prefix: string): Promise<void>;
  /** Increments a per-window counter and returns { count, ttlSeconds } */
  incrWindow(key: string, windowSeconds: number): Promise<{ count: number; ttlSeconds: number }>;
  close(): Promise<void>;
}

export class RedisCacheStore implements CacheStore {
  private readonly redis: Redis;

  constructor(url: string) {
    this.redis = new Redis(url, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    this.redis.on('error', () => {
      // Gracefully degrade to Postgres when Redis is restarting
    });
  }

  async connect(): Promise<void> {
    try {
      await this.redis.connect();
    } catch {
      // Will retry lazily
    }
  }

  async get(key: string): Promise<string | null> {
    try {
      return await this.redis.get(key);
    } catch {
      return null;
    }
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    try {
      await this.redis.set(key, value, 'EX', ttlSeconds);
    } catch {
      // Graceful degradation
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch {
      // Graceful degradation
    }
  }

  async delPrefix(prefix: string): Promise<void> {
    try {
      const keys = await this.redis.keys(`${prefix}*`);
      if (keys.length > 0) await this.redis.del(...keys);
    } catch {
      // Graceful degradation
    }
  }

  async incrWindow(key: string, windowSeconds: number): Promise<{ count: number; ttlSeconds: number }> {
    try {
      const count = await this.redis.incr(key);
      if (count === 1) {
        await this.redis.expire(key, windowSeconds);
      }
      const ttl = await this.redis.ttl(key);
      return { count, ttlSeconds: ttl > 0 ? ttl : windowSeconds };
    } catch {
      // Fail-open if Redis is down so partner verification isn't blocked
      return { count: 1, ttlSeconds: windowSeconds };
    }
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

export class InMemoryCacheStore implements CacheStore {
  private map = new Map<string, { value: string; expiresAt: number }>();
  private windows = new Map<string, { count: number; expiresAt: number }>();

  async get(key: string): Promise<string | null> {
    const item = this.map.get(key);
    if (!item) return null;
    if (Date.now() > item.expiresAt) {
      this.map.delete(key);
      return null;
    }
    return item.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async del(key: string): Promise<void> {
    this.map.delete(key);
  }

  async delPrefix(prefix: string): Promise<void> {
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) this.map.delete(k);
    }
  }

  async incrWindow(key: string, windowSeconds: number): Promise<{ count: number; ttlSeconds: number }> {
    const now = Date.now();
    const existing = this.windows.get(key);
    if (!existing || now > existing.expiresAt) {
      this.windows.set(key, { count: 1, expiresAt: now + windowSeconds * 1000 });
      return { count: 1, ttlSeconds: windowSeconds };
    }
    existing.count++;
    const ttlSeconds = Math.max(1, Math.ceil((existing.expiresAt - now) / 1000));
    return { count: existing.count, ttlSeconds };
  }

  async close(): Promise<void> {}
}
