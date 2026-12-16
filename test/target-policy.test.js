import assert from 'node:assert/strict';
import test from 'node:test';
import { allowAllTargets, createTargetPolicy, parseTargetDenylist, TARGET_NOT_ALLOWED } from '../server/target-policy.js';

const fakeDns = (addresses = {}, srv = {}) => ({
    lookup: async name => {
        if (!addresses[name]) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
        return addresses[name].map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
    },
    resolveSrv: async name => {
        if (!srv[name]) throw new Error('ENODATA');
        return srv[name];
    }
});

const denied = { message: TARGET_NOT_ALLOWED };

test('parses names, wildcard domains, addresses and ranges, rejecting anything else', () => {
    const rules = parseTargetDenylist(' Bad.Example.net , *.griefers.org, 203.0.113.0/24, 2001:db8::/32, 198.51.100.7 ');
    assert.deepEqual([...rules.names], ['bad.example.net']);
    assert.deepEqual(rules.suffixes, ['.griefers.org']);
    assert.equal(rules.size, 5);
    assert.equal(parseTargetDenylist('').size, 0);
    assert.throws(() => parseTargetDenylist('10.0.0.0/40'), /Invalid TARGET_DENYLIST range/);
    assert.throws(() => parseTargetDenylist('http://x.test/'), /Invalid TARGET_DENYLIST entry/);
});

test('denies listed hosts, domains and ranges by name and by resolved address', async () => {
    const policy = createTargetPolicy({
        denylist: 'bad.example.net,*.griefers.org,203.0.113.0/24',
        ...fakeDns({ 'fine.example.com': ['198.51.100.1'], 'sneaky.example.com': ['203.0.113.9'], 'play.griefers.org': ['198.51.100.2'] })
    });
    assert.throws(() => policy.checkHost('BAD.example.net.'), denied);
    assert.throws(() => policy.checkHost('play.griefers.org'), denied);
    assert.throws(() => policy.checkHost('griefers.org'), denied);
    assert.throws(() => policy.checkHost('203.0.113.50'), denied);
    assert.doesNotThrow(() => policy.checkHost('notgriefers.org'));
    await policy.checkTarget('fine.example.com', 25565);
    await assert.rejects(policy.checkTarget('sneaky.example.com', 25570), denied, 'a name that resolves into a denied range');
    await policy.checkTarget('unresolvable.example.com', 25565);
});

test('blocks private and internal targets unless allowed, including through SRV records', async () => {
    const dns = fakeDns(
        { 'public.example.com': ['198.51.100.1'], 'rebind.example.com': ['10.0.0.5'], 'mapped.example.com': ['::ffff:127.0.0.1'], 'internal-mc.example.com': ['192.168.1.20'] },
        { '_minecraft._tcp.public.example.com': [{ name: 'internal-mc.example.com', port: 25565 }] }
    );
    const policy = createTargetPolicy(dns);
    for (const host of ['127.0.0.1', 'localhost', '10.1.2.3', '172.20.0.4', '192.168.0.10', '169.254.169.254', '[::1]', 'fd00::1', 'postgres', 'nas.local', 'db.internal']) {
        assert.throws(() => policy.checkHost(host), denied, host);
    }
    await assert.rejects(policy.checkTarget('rebind.example.com', 25570), denied);
    await assert.rejects(policy.checkTarget('mapped.example.com', 25570), denied);
    await assert.rejects(policy.checkTarget('public.example.com', 25565), denied, 'the SRV target is private');
    await policy.checkTarget('public.example.com', 25570, 'SRV is only followed on the default port');

    const open = createTargetPolicy({ allowPrivate: true, ...dns });
    open.checkHost('localhost');
    await open.checkTarget('public.example.com', 25565);
    await allowAllTargets.checkTarget('127.0.0.1');
});
