// SSDP discovery (docs/protocol.md, "Discovery"). Finds modules without a configured
// address, and finds a module again after its address changed.

import dgram from 'node:dgram';

export interface Found {
  ip: string;
  /** 12 lowercase hex digits, as the module's summary reports it. */
  mac: string;
  hostType: string;
  name: string;
}

const ST = 'urn:swidget:pico:1';
const MULTICAST = '239.255.255.250';
const PORT = 1900;

/** Parses one SSDP reply; null when it is not from a Swidget module. */
export function parseSsdpReply(text: string, fromIp: string): Found | null {
  const headers = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) {
      headers.set(line.slice(0, i).trim().toUpperCase(), line.slice(i + 1).trim());
    }
  }
  if (headers.get('ST') !== ST) {
    return null;
  }
  // SERVER: Swidget/1.0 pesna_IB160+control/"Name"
  const server = /^Swidget\/\S+\s+([^+\s]+)\+[^/]*\/"(.*)"$/.exec(headers.get('SERVER') ?? '');
  const mac = /([0-9a-f]{12})$/i.exec(headers.get('USN') ?? '');
  if (!server || !mac) {
    return null;
  }
  let ip = fromIp;
  try {
    ip = new URL(headers.get('LOCATION') ?? '').hostname || fromIp;
  } catch {
    // keep the sender's address
  }
  return { ip, mac: mac[1].toLowerCase(), hostType: server[1], name: server[2] };
}

/** Searches the local network for Swidget modules. Never rejects. */
export function discover(timeoutMs = 3_000): Promise<Found[]> {
  return new Promise((resolve) => {
    const found = new Map<string, Found>();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', finish);
    socket.on('message', (msg, rinfo) => {
      const reply = parseSsdpReply(msg.toString(), rinfo.address);
      if (reply) {
        found.set(reply.mac, reply);
      }
    });
    const search = Buffer.from(
      ['M-SEARCH * HTTP/1.1', `HOST: ${MULTICAST}:${PORT}`, 'MAN: "ssdp:discover"', 'MX: 2', `ST: ${ST}`, '', ''].join('\r\n'),
    );
    // UDP is lossy: ask twice.
    const send = () => {
      if (!done) {
        try {
          socket.send(search, PORT, MULTICAST);
        } catch {
          finish();
        }
      }
    };
    socket.bind(() => {
      send();
      setTimeout(send, 500);
    });
  });
}
