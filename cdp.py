"""Minimal Chrome DevTools Protocol client using only the Python standard library."""
import base64
import json
import os
import socket
import struct
import threading
import urllib.parse
import urllib.request


# This computer only: a system proxy (Clash and the like) must not see these requests, it would answer them with an error.
_direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def list_targets(port):
    with _direct.open(f"http://127.0.0.1:{port}/json", timeout=2) as r:
        return json.loads(r.read().decode("utf-8"))


class WebSocket:
    def __init__(self, url):
        u = urllib.parse.urlparse(url)
        self.sock = socket.create_connection((u.hostname, u.port or 80), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        path = u.path + (("?" + u.query) if u.query else "")
        req = (
            f"GET {path} HTTP/1.1\r\nHost: {u.hostname}:{u.port}\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("websocket handshake failed")
            resp += chunk
        head, self._buf = resp.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise ConnectionError("websocket handshake rejected: " + head.decode(errors="ignore"))
        self._parts = []
        self.sock.settimeout(None)

    def _fill(self):
        chunk = self.sock.recv(1 << 16)  # may raise socket.timeout; buffer stays intact
        if not chunk:
            raise ConnectionError("websocket closed")
        self._buf += chunk

    def _take_frame(self):
        """Return (fin, opcode, payload) if a whole frame is buffered, else None."""
        buf = self._buf
        if len(buf) < 2:
            return None
        b1, b2 = buf[0], buf[1]
        n, pos = b2 & 0x7F, 2
        if n == 126:
            if len(buf) < 4:
                return None
            n, pos = struct.unpack(">H", buf[2:4])[0], 4
        elif n == 127:
            if len(buf) < 10:
                return None
            n, pos = struct.unpack(">Q", buf[2:10])[0], 10
        mask = None
        if b2 & 0x80:
            if len(buf) < pos + 4:
                return None
            mask, pos = buf[pos:pos + 4], pos + 4
        if len(buf) < pos + n:
            return None
        payload = buf[pos:pos + n]
        self._buf = buf[pos + n:]
        if mask:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return b1 & 0x80, b1 & 0x0F, payload

    def _send_frame(self, opcode, payload):
        header = bytearray([0x80 | opcode])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", n)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", n)
        mask = os.urandom(4)
        header += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def send(self, text):
        self._send_frame(0x1, text.encode("utf-8"))

    def recv(self):
        """Return the next text message. Safe to interrupt with a socket timeout."""
        while True:
            frame = self._take_frame()
            if frame is None:
                self._fill()
                continue
            fin, opcode, payload = frame
            if opcode == 0x8:
                raise ConnectionError("websocket closed by peer")
            if opcode == 0x9:
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            self._parts.append(payload)
            if fin:
                data, self._parts = b"".join(self._parts), []
                return data.decode("utf-8")

    def close(self):
        try:
            self._send_frame(0x8, b"")
        finally:
            self.sock.close()


class CDP:
    """Send commands without blocking; responses and events come back through handle()."""

    def __init__(self, ws_url):
        self.ws = WebSocket(ws_url)
        self._next = 0
        self._callbacks = {}
        self._lock = threading.Lock()  # send() may be called from a watcher thread
        self.event_handlers = {}

    def send(self, method, params=None, callback=None):
        with self._lock:
            self._next += 1
            mid = self._next
            if callback:
                self._callbacks[mid] = callback
            self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        return mid

    def call(self, method, params=None):
        """Blocking call: dispatches any events that arrive while waiting."""
        mid = self.send(method, params)
        while True:
            try:
                msg = json.loads(self.ws.recv())
            except socket.timeout:
                continue
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})
            self._dispatch(msg)

    def on(self, event, handler):
        self.event_handlers.setdefault(event, []).append(handler)

    def _dispatch(self, msg):
        if "id" in msg:
            with self._lock:
                cb = self._callbacks.pop(msg["id"], None)
            if cb:
                cb(msg.get("result"), msg.get("error"))
            return
        for h in self.event_handlers.get(msg.get("method"), []):
            h(msg.get("params", {}))

    def loop_forever(self):
        while True:
            self._dispatch(json.loads(self.ws.recv()))
