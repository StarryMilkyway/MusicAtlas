#!/usr/bin/env python3
"""Music Atlas (formerly MusicNotion) launcher and bridge.

Starts NetEase Cloud Music with a local debugging port, injects panel.js into the
client page, and serves the panel's requests (database reads and writes) through a
CDP binding. Only the Python standard library is used.

    python3 musicatlas.py            # start (relaunches NetEase Music if needed)
    python3 musicatlas.py --no-launch  # only attach to an already debuggable client

Runs on macOS and Windows.
"""
import argparse
import re
import signal
import base64
import collections
import json
import os
import platform
import socket
import threading
import subprocess
import sys
import time
import traceback

IS_WIN = platform.system() == "Windows"
IS_MAC = platform.system() == "Darwin"
if IS_WIN:
    for _s in (sys.stdout, sys.stderr):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from cdp import CDP, list_targets  # noqa: E402
import importlib  # noqa: E402
import db as dbmod  # noqa: E402

VERSION = "1.0.0"
BINDING = "__musicnotion_rpc"
APP_NAME = "NeteaseMusic"   # macOS
WIN_EXE = "cloudmusic.exe"  # Windows
DATA_DIR = os.environ.get("MUSICNOTION_HOME") or os.path.join(HERE, "data")
OLD_DATA_DIR = os.path.expanduser("~/Library/Application Support/MusicNotion")
RECON_DIR = os.path.join(DATA_DIR, "recon")
PROBE_DIR = os.path.join(HERE, "dev", "probes")
# developer extras: probe scripts run only while dev/probes exists; network sampling only with dev/network
DEV = os.path.isdir(os.path.join(HERE, "dev", "network"))
BACKUP_DIR = os.path.join(DATA_DIR, "backup")
XLSX_PATH = os.path.join(BACKUP_DIR, "Music Atlas 歌曲库.xlsx")
SNAP_DIR = os.path.join(BACKUP_DIR, "snapshots")
BACKUP_DELAY = 60  # seconds after the first unsaved change
PANEL_PATH = os.path.join(HERE, "panel.js")
# the bridge's own code: when one of these changes, the bridge restarts itself
SELF_FILES = [os.path.join(HERE, n) for n in (os.path.basename(__file__), "cdp.py")]


def self_mtimes():
    return [os.path.getmtime(f) if os.path.exists(f) else 0 for f in SELF_FILES]


def read_panel():
    with open(PANEL_PATH, encoding="utf-8") as f:
        return f.read()
TEARDOWN_JS = """(() => {
  try { window.__musicnotion && window.__musicnotion.teardown && window.__musicnotion.teardown(); } catch (e) {}
  const r = document.getElementById('musicnotion-root'); if (r) r.remove();
  if (window.__musicnotion) window.__musicnotion.installed = false;
})()"""
# Requests worth sampling while we learn where playlist data comes from.
INTERESTING = ("playlist", "song", "track", "detail", "/api/", "/eapi/", "/weapi/")


def panel_version(src):
    m = re.search(r"const VERSION = '([^']+)'", src or "")
    return m.group(1) if m else "?"


def log(*args):
    print(time.strftime("[%H:%M:%S]"), *args, flush=True)


# ---------------------------------------------------------------- launching

def debuggable(port):
    try:
        return [t for t in list_targets(port) if t.get("type") == "page"]
    except Exception:
        return None


NO_WINDOW = 0x08000000 if IS_WIN else 0  # CREATE_NO_WINDOW: keep helper commands from flashing a console


def run_quiet(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, creationflags=NO_WINDOW, **kw)


def ncm_running():
    if IS_WIN:
        out = run_quiet(["tasklist", "/FI", f"IMAGENAME eq {WIN_EXE}", "/NH"], text=True, errors="replace").stdout
        return WIN_EXE.lower() in out.lower()
    return run_quiet(["pgrep", "-x", APP_NAME]).returncode == 0


def find_ncm_exe():
    """Locate cloudmusic.exe: MUSICATLAS_NCM, the uninstall registry entry, then the usual folders."""
    env = os.environ.get("MUSICATLAS_NCM")
    if env and os.path.isfile(env):
        return env
    cands = []
    try:
        import winreg
        for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
            for sub in (r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
                        r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"):
                try:
                    k = winreg.OpenKey(root, sub)
                except OSError:
                    continue
                for i in range(winreg.QueryInfoKey(k)[0]):
                    try:
                        sk = winreg.OpenKey(k, winreg.EnumKey(k, i))
                        name = str(winreg.QueryValueEx(sk, "DisplayName")[0])
                    except OSError:
                        continue
                    if "网易云" not in name and "CloudMusic" not in name:
                        continue
                    for v in ("InstallLocation", "DisplayIcon"):
                        try:
                            p = str(winreg.QueryValueEx(sk, v)[0]).strip('"').split(",")[0]
                        except OSError:
                            continue
                        if p.lower().endswith(".exe"):
                            p = os.path.dirname(p)
                        cands.append(os.path.join(p, WIN_EXE))
    except ImportError:
        pass
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
        if base:
            cands.append(os.path.join(base, "NetEase", "CloudMusic", WIN_EXE))
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return None


def launch_with_port(port):
    if IS_WIN:
        exe = find_ncm_exe()
        if not exe:
            raise SystemExit("找不到网易云（cloudmusic.exe）。请把它的完整路径写进环境变量 MUSICATLAS_NCM 后重试。")
        if ncm_running():
            # Closing the window only hides it in the tray, so end the process outright.
            log("网易云正在运行但没开调试端口，先关闭它再带端口重开……")
            run_quiet(["taskkill", "/IM", WIN_EXE, "/F"])
            for _ in range(30):
                if not ncm_running():
                    break
                time.sleep(0.3)
        # If an update is pending, the updater restarts the client without our argument;
        # the main loop notices the missing port and launches once more.
        subprocess.Popen([exe, f"--remote-debugging-port={port}"], cwd=os.path.dirname(exe),
                         creationflags=NO_WINDOW | 0x00000008)  # DETACHED_PROCESS: outlive this console
        return
    if not IS_MAC:
        raise SystemExit("Launching works on macOS and Windows only; use --no-launch elsewhere.")
    if ncm_running():
        log("网易云正在运行但没开调试端口，先关闭它再带端口重开……")
        subprocess.run(["osascript", "-e", f'quit app "{APP_NAME}"'])
        for _ in range(30):
            if not ncm_running():
                break
            time.sleep(0.3)
    subprocess.run(["open", "-a", APP_NAME, "--args", f"--remote-debugging-port={port}"])


def wait_for_page(port, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        pages = debuggable(port)
        if pages:
            # macOS: orpheus://orpheus/app…   Windows: orpheus://orpheus/pub/app.html
            main = [p for p in pages if re.match(r"orpheus://orpheus/(pub/)?app", p.get("url", ""))]
            return (main or pages)[0]
        time.sleep(0.5)
    return None


# ---------------------------------------------------------------- bridge

class Bridge:
    def __init__(self, cdp, store, panel_js):
        self.cdp = cdp
        self.store = store
        self.panel_js = panel_js
        self.script_id = None
        self.pending_reload = False
        self.dirty_since = None
        self.exported_at = None
        self.backup_lock = threading.Lock()
        self.stop = threading.Event()
        self.requests = {}  # requestId -> request info, for sampling bodies
        self.network = collections.deque(maxlen=400)
        self.handlers = {
            "ping": lambda p: {"ok": True, "version": VERSION},
            "recon_dom": self.recon_dom,
            "export_now": lambda p: self.export_backup(),
            "open_backup_folder": lambda p: self.open_folder(BACKUP_DIR),
            "backup_info": lambda p: {"xlsx": XLSX_PATH if os.path.exists(XLSX_PATH) else None,
                                      "exported_at": self.exported_at, "dirty": self.dirty_since is not None},
            "recon_network": lambda p: list(self.network)[-int(p.get("limit", 40)):],
        }
        self.db_mtime = os.path.getmtime(dbmod.__file__)

    def library(self):
        """Reload db.py if it changed on disk, so DB/RPC edits need no restart."""
        global dbmod
        m = os.path.getmtime(dbmod.__file__)
        if m != self.db_mtime:
            self.db_mtime = m
            dbmod = importlib.reload(dbmod)
            self.store = dbmod.Library(self.db_path)
            log("db.py 已重新加载。")
        return self.store

    # -- setup
    def install(self):
        c = self.cdp
        c.on("Runtime.bindingCalled", self.on_binding)
        c.call("Runtime.enable")
        c.call("Page.enable")
        if DEV:
            c.on("Network.requestWillBeSent", self.on_request)
            c.on("Network.loadingFinished", self.on_loading_finished)
            c.call("Network.enable", {"maxResourceBufferSize": 8_000_000, "maxTotalBufferSize": 64_000_000})
        c.call("Runtime.addBinding", {"name": BINDING})
        self.inject_panel()
        threading.Thread(target=self.watch_dev, daemon=True).start()
        threading.Thread(target=self.backup_loop, daemon=True).start()

    # -- backups: spreadsheet after changes, database snapshot once a day
    def export_backup(self):
        with self.backup_lock:
            os.makedirs(BACKUP_DIR, exist_ok=True)
            pending, self.dirty_since = self.dirty_since, None
            try:
                res = dbmod.export_xlsx(self.db_path, XLSX_PATH)
            except PermissionError:
                self.dirty_since = pending or time.time()  # try again later
                raise RuntimeError("表格备份正被其他程序打开（例如 Excel），关闭后会自动重试")
            snap = dbmod.snapshot_db(self.db_path, SNAP_DIR)
            self.exported_at = int(time.time())
            log(f"已更新表格备份（{res['songs']} 首）" + ("，并保存了今天的数据库快照" if snap else ""))
            return dict(res, snapshot=snap)

    def backup_loop(self):
        first = True
        while not self.stop.wait(5):
            try:
                if first:
                    first = False
                    dbmod.snapshot_db(self.db_path, SNAP_DIR)
                    if not os.path.exists(XLSX_PATH):
                        self.export_backup()
                if self.dirty_since and time.time() - self.dirty_since > BACKUP_DELAY:
                    self.export_backup()
            except Exception as e:
                log("备份出错：", e)

    def open_folder(self, path):
        os.makedirs(path, exist_ok=True)
        if IS_MAC:
            subprocess.run(["open", path])
        elif IS_WIN:
            os.startfile(path)
        return path

    def inject_panel(self, reload=False):
        c = self.cdp
        if self.script_id:
            c.call("Page.removeScriptToEvaluateOnNewDocument", {"identifier": self.script_id})
        self.script_id = c.call("Page.addScriptToEvaluateOnNewDocument",
                                {"source": self.panel_js}).get("identifier")
        # Always remove whatever panel is already in the page (an older copy from a previous
        # run would otherwise block this one, because the panel refuses to install twice).
        c.call("Runtime.evaluate", {"expression": TEARDOWN_JS})
        res = c.call("Runtime.evaluate", {"expression": self.panel_js, "awaitPromise": False})
        if res.get("exceptionDetails"):
            log("面板注入出错：", json.dumps(res["exceptionDetails"], ensure_ascii=False)[:500])
        else:
            log(("面板已重新加载" if reload else "面板已注入") + f"（面板 v{panel_version(self.panel_js)}）。")

    # -- dev channel: panel hot reload and probe scripts (runs in a thread)
    def watch_dev(self):
        panel_mtime = os.path.getmtime(PANEL_PATH)
        seen = {}
        while not self.stop.wait(1.0):
            try:
                m = os.path.getmtime(PANEL_PATH)
                if m != panel_mtime:
                    panel_mtime = m
                    time.sleep(0.2)  # let the editor finish writing
                    with open(PANEL_PATH, encoding="utf-8") as f:
                        self.panel_js = f.read()
                    self.pending_reload = True
                for name in (sorted(os.listdir(PROBE_DIR)) if os.path.isdir(PROBE_DIR) else []):
                    if not name.endswith(".js"):
                        continue
                    path = os.path.join(PROBE_DIR, name)
                    m = os.path.getmtime(path)
                    if seen.get(name) == m:
                        continue
                    seen[name] = m
                    out = path[:-3] + ".result.json"
                    if os.path.exists(out) and os.path.getmtime(out) >= m:
                        continue  # already ran this version (e.g. before a restart)
                    self.run_probe(path, out)
            except Exception as e:
                log("开发通道出错：", e)

    def run_probe(self, path, out):
        with open(path, encoding="utf-8") as f:
            code = f.read()
        expr = "(async () => {\n" + code + "\n})()"
        started = time.time()

        def done(result, error):
            rec = {"probe": os.path.basename(path), "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                   "ms": int((time.time() - started) * 1000)}
            if error:
                rec["error"] = error
            elif (result or {}).get("exceptionDetails"):
                ex = result["exceptionDetails"]
                rec["exception"] = (ex.get("exception") or {}).get("description") or ex.get("text")
            else:
                rec["value"] = (result or {}).get("result", {}).get("value")
            with open(out, "w", encoding="utf-8") as f:
                json.dump(rec, f, ensure_ascii=False, indent=2)
            log("探测完成：", os.path.basename(path))

        self.cdp.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True,
                                           "returnByValue": True, "timeout": 60000}, callback=done)

    # -- panel RPC
    def on_binding(self, params):
        if params.get("name") != BINDING:
            return
        try:
            msg = json.loads(params.get("payload") or "{}")
        except ValueError:
            return
        rid, method = msg.get("id"), msg.get("method")
        try:
            args = msg.get("params") or {}
            handler = self.handlers.get(method)
            if handler:
                result = handler(args)
            else:
                lib = self.library()
                fn = dbmod.RPC.get(method)
                if not fn:
                    raise ValueError(f"unknown method {method}")
                result = fn(lib, args)
            if not handler and method not in getattr(dbmod, "READ_ONLY", ()):
                self.dirty_since = self.dirty_since or time.time()
            reply = {"id": rid, "result": result}
        except Exception as e:  # report the error back to the panel
            log(f"RPC {method} 出错：{e}")
            reply = {"id": rid, "error": str(e)}
        expr = f"window.__musicnotion && window.__musicnotion._resolve({json.dumps(reply, ensure_ascii=False)})"
        self.cdp.send("Runtime.evaluate", {"expression": expr, "contextId": params.get("executionContextId")})

    def recon_dom(self, data):
        os.makedirs(RECON_DIR, exist_ok=True)
        path = os.path.join(RECON_DIR, time.strftime("dom-%Y%m%d-%H%M%S.json"))
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        log("页面侦察结果已保存：", path)
        return {"saved": path}

    # -- network recon
    def on_request(self, p):
        req = p.get("request", {})
        url = req.get("url", "")
        if url.startswith(("data:", "blob:", "chrome")) or url.endswith((".png", ".jpg", ".webp", ".css", ".woff2")):
            return
        item = {"t": int(time.time()), "method": req.get("method"), "url": url[:400],
                "type": p.get("type"), "post": (req.get("postData") or "")[:300]}
        self.network.append(item)
        if any(k in url for k in INTERESTING):
            self.requests[p["requestId"]] = item

    def on_loading_finished(self, p):
        item = self.requests.pop(p.get("requestId"), None)
        if not item:
            return

        def got(result, error):
            os.makedirs(RECON_DIR, exist_ok=True)
            body = None if error else (result or {}).get("body", "")
            is_b64 = bool((result or {}).get("base64Encoded"))
            if body and is_b64:
                try:
                    body = base64.b64decode(body).decode("utf-8")
                    is_b64 = False
                except (ValueError, UnicodeDecodeError):
                    pass  # binary or encrypted: keep base64
            rec = dict(item, body_sample=(body or "")[:4000], body_len=len(body or ""),
                       base64=is_b64, error=error)
            with open(os.path.join(RECON_DIR, "network.jsonl"), "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")

        self.cdp.send("Network.getResponseBody", {"requestId": p["requestId"]}, callback=got)


# ---------------------------------------------------------------- main

PID_FILE = os.path.join(DATA_DIR, "bridge.pid")


def processes():
    """{pid: (ppid, command line)} for every process we can see."""
    procs = {}
    if IS_WIN:
        ps = ("Get-CimInstance Win32_Process | ForEach-Object { "
              "($_.ProcessId, $_.ParentProcessId, $_.CommandLine) -join [char]9 }")
        try:
            out = run_quiet(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                             "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + ps],
                            text=True, encoding="utf-8", errors="replace").stdout
        except OSError:
            return procs
        for line in out.splitlines():
            parts = line.split("\t", 2)
            if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
                procs[int(parts[0])] = (int(parts[1]), parts[2])
        return procs
    try:
        out = subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True).stdout
    except OSError:
        return procs
    for line in out.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            procs[int(parts[0])] = (int(parts[1]), parts[2])
    return procs


def _ancestors(procs):
    pids, pid = set(), os.getpid()
    for _ in range(20):
        ppid = procs.get(pid, (0, ""))[0]
        if ppid <= 1 or ppid in pids:
            break
        pids.add(ppid)
        pid = ppid
    return pids


def other_bridges():
    """PIDs of other running bridge processes (python … musicatlas.py, any folder; also the old musicnotion.py)."""
    procs = processes()
    skip = _ancestors(procs) | {os.getpid()}
    found = []
    for pid, (_, cmd) in procs.items():
        if pid in skip or "--status" in cmd or not any(n in cmd for n in ("musicatlas.py", "musicnotion.py")):
            continue
        exe = os.path.basename(cmd.split()[0].strip('"')).lower() if cmd.split() else ""
        if "python" in exe or exe.startswith(("py.exe", "pyw.exe")):
            found.append(pid)
    return found


def take_over():
    """Only one bridge may run: stop any other copy (it would inject an outdated panel)."""
    others = other_bridges()
    for pid in others:
        try:
            os.kill(pid, signal.SIGTERM)
            log(f"发现另一个正在运行的 Music Atlas（进程 {pid}），已将它关闭。")
        except (OSError, ProcessLookupError):
            pass
    if others:
        time.sleep(1)
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(PID_FILE, "w") as f:
        f.write(str(os.getpid()))


def status(port):
    with open(PANEL_PATH, encoding="utf-8") as f:
        disk = panel_version(f.read())
    print(f"代码目录：{HERE}")
    print(f"磁盘上的面板版本：v{disk}，脚本版本：{VERSION}")
    procs = other_bridges()
    table = processes()
    for pid in procs:
        print(f"正在运行的脚本：进程 {pid}  {table.get(pid, (0, ''))[1]}")
    if not procs:
        print("正在运行的脚本：无")
    pages = debuggable(port)
    if not pages:
        print(f"网易云：没有在 {port} 端口上开调试（可能没打开，或不是由脚本启动的）")
        return
    try:
        c = CDP(pages[0]["webSocketDebuggerUrl"])
        r = c.call("Runtime.evaluate", {"expression": "window.__musicnotion ? window.__musicnotion.version : '未注入'", "returnByValue": True})
        live = r.get("result", {}).get("value")
        c.ws.close()
    except Exception as e:
        live = f"读取失败：{e}"
    print(f"网易云里正在运行的面板：{live}")
    if live != disk:
        print("→ 版本不一致：请关闭所有运行脚本的窗口，然后重新启动 Music Atlas")
    else:
        print("→ 一切正常")


def migrate_old_data():
    """v0.1 kept data in ~/Library/Application Support; move it next to the code."""
    import shutil
    if os.environ.get("MUSICNOTION_HOME") or not os.path.isdir(OLD_DATA_DIR):
        return
    if os.path.exists(os.path.join(DATA_DIR, "music.db")):
        return
    shutil.copytree(OLD_DATA_DIR, DATA_DIR, dirs_exist_ok=True)
    log("已把旧数据复制到：", DATA_DIR, "（旧目录保留未删）")


def run(args):
    migrate_old_data()
    os.makedirs(DATA_DIR, exist_ok=True)
    take_over()
    db_path = os.path.join(DATA_DIR, "music.db")
    dbmod.Library(db_path)  # create or upgrade the schema up front
    panel_js = read_panel()
    log(f"Music Atlas {VERSION}（面板 v{panel_version(panel_js)}），代码目录：{HERE}")
    started = self_mtimes()

    def restart_if_updated():
        if self_mtimes() != started:
            log("桥接程序有更新，正在自动重启……")
            sys.stdout.flush()
            if IS_WIN:  # os.execv on Windows detaches from the console; run the new copy as a child instead
                sys.exit(subprocess.call([sys.executable] + sys.argv))
            os.execv(sys.executable, [sys.executable] + sys.argv)

    first = True
    waiting_logged = False
    while True:
        restart_if_updated()
        page = wait_for_page(args.port, 1)
        if not page:
            # First run: open the client. Later: if the user reopened it without the
            # port, reopen it with the port; if it is closed, just wait quietly.
            if not args.no_launch and ((first and not args.wait) or ncm_running()):
                launch_with_port(args.port)
                page = wait_for_page(args.port, 30)
                if not page:
                    log("30 秒内没连上网易云，稍后重试。")
            elif not waiting_logged:
                log("网易云未打开，等待中（打开网易云后会自动接上）……")
                waiting_logged = True
            first = False
            if not page:
                time.sleep(2)
                continue
        first, waiting_logged = False, False
        log("已连接：", page.get("title"), page.get("url"))
        try:
            cdp = CDP(page["webSocketDebuggerUrl"])
            # always the panel that is on disk now — not the copy read when the bridge started
            panel_js = read_panel()
            bridge = Bridge(cdp, dbmod.Library(db_path), panel_js)
            bridge.db_path = db_path
            bridge.install()
            try:
                while True:
                    cdp.ws.sock.settimeout(1.0)
                    try:
                        cdp._dispatch(json.loads(cdp.ws.recv()))
                    except socket.timeout:
                        pass
                    if bridge.pending_reload:
                        bridge.pending_reload = False
                        bridge.inject_panel(reload=True)
                    if self_mtimes() != started:
                        if bridge.dirty_since:
                            try:
                                bridge.export_backup()
                            except Exception as e:
                                log("备份出错：", e)
                        try:
                            cdp.ws.sock.close()
                        except Exception:
                            pass
                        restart_if_updated()
            finally:
                bridge.stop.set()
                if bridge.dirty_since:
                    try:
                        bridge.export_backup()  # don't lose the last edits' backup
                    except Exception as e:
                        log("备份出错：", e)
        except KeyboardInterrupt:
            raise
        except Exception as e:
            log("连接断开：", e)
            if args.verbose:
                traceback.print_exc()
            if args.once:
                return
            # If the user is quitting the client, let it finish quitting so we
            # don't mistake it for "running without the port" and reopen it.
            for _ in range(20):
                if debuggable(args.port) or not ncm_running():
                    break
                time.sleep(0.5)


def main():
    ap = argparse.ArgumentParser(description="Music Atlas bridge for NetEase Cloud Music (macOS, Windows)")
    ap.add_argument("--port", type=int, default=9222)
    ap.add_argument("--no-launch", action="store_true", help="don't (re)launch NetEase Music")
    ap.add_argument("--wait", action="store_true", help="don't open NetEase Music at start; attach when the user opens it")
    ap.add_argument("--once", action="store_true", help="exit when the connection drops")
    ap.add_argument("-v", "--verbose", action="store_true")
    ap.add_argument("--status", action="store_true", help="show versions and running copies, then exit")
    ap.add_argument("--log", help="append output to this file (for running without a window)")
    args = ap.parse_args()
    if args.log or sys.stdout is None:  # pythonw has no console
        path = args.log or os.path.join(DATA_DIR, "bridge.log")
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        sys.stdout = sys.stderr = open(path, "a", encoding="utf-8", buffering=1)
    if args.status:
        status(args.port)
        return
    try:
        run(args)
    except KeyboardInterrupt:
        log("已退出。")


if __name__ == "__main__":
    main()
