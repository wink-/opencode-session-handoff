#!/usr/bin/env bash
# Load this plugin in a disposable OpenCode server (fresh config/data under a temp dir, free local port).
# Exits 0 only when the isolated server reports the plugin active with no failed record, the wizard RPC answers
# POST /api/rpc/opencode.session-handoff/policy and /status (the server validates outputs against the registered
# schemas), GET /api/command lists no server `rotate` (a server command would
# shadow the Desktop wizard's `/rotate`), and the server ignored none of the plugin's event subscriptions.
# Nothing of the host's own OpenCode is touched.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v python3 >/dev/null 2>&1 || { echo "FAIL: python3 is not on PATH" >&2; exit 1; }
OPENC="$HOME/.opencode/bin/opencode"
if ! command -v opencode >/dev/null 2>&1 && [[ ! -x "$OPENC" ]]; then
  echo "SKIP: opencode is not installed here; isolated-load.sh needs it" >&2
  exit 0
fi
exec python3 - "$PWD" <<'PY'
import base64, json, os, re, shutil, socket, subprocess, sys, tempfile, time, urllib.parse, urllib.request
src = sys.argv[1]
openc = shutil.which("opencode") or os.path.join(os.path.expanduser("~"), ".opencode", "bin", "opencode")
base = tempfile.mkdtemp(prefix="session-handoff-load-")
try:
    for d in ["home", "config/opencode/local-plugins/session-handoff", "data", "state", "cache", "run", "work", "tmp"]:
        os.makedirs(os.path.join(base, d), exist_ok=True)
    dest = os.path.join(base, "config", "opencode", "local-plugins", "session-handoff")
    for f in ["index.ts", "package.json"]:
        p = os.path.join(src, f)
        if os.path.exists(p):
            shutil.copy2(p, os.path.join(dest, f))
    shutil.copytree(os.path.join(src, "src"), os.path.join(dest, "src"))
    with open(os.path.join(base, "config", "opencode", "opencode.json"), "w") as f:
        json.dump({"$schema": "https://opencode.ai/config.json", "plugins": [{"package": "./local-plugins/session-handoff", "options": {"notify": False, "outDir": os.path.join(base, "handoffs")}}]}, f)
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    env = {
        "HOME": os.path.join(base, "home"), "XDG_CONFIG_HOME": os.path.join(base, "config"),
        "XDG_DATA_HOME": os.path.join(base, "data"), "XDG_STATE_HOME": os.path.join(base, "state"),
        "XDG_CACHE_HOME": os.path.join(base, "cache"), "XDG_RUNTIME_DIR": os.path.join(base, "run"),
        "TMPDIR": os.path.join(base, "tmp"), "PATH": os.path.dirname(openc) + ":/usr/local/bin:/usr/bin:/bin",
    }
    log = os.path.join(base, "server.log")
    with open(log, "w") as lf:
        proc = subprocess.Popen([openc, "serve", "--hostname", "127.0.0.1", "--port", str(port), "--print-logs"], cwd=os.path.join(base, "work"), env=env, stdout=lf, stderr=subprocess.STDOUT)
    try:
        pw = None
        deadline = time.time() + 35
        while time.time() < deadline and pw is None:
            text = open(log, errors="replace").read()
            m = re.search(r"server password (\S+)", text)
            if m: pw = m.group(1); break
            time.sleep(0.25)
        if not pw:
            print("FAIL: isolated server did not start\n" + open(log, errors="replace").read()[-1500:], file=sys.stderr); sys.exit(1)
        auth = "Basic " + base64.b64encode(("opencode:" + pw).encode()).decode()
        loc = urllib.parse.quote(os.path.join(base, "work"), safe="")
        active = False
        failed = False
        rows = []
        for _ in range(100):
            try:
                req = urllib.request.Request(f"http://127.0.0.1:{port}/api/plugin?location[directory]={loc}", headers={"Authorization": auth})
                with urllib.request.urlopen(req, timeout=5) as r:
                    rows = [row for row in json.loads(r.read()).get("data", []) if row.get("id") == "opencode.session-handoff"]
                active = any(row.get("state", {}).get("status") == "active" for row in rows)
                failed = any(row.get("state", {}).get("status") == "failed" for row in rows)
                if active or failed: break
            except Exception:
                pass
            time.sleep(0.4)
        text = open(log, errors="replace").read()
        interesting = "\n".join(line for line in text.splitlines() if any(k in line.lower() for k in ("session-handoff", "failed", "loading plugin", "error")))
        if not active or failed:
            print("FAIL: opencode.session-handoff is not cleanly active in the isolated server (records: " + json.dumps([row.get("state") for row in rows]) + ")\n" + interesting[-3000:], file=sys.stderr)
            sys.exit(1)
        # The wizard's RPC: the Desktop half calls these three methods through Server.RpcAsync. A server without
        # ctx.rpc.register leaves them unanswered, and the wizard cannot run.
        rpc = None
        rpc_error = None
        for _ in range(10):
            try:
                req = urllib.request.Request(f"http://127.0.0.1:{port}/api/rpc/opencode.session-handoff/policy?location[directory]={loc}", data=json.dumps({"input": {}}).encode(), method="POST", headers={"Authorization": auth, "Content-Type": "application/json"})
                with urllib.request.urlopen(req, timeout=5) as r:
                    rpc = json.loads(r.read()).get("output")
                break
            except urllib.error.HTTPError as error:
                rpc_error = "HTTP " + str(error.code) + ": " + error.read().decode("utf-8", "replace")[:300]
                break
            except Exception as error:
                rpc_error = str(error)
                time.sleep(0.4)
        if not isinstance(rpc, dict) or "handoffPrompt" not in rpc or "replacementPrompt" not in rpc:
            print("FAIL: POST /api/rpc/opencode.session-handoff/policy did not answer the policy (" + json.dumps({"error": rpc_error, "output": rpc}) + ")", file=sys.stderr)
            sys.exit(1)
        # The status RPC is the wizard's first call, and the server validates its output against the registered
        # schema: a required key the handler does not return made it fail with rpc.invalid_output on 2.7.0 while
        # every mock test passed. Ask it for a fresh session, which has no handoff on record.
        probe_error = None
        status = None
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/api/session", data=json.dumps({"title": "status probe", "location": {"directory": os.path.join(base, "work")}}).encode(), method="POST", headers={"Authorization": auth, "Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as r:
                probe = (json.loads(r.read()).get("data") or {}).get("id")
            if not probe:
                raise RuntimeError("the probe session has no id")
            req = urllib.request.Request(f"http://127.0.0.1:{port}/api/rpc/opencode.session-handoff/status?location[directory]={loc}", data=json.dumps({"input": {"sessionID": probe}}).encode(), method="POST", headers={"Authorization": auth, "Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as r:
                status = json.loads(r.read()).get("output")
        except urllib.error.HTTPError as error:
            probe_error = "HTTP " + str(error.code) + ": " + error.read().decode("utf-8", "replace")[:300]
        except Exception as error:
            probe_error = str(error)
        if probe_error or not isinstance(status, dict) or status.get("handoff") is not None or "usable" in status or not status.get("sessionID"):
            print("FAIL: POST /api/rpc/opencode.session-handoff/status did not answer for a session without a handoff (" + json.dumps({"error": probe_error, "output": status}) + ")", file=sys.stderr)
            sys.exit(1)
        # A server command named `rotate` would win over the Desktop plugin's local `/rotate` in the composer.
        names = []
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/api/command?location[directory]={loc}", headers={"Authorization": auth})
            with urllib.request.urlopen(req, timeout=5) as r:
                names = [row.get("name") for row in json.loads(r.read()).get("data", [])]
        except Exception:
            pass
        if "rotate" in names:
            print("FAIL: GET /api/command lists a server rotate command, which shadows the Desktop wizard (names: " + json.dumps(names) + ")", file=sys.stderr)
            sys.exit(1)
        # The server ignores an event type it does not know with a single log line: a renamed event would
        # silently disable a reset.
        ignored = [line for line in open(log, errors="replace").read().splitlines() if "ignoring unknown event types" in line and "opencode.session-handoff" in line]
        if ignored:
            print("FAIL: the server ignored event types this plugin subscribes to:\n" + "\n".join(ignored[-3:]), file=sys.stderr)
            sys.exit(1)
        print("PASS: isolated OpenCode server lists opencode.session-handoff active, wizard RPC policy and status answer, no server /rotate command, no ignored event subscriptions")
        sys.exit(0)
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except Exception: proc.kill()
finally:
    shutil.rmtree(base, ignore_errors=True)
PY
