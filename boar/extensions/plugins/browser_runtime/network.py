"""Loopback SOCKS5 gate. Resolve and connect to the same public IP even on
redirects and subresources that Playwright routing does not intercept.
"""
import asyncio
from contextlib import suppress
import ipaddress
import socket
from urllib.parse import urlsplit


def public(ip):
    addr = ipaddress.ip_address(ip)
    if addr.version == 6:
        if addr.ipv4_mapped:
            return public(addr.ipv4_mapped)
        if (addr not in ipaddress.ip_network("2000::/3") or addr.sixtofour
                or addr.teredo or addr.is_site_local):
            return False
    return addr.is_global and not addr.is_multicast and not addr.is_reserved


def check_url(url):
    parsed = urlsplit(url)
    if parsed.hostname and parsed.hostname.rstrip(".").split(".")[-1] in ("localhost", "local"):
        raise ValueError("Local destinations blocked")
    if (parsed.scheme not in ("http", "https") or not parsed.hostname
            or parsed.username is not None or parsed.port not in (None, 80, 443)
            or "\\" in url or "%" in parsed.hostname):
        raise ValueError("Expected public HTTP(S) URL on port 80 or 443")
    try:
        ip = ipaddress.ip_address(parsed.hostname)
    except ValueError:
        return
    if not public(ip):
        raise ValueError("Non-public destination blocked")


async def connect(host, port):
    if port not in (80, 443) or "%" in host or "\x00" in host:
        raise ValueError("Blocked destination")
    records = await asyncio.get_running_loop().getaddrinfo(
        host, port, type=socket.SOCK_STREAM)
    if not records or not all(public(record[4][0]) for record in records):
        raise ValueError("Non-public DNS answer")
    for family, _, _, _, address in records:
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.setblocking(False)
        try:
            await asyncio.wait_for(asyncio.get_running_loop().sock_connect(
                sock, (address[0], port)), 4)
            return sock
        except (OSError, asyncio.TimeoutError):
            sock.close()
        except BaseException:
            sock.close()
            raise
    raise OSError("Destination unavailable")


async def handshake(client):
    loop = asyncio.get_running_loop()

    async def read(size):
        buf = bytearray()
        while len(buf) < size:
            chunk = await loop.sock_recv(client, size - len(buf))
            if not chunk:
                raise ConnectionError()
            buf.extend(chunk)
        return bytes(buf)

    version, count = await read(2)
    if version != 5 or 0 not in await read(count):
        raise ValueError()
    await loop.sock_sendall(client, b"\x05\x00")
    version, command, _, kind = await read(4)
    if version != 5 or command != 1:
        raise ValueError()
    if kind == 3:
        host = (await read((await read(1))[0])).decode("ascii")
    elif kind in (1, 4):
        host = str(ipaddress.ip_address(await read(4 if kind == 1 else 16)))
    else:
        raise ValueError()
    return await connect(host, int.from_bytes(await read(2), "big"))


async def pump(src, dst):
    loop = asyncio.get_running_loop()
    while chunk := await loop.sock_recv(src, 65536):
        await loop.sock_sendall(dst, chunk)


class PublicProxy:
    """Use nonblocking sockets so peer resets cannot stall server.wait_closed."""
    server = None
    listener = None

    def __init__(self):
        self.clients = set()

    async def start(self):
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setblocking(False)
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(128)
        port = self.server.getsockname()[1]
        self.listener = asyncio.create_task(self.accept())
        return {"server": f"socks5://127.0.0.1:{port}", "bypass": "<-loopback>"}

    async def accept(self):
        loop = asyncio.get_running_loop()
        while True:
            try:
                client, _ = await loop.sock_accept(self.server)
            except OSError:
                await asyncio.sleep(0.1)
                continue
            if len(self.clients) >= 128:
                client.close()
                continue
            client.setblocking(False)
            task = asyncio.create_task(self.handle(client))
            self.clients.add(task)
            task.add_done_callback(self.clients.discard)
            task.add_done_callback(lambda _, sock=client: sock.close())

    async def handle(self, client):
        loop = asyncio.get_running_loop()
        upstream = None
        jobs = []
        try:
            upstream = await asyncio.wait_for(handshake(client), 12)
            await loop.sock_sendall(client, b"\x05\x00\x00\x01" + bytes(6))
            jobs = [asyncio.create_task(pump(client, upstream)),
                    asyncio.create_task(pump(upstream, client))]
            await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
        except (ValueError, OSError, asyncio.TimeoutError):
            with suppress(OSError):
                await loop.sock_sendall(client, b"\x05\x02\x00\x01" + bytes(6))
        finally:
            for job in jobs:
                job.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)
            if upstream:
                upstream.close()

    async def close(self):
        if self.listener:
            self.listener.cancel()
            await asyncio.gather(self.listener, return_exceptions=True)
            self.listener = None
        if self.server:
            self.server.close()
            self.server = None
        clients = list(self.clients)
        for task in clients:
            task.cancel()
        await asyncio.gather(*clients, return_exceptions=True)
