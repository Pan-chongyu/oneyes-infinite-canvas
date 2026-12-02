const { createSocket } = require('node:dgram');
const os = require('node:os');
const { lanAddress } = require('./collaboration-wire.cjs');

const group = '239.255.78.41';
const discoveryPort = 47042;

function interfaces() {
    return [...new Set(Object.values(os.networkInterfaces()).flat()
        .filter(item => item?.family === 'IPv4' && !item.internal && lanAddress(item.address))
        .map(item => item.address))];
}

function createDiscovery(address, received) {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const joined = new Set();
    let ready = false;
    // Discovery is a hint. The previously authenticated peer addresses also
    // work on networks that filter multicast or have temporarily changed links.
    socket.on('error', () => {});
    socket.on('message', (packet, remote) => {
        try {
            if (lanAddress(remote.address)) received(JSON.parse(packet.toString('utf8')), remote.address);
        } catch { /* Ignore unrelated LAN announcements. */ }
    });
    socket.bind(discoveryPort, () => {
        try { socket.setMulticastTTL(1); ready = true; } catch {}
    });
    return {
        announce(messages) {
            if (!ready) return;
            for (const host of address ? [address] : interfaces()) {
                try {
                    if (!joined.has(host)) { socket.addMembership(group, host); joined.add(host); }
                    socket.setMulticastInterface(host);
                    for (const message of messages(host)) socket.send(JSON.stringify(message), discoveryPort, group, () => {});
                } catch { joined.delete(host); }
            }
            for (const host of joined) {
                if (address === host || interfaces().includes(host)) continue;
                try { socket.dropMembership(group, host); } catch {}
                joined.delete(host);
            }
        },
        close() {
            ready = false;
            try { socket.close(); } catch {}
        },
    };
}

module.exports = { interfaces, createDiscovery };
