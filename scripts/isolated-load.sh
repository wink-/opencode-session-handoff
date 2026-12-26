#!/usr/bin/env bash
# Load this plugin in a disposable OpenCode server (fresh config/data under a temp dir, free local port).
# Exits 0 only when GET /api/plugin reports the plugin active. Nothing of the host's own OpenCode is touched.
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
    for d in ["home", "config/opencode/oracle-plugins/session-handoff", "data", "state", "cache", "run", "work", "tmp"]:
        os.makedirs(os.path.join(base, d), exist_ok=True)
    dest = os.path.join(base, "config", "opencode", "oracle-plugins", "session-handoff")
    for f in ["index.ts", "package.json"]:
        p = os.path.join(src, f)
        if os.path.exists(p):
            shutil.copy2(p, os.path.join(dest, f))
    shutil.copytree(os.path.join(src, "src"), os.path.join(dest, "src"))
    with open(os.path.join(base, "config", "opencode", "opencode.json"), "w") as f:
        json.dump({"$schema": "https://opencode.ai/config.json", "plugins": [{"package": "./oracle-plugins/session-handoff", "options": {"notify": False, "outDir": os.path.join(base, "handoffs")}}]}, f)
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
        for _ in range(100):
            try:
                req = urllib.request.Request(f"http://127.0.0.1:{port}/api/plugin?location[directory]={loc}", headers={"Authorization": auth})
                with urllib.request.urlopen(req, timeout=5) as r:
                    rows = json.loads(r.read()).get("data", [])
                for row in rows:
                    if row.get("id") == "opencode.session-handoff":
                        active = row.get("state", {}).get("status") == "active"
                if active: break
            except Exception:
                pass
            time.sleep(0.4)
        if active:
            print("PASS: isolated OpenCode server lists opencode.session-handoff active")
            sys.exit(0)
        text = open(log, errors="replace").read()
        interesting = "\n".join(line for line in text.splitlines() if any(k in line.lower() for k in ("session-handoff", "failed", "loading plugin", "error")))
        print("FAIL: opencode.session-handoff not active in isolated server\n" + interesting[-3000:], file=sys.stderr)
        sys.exit(1)
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except Exception: proc.kill()
finally:
    shutil.rmtree(base, ignore_errors=True)
PY
