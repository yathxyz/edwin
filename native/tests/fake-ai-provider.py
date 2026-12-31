#!/usr/bin/env python3
"""Offline native AI fixture: python3 fake-ai-provider.py /path/to/fresh/home"""

import argparse
import json
import ssl
import subprocess
from base64 import urlsafe_b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from select import select
from threading import Lock
from time import monotonic, time
from urllib.parse import parse_qs, urlsplit


def sse(value):
    data = value if value == "[DONE]" else json.dumps(value)
    return f"data: {data}\n\n".encode()


def reply(body, call_id, wait):
    def event(delta, reason=None):
        return sse(
            {
                "id": call_id,
                "object": "chat.completion.chunk",
                "model": body["model"],
                "created": 1,
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
        )

    last = body["messages"][-1]
    names = {tool["function"]["name"] for tool in (body.get("tools") or [])}
    if last["role"] == "tool":
        yield event({"role": "assistant", "content": "Tool round completed."})
    elif names & {"edit_buffer", "second-brain-search"}:
        yield event({"role": "assistant"})
        if "second-brain-search" in names:
            prompt = last["content"]
            if prompt == "Store in reviewed Brain":
                name = "second-brain-add"
                args = {"title": "--force fixture note", "body": "first fixture line\nsecond $literal\n"}
            else:
                name = "second-brain-search"
                args = {"query": {
                    "Cancel reviewed Brain": "wait-fixture",
                    "Redirect reviewed Brain": "redirect-fixture",
                }.get(prompt, "--literal fixture search")}
        else:
            name = "edit_buffer"
            args = {"name": "tool.txt", "old": "before-fixture", "new": "after-fixture"}
        yield event(
            {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": call_id,
                        "type": "function",
                        "function": {"name": name, "arguments": json.dumps(args)},
                    }
                ]
            }
        )
        yield event({}, "tool_calls")
        yield sse("[DONE]")
        return
    else:
        yield event({"role": "assistant", "content": "chat-head-marker"})
        wait()
        yield event({"content": " second-answer-marker" if sum(m["role"] == "user" for m in body["messages"]) > 1 else " chat-tail-marker"})
    yield event({}, "stop")
    yield sse("[DONE]")


def infill():
    yield sse({"content": " fixture-inline-marker", "stop": False})
    yield sse({"content": "", "stop": True, "stop_type": "eos"})


def account(name, expires):
    """A ChatGPT account as Pi stores it."""
    claims = {"name": name, "https://api.openai.com/auth": {"chatgpt_account_id": "fixture"}}
    access = "e30." + urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=") + ".x"
    return {"type": "oauth", "access": access, "refresh": name + "-refresh", "expires": int(expires * 1000)}


def account_reply():
    """The answer of ChatGPT to an account."""
    item = {"type": "message", "id": "m", "role": "assistant", "content": [{"type": "output_text", "annotations": [], "text": "account-answer-marker"}]}
    response = {"id": "r", "status": "completed", "usage": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}}
    for event in (
        {"type": "response.created", "response": response},
        {"type": "response.output_item.added", "item": item | {"content": []}},
        {"type": "response.content_part.added", "part": {"type": "output_text", "annotations": [], "text": ""}},
        {"type": "response.output_text.delta", "delta": "account-answer-marker"},
        {"type": "response.output_item.done", "item": item},
        {"type": "response.completed", "response": response},
    ):
        yield sse(event)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("home", type=Path, help="fresh HOME to populate with fixture inputs")
    parser.add_argument(
        "--gate-chat", action="store_true", help="wait for HOME/chat-continue between chat chunks"
    )
    parser.add_argument("--no-key", action="store_true", help="answer chat requests without a key")
    parser.add_argument(
        "--account", action="store_true",
        help="store a ChatGPT account whose token has run out, and be its provider: an HTTPS proxy that HOME/account.pem vouches for",
    )
    opts = parser.parse_args()
    home = opts.home.resolve()
    gate = home / "chat-continue" if opts.gate_chat else None
    trace = home / "requests.jsonl"
    credential = "synthetic-edwin-fixture"
    brain_credential = "synthetic-brain-fixture"
    brain_trace = home / "brain-requests.jsonl"
    count = 0
    lock = Lock()
    if opts.account:
        auth, certificate = home / ".pi" / "agent" / "auth.json", home / "account.pem"
        auth.parent.mkdir(parents=True, mode=0o700)
        auth.touch(mode=0o600)
        auth.write_text(json.dumps({"openai-codex": account("old", time() - 1)}), encoding="utf-8")
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
             "-subj", "/CN=Edwin fixture", "-addext", "subjectAltName=DNS:auth.openai.com,DNS:chatgpt.com",
             "-keyout", home / "account.key", "-out", certificate],
            check=True, capture_output=True,
        )
        tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        tls.load_cert_chain(certificate, home / "account.key")

    class Provider(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def wait(self):
            """Hold the answer until the gate opens; an editor that hangs up meanwhile leaves HOME/chat-closed-N."""
            deadline = monotonic() + 30
            while gate is not None and not gate.exists():
                if monotonic() >= deadline:
                    raise TimeoutError(f"waiting for {gate}")
                if select([self.connection], [], [], 0.01)[0]:
                    (home / f"chat-closed-{self.number}").touch()
                    raise ConnectionResetError

        def brain(self, path, body=None, query=None):
            if self.headers.get("Authorization") != "Bearer " + brain_credential:
                self.send_error(401, "Missing Brain fixture authorization")
                return
            with brain_trace.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"path": path, "body": body, "query": query}) + "\n")
            if path == "/v1/whoami":
                actor = (home / "brain-actor").read_text(encoding="ascii").strip()
                answer = {"key": {"name": actor, "sees": ["fixture-private"], "extra": "unsent-key-field"},
                          "hiding": {"fixture-log": {"seals": True}, "fixture-private": {"seals": False}},
                          "does_not_see": ["fixture-log"], "extra": "unsent-whoami-field"}
            elif path == "/v1/find":
                if query.get("words") == ["wait-fixture"]:
                    self.connection.settimeout(10)
                    self.close_connection = True
                    try:
                        if self.connection.recv(1) == b"":
                            (home / "brain-cancelled").touch()
                    except ConnectionResetError:
                        (home / "brain-cancelled").touch()
                    except TimeoutError:
                        pass
                    return
                if query.get("words") == ["redirect-fixture"]:
                    self.send_response(307)
                    self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/v1/find?words=unapproved")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                titles = ["Brain fixture title", "x" * 201, "Third", "Fourth", "Fifth", "unsent-sixth-title"]
                answer = {"found": [{"id": "unsent-id", "title": title, "body": {"text": "unsent-text"}} for title in titles]}
            else:
                answer = {"id": body["id"], "change": 1, "new_tags": ["unsent-new-tag"]}
            result = json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(result)))
            self.end_headers()
            self.wfile.write(result)

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path in ("/v1/whoami", "/v1/find"):
                return self.brain(url.path, query=parse_qs(url.query))
            self.send_error(404)

        def do_CONNECT(self):
            if not opts.account:
                self.send_error(404)
                return
            self.send_response(200)
            self.end_headers()
            self.connection = tls.wrap_socket(self.connection, server_side=True)
            self.rfile, self.wfile = self.connection.makefile("rb"), self.connection.makefile("wb")
            self.close_connection = False

        def account_post(self):
            """Renew the token of the account, or answer it. The body of a question is compressed, so only who asks is recorded."""
            body = self.rfile.read(int(self.headers["Content-Length"]))
            renew = self.path == "/oauth/token"
            with lock, trace.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"path": self.path, "renewed": parse_qs(body.decode())["refresh_token"][0]} if renew
                                     else {"path": self.path, "authorization": self.headers.get("Authorization")}) + "\n")
            new = account("new", 0)
            answer = (json.dumps({"access_token": new["access"], "refresh_token": new["refresh"], "expires_in": 3600}).encode() if renew
                      else b"".join(account_reply()))
            self.send_response(200)
            self.send_header("Content-Type", "application/json" if renew else "text/event-stream")
            self.send_header("Content-Length", str(len(answer)))
            self.end_headers()
            self.wfile.write(answer)
            self.wfile.flush()

        def do_POST(self):
            nonlocal count
            if opts.account:
                self.account_post()
                return
            if self.path == "/v1/save":
                return self.brain(self.path, body=json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            if self.path not in ("/v1/chat/completions", "/infill"):
                self.send_error(404)
                return
            if self.path == "/v1/chat/completions" and not opts.no_key and self.headers.get("Authorization") != "Bearer " + credential:
                self.send_error(401, "Missing fixture authorization")
                return
            self.connection.settimeout(10)
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 1024 * 1024:
                self.send_error(400, "Expected a bounded JSON request")
                return
            body = json.loads(self.rfile.read(length))
            with lock, trace.open("a", encoding="utf-8") as log:
                count += 1
                self.number = count
                log.write(json.dumps({"path": self.path, "body": body}) + "\n")
            if self.path == "/v1/chat/completions" and body["messages"][-1]["content"] == "Fail here":
                self.send_error(503)
                return
            chunks = (
                reply(body, f"call_fixture_{self.number}", self.wait)
                if self.path == "/v1/chat/completions"
                else infill()
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                for chunk in chunks:
                    self.wfile.write(f"{len(chunk):X}\r\n".encode() + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
            except (BrokenPipeError, ConnectionResetError):
                pass  # A cancelled completion may close before the last chunk.

        def log_message(self, *_args):
            pass  # The JSONL trace records requests for the assertions.

    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        origin = f"http://127.0.0.1:{server.server_port}"
        config = home / "config" / "edwin"
        config.mkdir(parents=True, exist_ok=True)
        credentials = home / "credentials"
        credentials.mkdir(mode=0o700)
        (credentials / "fake-model-key").write_text(credential + "\n", encoding="utf-8")
        (config / "edit.json").write_text(json.dumps({
            "models": {
                "openai": {"baseUrl": origin, "credential": "fake-model-key"},
                "tiers": {"default": "fixture-chat"},
            },
            "brain": {"url": origin, "credential": "brain-key", "noteTags": ["fixture-private"]},
        }), encoding="utf-8")
        with (config / "init.scm").open("x", encoding="utf-8") as init:
            init.write(
                f'''(set! edwin-start-screen #f)
(set! corfu-auto #f)
(set! ai-chat-backend "openai")
(define-command (fixture-state) (message "state ~a" (ai-chat-state)))
(set! ai-inline-controller
  (ai-inline
    (ai-make-backend "Fixture fill" 'llama-infill :url "{origin}/infill" :models '("fixture-fill"))
    '() '()))
'''
            )
        with (home / "inline.txt").open("x", encoding="utf-8") as inline_file:
            inline_file.write("fill-prefix\nfill-suffix\n")
        with (home / "tool.txt").open("x", encoding="utf-8") as tool_file:
            tool_file.write("before-fixture\n")
        trace.touch(exist_ok=False)
        brain_trace.touch(exist_ok=False)
        (credentials / "brain-key").write_text(brain_credential + "\n", encoding="ascii")
        (home / "brain-actor").write_text("fixture-actor-original\n", encoding="ascii")
        print(origin, flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
