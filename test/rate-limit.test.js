import assert from 'node:assert/strict';
import test from 'node:test';
import { createRateLimiter, positiveNumberFrom } from '../server/rate-limit.js';

test('token buckets allow a burst, refill over time and stay bounded', () => {
    let time = 0;
    const limiter = createRateLimiter({ rate: 2, burst: 3, now: () => time, maxKeys: 2 });
    assert.deepEqual([1, 2, 3, 4].map(() => limiter.take('a')), [true, true, true, false]);
    assert.equal(limiter.take('b'), true, 'keys are independent');
    time = 499;
    assert.equal(limiter.take('a'), false);
    time = 500;
    assert.equal(limiter.take('a'), true, 'one token every half second');
    time = 10_000;
    limiter.take('c');
    assert.equal(limiter.size, 1, 'full buckets are forgotten when the key limit is reached');
    assert.throws(() => createRateLimiter({ rate: 0, burst: 1 }), /positive rate/);
    assert.equal(positiveNumberFrom(undefined, 10, 'X'), 10);
    assert.equal(positiveNumberFrom('2.5', 10, 'X'), 2.5);
    assert.throws(() => positiveNumberFrom('0', 10, 'X'), /X must be a positive number/);
});
