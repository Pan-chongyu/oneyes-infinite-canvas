const { lookup } = require('node:dns/promises');
const { request: httpsRequest } = require('node:https');
const { request: httpRequest } = require('node:http');
const { BlockList, isIP } = require('node:net');
const { Readable } = require('node:stream');

const specialUse = new BlockList();
for (const [network, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
    ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) specialUse.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) specialUse.addSubnet(network, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address) {
    const family = isIP(address);
    return family === 4 ? !specialUse.check(address, 'ipv4')
        : family === 6 && globalV6.check(address, 'ipv6') && !specialUse.check(address, 'ipv6');
}

async function readReferenceSource(request, resolve = lookup, dial) {
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    try {
        const endpoint = new URL(request.url);
        if (endpoint.protocol !== 'oneyes-canvas:' || endpoint.host !== 'app') return new Response(null, { status: 400 });
        const raw = endpoint.searchParams.get('url');
        const target = new URL(raw);
        const head = endpoint.pathname === '/video-reference-head';
        const allowHttp = head || endpoint.pathname === '/video-reference-public-source';
        if ((target.protocol !== 'https:' && !(allowHttp && target.protocol === 'http:')) || target.username || target.password || target.hash) return new Response(null, { status: 400 });
        const hostname = target.hostname.replace(/^\[|\]$/g, '');
        const family = isIP(hostname);
        const addresses = family ? [{ address: hostname, family }] : await resolve(hostname, { all: true });
        if (!addresses.length || addresses.some(item => !publicAddress(item.address))) return new Response(null, { status: 400 });
        request.signal.throwIfAborted();
        const response = await new Promise((resolve, reject) => {
            const requestURL = dial || (target.protocol === 'https:' ? httpsRequest : httpRequest);
            const outgoing = requestURL(target, {
                agent: false, ...(head && { method: 'HEAD' }), signal: request.signal, rejectUnauthorized: true,
                headers: { Accept: 'image/*, video/*, audio/*, application/octet-stream', 'Accept-Encoding': 'identity' },
                // Reuse this resolution at connect time. SNI and certificate checks still use the original host.
                lookup: (_host, options, done) => options.all ? done(null, addresses) : done(null, addresses[0].address, addresses[0].family),
            }, resolve);
            outgoing.once('error', reject);
            outgoing.end();
        });
        const status = response.statusCode;
        if (status >= 300 && status < 400) { response.destroy(); return new Response(null, { status: 412 }); }
        if (status !== 200) { response.destroy(); return new Response(null, { status: (head && status === 405) || [401, 403, 404, 410].includes(status) ? status : 502 }); }
        const type = (response.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        if (!/^(?:(?:image|video|audio)\/[a-z0-9][a-z0-9.+-]*|application\/(?:octet-stream|ogg))$/.test(type) || /xml|svg/.test(type)) {
            response.destroy();
            return new Response(null, { status: 415 });
        }
        const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'", 'Content-Disposition': 'attachment' };
        const bytes = response.headers['content-length'];
        if (/^\d+$/.test(bytes || '') && !response.headers['content-encoding']) headers['Content-Length'] = bytes;
        if (head) { response.resume(); return new Response(null, { headers }); }
        return new Response(Readable.toWeb(response), { headers });
    } catch { return new Response(null, { status: 502 }); }
}

module.exports = { readReferenceSource, publicAddress };
