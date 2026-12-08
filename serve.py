#!/usr/bin/env python3
"""Serve web-PSPARQL and forward its same-origin API requests to PSParQL."""
import argparse
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
STATIC = {"/": ("index.html", "text/html"), "/index.html": ("index.html", "text/html"),
          "/styles.css": ("styles.css", "text/css"), "/app.js": ("app.js", "text/javascript")}
GET = {"resources", "history", "load_db", "query"}
POST = {"load_db", "query", "uploads", "configure", "pause", "remove_graph"}


def library(override):
    def entry(path, name, title):
        return {"file": name, "title": title, "text": path.read_text(encoding="utf-8-sig")}

    titles = ["Graduate students and departments", "Named courses", "Undergraduate degrees", "Professor contacts",
              "Department research groups", "University professors", "Courses taught by advisors"]
    lubm = []
    for n, title in enumerate(titles, 1):
        name = f"LUBM_Q{n}.rq"
        path = override / name
        if not path.is_file():
            path = ROOT / "queries/lubm" / name
        lubm.append(entry(path, name, title))
    folder = ROOT / "queries/yago2"
    yago = [entry(folder / f"{n}.rq", f"YAGO_Q{n}.rq", title) for n, title in enumerate(
        ["Advisors born in the same city", "Advisors and spouses", "Actors in the same film", "Spouses born in the same city"], 1)]
    yago.append(entry(folder / "q4-reciprocal.rq", "YAGO_Q4_reciprocal.rq", "Reciprocal spouse links"))
    return {"lubm": lubm, "yago": yago}


class UploadBody:
    def __init__(self, reader, length):
        self.reader, self.remaining = reader, length

    def read(self, size):
        size = min(size, self.remaining)
        if not size:
            return b""
        data = self.reader.read(size)
        if not data:
            raise OSError("incomplete request body")
        self.remaining -= len(data)
        return data


class Handler(BaseHTTPRequestHandler):
    timeout = 45  # Client socket I/O only. A graph query can run for several minutes.

    def reply(self, status, mime, data):
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, code, message):
        self.reply(status, "application/json", json.dumps({"error": {"code": code, "message": message}}).encode())

    def dispatch(self):
        path = urlsplit(self.path)
        if self.command == "GET":
            if path.path == "/workbench.json":
                return self.reply(200, "application/json", self.server.config)
            if path.path in STATIC:
                filename, mime = STATIC[path.path]
                return self.reply(200, mime, (ROOT / "static" / filename).read_bytes())
        name = path.path[5:-1] if path.path.startswith("/api/") and path.path.endswith("/") else ""
        if name not in (POST if self.command == "POST" else GET):
            return self.error(404, "NOT_FOUND", "This route does not exist.")
        self.proxy(name, path.query)

    def proxy(self, name, query):
        target = "/" + name + "/" + ("?" + query if query else "")
        headers, body = {"Accept": "application/json"}, None
        if self.command == "POST":
            kind = "application/octet-stream" if name == "uploads" else "application/json"
            if (self.headers.get_content_type() != kind or self.headers.get("Transfer-Encoding")
                    or self.headers.get("Sec-Fetch-Site") == "cross-site"):
                return self.error(415, "CONTENT_TYPE", f"Send a same-origin {kind} request with a file length.")
            try:
                length = int(self.headers.get("Content-Length", ""))
                if length < 1 or (name != "uploads" and length > 1 << 20):
                    raise ValueError
            except ValueError:
                return self.error(400, "BAD_REQUEST", "Invalid request length.")
            body = UploadBody(self.rfile, length)
            headers.update({"Content-Type": kind, "Content-Length": str(length)})
            if self.headers.get("Idempotency-Key"):
                headers["Idempotency-Key"] = self.headers["Idempotency-Key"]

        upstream = self.server.upstream
        connection = http.client.HTTPSConnection if upstream.scheme == "https" else http.client.HTTPConnection
        conn = connection(upstream.hostname, upstream.port, timeout=5)
        started = False
        try:
            conn.connect()
            conn.sock.settimeout(None if name in ("query", "pause", "remove_graph") else 45)
            conn.request(self.command, target, body=body, headers=headers)
            with conn.getresponse() as response:
                self.send_response(response.status)
                for name in ("Content-Type", "Content-Length"):
                    if response.getheader(name):
                        self.send_header(name, response.getheader(name))
                location = response.getheader("Location")
                if location and location.startswith(("/query/?", "/load_db/?")):
                    self.send_header("Location", "/api" + location)
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                started = True
                self.end_headers()
                shutil.copyfileobj(response, self.wfile, length=128 * 1024)
        except (OSError, http.client.HTTPException):
            if not started:
                self.error(502, "UPSTREAM_UNAVAILABLE", "Could not reach the configured PSParQL API. Check the connection and retry.")
            self.close_connection = True
        finally:
            conn.close()

    def do_GET(self):
        try:
            self.dispatch()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    do_POST = do_GET


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5174)
    parser.add_argument("--upstream", default=os.environ.get("PSPARQL_API_URL", "http://127.0.0.1:8080"))
    parser.add_argument("--lubm-queries", type=Path, default=Path("~/datasets/lubmquery"))
    args = parser.parse_args()
    try:
        endpoint = urlsplit(args.upstream)
        valid = (endpoint.scheme in ("http", "https") and endpoint.hostname and endpoint.port != 0
                 and endpoint.username is None and endpoint.password is None
                 and endpoint.path in ("", "/") and not endpoint.query and not endpoint.fragment)
    except ValueError:
        valid = False
    if not valid:
        parser.error("--upstream must be an HTTP(S) origin, such as http://127.0.0.1:8080")
    with ThreadingHTTPServer((args.host, args.port), Handler) as httpd:
        httpd.upstream = endpoint
        httpd.config = json.dumps({"endpoint": endpoint.netloc, "libraries": library(args.lubm_queries.expanduser())}).encode()
        print(f"web-PSPARQL at http://{args.host}:{httpd.server_port}", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
