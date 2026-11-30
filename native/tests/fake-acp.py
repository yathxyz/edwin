#!/usr/bin/env python3
"""Local stdio-only ACP fixture. No sockets or shell execution."""

import json
import os
import sys
from pathlib import Path


mode, literal = sys.argv[1:]
assert literal == "literal $WORD"
if mode == "program":
    body = sys.stdin.read()
    Path("program-input").write_text(body, encoding="utf-8")
    print("program-fixture-result")
    sys.exit(0)


def send(**obj):
    print(json.dumps({"jsonrpc": "2.0", **obj}), flush=True)


with Path("acp-requests.jsonl").open("a", encoding="utf-8") as trace:
    trace.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "has_home": "HOME" in os.environ}) + "\n")
    trace.flush()
    waiting = None
    for line in sys.stdin:
        msg = json.loads(line)
        trace.write(json.dumps(msg) + "\n")
        trace.flush()
        method = msg.get("method")
        if method == "initialize":
            send(id=msg["id"], result={"protocolVersion": 1})
        elif method == "session/new":
            send(id=msg["id"], result={"sessionId": "fixture-session"})
        elif method == "session/prompt":
            text = msg["params"]["prompt"][0]["text"]
            if text.startswith("# Earlier messages"):
                send(method="session/update", params={"sessionId": "fixture-session", "update": {
                    "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "acp-export-received"},
                }})
                send(id=msg["id"], result={"stopReason": "end_turn"})
            else:
                waiting = msg["id"]
                send(id="fixture-permission", method="session/request_permission", params={
                    "sessionId": "fixture-session", "toolCall": {"toolCallId": "fixture-call", "title": "fixture exact operation",
                                                                "kind": "edit", "rawInput": {"value": "literal-reviewed-value"}},
                    "options": [{"optionId": "always", "name": "Always", "kind": "allow_always"},
                                {"optionId": "once", "name": "This time", "kind": "allow_once"}],
                })
        elif method == "session/cancel":
            if waiting is not None:
                send(id=waiting, result={"stopReason": "cancelled"})
                waiting = None
        elif msg.get("id") == "fixture-permission":
            send(method="session/update", params={"sessionId": "fixture-session", "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "acp-fixture-reply"},
            }})
            send(id=waiting, result={"stopReason": "end_turn"})
            waiting = None
        else:
            raise AssertionError(msg)
