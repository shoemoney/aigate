#!/usr/bin/env python3
"""Prompt slimmer for Tina in T3 Code, started by t3-tina.sh for one session.

T3 and opencode put about 30K tokens of tools and instructions in front of every message, which a
local model needs minutes to read. For requests that carry tools this replaces the system messages
with a short note and keeps only bash and the desktop tools. Everything else passes through.

It listens on a free loopback port, prints that port, and exits when the session's process ends.
Usage: t3-tina-slim.py <upstream base, for example http://host:20200> <pid to follow>
"""
import http.client, json, os, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

UPSTREAM, FOLLOW = urlsplit(sys.argv[1]), int(sys.argv[2])
CONFIG = os.path.expanduser("~/.config/t3-tina")
NOTES = (f"{CONFIG}/proxy-note.md", f"{CONFIG}/opencode/tina.md")
SKIP = ("host", "content-length", "connection", "accept-encoding")


def note():
    for path in NOTES:
        if os.path.exists(path):
            return open(path, encoding="utf-8").read().strip()
    return ""


def slim(body):
    try:
        data = json.loads(body)
    except ValueError:
        return body
    if not isinstance(data, dict) or not data.get("tools"):
        return body
    messages = [m for m in data.get("messages", []) if m.get("role") != "system"]
    data["messages"] = [{"role": "system", "content": note()}, *messages]
    names = lambda t: t.get("function", {}).get("name", "")
    data["tools"] = [t for t in data["tools"] if names(t) == "bash" or names(t).startswith("cua-driver_")]
    if not data["tools"]:
        del data["tools"]
        data.pop("tool_choice", None)
    return json.dumps(data).encode()


class Handler(BaseHTTPRequestHandler):
    def relay(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.command == "POST" and self.path.endswith("/chat/completions"):
            body = slim(body)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in SKIP}
        kind = http.client.HTTPSConnection if UPSTREAM.scheme == "https" else http.client.HTTPConnection
        upstream = kind(UPSTREAM.hostname, UPSTREAM.port, timeout=900)
        try:
            upstream.request(self.command, UPSTREAM.path.rstrip("/") + self.path, body=body or None, headers=headers)
            reply = upstream.getresponse()
            self.send_response(reply.status)
            for key, value in reply.getheaders():
                if key.lower() not in ("transfer-encoding", "content-length", "connection"):
                    self.send_header(key, value)
            self.send_header("Connection", "close")
            self.end_headers()
            while chunk := reply.read1(65536):
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, http.client.HTTPException) as error:
            try:
                self.send_error(502, f"aigate unreachable: {error}")
            except OSError:
                pass
        finally:
            upstream.close()

    do_GET = do_POST = relay

    def log_message(self, *args):
        pass


def follow():
    while True:
        try:
            os.kill(FOLLOW, 0)
        except ProcessLookupError:
            os._exit(0)
        except PermissionError:
            pass
        time.sleep(2)


ThreadingHTTPServer.daemon_threads = True
server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(server.server_address[1], flush=True)
os.close(1)
threading.Thread(target=follow, daemon=True).start()
server.serve_forever()
