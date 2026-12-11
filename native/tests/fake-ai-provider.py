#!/usr/bin/env python3
"""Offline native AI fixture: python3 fake-ai-provider.py /path/to/fresh/home"""

import argparse
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit


def sse(value):
    data = value if value == "[DONE]" else json.dumps(value)
    return f"data: {data}\n\n".encode()


def reply(body, call_id, gate):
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
    has_pi_fixture = "pi_fixture" in names
    if last["role"] == "tool" or (has_pi_fixture and last["content"] != "\nRun the legacy Pi fixture"):
        yield event({"role": "assistant", "content": "Tool round completed."})
    elif body.get("tools"):
        yield event({"role": "assistant"})
        if "brain-search" in names:
            prompt = last["content"]
            if prompt == "Store in reviewed Brain":
                name = "brain-add"
                args = {"title": "--force fixture note", "body": "first fixture line\nsecond $literal\n"}
            else:
                name = "brain-search"
                args = {"query": {
                    "Cancel reviewed Brain": "wait-fixture",
                    "Redirect reviewed Brain": "redirect-fixture",
                }.get(prompt, "--literal fixture search")}
        elif has_pi_fixture:
            name, args = "pi_fixture", {"literal": "reviewed Pi argument"}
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
        if gate is not None:
            deadline = monotonic() + 30
            while not gate.exists():
                if monotonic() >= deadline:
                    raise TimeoutError(f"waiting for {gate}")
                sleep(0.01)
        yield event({"content": " chat-tail-marker"})
    yield event({}, "stop")
    yield sse("[DONE]")


def infill():
    yield sse({"content": " fixture-inline-marker", "stop": False})
    yield sse({"content": "", "stop": True, "stop_type": "eos"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("home", type=Path, help="fresh HOME to populate with fixture inputs")
    parser.add_argument(
        "--gate-chat", action="store_true", help="wait for HOME/chat-continue between chat chunks"
    )
    opts = parser.parse_args()
    home = opts.home.resolve()
    gate = home / "chat-continue" if opts.gate_chat else None
    trace = home / "requests.jsonl"
    credential = "synthetic-edwin-fixture"
    brain_credential = "synthetic-brain-fixture"
    brain_trace = home / "brain-requests.jsonl"
    journal_id = "1bf02e67-e873-4344-b50b-5cb647ab2f18"
    journal_route = "/v1/nodes/" + journal_id
    journal_entry = None
    count = 0

    class Provider(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def brain(self, path, body=None, query=None):
            nonlocal journal_entry
            if self.headers.get("Authorization") != "Bearer " + brain_credential:
                self.send_error(401, "Missing Brain fixture authorization")
                return
            with brain_trace.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"path": path, "body": body, "query": query}) + "\n")
            if path == "/v1/whoami":
                actor = (home / "brain-actor").read_text(encoding="ascii").strip()
                answer = {"actor": actor, "actor_name": "Brain fixture actor", "trust": "agent",
                          "token": "fixture label", "clearance": ["fixture-private"], "hiding": {"fixture-private": "Fixture actor only"},
                          "extra": "unsent-whoami-field"}
                # The checked credential still works on the server, but a second
                # read of the token file now identifies a different caller.
                if (home / "rotate-journal-token").exists():
                    (home / "brain-token").write_text("different-fixture-token\n", encoding="ascii")
            elif path == "/v1/journal":
                if body is None:
                    rows = []
                    if journal_entry and query["date"] == [journal_entry["title"]]:
                        rows.append({"id": journal_id, "date": journal_entry["title"]})
                    answer = {"entries": rows, "next_cursor": None}
                else:
                    journal_entry = {"id": journal_id, "kind": "note", "title": body["date"], "body": body["body"],
                                     "tags": body["tags"], "revision": 1, "props": {"journal": {"date": body["date"], "tz": body["tz"]}}}
                    answer = {"id": journal_id, "revision": 1}
            elif path == journal_route:
                if journal_entry is None:
                    self.send_error(404)
                    return
                if body is not None:
                    if body.get("expect_revision") != journal_entry["revision"]:
                        self.send_error(409)
                        return
                    journal_entry.update(body=body["body"], revision=journal_entry["revision"] + 1)
                answer = journal_entry
            elif path == "/v1/search":
                if query.get("q") == ["wait-fixture"]:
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
                if query.get("q") == ["redirect-fixture"]:
                    self.send_response(307)
                    self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/v1/search?q=unapproved")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                titles = ["Brain fixture title", "x" * 201, "Third", "Fourth", "Fifth", "unsent-sixth-title"]
                answer = {"results": [{"id": "unsent-id", "title": title, "snippet": "unsent-snippet"} for title in titles]}
            else:
                answer = {"id": "unsent-created-id", **body}
            result = json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(result)))
            self.end_headers()
            self.wfile.write(result)

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path in ("/v1/whoami", "/v1/search", "/v1/journal", journal_route):
                return self.brain(url.path, query=parse_qs(url.query))
            self.send_error(404)

        def do_PATCH(self):
            if self.path == journal_route:
                return self.brain(self.path, body=json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_error(404)

        def do_POST(self):
            nonlocal count
            if self.path in ("/v1/nodes", "/v1/journal"):
                return self.brain(self.path, body=json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            if self.path not in ("/v1/chat/completions", "/infill"):
                self.send_error(404)
                return
            if self.path == "/v1/chat/completions" and self.headers.get("Authorization") != "Bearer " + credential:
                self.send_error(401, "Missing fixture authorization")
                return
            self.connection.settimeout(10)
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 1024 * 1024:
                self.send_error(400, "Expected a bounded JSON request")
                return
            body = json.loads(self.rfile.read(length))
            count += 1
            with trace.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"path": self.path, "body": body}) + "\n")
            chunks = (
                reply(body, f"call_fixture_{count}", gate)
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

    with HTTPServer(("127.0.0.1", 0), Provider) as server:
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
            }
        }), encoding="utf-8")
        with (config / "init.scm").open("x", encoding="utf-8") as init:
            init.write(
                f'''(set! edwin-start-screen #f)
(set! corfu-auto #f)
(set! gptel-backend "openai")
(set! ai-inline-controller
  (ai-inline
    (ai-register-backend!
      (ai-backend "Fixture fill" 'llama-infill "{origin}/infill" "fixture-fill" #f '()))
    '() '()))
'''
            )
        with (home / "inline.txt").open("x", encoding="utf-8") as inline_file:
            inline_file.write("fill-prefix\nfill-suffix\n")
        with (home / "tool.txt").open("x", encoding="utf-8") as tool_file:
            tool_file.write("before-fixture\n")
        trace.touch(exist_ok=False)
        brain_trace.touch(exist_ok=False)
        (home / "brain-token").write_text(brain_credential + "\n", encoding="ascii")
        (home / "brain-actor").write_text("fixture-actor-original\n", encoding="ascii")
        print(origin, flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
