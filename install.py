#!/usr/bin/env python3
"""Music Atlas installer: installs or updates Music Atlas with a progress page in the browser.

Double-click 「安装 Music Atlas」 (macOS .app / Windows .bat), or run:  python3 install.py
Only the Python standard library is used. Nothing is deleted: old program folders and old data stay
where they were.
"""
import http.server
import json
import os
import platform
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import traceback
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import musicatlas as ma  # noqa: E402

IS_MAC, IS_WIN = ma.IS_MAC, ma.IS_WIN
HOME = os.path.expanduser("~")
INSTALL_DIR = os.environ.get("MUSICATLAS_INSTALL_DIR") or os.path.join(HOME, "MusicAtlas")
DATA_DIR = ma.DATA_DIR
LABEL = "com.musicnotion.bridge"
PLIST = os.path.join(HOME, "Library", "LaunchAgents", LABEL + ".plist")
STARTUP_LNK = os.path.join(os.environ.get("APPDATA", ""), r"Microsoft\Windows\Start Menu\Programs\Startup\Music Atlas.lnk")
PORT = 9222
PROGRAM_FILES = ["musicatlas.py", "db.py", "cdp.py", "panel.js", "install.py", "README.md", "CHANGELOG.md", "LICENSE",
                 "Start Music Atlas.command", "install-autostart.sh", "uninstall-autostart.sh",
                 "Start Music Atlas.bat", "install-autostart.bat", "uninstall-autostart.bat"]
NO_WINDOW = ma.NO_WINDOW


def short(p):
    """A path as a person would write it: ~/… on a Mac, %APPDATA%\\… on Windows."""
    if not p:
        return ""
    ad = os.environ.get("APPDATA")
    if IS_WIN and ad and p.lower().startswith(ad.lower()):
        return "%APPDATA%" + p[len(ad):]
    if p == HOME or p.startswith(HOME + os.sep):
        return "~" + p[len(HOME):]
    return p


def fmt_time(t):
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(t)) if t else ""


# ---------------------------------------------------------------- state shared with the page

STEPS = [
    ("check", "检查环境", "看看 Python 和网易云客户端在不在。这一步不用你做什么。"),
    ("find", "查找已有数据", "在常用位置找以前的评分、备注和属性。找到不止一份时，会请你选一份。"),
    ("stop", "停止旧版", "如果 Music Atlas 已经在后台运行，先把它停下，免得新旧两个版本同时读写数据。"),
    ("files", "安装程序文件", "把程序放到固定的文件夹里。安装包本身之后可以删掉。"),
    ("data", "整理数据", "把你选的那份数据复制到固定的数据文件夹，复制完逐项核对。原来的文件不会被删除。"),
    ("auto", "设置后台运行", "让 Music Atlas 在后台运行，开机登录后自动启动，不会出现窗口。"),
    ("connect", "连接网易云", "网易云需要带着调试端口重新打开一次，如果它正开着，会自己关掉再打开。"),
]


class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.steps = [{"id": i, "title": t, "desc": d, "status": "wait", "detail": ""} for i, t, d in STEPS]
        self.phase = "welcome"   # welcome → running → choose → running → done | failed
        self.update = os.path.exists(PLIST) if IS_MAC else os.path.exists(STARTUP_LNK) if IS_WIN else False
        self.candidates = []
        self.choice = None
        self.choice_event = threading.Event()
        self.start_event = threading.Event()
        self.message = ""
        self.ask = None          # {"kind": "connect_timeout"} while waiting for the person
        self.answer = None
        self.answer_event = threading.Event()
        self.last_seen = time.time()
        self.log_lines = []

    def step(self, sid, status=None, detail=None):
        with self.lock:
            for s in self.steps:
                if s["id"] == sid:
                    if status:
                        s["status"] = status
                    if detail is not None:
                        s["detail"] = detail
        if detail:
            self.log(f"[{sid}] {detail}")

    def log(self, line):
        self.log_lines.append(time.strftime("%H:%M:%S ") + line)
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            with open(os.path.join(DATA_DIR, "install.log"), "a", encoding="utf-8") as f:
                f.write(self.log_lines[-1] + "\n")
        except OSError:
            pass

    def snapshot(self):
        with self.lock:
            return {"phase": self.phase, "steps": self.steps, "update": self.update, "candidates": self.candidates,
                    "message": self.message, "ask": self.ask, "install_dir": short(INSTALL_DIR),
                    "data_dir": short(DATA_DIR), "os": "mac" if IS_MAC else "win" if IS_WIN else "other",
                    "version": ma.VERSION}


S = State()


# ---------------------------------------------------------------- finding old data

def autostart_dir():
    """The program folder the current background service runs from, if one is set up."""
    try:
        if IS_MAC and os.path.exists(PLIST):
            import plistlib
            with open(PLIST, "rb") as f:
                p = plistlib.load(f)
            wd = p.get("WorkingDirectory")
            if not wd:
                args = p.get("ProgramArguments") or []
                wd = next((os.path.dirname(a) for a in args if a.endswith(".py")), None)
            return wd
        if IS_WIN and os.path.exists(STARTUP_LNK):
            out = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                                  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; "
                                  "(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK).WorkingDirectory"],
                                 capture_output=True, text=True, encoding="utf-8", errors="replace",
                                 env=dict(os.environ, LNK=STARTUP_LNK), creationflags=NO_WINDOW).stdout.strip()
            return out or None
    except Exception as e:
        S.log(f"读不了开机启动项：{e}")
    return None


def scan_common_places():
    """Last resort: look a few levels into the usual folders for an older Music Atlas data folder."""
    roots = [HOME] + [os.path.join(HOME, n) for n in ("Desktop", "Downloads", "Documents", "桌面", "下载", "文稿")]
    if IS_WIN:
        roots += [os.path.join(HOME, n) for n in os.listdir(HOME) if n.lower().startswith("onedrive")] if os.path.isdir(HOME) else []
    found, seen = [], set()
    skip = {"Library", "AppData", "node_modules", ".Trash", "Applications", "Pictures", "Movies", "Music", "Photos"}
    for root in roots:
        if not os.path.isdir(root) or root in seen:
            continue
        seen.add(root)
        depth0 = root.rstrip(os.sep).count(os.sep)
        try:
            for dirpath, dirnames, filenames in os.walk(root):
                d = dirpath.count(os.sep) - depth0
                dirnames[:] = [n for n in dirnames if not n.startswith(".") and n not in skip] if d < 3 else []
                if "music.db" in filenames and os.path.basename(dirpath) == "data":
                    parent = os.path.dirname(dirpath)
                    if any(os.path.exists(os.path.join(parent, n)) for n in ("musicatlas.py", "musicnotion.py", "panel.js")):
                        found.append(dirpath)
        except OSError:
            continue
    return found


def find_candidates():
    places = []   # (folder holding music.db, why we looked there)
    places.append((DATA_DIR, "现在的数据文件夹"))
    wd = autostart_dir()
    if wd:
        places.append((os.path.join(wd, "data"), "正在后台运行的那份 Music Atlas"))
    places.append((os.path.join(INSTALL_DIR, "data"), "程序文件夹里的旧数据（1.0.2 及以前）"))
    if os.path.abspath(HERE) != os.path.abspath(INSTALL_DIR):
        places.append((os.path.join(HERE, "data"), "安装包旁边的数据"))
    for old in ma.LEGACY_DATA_DIRS[1:]:
        places.append((old, "更早的 MusicNotion 留下的数据"))
    for old in ma.old_data_dirs(ma.running_dirs(ma.other_bridges())):   # other folders an older version ran from
        places.append((old, "以前的 Music Atlas 文件夹里的数据"))
    out, seen = [], set()
    current = ma.db_summary(os.path.join(DATA_DIR, "music.db"))

    def add(folder, why):
        db = os.path.join(folder, "music.db")
        if not os.path.exists(db):
            return
        # a folder we already moved away from: its copy is older than the one in the data folder
        if os.path.exists(os.path.join(folder, ma.MOVED_NOTE)) and current and not ma.is_blank(current) \
                and os.path.abspath(folder) != os.path.abspath(DATA_DIR):
            return
        key = os.path.realpath(db).lower() if IS_WIN else os.path.realpath(db)
        if key in seen:
            return
        seen.add(key)
        info = ma.db_summary(db)
        if not info:
            S.log(f"跳过读不了的数据库：{db}")
            return
        if ma.is_blank(info):   # made by a first start that never got any songs: nothing to carry over
            S.log(f"跳过空的数据库：{db}")
            return
        out.append(dict(info, path=folder, short=short(folder), why=why, when=fmt_time(info["mtime"]),
                        current=os.path.abspath(folder) == os.path.abspath(DATA_DIR)))

    for folder, why in places:
        add(folder, why)
    if not out:
        S.step("find", detail="常用位置没找到，正在往下多找几层……")
        for folder in scan_common_places():
            add(folder, "在这里找到的旧版 Music Atlas")
    out.sort(key=lambda c: -c["mtime"])
    return out


def pick_folder():
    """The system's own folder picker. Returns a folder that holds music.db (or its data/), or None."""
    try:
        if IS_MAC:
            r = subprocess.run(["osascript", "-e", 'POSIX path of (choose folder with prompt "选择旧的 Music Atlas 文件夹或它里面的 data 文件夹")'],
                               capture_output=True, text=True)
            p = r.stdout.strip()
        elif IS_WIN:
            ps = ("Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; "
                  "$d.Description='选择旧的 Music Atlas 文件夹或它里面的 data 文件夹'; "
                  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; if($d.ShowDialog() -eq 'OK'){ $d.SelectedPath }")
            p = subprocess.run(["powershell", "-NoProfile", "-STA", "-Command", ps], capture_output=True, text=True,
                               encoding="utf-8", errors="replace", creationflags=NO_WINDOW).stdout.strip()
        else:
            return None
    except Exception:
        return None
    if not p:
        return None
    p = p.rstrip("/\\")
    for f in (p, os.path.join(p, "data")):
        if os.path.exists(os.path.join(f, "music.db")):
            return f
    return ""


# ---------------------------------------------------------------- the steps

def find_python_for_service():
    if IS_WIN:
        pyw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
        return pyw if os.path.exists(pyw) else sys.executable
    exe = sys.executable or shutil.which("python3") or "/usr/bin/python3"
    # Apple's own python3 lives inside the developer tools and moves when they update: use the stable /usr/bin shim
    if IS_MAC and ("/CommandLineTools/" in exe or "/Xcode" in exe) and os.path.exists("/usr/bin/python3"):
        return "/usr/bin/python3"
    return exe


def ncm_installed():
    if IS_MAC:
        for p in ("/Applications/NeteaseMusic.app", os.path.join(HOME, "Applications", "NeteaseMusic.app")):
            if os.path.isdir(p):
                return p
        try:
            out = subprocess.run(["mdfind", "kMDItemCFBundleIdentifier == 'com.netease.163music'"],
                                 capture_output=True, text=True, timeout=5).stdout.split("\n")[0].strip()
            return out or None
        except Exception:
            return None
    if IS_WIN:
        return ma.find_ncm_exe()
    return None


def step_check():
    S.step("check", "run")
    v = sys.version_info
    if v < (3, 8):
        raise Failure("check", f"Python 版本是 {v.major}.{v.minor}，需要 3.8 或更新。请到 python.org 下载新版再试。")
    ncm = ncm_installed()
    if ncm:
        S.step("check", "ok", f"Python {v.major}.{v.minor} · 网易云：{short(ncm)}")
    else:
        S.step("check", "warn", f"Python {v.major}.{v.minor} · 没找到网易云客户端。可以先装完，装好网易云后打开它就能用。")
    return ncm


def step_find():
    S.step("find", "run", "正在找……")
    cands = find_candidates()
    with S.lock:
        S.candidates = cands
    if not cands:
        S.choice = "new"
        S.step("find", "ok", "没有找到以前的数据，会新建一份。")
        return
    # updating: the data in use now is also the latest, so there is nothing to ask
    if cands[0]["current"] and len(cands) > 1:
        S.log("没有使用的较旧数据：" + "、".join(c["short"] for c in cands[1:]))
        cands = cands[:1]
    if len(cands) == 1:
        S.choice = cands[0]["path"]
        c = cands[0]
        S.step("find", "ok", f"找到一份：{c['short']}（{c['songs']} 首歌，{c['notes']} 条备注，最后改动 {c['when']}），就用它。")
        return
    S.step("find", "ask", f"找到 {len(cands)} 份数据，请选一份。")
    with S.lock:
        S.phase = "choose"
    S.choice_event.clear()
    S.choice_event.wait()
    with S.lock:
        S.phase = "running"
    if S.choice == "new":
        S.step("find", "ok", "选择了从头开始。")
    else:
        c = next((c for c in S.candidates if c["path"] == S.choice), None)
        label = c["short"] if c else short(S.choice)
        S.step("find", "ok", f"使用：{label}" + (f"（{c['songs']} 首歌，{c['notes']} 条备注）" if c else ""))


def step_stop():
    S.step("stop", "run")
    n = 0
    if IS_MAC:
        subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"], capture_output=True)
    for pid in ma.other_bridges():
        try:
            if IS_WIN:
                subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True, creationflags=NO_WINDOW)
            else:
                os.kill(pid, 15)
            n += 1
        except OSError:
            pass
    time.sleep(1.2 if n else 0.2)
    S.step("stop", "ok", f"已停止 {n} 个正在运行的旧版。" if n else "没有正在运行的旧版。")


def step_files():
    S.step("files", "run")
    if os.path.exists(INSTALL_DIR) and not os.path.isdir(INSTALL_DIR):
        raise Failure("files", f"{short(INSTALL_DIR)} 已经是一个文件，装不进去。把它改个名字再试。")
    if os.path.abspath(HERE) == os.path.abspath(INSTALL_DIR):
        S.step("files", "ok", f"程序已经在 {short(INSTALL_DIR)}，不用复制。")
        return
    os.makedirs(INSTALL_DIR, exist_ok=True)
    n = 0
    for name in PROGRAM_FILES:
        src = os.path.join(HERE, name)
        if not os.path.exists(src):
            continue
        dst = os.path.join(INSTALL_DIR, name)
        tmp = dst + ".new"
        shutil.copy2(src, tmp)
        os.replace(tmp, dst)
        if name.endswith((".sh", ".command")):
            os.chmod(dst, 0o755)
        n += 1
    for d in ("docs",):
        if os.path.isdir(os.path.join(HERE, d)):
            shutil.copytree(os.path.join(HERE, d), os.path.join(INSTALL_DIR, d), dirs_exist_ok=True)
    S.step("files", "ok", f"已放好 {n} 个文件：{short(INSTALL_DIR)}")


def step_data():
    S.step("data", "run")
    dst = os.path.join(DATA_DIR, "music.db")
    os.makedirs(DATA_DIR, exist_ok=True)
    if S.choice == "new":
        if os.path.exists(dst):
            stamp = time.strftime("%Y%m%d-%H%M%S")
            for ext in ("", "-wal", "-shm"):
                if os.path.exists(dst + ext):
                    os.replace(dst + ext, f"{dst}.replaced-{stamp}{ext}")
            S.step("data", "ok", f"原来的数据库改名为 music.db.replaced-{stamp} 留着，会新建一份。")
        else:
            S.step("data", "ok", "会在第一次连上网易云时读入你的歌单。")
        ma.start_fresh(dst)   # remembered as a choice, so older data is not brought in at the next start
        return
    src_dir = S.choice
    if os.path.abspath(src_dir) == os.path.abspath(DATA_DIR):
        S.step("data", "ok", f"数据已经在 {short(DATA_DIR)}，不用搬。")
        return
    S.step("data", detail=f"正在复制 {short(src_dir)} → {short(DATA_DIR)}……")
    try:
        info = ma.copy_database(os.path.join(src_dir, "music.db"), dst)
    except Exception as e:
        raise Failure("data", f"复制数据时出错：{e}。原来的数据没有动。")
    S.step("data", detail="正在复制表格备份和每日快照……")
    ma.copy_extras(src_dir, DATA_DIR)
    ma.leave_note(src_dir, DATA_DIR)
    S.step("data", "ok", f"已复制并核对：{info['songs']} 首歌、{info['notes']} 条备注、{info['rated']} 个评分。旧文件保留在原处。")


def step_auto():
    S.step("auto", "run")
    py = find_python_for_service()
    log_path = os.path.join(DATA_DIR, "bridge.log")
    script = os.path.join(INSTALL_DIR, "musicatlas.py")
    if IS_MAC:
        import plistlib
        os.makedirs(os.path.dirname(PLIST), exist_ok=True)
        pl = {"Label": LABEL, "ProgramArguments": [py, script, "--wait"], "WorkingDirectory": INSTALL_DIR,
              "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 10,
              "StandardOutPath": log_path, "StandardErrorPath": log_path,
              "EnvironmentVariables": {"PYTHONUNBUFFERED": "1"}}
        with open(PLIST, "wb") as f:
            plistlib.dump(pl, f)
        uid = os.getuid()
        subprocess.run(["launchctl", "bootout", f"gui/{uid}/{LABEL}"], capture_output=True)
        r = subprocess.run(["launchctl", "bootstrap", f"gui/{uid}", PLIST], capture_output=True, text=True)
        if r.returncode != 0 and "already" not in (r.stderr or ""):
            raise Failure("auto", f"后台服务没能启动：{(r.stderr or '').strip() or r.returncode}")
    elif IS_WIN:
        os.makedirs(os.path.dirname(STARTUP_LNK), exist_ok=True)
        args = f'"{script}" --wait --log "{log_path}"'
        ps = ("$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK); $s.TargetPath=$env:PYW; "
              "$s.Arguments=$env:ARGS; $s.WorkingDirectory=$env:DIR; $s.Description='Music Atlas'; $s.Save()")
        subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], capture_output=True,
                       env=dict(os.environ, LNK=STARTUP_LNK, PYW=py, ARGS=args, DIR=INSTALL_DIR), creationflags=NO_WINDOW)
        if not os.path.exists(STARTUP_LNK):
            raise Failure("auto", "没能创建开机启动项。")
        os.startfile(STARTUP_LNK)
    else:
        raise Failure("auto", "这个系统不支持后台运行。")
    S.step("auto", "ok", "已设置，开机登录后会自动启动。")


def live_panel_version():
    pages = ma.debuggable(PORT)
    if not pages:
        return None
    try:
        c = ma.CDP(pages[0]["webSocketDebuggerUrl"])
        r = c.call("Runtime.evaluate", {"expression": "window.__musicnotion ? window.__musicnotion.version : ''", "returnByValue": True})
        c.ws.close()
        return r.get("result", {}).get("value") or ""
    except Exception:
        return ""


def step_connect(ncm):
    S.step("connect", "run")
    if not ncm:
        S.step("connect", "warn", "没装网易云，先跳过。装好网易云后打开它，Music Atlas 会自己接上。")
        return
    want = ma.panel_version(ma.read_panel())
    if not ma.ncm_running():
        S.step("connect", detail="正在打开网易云……")
        try:
            ma.launch_with_port(PORT)
        except BaseException as e:
            S.log(f"打开网易云出错：{e}")
    else:
        S.step("connect", detail="网易云会自己关掉再打开一次，稍等。" +
               ("第一次可能会弹出「想要控制网易云音乐」，点「好」。" if IS_MAC else ""))
    limit = 90
    while True:
        t0 = time.time()
        while time.time() - t0 < limit:
            v = live_panel_version()
            if v == want:
                S.step("connect", "ok", f"已经接上了（面板 v{v}）。")
                return
            if v is None:
                S.step("connect", detail=f"等网易云打开……（{int(time.time() - t0)} 秒）")
            else:
                S.step("connect", detail=f"网易云已打开，正在放入界面……（{int(time.time() - t0)} 秒）")
            time.sleep(1)
        with S.lock:
            S.ask = {"kind": "connect_timeout"}
        S.step("connect", "ask", "等了一阵还没接上。")
        S.answer_event.clear()
        S.answer_event.wait()
        with S.lock:
            S.ask = None
        if S.answer == "skip":
            S.step("connect", "warn", "先跳过了。之后完全退出网易云再打开，Music Atlas 会自己接上。")
            return
        S.step("connect", "run", "再等一会儿……")
        limit = 60


class Failure(Exception):
    def __init__(self, sid, msg):
        super().__init__(msg)
        self.sid, self.msg = sid, msg


def worker():
    S.start_event.wait()
    with S.lock:
        S.phase = "running"
    S.log(f"开始{'更新' if S.update else '安装'} Music Atlas {ma.VERSION}，安装包：{HERE}")
    try:
        ncm = step_check()
        step_find()
        step_stop()
        step_files()
        step_data()
        step_auto()
        step_connect(ncm)
        with S.lock:
            S.phase = "done"
        S.log("完成。")
    except Failure as e:
        S.step(e.sid, "err", e.msg)
        with S.lock:
            S.phase, S.message = "failed", e.msg
    except Exception as e:
        S.log(traceback.format_exc())
        running = next((s["id"] for s in S.steps if s["status"] in ("run", "ask")), "check")
        S.step(running, "err", f"出错了：{e}")
        with S.lock:
            S.phase, S.message = "failed", str(e)


# ---------------------------------------------------------------- the page

def open_path(p):
    try:
        if IS_MAC:
            subprocess.run(["open", p])
        elif IS_WIN:
            os.startfile(p)
    except Exception:
        pass


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        S.last_seen = time.time()
        if self.path == "/":
            return self._send(200, PAGE, "text/html; charset=utf-8")
        if self.path == "/api/state":
            return self._send(200, json.dumps(S.snapshot(), ensure_ascii=False))
        self._send(404, "{}")

    def do_POST(self):
        S.last_seen = time.time()
        # only the page we served may drive the installer
        if self.headers.get("Origin") not in (None, f"http://127.0.0.1:{self.server.server_address[1]}"):
            return self._send(403, "{}")
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            body = {}
        p = self.path
        if p == "/api/start":
            S.start_event.set()
        elif p == "/api/choose":
            c = body.get("choice")
            if c == "pick":
                f = pick_folder()
                if f is None:
                    return self._send(200, json.dumps({"ok": False}))
                if f == "":
                    return self._send(200, json.dumps({"ok": False, "msg": "这个文件夹里没有 music.db。请选旧的 MusicAtlas 文件夹，或者它里面的 data 文件夹。"}, ensure_ascii=False))
                info = ma.db_summary(os.path.join(f, "music.db"))
                if not info:
                    return self._send(200, json.dumps({"ok": False, "msg": "这个数据库读不了，可能已经损坏。"}, ensure_ascii=False))
                with S.lock:
                    if not any(x["path"] == f for x in S.candidates):
                        S.candidates.append(dict(info, path=f, short=short(f), why="你选的文件夹", when=fmt_time(info["mtime"]),
                                                 current=False))
                return self._send(200, json.dumps({"ok": True, "path": f}))
            if c == "new" or any(x["path"] == c for x in S.candidates):
                S.choice = c
                S.choice_event.set()
        elif p == "/api/answer":
            S.answer = body.get("answer")
            S.answer_event.set()
        elif p == "/api/open":
            what = body.get("what")
            open_path({"data": DATA_DIR, "program": INSTALL_DIR,
                       "log": os.path.join(DATA_DIR, "bridge.log")}.get(what, DATA_DIR))
        elif p == "/api/quit":
            threading.Thread(target=lambda: (time.sleep(0.3), os._exit(0)), daemon=True).start()
        self._send(200, json.dumps({"ok": True}))


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def main():
    srv = Server(("127.0.0.1", 0), Handler)
    url = f"http://127.0.0.1:{srv.server_address[1]}/"
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    threading.Thread(target=worker, daemon=True).start()
    print("安装页面：", url, flush=True)
    if not os.environ.get("MUSICATLAS_NO_BROWSER"):
        webbrowser.open(url)
    # quit by itself once the page has been closed for a while (the steps keep going while it's open)
    while True:
        time.sleep(2)
        idle = time.time() - S.last_seen
        busy = S.phase in ("running", "choose") and S.ask is None
        if (S.phase in ("done", "failed") and idle > 30) or (not busy and idle > 600):
            os._exit(0)


PAGE = r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>安装 Music Atlas</title>
<style>
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1f;--mute:#6e6e73;--line:#e6e4df;--acc:#c0392b;--ok:#2e9e5b;--warn:#c98a12;--err:#c0392b;--soft:#f1efea}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1e1e21;--ink:#ececee;--mute:#9a9aa0;--line:#2e2e33;--soft:#26262a;--acc:#ff6b5b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:640px;margin:48px auto;padding:0 20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px 30px}
h1{font-size:22px;margin:0 0 4px;font-weight:650}.sub{color:var(--mute);margin:0 0 22px}
.bar{height:6px;background:var(--soft);border-radius:3px;overflow:hidden;margin:0 0 22px}.bar i{display:block;height:100%;width:0;background:var(--acc);transition:width .4s}
ol{list-style:none;margin:0;padding:0}li{display:flex;gap:14px;padding:12px 0;border-top:1px solid var(--line)}li:first-child{border-top:0}
.ic{flex:0 0 22px;height:22px;border-radius:50%;border:1.5px solid var(--line);display:grid;place-items:center;font-size:12px;margin-top:2px;color:#fff}
.run .ic{border-color:var(--acc);border-top-color:transparent;animation:sp 1s linear infinite}.ok .ic{background:var(--ok);border-color:var(--ok)}
.warn .ic{background:var(--warn);border-color:var(--warn)}.err .ic{background:var(--err);border-color:var(--err)}.ask .ic{border-color:var(--acc);color:var(--acc)}
@keyframes sp{to{transform:rotate(360deg)}}
.t{font-weight:600}.wait .t{color:var(--mute)}.d{color:var(--mute);font-size:13px}.x{font-size:13px;margin-top:2px}.err .x{color:var(--err)}.warn .x{color:var(--warn)}
.kv{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;font-size:14px;margin:0 0 22px}.kv b{font-weight:500;color:var(--mute)}code{font:13px ui-monospace,Menlo,Consolas,monospace;background:var(--soft);padding:1px 6px;border-radius:5px;word-break:break-all}
button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:9px;padding:8px 16px;cursor:pointer}button.p{background:var(--acc);border-color:var(--acc);color:#fff}button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}
.cand{display:block;border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:8px 0;cursor:pointer}.cand:hover{border-color:var(--mute)}.cand input{margin-right:8px}
.cand .m{color:var(--mute);font-size:13px;margin-left:24px}.box{background:var(--soft);border-radius:10px;padding:14px 16px;margin:14px 0 0;font-size:14px}
.note{color:var(--mute);font-size:13px;margin-top:16px}.hide{display:none}
</style></head><body><div class="wrap"><div class="card" id="app">加载中…</div></div>
<script>
let st=null, picked=null, busy=false;
const $=(s)=>document.querySelector(s), esc=(s)=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const post=(p,b)=>fetch(p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})}).then(r=>r.json());
const ICON={ok:'✓',warn:'!',err:'✕',ask:'?',run:'',wait:''};
function steps(){ return '<ol>'+st.steps.map(s=>`<li class="${s.status}"><span class="ic">${ICON[s.status]}</span><div><div class="t">${esc(s.title)}</div><div class="d">${esc(s.desc)}</div>${s.detail?`<div class="x">${esc(s.detail)}</div>`:''}${s.id==='find'&&st.phase==='choose'?choose():''}${s.id==='connect'&&st.ask?timeout():''}</div></li>`).join('')+'</ol>'; }
function choose(){
  if(!picked){ const c=st.candidates[0]; picked=c?c.path:'new'; }
  return `<div class="box"><div>下面每一份都是你以前用 Music Atlas 留下的数据。一般选<b>最近改动过</b>的那份（已经默认选好）。没选中的不会被删除，之后也还在原处。</div>`+
   st.candidates.map(c=>`<label class="cand"><input type="radio" name="c" value="${esc(c.path)}" ${picked===c.path?'checked':''}>${esc(c.short)}<div class="m">${esc(c.why)} · ${c.songs} 首歌 · ${c.notes} 条备注 · ${c.rated} 个评分 · 最后改动 ${esc(c.when)}</div></label>`).join('')+
   `<label class="cand"><input type="radio" name="c" value="new" ${picked==='new'?'checked':''}>都不要，从头开始<div class="m">会新建一个空的数据库，上面这些旧数据都还留在原处。</div></label>`+
   `<div class="row"><button class="p" data-a="use">用这一份</button><button data-a="pick">在别处找…</button></div><div class="note" id="pmsg"></div></div>`;
}
function timeout(){
  return `<div class="box">可以先检查这几件事：<br>
  ${st.os==='mac'?'· 有没有弹出「“python3”想要控制“网易云音乐”」？点「好」。<br>':''}
  · 网易云有没有登录？没登录的话先登录。<br>
  · ${st.os==='mac'?'完全退出网易云（⌘Q）':'在右下角托盘图标上右键退出网易云'}，再打开一次。<br>
  <div class="row"><button class="p" data-a="wait">再等等</button><button data-a="log">看运行日志</button><button data-a="skip">先跳过</button></div></div>`;
}
function render(){
  const done=st.steps.filter(s=>['ok','warn'].includes(s.status)).length, pct=Math.round(done/st.steps.length*100);
  const what=st.update?'更新':'安装';
  let h='';
  if(st.phase==='welcome'){
    h=`<h1>${what} Music Atlas ${esc(st.version)}</h1><p class="sub">${st.update?'检测到这台电脑装过 Music Atlas，这次会换成新版本，评分、备注这些都会保留。':'给网易云音乐加上列、筛选和图谱。整个过程大约一分钟。'}</p>
    <div class="kv"><b>程序</b><span><code>${esc(st.install_dir)}</code></span><b>数据</b><span><code>${esc(st.data_dir)}</code></span></div>
    <div class="box">开始前请确认：<br>· 网易云已经登录过；<br>· 网易云正在播放的话，过程中它会被关掉再打开一次。</div>
    <div class="row"><button class="p" data-a="start">开始${what}</button></div>
    <div class="note">只在这台电脑上进行，不会上传任何数据。旧的文件一律保留，不会被删除。</div>`;
  } else {
    const title=st.phase==='done'?`${what}好了 🎉`:st.phase==='failed'?`${what}没有完成`:st.phase==='choose'?'请选一份数据':`正在${what}…`;
    h=`<h1>${title}</h1><p class="sub">${st.phase==='done'?'打开网易云，进入任意一个歌单，列表上方会多出一行「图谱 · 列 · 筛选」。':st.phase==='failed'?'下面标红的那一步写了原因。处理好之后再双击一次安装程序就行，不会弄乱已经做好的部分。':'这个页面可以一直开着，跟着往下走就好。'}</p>
    <div class="bar"><i style="width:${st.phase==='done'?100:pct}%"></i></div>${steps()}`;
    if(st.phase==='done') h+=`<div class="row"><button class="p" data-a="close">完成</button><button data-a="data">打开数据文件夹</button></div><div class="note">以后要更新，下载新的安装包再双击一次就行。数据文件夹也可以在小圆点菜单里打开。</div>`;
    if(st.phase==='failed') h+=`<div class="row"><button data-a="log">看运行日志</button><button data-a="close">关闭</button></div>`;
  }
  if($('#app').dataset.h!==h){ $('#app').innerHTML=h; $('#app').dataset.h=h; }
}
document.addEventListener('change',e=>{ if(e.target.name==='c') picked=e.target.value; });
document.addEventListener('click',async e=>{
  const a=e.target.closest('[data-a]'); if(!a||busy) return; const k=a.dataset.a; busy=true;
  try{
    if(k==='start') await post('/api/start');
    if(k==='use') await post('/api/choose',{choice:picked});
    if(k==='pick'){ const r=await post('/api/choose',{choice:'pick'}); if(r.ok){ picked=r.path; } else if(r.msg){ $('#pmsg').textContent=r.msg; } }
    if(k==='wait'||k==='skip') await post('/api/answer',{answer:k});
    if(k==='log') await post('/api/open',{what:'log'});
    if(k==='data') await post('/api/open',{what:'data'});
    if(k==='close'){ await post('/api/quit'); document.body.innerHTML='<div class="wrap"><div class="card">可以关掉这个页面了。</div></div>'; return; }
  } finally { busy=false; }
  tick();
});
async function tick(){ try{ st=await (await fetch('/api/state')).json(); render(); }catch(e){} }
tick(); setInterval(tick,600);
</script></body></html>"""


if __name__ == "__main__":
    main()
