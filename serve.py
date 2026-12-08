#!/usr/bin/env python3
"""Serve web-PSPARQL and forward its same-origin API requests to PSParQL."""
import argparse
from contextlib import asynccontextmanager
import os
from pathlib import Path
from urllib.parse import urlsplit

from anyio import CancelScope
import httpx
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.requests import ClientDisconnect
from starlette.responses import FileResponse, JSONResponse, StreamingResponse
from starlette.routing import Route
import uvicorn

ROOT = Path(__file__).resolve().parent
STATIC = {"/": ("index.html", "text/html"), "/index.html": ("index.html", "text/html"),
          "/styles.css": ("styles.css", "text/css"), "/app.js": ("app.js", "text/javascript")}
GET = {"resources", "history", "load_db", "query"}
POST = {"load_db", "query", "uploads", "configure", "pause", "remove_graph"}
HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
DEFAULT_UPSTREAM = "http://127.0.0.1:8080"
DEFAULT_LUBM = "~/datasets/lubmquery"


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


def error(status, code, message):
    return JSONResponse({"error": {"code": code, "message": message}}, status, headers=HEADERS)


async def request_body(request, length):
    async for chunk in request.stream():
        length -= len(chunk)
        if length < 0:
            raise ValueError("request body exceeds Content-Length")
        if chunk:
            yield chunk
    if length:
        raise ValueError("incomplete request body")


class RelayResponse(StreamingResponse):
    def __init__(self, response):
        headers = dict(HEADERS)
        for name in ("content-type", "content-length", "content-encoding"):
            if name in response.headers:
                headers[name] = response.headers[name]
        location = response.headers.get("location", "")
        if location.startswith(("/query/?", "/load_db/?")):
            headers["Location"] = "/api" + location
        self.upstream = response
        super().__init__(response.aiter_raw(), status_code=response.status_code, headers=headers)

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            # Release the upstream socket even when the browser disconnects mid-result.
            with CancelScope(shield=True):
                await self.upstream.aclose()


async def proxy(request):
    name = request.path_params["name"]
    post = request.method == "POST"
    if (post and name not in POST) or (not post and (request.method != "GET" or name not in GET)):
        return error(404, "NOT_FOUND", "This route does not exist.")
    target = "/" + name + "/" + ("?" + request.url.query if request.url.query else "")
    headers, body = {"Accept": "application/json", "Accept-Encoding": "identity"}, None
    if post:
        kind = "application/octet-stream" if name == "uploads" else "application/json"
        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type != kind or request.headers.get("sec-fetch-site") == "cross-site":
            return error(415, "CONTENT_TYPE", f"Send a same-origin {kind} request.")
        try:
            length = int(request.headers["content-length"])
            if length < 1 or (name != "uploads" and length > 1 << 20):
                raise ValueError
        except (KeyError, ValueError):
            return error(400, "BAD_REQUEST", "A valid Content-Length is required.")
        headers.update({"Content-Type": kind, "Content-Length": str(length)})
        if key := request.headers.get("idempotency-key"):
            headers["Idempotency-Key"] = key
        body = request_body(request, length)

    client = request.state.relay
    read = None if name in ("query", "pause", "remove_graph") else 45.0
    upstream = client.build_request(request.method, target, headers=headers, content=body,
                                    timeout=httpx.Timeout(45.0, connect=5.0, read=read))
    try:
        response = await client.send(upstream, stream=True)
    except (ClientDisconnect, ValueError):
        return error(400, "BAD_REQUEST", "The request body was not received in full.")
    except httpx.RequestError:
        return error(502, "UPSTREAM_UNAVAILABLE", "Could not reach the configured PSParQL API. Check the connection and retry.")
    return RelayResponse(response)


def create_app(upstream=None, lubm_queries=None):
    upstream = upstream if upstream is not None else os.environ.get("PSPARQL_API_URL", DEFAULT_UPSTREAM)
    try:
        endpoint = urlsplit(upstream)
        valid = (endpoint.scheme in ("http", "https") and endpoint.hostname and endpoint.port != 0
                 and endpoint.username is None and endpoint.password is None
                 and endpoint.path in ("", "/") and not endpoint.query and not endpoint.fragment)
    except ValueError:
        valid = False
    if not valid:
        raise ValueError("PSPARQL_API_URL must be an HTTP(S) origin, such as http://127.0.0.1:8080")
    directory = Path(lubm_queries or os.environ.get("PSPARQL_LUBM_QUERIES", DEFAULT_LUBM)).expanduser()
    config = {"endpoint": endpoint.netloc, "libraries": library(directory)}

    @asynccontextmanager
    async def lifespan(app):
        async with httpx.AsyncClient(base_url=upstream, trust_env=False) as relay:
            yield {"relay": relay}

    async def workbench(request):
        return JSONResponse(config, headers=HEADERS)

    async def static_file(request):
        filename, mime = STATIC[request.url.path]
        return FileResponse(ROOT / "static" / filename, media_type=mime + "; charset=utf-8", headers=HEADERS)

    async def not_found(request, exc):
        return error(exc.status_code, "NOT_FOUND", "This route does not exist.")

    routes = [Route(path, static_file) for path in STATIC]
    routes.extend([Route("/workbench.json", workbench), Route("/api/{name}/", proxy, methods=["GET", "POST"])])
    return Starlette(routes=routes, lifespan=lifespan, exception_handlers={HTTPException: not_found})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5174)
    parser.add_argument("--upstream")
    parser.add_argument("--lubm-queries", type=Path)
    args = parser.parse_args()
    try:
        workbench = create_app(args.upstream, args.lubm_queries)
    except ValueError as exc:
        parser.error(str(exc))
    uvicorn.run(workbench, host=args.host, port=args.port, timeout_graceful_shutdown=30)


if __name__ == "__main__":
    main()
else:
    app = create_app()
