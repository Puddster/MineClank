// Token buckets per key: `burst` requests at once, refilled at `rate` per second.
export function createRateLimiter({ rate, burst, now = Date.now, maxKeys = 10_000 }) {
    if (!(rate > 0) || !(burst >= 1)) throw new Error('A rate limit needs a positive rate and a burst of at least 1');
    const buckets = new Map();

    const refill = (bucket, time) => {
        bucket.tokens = Math.min(burst, bucket.tokens + ((time - bucket.at) / 1000) * rate);
        bucket.at = time;
    };

    // Forgets keys whose buckets are full again, so the map stays bounded.
    const prune = time => {
        for (const [key, bucket] of buckets) {
            refill(bucket, time);
            if (bucket.tokens >= burst) buckets.delete(key);
        }
    };

    return {
        take(key) {
            const time = now();
            let bucket = buckets.get(key);
            if (!bucket) {
                if (buckets.size >= maxKeys) prune(time);
                bucket = { tokens: burst, at: time };
                buckets.set(key, bucket);
            }
            refill(bucket, time);
            if (bucket.tokens < 1) return false;
            bucket.tokens -= 1;
            return true;
        },
        get size() {
            return buckets.size;
        }
    };
}

export function positiveNumberFrom(value, fallback, name) {
    if (value === undefined || value === '') return fallback;
    const number = Number(value);
    if (!(number > 0)) throw new Error(`${name} must be a positive number`);
    return number;
}
