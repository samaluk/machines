"""Runs scenarios against a Machines executable in a synthetic home and records what it did.

Every scenario starts from an empty, fixed root, so contents and their hashes are comparable
between executables. External programs are stubs on a private PATH that log their arguments.
"""

import base64
import fcntl
import hashlib
import http.server
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import threading
import time

ROOT = pathlib.Path(os.path.realpath("/tmp")) / "machines-contract"
LOCK = ROOT.with_suffix(".lock")
PLATFORM = "darwin" if sys.platform == "darwin" else "linux"
VERSION = re.compile(r"machines v\d+\.\d+\.\d+")
# New files take their mode from this, whatever the caller's setting is.
os.umask(0o022)
TIME = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z")
_PORT_LOCKS = {}
_PORT_LOCKS_GUARD = threading.Lock()


def _port_lock(port):
    with _PORT_LOCKS_GUARD:
        lock = _PORT_LOCKS.get(port)
        if lock is None:
            lock = threading.RLock()
            _PORT_LOCKS[port] = lock
        return lock


def dump(value):
    return json.dumps(value, indent=2, ensure_ascii=False) + "\n"


def take_turn():
    """Wait until no other run uses ROOT. The system frees the lock if its holder is killed."""
    # Linux refuses to open another user's file in /tmp for creation, so only create it when missing.
    if not LOCK.exists():
        LOCK.touch(mode=0o644)
    lock = LOCK.open()
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("Waiting for another contract run to finish.", file=sys.stderr, flush=True)
        fcntl.flock(lock, fcntl.LOCK_EX)
    return lock


class Case:
    def __init__(self, binary, root=ROOT):
        self.binary = str(binary)
        self.root = pathlib.Path(root)
        # Claim the directory rather than deleting what is there, so no concurrent run is clobbered.
        try:
            self.root.mkdir(mode=0o755)
        except FileExistsError:
            sys.exit(f"{self.root} exists. If no contract run is using it, a killed run left it: remove it.")
        self.home = self.root / "home"
        self.bin = self.root / "bin"
        self.home.mkdir(parents=True)
        self.bin.mkdir()
        self.steps = []
        self.cleanups = []

    def path(self, name):
        name = str(name)
        return pathlib.Path(name) if name.startswith("/") else self.home / name

    def write(self, name, contents, mode=0o600):
        path = self.path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(contents, (dict, list)):
            contents = dump(contents)
        if isinstance(contents, str):
            contents = contents.encode()
        path.write_bytes(contents)
        path.chmod(mode)
        return path

    def mkdir(self, name):
        self.path(name).mkdir(parents=True, exist_ok=True)

    def config(self, text):
        self.write("machines.config.toml", text)

    def stub(self, name, body="", log=True):
        """An executable on PATH that logs its arguments and then runs `body`."""
        line = f'printf "%s\\n" "{name} $*" >> "{self.root}/log"\n' if log else ""
        return self.write(self.bin / name, f"#!/bin/sh\n{line}{body}\n", 0o755)

    def run(self, *args, env=None, cwd=None, expect_time=False, timeout=60):
        base = {
            "HOME": str(self.home),
            "PATH": f"{self.bin}:/usr/bin:/bin",
            "TMPDIR": str(self.root / "tmp"),
            "NO_COLOR": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
        }
        (self.root / "tmp").mkdir(exist_ok=True)
        base.update(env or {})
        base = {key: value for key, value in base.items() if value is not None}
        result = subprocess.run(
            [self.binary, *map(str, args)],
            cwd=cwd or self.home,
            env=base,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=timeout,
        )
        step = {
            "args": [str(a) for a in args],
            "code": result.returncode,
            "stdout": result.stdout.decode(),
            "stderr": result.stderr.decode(),
            "files": self.snapshot(),
        }
        self.steps.append(step)
        return step

    def interrupt(self, *args, number=signal.SIGINT, after=1.5, ready=None):
        """Signal a running command and record how it ends."""
        env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "TMPDIR": str(self.root / "tmp")}
        (self.root / "tmp").mkdir(exist_ok=True)
        args = [str(a) for a in args]
        child = subprocess.Popen([self.binary, *args], cwd=self.home, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if ready is not None:
            deadline = time.monotonic() + after
            while time.monotonic() < deadline and not ready():
                time.sleep(0.01)
            time.sleep(0.05)
        else:
            time.sleep(after)
        child.send_signal(number)
        self.steps.append({"args": args, "code": child.wait(timeout=30), "files": self.snapshot()})

    def snapshot(self):
        found = {}
        for base, label in ((self.home, "home"), (self.root / "log", "log"), (self.root / "tmp", "tmp")):
            paths = [base] if base.is_file() else sorted(base.rglob("*")) if base.exists() else []
            for path in paths:
                relative = f"{label}/{path.relative_to(base)}" if path != base else label
                if "/.git/" in f"{relative}/" or "/Library/Caches" in relative:
                    continue
                info = path.lstat()
                mode = oct(stat.S_IMODE(info.st_mode))
                if path.is_symlink():
                    found[relative] = ["link", os.readlink(path)]
                elif path.is_dir():
                    found[relative] = ["dir", mode]
                else:
                    data = path.read_bytes()
                    try:
                        found[relative] = ["file", mode, data.decode()]
                    except UnicodeDecodeError:
                        found[relative] = ["file", mode, hashlib.sha256(data).hexdigest()]
        return found

    def reserve_port(self, port):
        lock = _port_lock(port)
        lock.acquire()
        self.cleanups.append(lock.release)

    def serve(self, port, respond, websocket=None):
        self.reserve_port(port)
        server = Server(port, respond, websocket)
        self.cleanups.append(server.close)
        return server

    def close(self):
        for cleanup in reversed(self.cleanups):
            cleanup()
        for path in self.root.rglob("*"):
            if path.is_dir() and not path.is_symlink():
                path.chmod(0o700)
        shutil.rmtree(self.root, ignore_errors=True)


class Server:
    """A loopback HTTP server; `respond(method, path, headers)` returns (status, body[, headers])."""

    def __init__(self, port, respond, websocket):
        self.calls = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def handle(self):
                try:
                    super().handle()
                except ConnectionError:
                    pass

            def answer(self):
                outer.calls.append(f"{self.command} {self.path.split('?')[0]}")
                if websocket and self.headers.get("Upgrade", "").lower() == "websocket":
                    return self.upgrade()
                reply = respond(self.command, self.path, self.headers)
                status, body = reply[0], reply[1]
                body = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                for key, value in reply[2] if len(reply) > 2 else []:
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass

            do_GET = do_POST = answer

            def upgrade(self):
                key = self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
                accept = base64.b64encode(hashlib.sha1(key.encode()).digest()).decode()
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", accept)
                self.end_headers()
                self.wfile.flush()
                self.close_connection = True
                websocket(Frames(self.rfile, self.wfile), outer.calls)

        class Listener(http.server.ThreadingHTTPServer):
            daemon_threads = True
            allow_reuse_address = True

        self.server = Listener(("127.0.0.1", port), Handler)
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Frames:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer

    def receive(self):
        head = self.reader.read(2)
        if len(head) < 2 or head[0] & 15 == 8:
            return None
        size = head[1] & 127
        if size == 126:
            size = struct.unpack(">H", self.reader.read(2))[0]
        elif size == 127:
            size = struct.unpack(">Q", self.reader.read(8))[0]
        assert head[1] & 128, "client frames must be masked"
        mask = self.reader.read(4)
        data = self.reader.read(size)
        return bytes(byte ^ mask[i % 4] for i, byte in enumerate(data)).decode()

    def send(self, text, split=False):
        data = text.encode()
        pieces = [data[: len(data) // 2], data[len(data) // 2 :]] if split else [data]
        for index, piece in enumerate(pieces):
            opcode = (1 if index == 0 else 0) | (128 if index == len(pieces) - 1 else 0)
            size = len(piece)
            length = bytes([size]) if size < 126 else b"\x7e" + struct.pack(">H", size) if size < 65536 else b"\x7f" + struct.pack(">Q", size)
            self.writer.write(bytes([opcode]) + length + piece)
        self.writer.flush()


def normalize(value, root=ROOT):
    """Hide what legitimately differs between machines and moments."""
    if isinstance(value, dict):
        return {normalize(key, root): normalize(item, root) for key, item in value.items()}
    if isinstance(value, list):
        return [normalize(item, root) for item in value]
    if not isinstance(value, str):
        return value
    text = value.replace(str(root), str(ROOT)) if root != ROOT else value
    text = TIME.sub(lambda found: "<NOW>" if found[1] else "<TIME>", text)
    text = VERSION.sub("machines <VERSION>", text)
    text = text.replace(f"gui/{os.getuid()}", "gui/<UID>").replace(socket.gethostname(), "<HOSTNAME>")
    return text


def execute(binary, scenario, root=ROOT):
    case = Case(binary, root=root)
    try:
        scenario(case)
        return normalize(case.steps, root=case.root)
    finally:
        case.close()
