#!/usr/bin/env python3
"""Regression test for the relay's browser-facing guards.

The relay is the one part of Orion that listens on a port, so the questions worth
re-asking on every change are: can a page that is not Discord drive it, and can it
be pointed at a host that is not the activity backend.

Run: python3 tools/tests/relay-regression.py

Covers orion-relay.py. orion-relay.ps1 is a hand-kept port with the same wire
protocol, so a change here needs the matching change there.
"""
import json
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

RELAY = Path(__file__).resolve().parents[1] / "orion-relay" / "orion-relay.py"
PRIMARY, FALLBACK = 43210, 23210
PROXY_BODY = json.dumps({
    "url": "https://123.discordsays.com/.proxy/acf/authorize",
    "headers": {},
    "body": "{}",
}).encode()

failures = []


def check(name, condition, detail=""):
    print(f"  {'PASS' if condition else 'FAIL'}  {name}{'' if condition else f'  <- {detail}'}")
    if not condition:
        failures.append(name)


def request(method, path, headers=None, data=None, port=PRIMARY):
    """Returns (status, body, response_headers). An HTTP error is a result, not an exception."""
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, res.read().decode("utf-8", "replace"), dict(res.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace"), dict(e.headers)


def port_in_use(port):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.3).close()
        return True
    except OSError:
        return False


def start_relay(port):
    """Start the checkout's relay and wait for it on `port`. Returns the process, or None."""
    relay = subprocess.Popen([sys.executable, str(RELAY)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        if relay.poll() is not None:
            return None
        try:
            request("GET", "/health", port=port)
            return relay
        except Exception:
            time.sleep(0.1)
    relay.terminate()
    relay.wait(timeout=10)
    return None


def fallback_checks():
    # Windows answers a bind into a reserved range (WSL 2 mirrored networking, #112) with
    # WinError 10013, the same error an exclusive holder of the port produces. On Linux a plain
    # listener is enough to make the bind fail.
    blocker = socket.socket()
    if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        blocker.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    else:
        # The relay checked above just let go of the port and Linux holds it in TIME_WAIT. Reuse
        # lets the blocker take it, and Linux still refuses the relay's bind while the blocker listens.
        blocker.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    blocker.bind(("127.0.0.1", PRIMARY))
    blocker.listen()
    try:
        relay = start_relay(FALLBACK)
        check(f"relay falls back to {FALLBACK} when {PRIMARY} is refused", relay is not None, "it did not come up")
        if relay is None:
            return
        try:
            status, body, _ = request("GET", "/health", port=FALLBACK)
            check("fallback relay names itself on /health", status == 200 and '"name":"orion-relay"' in body, f"{status} {body}")
            # The rebinding guard has to follow the port actually bound, or a request carrying the
            # primary's Host would pass on the fallback.
            status, body, _ = request("GET", "/health", {"Host": f"127.0.0.1:{PRIMARY}"}, port=FALLBACK)
            check("fallback refuses the primary's Host", status == 403, f"{status} {body}")
        finally:
            relay.terminate()
            relay.wait(timeout=10)
    finally:
        blocker.close()


def main():
    # A relay already running on either port would answer the probes below and the suite would
    # pass without ever testing this checkout, so refuse to start rather than test someone else's.
    busy = [p for p in (PRIMARY, FALLBACK) if port_in_use(p)]
    if busy:
        print(f"127.0.0.1:{busy[0]} is already in use; stop the running relay and re-run.")
        return 1
    relay = start_relay(PRIMARY)
    if relay is None:
        print(f"relay did not come up on 127.0.0.1:{PRIMARY}")
        return 1
    try:
        print("Orion relay regression")

        status, body, _ = request("GET", "/health")
        check("health probe answers", status == 200 and '"ok":true' in body, f"{status} {body}")

        # The CSRF shape that matters: text/plain is a "simple request", so the browser sends it
        # without a preflight and the relay's Origin check never gets a say.
        status, body, _ = request(
            "POST", "/proxy",
            {"Content-Type": "text/plain", "Origin": "https://evil.example"},
            PROXY_BODY,
        )
        check("unpreflightable POST is refused", status == 403 and "X-Orion-Relay" in body, f"{status} {body}")

        status, body, _ = request(
            "POST", "/proxy",
            {"Content-Type": "application/json", "Origin": "https://evil.example"},
            PROXY_BODY,
        )
        check("POST without the header is refused whatever the origin", status == 403, f"{status} {body}")

        # With the header the request is allowed to reach the upstream allowlist, which is the
        # check that keeps the relay from being an open proxy.
        status, body, _ = request(
            "POST", "/proxy",
            {"Content-Type": "application/json", "X-Orion-Relay": "1"},
            json.dumps({"url": "https://evil.example/.proxy/acf/authorize", "headers": {}, "body": "{}"}).encode(),
        )
        check("upstream host allowlist holds", status == 403 and "host not allowed" in body, f"{status} {body}")

        status, body, _ = request(
            "POST", "/proxy",
            {"Content-Type": "application/json", "X-Orion-Relay": "1"},
            json.dumps({"url": "https://123.discordsays.com/etc/passwd", "headers": {}, "body": "{}"}).encode(),
        )
        check("upstream path allowlist holds", status == 403 and "path not allowed" in body, f"{status} {body}")

        # DNS rebinding: the victim's browser resolves an attacker domain to 127.0.0.1 and the
        # Host header is the only thing that still names the attacker.
        status, body, _ = request("GET", "/health", {"Host": "evil.example"})
        check("rebound Host is refused", status == 403, f"{status} {body}")

        _, _, headers = request("OPTIONS", "/proxy", {"Origin": "https://discord.com"})
        check(
            "preflight allows the required header for Discord",
            headers.get("Access-Control-Allow-Origin") == "https://discord.com"
            and "X-Orion-Relay" in headers.get("Access-Control-Allow-Headers", ""),
            str(headers),
        )

        _, _, headers = request("OPTIONS", "/proxy", {"Origin": "https://evil.example"})
        check("preflight gives no ACAO to other origins", "Access-Control-Allow-Origin" not in headers, str(headers))
    finally:
        relay.terminate()
        relay.wait(timeout=10)

    fallback_checks()

    if failures:
        print(f"\n{len(failures)} check(s) failed: {', '.join(failures)}")
        return 1
    print("\nAll relay checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
