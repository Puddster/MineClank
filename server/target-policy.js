import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';

export const TARGET_NOT_ALLOWED = 'Connecting to this server is not allowed';

// Loopback, private, link-local, carrier-grade NAT, benchmarking, multicast and reserved ranges:
// a bot must not be usable to reach the host's own network.
const privateRanges = [
    ['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'], ['127.0.0.0', 8, 'ipv4'],
    ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.0.0.0', 24, 'ipv4'], ['192.168.0.0', 16, 'ipv4'],
    ['198.18.0.0', 15, 'ipv4'], ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'],
    ['::', 128, 'ipv6'], ['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6'], ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6']
];

function normalizeHost(host) {
    return String(host || '').trim().toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1');
}

// ::ffff:10.0.0.1 is 10.0.0.1.
function unmapAddress(address) {
    const match = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    return match ? match[1] : address;
}

function addRange(addresses, raw, entry) {
    const [address, prefix] = entry.split('/');
    const family = isIP(address);
    const maxBits = family === 6 ? 128 : 32;
    const bits = prefix === undefined ? maxBits : Number(prefix);
    if (!Number.isInteger(bits) || bits < 0 || bits > maxBits) throw new Error(`Invalid TARGET_DENYLIST range: ${raw}`);
    addresses.addSubnet(address, bits, family === 6 ? 'ipv6' : 'ipv4');
}

// Entries: exact host names, *.domain for a domain and all its subdomains, IP addresses and CIDR ranges.
export function parseTargetDenylist(value) {
    const names = new Set();
    const suffixes = [];
    const addresses = new BlockList();
    for (const raw of String(value || '').split(',').map(entry => entry.trim()).filter(Boolean)) {
        const entry = normalizeHost(raw);
        if (isIP(entry.split('/')[0])) addRange(addresses, raw, entry);
        else if (/^\*\.[a-z0-9.-]+$/.test(entry)) suffixes.push(entry.slice(1));
        else if (/^[a-z0-9.-]+$/.test(entry)) names.add(entry);
        else throw new Error(`Invalid TARGET_DENYLIST entry: ${raw}`);
    }
    return { names, suffixes, addresses, size: names.size + suffixes.length + addresses.rules.length };
}

export function createTargetPolicy({ denylist = '', allowPrivate = false, lookup = dns.lookup, resolveSrv = dns.resolveSrv } = {}) {
    const rules = parseTargetDenylist(denylist);
    const privateList = new BlockList();
    for (const [address, bits, type] of privateRanges) privateList.addSubnet(address, bits, type);

    const addressDenied = rawAddress => {
        const address = unmapAddress(normalizeHost(rawAddress));
        const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
        return rules.addresses.check(address, type) || (!allowPrivate && privateList.check(address, type));
    };
    const nameDenied = name => rules.names.has(name) || rules.suffixes.some(suffix => name.endsWith(suffix) || name === suffix.slice(1)) ||
        (!allowPrivate && (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal') || !name.includes('.')));

    // Checks the host as written; used when a profile is saved.
    function checkHost(host) {
        const name = normalizeHost(host);
        if (isIP(unmapAddress(name)) ? addressDenied(name) : nameDenied(name)) throw new Error(TARGET_NOT_ALLOWED);
    }

    async function checkResolved(name) {
        let results;
        try {
            results = await lookup(name, { all: true, verbatim: true });
        } catch {
            return; // An unresolvable host fails to connect on its own.
        }
        if (results.some(result => addressDenied(result.address))) throw new Error(TARGET_NOT_ALLOWED);
    }

    // Checks everything a connection would reach: the host, its addresses, and for the default port the
    // Minecraft SRV record the client follows. Used before every connection attempt.
    async function checkTarget(host, port = 25565) {
        checkHost(host);
        const name = normalizeHost(host);
        if (isIP(unmapAddress(name))) return;
        await checkResolved(name);
        if (port !== 25565) return;
        let records = [];
        try {
            records = await resolveSrv(`_minecraft._tcp.${name}`);
        } catch {
            return;
        }
        for (const record of records) {
            checkHost(record.name);
            await checkResolved(normalizeHost(record.name));
        }
    }

    return { checkHost, checkTarget, size: rules.size, allowPrivate };
}

// Lets everything through; the default where no policy is configured (tests, scripts).
export const allowAllTargets = Object.freeze({ checkHost() {}, async checkTarget() {}, size: 0, allowPrivate: true });
