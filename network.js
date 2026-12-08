// pc 只有回环。两个容器隔着 Docker 卷上的 Unix 套接字传字节。
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');

const link = port => '/run/pc-links/' + port + '.sock';
const local = port => ({ host: '127.0.0.1', port });

function bridge(a, b) {
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b).pipe(a);
}

function listen(server, endpoint) {
  if (typeof endpoint === 'string') fs.rmSync(endpoint, { force: true });
  server.listen(endpoint);
}

function forward(from, to) {
  listen(net.createServer(socket => bridge(socket, net.connect(to))), from);
}

// 只接 IPv4 公网单播。包括 Docker Desktop 用的 0/8、代理虚拟网段及保留地址。
const blocked = new net.BlockList();
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/3',
]) {
  const [ip, bits] = cidr.split('/');
  blocked.addSubnet(ip, Number(bits));
}

async function publicIP(hostname) {
  const name = hostname.replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/i.test(name) || /(^|\.)(internal|localhost|local)$/i.test(name)) return;
  if (net.isIPv4(name)) return blocked.check(name) ? undefined : name;
  // 本机 DNS 会把公网域名映射到 198.18/15。用固定 HTTPS 解析器，连接只用查过的数字 IP。
  const response = await fetch('https://dns.google/resolve?type=A&name=' + name, {
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const { Answer = [] } = await response.json();
  return Answer.find(r => r.type === 1 && net.isIPv4(r.data) && !blocked.check(r.data))?.data;
}

function proxy() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url);
      const ip = url.protocol === 'http:' && await publicIP(url.hostname);
      if (!ip) return res.writeHead(403).end();
      const headers = { ...req.headers, host: url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const upstream = http.request({
        host: ip, port: url.port || 80, path: url.pathname + url.search,
        method: req.method, headers, agent: false,
      }, reply => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      });
      upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
      req.pipe(upstream);
    } catch {
      res.writeHead(502).end();
    }
  });
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy());
    try {
      const url = new URL('https://' + req.url);
      const ip = await publicIP(url.hostname);
      if (!ip) return client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      const remote = net.connect(Number(url.port || 443), ip);
      remote.once('error', () => client.destroy());
      remote.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        remote.write(head);
        bridge(client, remote);
      });
    } catch {
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
  });
  listen(server, link(3128));
}

if (process.argv[2] === 'gateway') {
  proxy();
  for (const port of [8700, 6080]) forward(port, link(port));
} else {
  forward(local(3128), link(3128));
  for (const port of [8700, 6080]) forward(link(port), local(port));
}
