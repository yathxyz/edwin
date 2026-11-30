#!/usr/bin/env python3
"""Offline native AI fixture: python3 fake-ai-provider.py /path/to/fresh/home"""

import argparse
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from time import monotonic, sleep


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
    if last["role"] == "tool":
        yield event({"role": "assistant", "content": "Tool round completed."})
    elif body.get("tools"):
        yield event({"role": "assistant"})
        yield event(
            {
                "tool_calls": [
                    {
                        "index": 0,
                        "id": call_id,
                        "type": "function",
                        "function": {
                            "name": "edit_buffer",
                            "arguments": json.dumps(
                                {
                                    "name": "tool.txt",
                                    "old": "before-fixture",
                                    "new": "after-fixture",
                                }
                            ),
                        },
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
    count = 0

    class Provider(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            nonlocal count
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
        print(origin, flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
