export class DetectionEngine {
  constructor({ redis = null, logger = null } = {}) {
    this.counters = new Map();
    this.redis = redis;
    this.logger = logger;
  }

  async increment(key, windowSeconds) {
    if (this.redis?.status === "ready") {
      try {
        const script = [
          "local now = tonumber(ARGV[1])",
          "local window = tonumber(ARGV[2])",
          "redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - window)",
          "redis.call('ZADD', KEYS[1], now, ARGV[3])",
          "redis.call('EXPIRE', KEYS[1], math.ceil(window / 1000))",
          "return redis.call('ZCARD', KEYS[1])"
        ].join("\n");
        const id = `${Date.now()}:${Math.random()}`;
        return await this.redis.eval(script, 1, key, Date.now(), windowSeconds * 1000, id);
      } catch (error) {
        this.logger?.error({ error: error.message }, "Redis counter failed; using local counters");
        this.redis = null;
      }
    }
    const now = Date.now();
    const bucket = this.counters.get(key) ?? [];
    const retained = bucket.filter((timestamp) => now - timestamp < windowSeconds * 1000);
    retained.push(now);
    this.counters.set(key, retained);
    if (this.counters.size > 10_000) {
      for (const [counterKey, timestamps] of this.counters) {
        if (!timestamps.some((timestamp) => now - timestamp < 300_000)) {
          this.counters.delete(counterKey);
        }
      }
      while (this.counters.size > 10_000) {
        this.counters.delete(this.counters.keys().next().value);
      }
    }
    return retained.length;
  }

  async evaluate({ guildId, actorId, type, threshold = 3, windowSeconds = 15, points = 20 }) {
    if (!guildId || !actorId) {
      return { status: "insufficient_evidence" };
    }

    const count = await this.increment(`asn:counter:${guildId}:${actorId}:${type}`, windowSeconds);
    const score = Math.min(100, count * points);
    const tier = score >= 70 ? "critical" : score >= 40 ? "high" : score >= 20 ? "medium" : "low";
    if (count < threshold) {
      return { status: "normal", count, score, tier };
    }

    return { status: "threshold_exceeded", count, threshold, windowSeconds, score, tier };
  }
}
