"""Local SQLite store for MusicNotion. Song ids are NetEase Cloud Music song ids.

This module is reloaded by the bridge when it changes on disk, so keep all state
in the database (or in the Library instance), not in module globals.
"""
import datetime
import json
import os
import re
import sqlite3
import time
import zipfile
from xml.sax.saxutils import escape as _xml_escape

SCHEMA_VERSION = 2

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS songs (
  id          INTEGER PRIMARY KEY,          -- NetEase song id
  name        TEXT,
  artists     TEXT,                         -- "A / B"
  album       TEXT,
  duration_ms INTEGER,
  rating      INTEGER CHECK (rating BETWEEN 0 AND 5),
  note        TEXT,
  created_at  INTEGER,
  updated_at  INTEGER
);

CREATE TABLE IF NOT EXISTS tags (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT NOT NULL UNIQUE,
  color  TEXT,
  kind   TEXT
);

CREATE TABLE IF NOT EXISTS song_tags (
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
  PRIMARY KEY (song_id, tag_id)
);

CREATE TABLE IF NOT EXISTS relations (
  a          INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  b          INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  note       TEXT,
  created_at INTEGER,
  PRIMARY KEY (a, b),
  CHECK (a < b)
);

CREATE TABLE IF NOT EXISTS playlists (
  id        INTEGER PRIMARY KEY,
  name      TEXT,
  synced_at INTEGER
);

CREATE TABLE IF NOT EXISTS playlist_songs (
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  song_id     INTEGER NOT NULL,
  position    INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, song_id)
);
CREATE INDEX IF NOT EXISTS idx_playlist_songs_song ON playlist_songs(song_id);

CREATE TABLE IF NOT EXISTS generated_playlists (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  name               TEXT NOT NULL,
  rule_json          TEXT NOT NULL,
  target_playlist_id INTEGER,
  synced_at          INTEGER
);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1');

-- v2: automatic attributes
CREATE TABLE IF NOT EXISTS song_artists (
  song_id   INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  pos       INTEGER NOT NULL,
  artist_id INTEGER,
  name      TEXT NOT NULL,
  PRIMARY KEY (song_id, pos)
);
CREATE INDEX IF NOT EXISTS idx_song_artists_name ON song_artists(name);

CREATE TABLE IF NOT EXISTS song_attrs (          -- multi-valued wiki attributes
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  kind    TEXT NOT NULL,                         -- 'genre' | 'rectag'
  value   TEXT NOT NULL,
  PRIMARY KEY (song_id, kind, value)
);
CREATE INDEX IF NOT EXISTS idx_song_attrs_kv ON song_attrs(kind, value);

-- v3: NetEase "similar songs", custom properties, computed links
CREATE TABLE IF NOT EXISTS similar (
  song_id  INTEGER NOT NULL,
  other_id INTEGER NOT NULL,
  rank     INTEGER,
  PRIMARY KEY (song_id, other_id)
);
CREATE INDEX IF NOT EXISTS idx_similar_other ON similar(other_id);

CREATE TABLE IF NOT EXISTS props (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  type       TEXT NOT NULL,                     -- 'tags' | 'number' | 'year' | 'relation'
  color      TEXT,
  position   INTEGER,
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS prop_values (
  prop_id INTEGER NOT NULL REFERENCES props(id) ON DELETE CASCADE,
  song_id INTEGER NOT NULL,
  value   TEXT NOT NULL,
  PRIMARY KEY (prop_id, song_id, value)
);
CREATE INDEX IF NOT EXISTS idx_prop_values_song ON prop_values(song_id);
CREATE TABLE IF NOT EXISTS prop_links (
  prop_id    INTEGER NOT NULL REFERENCES props(id) ON DELETE CASCADE,
  a          INTEGER NOT NULL,
  b          INTEGER NOT NULL,
  created_at INTEGER,
  PRIMARY KEY (prop_id, a, b),
  CHECK (a < b)
);
CREATE TABLE IF NOT EXISTS auto_links (
  kind  TEXT NOT NULL,                          -- 'similar' | 'artist' | 'album' | 'lyrics' | 'feel'
  a     INTEGER NOT NULL,
  b     INTEGER NOT NULL,
  score REAL,
  info  TEXT,
  PRIMARY KEY (kind, a, b),
  CHECK (a < b)
);
CREATE INDEX IF NOT EXISTS idx_auto_a ON auto_links(a);
CREATE INDEX IF NOT EXISTS idx_auto_b ON auto_links(b);
CREATE TABLE IF NOT EXISTS dismissed (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));

-- v2.1: lyrics for full-text search (plain text, timestamps stripped)
CREATE TABLE IF NOT EXISTS lyrics (
  song_id    INTEGER PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
  text       TEXT,                               -- original + translation, one line per row
  fetched_at INTEGER
);
"""

V2_COLUMNS = {
    "songs": [("album_id", "INTEGER"), ("publish_time", "INTEGER"), ("year", "INTEGER"),
              ("language", "TEXT"), ("bpm", "INTEGER"), ("genres", "TEXT"), ("rec_tags", "TEXT"),
              ("first_listen", "INTEGER"), ("play_count", "INTEGER"), ("wiki_at", "INTEGER"),
              ("detail_at", "INTEGER"),
              # v2.2: manual overrides (sync never overwrites these) and the album-year fallback
              ("user_year", "INTEGER"), ("user_language", "TEXT"), ("user_bpm", "INTEGER"), ("user_genres", "TEXT"),
              ("album_year_at", "INTEGER"), ("cover_url", "TEXT"), ("similar_at", "INTEGER"),
              # v3.1: full release dates — album date fallback and a manual override (ms)
              ("album_time", "INTEGER"), ("user_release", "INTEGER"),
              # v4: hand-edited artists ("A / B"); while set, syncing keeps them
              ("user_artists", "TEXT")],
    "playlists": [("own", "INTEGER"), ("special", "INTEGER"), ("track_count", "INTEGER"),
                  ("update_time", "INTEGER"), ("is_master", "INTEGER DEFAULT 0")],
    "playlist_songs": [("added_at", "INTEGER")],
}

CN_TZ = datetime.timezone(datetime.timedelta(hours=8))


def _now():
    return int(time.time())


# 第一次听 / 播放次数 are refreshed: right after a song is played (memory_at = 0), daily for songs never
# listened to yet, and weekly for the rest
MEMORY_DUE = ("(s.wiki_at IS NOT NULL AND (COALESCE(s.memory_at, s.wiki_at) = 0"
              " OR (s.first_listen IS NULL AND COALESCE(s.memory_at, s.wiki_at) < {now} - 72000)"
              " OR COALESCE(s.memory_at, s.wiki_at) < {now} - 604800))")


FAV_SQL = "(SELECT f.at FROM song_fav_first f WHERE f.song_id=s.id)"


LANG_SPLIT = re.compile(r"\s*[、/,，;；|]\s*")


LANG_ALIAS = {"国语": "华语", "普通话": "华语"}


def split_langs(v):
    if not v:
        return []
    if isinstance(v, (list, tuple)):
        items = v
    else:
        items = LANG_SPLIT.split(str(v))
    out = []
    for x in items:
        x = LANG_ALIAS.get(str(x).strip(), str(x).strip())
        if x and x not in out:
            out.append(x)
    return out


VALID_MS = 366 * 86400000
# Effective release date of a song (ms): manual override, its own date, or its album's date.
REL_SQL = "COALESCE(s.user_release, CASE WHEN s.publish_time > %d THEN s.publish_time END, CASE WHEN s.album_time > %d THEN s.album_time END)" % (VALID_MS, VALID_MS)


def parse_date(v, end=False):
    """'YYYY' / 'YYYY-MM' / 'YYYY-MM-DD' / ms → ms at the start (or end) of that period, China time."""
    if v in (None, ""):
        return None
    if isinstance(v, (int, float)) and v > 99999:
        return int(v)
    t = str(v).strip()
    m = re.fullmatch(r"(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?", t)
    if not m:
        raise ValueError(f"无法识别的日期：{t}")
    y, mo, d = int(m.group(1)), m.group(2), m.group(3)
    if not end:
        return int(datetime.datetime(y, int(mo or 1), int(d or 1), tzinfo=CN_TZ).timestamp() * 1000)
    if d:
        nxt = datetime.datetime(y, int(mo), int(d), tzinfo=CN_TZ) + datetime.timedelta(days=1)
    elif mo:
        nxt = datetime.datetime(y + (int(mo) == 12), int(mo) % 12 + 1, 1, tzinfo=CN_TZ)
    else:
        nxt = datetime.datetime(y + 1, 1, 1, tzinfo=CN_TZ)
    return int(nxt.timestamp() * 1000) - 1


def fmt_date(ms):
    try:
        return datetime.datetime.fromtimestamp(int(ms) / 1000, CN_TZ).strftime("%Y-%m-%d") if ms else None
    except (ValueError, OverflowError, OSError):
        return None


def norm_date_text(v):
    """Normalise a date entered for a custom property to 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'."""
    t = str(v).strip()
    m = re.fullmatch(r"(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?", t)
    if not m:
        raise ValueError(f"无法识别的日期：{t}")
    parts = [m.group(1)] + [p.zfill(2) for p in (m.group(2), m.group(3)) if p]
    parse_date("-".join(parts))   # validates the day
    return "-".join(parts)


def _year(ms):
    try:
        ms = int(ms or 0)
        # 0 / tiny values are "unknown" (they would show up as 1970)
        return datetime.datetime.fromtimestamp(ms / 1000, CN_TZ).year if ms > 366 * 86400000 else None
    except (ValueError, OverflowError, OSError):
        return None


class Store:
    def __init__(self, path):
        self.path = path
        self.conn = sqlite3.connect(path, check_same_thread=False, timeout=10)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self._migrate()

    def _migrate(self):
        for table, cols in V2_COLUMNS.items():
            have = {r[1] for r in self.conn.execute(f"PRAGMA table_info({table})")}
            for name, typ in cols:
                if name not in have:
                    self.conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {typ}")
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_songs_year ON songs(year)")
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_songs_lang ON songs(language)")
        # v2.2: languages become multi-valued ("日语、英语" -> "日语 / 英语" + one attribute row each)
        if not self.conn.execute("SELECT 1 FROM song_attrs WHERE kind='language' LIMIT 1").fetchone():
            for sid, lang in self.conn.execute("SELECT id, language FROM songs WHERE language IS NOT NULL").fetchall():
                langs = split_langs(lang)
                self.conn.execute("UPDATE songs SET language=? WHERE id=?", (" / ".join(langs) or None, sid))
                self.conn.executemany("INSERT OR IGNORE INTO song_attrs(song_id, kind, value) VALUES(?,?,?)",
                                      [(sid, "language", l) for l in langs])
        self.conn.execute("UPDATE songs SET year=NULL WHERE user_year IS NULL AND year IS NOT NULL AND COALESCE(publish_time,0) < ?",
                          (366 * 86400000,))
        # v3.1: full dates
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='dates_v31'").fetchone():
            for sid, uy in self.conn.execute("SELECT id, user_year FROM songs WHERE user_year IS NOT NULL").fetchall():
                self.conn.execute("UPDATE songs SET user_release=? WHERE id=? AND user_release IS NULL", (parse_date(uy), sid))
            # album fallback only stored a year before: look the album dates up again
            self.conn.execute(f"UPDATE songs SET album_year_at=NULL WHERE COALESCE(publish_time,0) <= {VALID_MS} AND user_year IS NULL")
            if self.conn.execute("SELECT name FROM sqlite_master WHERE name='props'").fetchone():
                self.conn.execute("UPDATE props SET type='date' WHERE type='year'")
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('dates_v31', '1')")
        # v3.4: public playlists that contain the user's songs (for 歌单共现)
        self.conn.executescript("""
            CREATE TABLE IF NOT EXISTS ext_playlists (id INTEGER PRIMARY KEY, name TEXT, track_count INTEGER, fetched_at INTEGER);
            CREATE TABLE IF NOT EXISTS ext_playlist_tracks (pl_id INTEGER NOT NULL, song_id INTEGER NOT NULL, PRIMARY KEY (pl_id, song_id));
            CREATE INDEX IF NOT EXISTS ext_playlist_tracks_song ON ext_playlist_tracks(song_id);
            CREATE TABLE IF NOT EXISTS song_ext_playlists (song_id INTEGER NOT NULL, pl_id INTEGER NOT NULL, PRIMARY KEY (song_id, pl_id));
        """)
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(songs)")}
        if "cooc_at" not in cols:
            self.conn.execute("ALTER TABLE songs ADD COLUMN cooc_at INTEGER")
        # v1.0.1: a song can hold several notes, each with its own time; songs.note keeps them joined for search
        self.conn.executescript("""
            CREATE TABLE IF NOT EXISTS song_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, song_id INTEGER NOT NULL,
                                                   text TEXT NOT NULL, created_at INTEGER, updated_at INTEGER);
            CREATE INDEX IF NOT EXISTS song_notes_song ON song_notes(song_id);
        """)
        # v1.0.3: the earliest time each song was ever seen in one of your own playlists (kept even if it is removed and added again)
        self.conn.execute("CREATE TABLE IF NOT EXISTS song_fav_first (song_id INTEGER PRIMARY KEY, at INTEGER NOT NULL)")
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='fav_v1'").fetchone():
            self.conn.execute("""INSERT OR REPLACE INTO song_fav_first(song_id, at)
                SELECT ps.song_id, MIN(ps.added_at) FROM playlist_songs ps JOIN playlists p ON p.id=ps.playlist_id
                WHERE p.own=1 AND COALESCE(p.is_master,0)=0 AND ps.added_at > 0 GROUP BY ps.song_id""")
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('fav_v1', '1')")
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='notes_v1'").fetchone():
            # notes written before this have no recorded time
            self.conn.execute("INSERT INTO song_notes(song_id, text, created_at, updated_at) "
                              "SELECT id, note, NULL, NULL FROM songs WHERE note IS NOT NULL AND note != ''")
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('notes_v1', '1')")
        if "memory_at" not in cols:     # when 第一次听 / 播放次数 were last refreshed (0 = refresh soon)
            self.conn.execute("ALTER TABLE songs ADD COLUMN memory_at INTEGER")
        if "comment_count" not in cols:  # 评论数, refreshed about daily (one request covers ~200 songs)
            self.conn.execute("ALTER TABLE songs ADD COLUMN comment_count INTEGER")
            self.conn.execute("ALTER TABLE songs ADD COLUMN comment_at INTEGER")
        # a stray '' album id used to make every album-date lookup fail: clean it so those songs get their date again
        self.conn.execute("UPDATE songs SET album_id=NULL WHERE album_id IS NOT NULL AND typeof(album_id)!='integer'")
        # v3.5: 歌单共现 was removed again — drop what it collected
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='cooc_removed'").fetchone():
            self.conn.execute("DELETE FROM ext_playlist_tracks")
            self.conn.execute("DELETE FROM song_ext_playlists")
            self.conn.execute("DELETE FROM ext_playlists")
            self.conn.execute("DELETE FROM auto_links WHERE kind='cooc'")
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('cooc_removed', '1')")
        # v3.3: the built-in "我的关联" is gone — relations are now only the user's own relation properties
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='manual_rel_removed'").fetchone():
            if self.conn.execute("SELECT name FROM sqlite_master WHERE name='relations'").fetchone():
                self.conn.execute("DELETE FROM relations")
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('manual_rel_removed', '1')")
        # v3.2: 国语 and 华语 are the same thing
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='lang_v32'").fetchone():
            for old, new in LANG_ALIAS.items():
                self.conn.execute("DELETE FROM song_attrs WHERE kind='language' AND value=? AND song_id IN "
                                  "(SELECT song_id FROM song_attrs WHERE kind='language' AND value=?)", (old, new))
                self.conn.execute("UPDATE song_attrs SET value=? WHERE kind='language' AND value=?", (new, old))
            for col in ("language", "user_language"):
                for sid, v in self.conn.execute(f"SELECT id, {col} FROM songs WHERE {col} IS NOT NULL AND {col} != ''").fetchall():
                    nv = " / ".join(split_langs(v.replace(" / ", "、")))
                    if nv != v:
                        self.conn.execute(f"UPDATE songs SET {col}=? WHERE id=?", (nv or None, sid))
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('lang_v32', '1')")
        # v3: lyrics fetched while the fetcher was broken (v0.6–0.7) came back empty — fetch those again once
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='lyrics_requeued'").fetchone():
            self.conn.execute("DELETE FROM lyrics WHERE text IS NULL")
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('lyrics_requeued', '1')")
        # v1.0.6: until now a lyric that failed to load was stored as empty too — ask for the empty ones once more
        if not self.conn.execute("SELECT 1 FROM meta WHERE key='lyrics_requeued_106'").fetchone():
            self.conn.execute("DELETE FROM lyrics WHERE text IS NULL")
            self.conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('lyrics_requeued_106', '1')")
        self._refresh_years()
        self.conn.execute("UPDATE meta SET value=? WHERE key='schema_version'", (str(SCHEMA_VERSION),))
        self.conn.commit()

    def _refresh_years(self, ids=None):
        """songs.year follows the effective release date (override → own date → album date)."""
        if ids is None:
            rows = self.conn.execute(f"SELECT s.id, {REL_SQL} FROM songs s").fetchall()
        else:
            ids = [int(i) for i in ids]
            if not ids:
                return
            rows = []
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                rows += self.conn.execute(f"SELECT s.id, {REL_SQL} FROM songs s WHERE s.id IN ({','.join('?' * len(chunk))})", chunk).fetchall()
        self.conn.executemany("UPDATE songs SET year=? WHERE id=?", [(_year(r[1]), r[0]) for r in rows])

    def stats(self):
        q = lambda sql: self.conn.execute(sql).fetchone()[0]
        return {
            "songs": q("SELECT COUNT(*) FROM songs"),
            "tagged_songs": q("SELECT COUNT(DISTINCT song_id) FROM song_tags"),
            "tags": q("SELECT COUNT(*) FROM tags"),
            "relations": q("SELECT COUNT(*) FROM relations"),
            "playlists": q("SELECT COUNT(*) FROM playlists"),
            "with_detail": q("SELECT COUNT(*) FROM songs WHERE detail_at IS NOT NULL"),
            "with_wiki": q("SELECT COUNT(*) FROM songs WHERE wiki_at IS NOT NULL"),
            "with_lyrics": q("SELECT COUNT(*) FROM lyrics"),
            "with_similar": q("SELECT COUNT(*) FROM songs WHERE similar_at IS NOT NULL"),
            "need_memory": q("SELECT COUNT(DISTINCT s.id) FROM songs s JOIN playlist_songs ps ON ps.song_id=s.id JOIN playlists p ON p.id=ps.playlist_id "
                             "WHERE p.own=1 AND " + MEMORY_DUE.format(now=_now())),
            "library": q("SELECT COUNT(DISTINCT ps.song_id) FROM playlist_songs ps JOIN playlists p ON p.id=ps.playlist_id "
                         "WHERE p.own=1 AND COALESCE(p.is_master,0)=0"),
            "schema_version": SCHEMA_VERSION,
        }

    def upsert_songs(self, songs):
        now = _now()
        with self.conn:
            for s in songs:
                if not s or s.get("id") in (None, ""):
                    continue
                self.conn.execute(
                    """INSERT INTO songs(id, name, artists, album, duration_ms, created_at, updated_at)
                       VALUES(?,?,?,?,?,?,?)
                       ON CONFLICT(id) DO UPDATE SET name=COALESCE(excluded.name, songs.name),
                         artists=CASE WHEN songs.user_artists IS NOT NULL THEN songs.artists ELSE COALESCE(excluded.artists, songs.artists) END,
                         album=COALESCE(excluded.album, songs.album),
                         duration_ms=COALESCE(excluded.duration_ms, songs.duration_ms)""",
                    (int(s["id"]), s.get("name"), s.get("artists"), s.get("album"),
                     s.get("duration_ms"), now, now))
        return len(songs)

    def save_playlist(self, playlist_id, name, song_ids, added_at=None, **info):
        pid = int(playlist_id)
        with self.conn:
            self.conn.execute(
                """INSERT INTO playlists(id, name, synced_at, own, special, track_count, update_time, is_master)
                   VALUES(?,?,?,?,?,?,?,?)
                   ON CONFLICT(id) DO UPDATE SET name=excluded.name, synced_at=excluded.synced_at,
                     own=COALESCE(excluded.own, playlists.own), special=COALESCE(excluded.special, playlists.special),
                     track_count=excluded.track_count, update_time=COALESCE(excluded.update_time, playlists.update_time),
                     is_master=COALESCE(excluded.is_master, playlists.is_master)""",
                (pid, name, _now(), info.get("own"), info.get("special"), len(song_ids),
                 info.get("update_time"), info.get("is_master")))
            self.conn.execute("DELETE FROM playlist_songs WHERE playlist_id=?", (pid,))
            at = added_at or []
            self.conn.executemany(
                "INSERT OR IGNORE INTO playlist_songs(playlist_id, song_id, position, added_at) VALUES(?,?,?,?)",
                [(pid, int(sid), i, (at[i] if i < len(at) else None)) for i, sid in enumerate(song_ids)])
            pr = self.conn.execute("SELECT own, COALESCE(is_master,0) FROM playlists WHERE id=?", (pid,)).fetchone()
            if pid > 0 and pr and pr[0] and not pr[1]:
                self.conn.executemany(
                    "INSERT INTO song_fav_first(song_id, at) VALUES(?,?) ON CONFLICT(song_id) DO UPDATE SET at=MIN(at, excluded.at)",
                    [(int(sid), int(at[i])) for i, sid in enumerate(song_ids) if i < len(at) and at[i]])
            # make sure every member has a songs row (details are filled in later)
            self.conn.executemany("INSERT OR IGNORE INTO songs(id, created_at, updated_at) VALUES(?,?,?)",
                                  [(int(sid), _now(), _now()) for sid in song_ids])
        return len(song_ids)

    def get_meta(self, key):
        row = self.conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        if not row:
            return None
        try:
            return json.loads(row[0])
        except ValueError:
            return row[0]

    def set_meta(self, key, value):
        with self.conn:
            self.conn.execute("INSERT INTO meta(key, value) VALUES(?,?) "
                              "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                              (key, json.dumps(value, ensure_ascii=False)))
        return True


LIKED_SQL = ("EXISTS (SELECT 1 FROM playlist_songs lx JOIN playlists lp ON lp.id=lx.playlist_id "
             "WHERE lx.song_id=s.id AND lp.special=5 AND lp.own=1)")
DUR_SQL = "CAST(s.duration_ms / 1000 AS INTEGER)"   # 时长, in seconds
# 关联数: how many songs this one is linked to (网易云相似, 听感相近, its relations and relation properties)
LINK_SQL = ("(SELECT COUNT(*) FROM (SELECT b o FROM auto_links WHERE a=s.id AND kind IN ('similar','feel') "
            "UNION SELECT a FROM auto_links WHERE b=s.id AND kind IN ('similar','feel') "
            "UNION SELECT b FROM relations WHERE a=s.id UNION SELECT a FROM relations WHERE b=s.id "
            "UNION SELECT b FROM prop_links WHERE a=s.id UNION SELECT a FROM prop_links WHERE b=s.id))")
DUR_EDGES = [0, 60, 120, 150, 180, 210, 240, 270, 300, 360, 420, 480, 600, 900]


def _pos_int(v):
    try:
        v = int(v)
        return v if v > 0 else None
    except (TypeError, ValueError):
        return None


class Library(Store):
    """Store plus the operations the panel needs."""

    # ------------------------------------------------------------ songs
    def ensure_song(self, song):
        if song and song.get("id"):
            self.upsert_songs([song])

    def upsert_song_details(self, songs):
        """songs: [{id, name, artists:[{id,name}], album:{id,name}, publish_time, duration_ms}]"""
        now = _now()
        with self.conn:
            for s in songs:
                sid = int(s["id"])
                ars = [a for a in (s.get("artists") or []) if a and a.get("name")]
                al = s.get("album") or {}
                pt = s.get("publish_time")
                self.conn.execute(
                    """INSERT INTO songs(id, name, artists, album, album_id, duration_ms, publish_time, year,
                                         detail_at, created_at, updated_at, cover_url)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                       ON CONFLICT(id) DO UPDATE SET name=COALESCE(excluded.name, songs.name),
                         artists=CASE WHEN songs.user_artists IS NOT NULL THEN songs.artists ELSE COALESCE(excluded.artists, songs.artists) END,
                         cover_url=COALESCE(NULLIF(excluded.cover_url, ''), songs.cover_url, excluded.cover_url),
                         album=excluded.album, album_id=excluded.album_id, duration_ms=excluded.duration_ms,
                         publish_time=excluded.publish_time, detail_at=excluded.detail_at""",
                    (sid, s.get("name"), " / ".join(a["name"] for a in ars) or None, al.get("name"),
                     _pos_int(al.get("id")), s.get("duration_ms"), pt, _year(pt), now, now, now, al.get("picUrl") or ""))
                self._refresh_years([sid])
                if not ars:
                    continue   # placeholder for an unavailable song: keep whatever artists we had
                if self.conn.execute("SELECT user_artists FROM songs WHERE id=?", (sid,)).fetchone()[0] is not None:
                    continue   # artists edited by hand: keep them
                self.conn.execute("DELETE FROM song_artists WHERE song_id=?", (sid,))
                self.conn.executemany("INSERT OR IGNORE INTO song_artists(song_id, pos, artist_id, name) VALUES(?,?,?,?)",
                                      [(sid, i, a.get("id"), a["name"]) for i, a in enumerate(ars)])
        return len(songs)

    def missing_info(self, ids):
        """For songs shown on any page (daily picks, other people's playlists…): which still lack details,
        wiki data (language, BPM, genre…) or a recent comment count."""
        ids = [int(x) for x in (ids or []) if str(x).isdigit()][:500]
        if not ids:
            return {"detail": [], "wiki": [], "comments": []}
        qs = ",".join("?" * len(ids))
        have = {r[0]: r for r in self.conn.execute(
            f"SELECT id, detail_at, wiki_at, comment_at, name FROM songs WHERE id IN ({qs})", ids)}
        stale = _now() - 20 * 3600
        out = {"detail": [], "wiki": [], "comments": []}
        for i in ids:
            r = have.get(i)
            if not r or (r[1] is None and r[4] is None):   # unknown song: take its details from the page (never overwrite what sync fetched)
                out["detail"].append(str(i))
            if not r or r[2] is None:
                out["wiki"].append(str(i))
            if not r or r[3] is None or r[3] < stale:
                out["comments"].append(str(i))
        return out

    def prop_choices(self, pid):
        """Values already used for a tags property, most used first — to pick from instead of typing again."""
        return [r[0] for r in self.conn.execute(
            "SELECT value, COUNT(*) n FROM prop_values WHERE prop_id=? GROUP BY value ORDER BY n DESC, value", (int(pid),))]

    def set_comments(self, items):
        """items: [{id, count}] — 评论数 from the client's comment-info API."""
        now = _now()
        with self.conn:
            self.conn.executemany("UPDATE songs SET comment_count=COALESCE(?, comment_count), comment_at=? WHERE id=?",
                                  [(it.get("count"), now, int(it["id"])) for it in items])
        return len(items)

    def set_wiki(self, items):
        """items: [{id, language, bpm, genres:[], rectags:[], first_listen, play_count}]"""
        now = _now()
        with self.conn:
            for w in items:
                sid = int(w["id"])
                self.conn.execute("INSERT OR IGNORE INTO songs(id, created_at, updated_at) VALUES(?,?,?)", (sid, now, now))
                genres = [g for g in (w.get("genres") or []) if g]
                rect = [g for g in (w.get("rectags") or []) if g]
                langs = split_langs(w.get("language"))
                cur = self.conn.execute("SELECT user_language, user_bpm, user_genres FROM songs WHERE id=?", (sid,)).fetchone()
                if cur and cur[0] is not None:
                    langs = split_langs(cur[0])
                if cur and cur[2] is not None:
                    genres = split_langs(cur[2])
                bpm = w.get("bpm")
                try:
                    bpm = int(float(bpm)) if bpm not in (None, "") else None
                except ValueError:
                    bpm = None
                if cur and cur[1] is not None:
                    bpm = cur[1]
                self.conn.execute(
                    """UPDATE songs SET language=?, bpm=?, genres=?, rec_tags=?, first_listen=COALESCE(?, first_listen),
                       play_count=COALESCE(?, play_count), wiki_at=?, memory_at=? WHERE id=?""",
                    (" / ".join(langs) or None, bpm, " / ".join(genres) or None, " / ".join(rect) or None,
                     w.get("first_listen"), w.get("play_count"), now, now, sid))
                if "similar" in w:
                    self.conn.execute("DELETE FROM similar WHERE song_id=?", (sid,))
                    self.conn.executemany("INSERT OR IGNORE INTO similar(song_id, other_id, rank) VALUES(?,?,?)",
                                          [(sid, int(o), i) for i, o in enumerate(w.get("similar") or []) if str(o).isdigit() and int(o) != sid])
                    self.conn.execute("UPDATE songs SET similar_at=? WHERE id=?", (now, sid))
                self.conn.execute("DELETE FROM song_attrs WHERE song_id=? AND kind IN ('genre','rectag','language')", (sid,))
                self.conn.executemany("INSERT OR IGNORE INTO song_attrs(song_id, kind, value) VALUES(?,?,?)",
                                      [(sid, "genre", g) for g in genres] + [(sid, "rectag", g) for g in rect] +
                                      [(sid, "language", l) for l in langs])
        return len(items)

    def songs_needing(self, what, limit=500, prefer=None):
        """Song ids in the user's own playlists that still lack details or wiki data."""
        prefer = [int(x) for x in (prefer or [])][:2000]
        if what == "lyric":
            missing = "NOT EXISTS (SELECT 1 FROM lyrics l WHERE l.song_id = s.id)"
        elif what == "cover":
            missing = "s.cover_url IS NULL"
        elif what == "similar":
            missing = "s.similar_at IS NULL"
        elif what == "memory":
            missing = MEMORY_DUE.format(now=_now())
        elif what == "played":   # only the songs just played (marked 0), between the daily full rounds
            missing = "(s.wiki_at IS NOT NULL AND s.memory_at = 0)"
        elif what == "comments":
            missing = f"(s.comment_at IS NULL OR s.comment_at < {_now() - 20 * 3600})"
        else:
            missing = "s." + {"detail": "detail_at", "wiki": "wiki_at"}[what] + " IS NULL"
        base = f"""SELECT DISTINCT s.id FROM songs s JOIN playlist_songs ps ON ps.song_id=s.id
                   JOIN playlists p ON p.id=ps.playlist_id
                   WHERE p.own=1 AND {missing}"""
        out = []
        if prefer:
            qs = ",".join("?" * len(prefer))
            due = {r[0] for r in self.conn.execute(f"SELECT s.id FROM songs s WHERE {missing} AND s.id IN ({qs})", prefer)}
            out = list(dict.fromkeys(sid for sid in prefer if sid in due))   # in the order asked for
        if len(out) < limit:
            have = set(out)
            for r in self.conn.execute(base + " LIMIT ?", (int(limit) * 2,)):
                if r[0] not in have:
                    out.append(r[0])
                if len(out) >= limit:
                    break
        return [str(x) for x in out[:int(limit)]]

    def stale_wiki(self, days=30, limit=200):
        cutoff = _now() - int(days) * 86400
        return [str(r[0]) for r in self.conn.execute(
            """SELECT DISTINCT s.id FROM songs s JOIN playlist_songs ps ON ps.song_id=s.id JOIN playlists p ON p.id=ps.playlist_id
               WHERE p.own=1 AND s.wiki_at < ? ORDER BY s.wiki_at LIMIT ?""", (cutoff, int(limit)))]

    def set_fields(self, song, fields):
        """Manual corrections. fields: {year, language, bpm, genres}; a value of null/"" clears that override."""
        self.ensure_song(song)
        sid = int(song["id"])
        with self.conn:
            if "year" in fields and "release" not in fields:
                fields["release"] = fields["year"]
            if "release" in fields:
                ms = parse_date(fields["release"]) if fields["release"] not in (None, "") else None
                self.conn.execute("UPDATE songs SET user_release=?, user_year=? WHERE id=?", (ms, _year(ms), sid))
                self._refresh_years([sid])
            if "artists" in fields:
                names = [x.strip() for x in re.split(r"[/、,，;；]", str(fields["artists"] or "")) if x.strip()]
                if not names:   # back to NetEase's artists on the next details refresh
                    self.conn.execute("UPDATE songs SET user_artists=NULL, detail_at=NULL WHERE id=?", (sid,))
                else:
                    txt = " / ".join(names)
                    self.conn.execute("UPDATE songs SET user_artists=?, artists=? WHERE id=?", (txt, txt, sid))
                    self.conn.execute("DELETE FROM song_artists WHERE song_id=?", (sid,))
                    self.conn.executemany("INSERT OR IGNORE INTO song_artists(song_id, pos, artist_id, name) VALUES(?,?,NULL,?)",
                                          [(sid, i, n) for i, n in enumerate(names)])
            if "bpm" in fields:
                b = int(fields["bpm"]) if fields["bpm"] not in (None, "") else None
                if b is None:
                    self.conn.execute("UPDATE songs SET user_bpm=NULL, wiki_at=NULL WHERE id=?", (sid,))
                else:
                    self.conn.execute("UPDATE songs SET user_bpm=?, bpm=? WHERE id=?", (b, b, sid))
            for key, kind, col, ucol in (("language", "language", "language", "user_language"), ("genres", "genre", "genres", "user_genres")):
                if key not in fields:
                    continue
                vals = split_langs(fields[key])
                if not vals and fields[key] in (None, ""):
                    # back to automatic: refetch from the wiki on the next background pass
                    self.conn.execute(f"UPDATE songs SET {ucol}=NULL, wiki_at=NULL WHERE id=?", (sid,))
                    continue
                self.conn.execute(f"UPDATE songs SET {ucol}=?, {col}=? WHERE id=?", (" / ".join(vals), " / ".join(vals) or None, sid))
                self.conn.execute("DELETE FROM song_attrs WHERE song_id=? AND kind=?", (sid, kind))
                self.conn.executemany("INSERT OR IGNORE INTO song_attrs(song_id, kind, value) VALUES(?,?,?)", [(sid, kind, v) for v in vals])
            self.conn.execute("UPDATE songs SET updated_at=? WHERE id=?", (_now(), sid))
        return True

    def albums_missing_year(self, limit=40):
        return [str(r[0]) for r in self.conn.execute(
            f"""SELECT DISTINCT album_id FROM songs WHERE COALESCE(publish_time,0) <= {VALID_MS} AND user_release IS NULL AND typeof(album_id)='integer'
               AND album_id > 0 AND album_year_at IS NULL AND name IS NOT NULL LIMIT ?""", (int(limit),))]

    def set_album_years(self, items):
        """items: [{album_id, publish_time}] — fills the year of songs whose own release date is missing."""
        now = _now()
        with self.conn:
            for it in items:
                aid, pt = _pos_int(it.get("album_id")), _pos_int(it.get("publish_time"))
                if not aid:
                    continue   # a bad album id must not sink the whole batch
                self.conn.execute("UPDATE songs SET album_time=COALESCE(?, album_time), album_year_at=? WHERE album_id=?",
                                  (pt if pt and pt > VALID_MS else None, now, aid))
                ids = [r[0] for r in self.conn.execute("SELECT id FROM songs WHERE album_id=?", (aid,))]
                self._refresh_years(ids)
        return len(items)

    def set_lyrics(self, items):
        """items: [{id, text}] — text may be empty (instrumental / no lyrics)."""
        now = _now()
        with self.conn:
            for it in items:
                self.conn.execute("INSERT OR IGNORE INTO songs(id, created_at, updated_at) VALUES(?,?,?)", (int(it["id"]), now, now))
                self.conn.execute("INSERT INTO lyrics(song_id, text, fetched_at) VALUES(?,?,?) "
                                  "ON CONFLICT(song_id) DO UPDATE SET text=excluded.text, fetched_at=excluded.fetched_at",
                                  (int(it["id"]), (it.get("text") or "").strip() or None, now))
        return len(items)

    def lyric_lines(self, song_id, q, limit=3):
        row = self.conn.execute("SELECT text FROM lyrics WHERE song_id=?", (int(song_id),)).fetchone()
        if not row or not row[0] or not q:
            return []
        terms = [t for t in q.split() if t]
        return [ln for ln in row[0].split("\n") if all(t.lower() in ln.lower() for t in terms)][:int(limit)]

    def mark_due(self, ids):
        """「更新」for one list: refresh 第一次听 / 播放次数 and 评论数 of these songs next (language etc. are
        fetched for any that still lack them)."""
        ids = [int(x) for x in (ids or []) if str(x).lstrip("-").isdigit()]
        with self.conn:
            for i in range(0, len(ids), 500):
                part = ids[i:i + 500]
                self.conn.execute(f"UPDATE songs SET memory_at=0, comment_at=NULL WHERE id IN ({','.join('?' * len(part))})", part)
                # release date still unknown: look the album up again too
                self.conn.execute(f"UPDATE songs SET album_year_at=NULL WHERE COALESCE(publish_time,0) <= {VALID_MS} AND id IN ({','.join('?' * len(part))})", part)
        return len(ids)

    def mark_all_memory(self):
        """Refresh 第一次听 / 播放次数 for the whole library (memory_at = 0 puts every song in the queue)."""
        with self.conn:
            cur = self.conn.execute("UPDATE songs SET memory_at=0 WHERE wiki_at IS NOT NULL AND id IN (SELECT DISTINCT ps.song_id FROM playlist_songs ps "
                                    "JOIN playlists p ON p.id=ps.playlist_id WHERE p.own=1)")
        return cur.rowcount

    def mark_played(self, ids):
        """Songs that were just played: refresh their 第一次听 / 播放次数 soon."""
        ids = [int(i) for i in ids if str(i).isdigit()]
        with self.conn:
            self.conn.executemany("UPDATE songs SET memory_at=0 WHERE id=?", [(i,) for i in ids])
        return len(ids)

    def lyric_lines_many(self, ids, q):
        """For each song, the first lyric line containing every search word ('' when none)."""
        terms = [t.lower() for t in (q or "").split() if t]
        ids = [int(i) for i in ids or [] if str(i).isdigit()]
        out = {str(i): "" for i in ids}
        if not terms or not ids:
            return out
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            for sid, text in self.conn.execute(f"SELECT song_id, text FROM lyrics WHERE song_id IN ({','.join('?' * len(chunk))})", chunk):
                for ln in (text or "").split("\n"):
                    low = ln.lower()
                    if all(t in low for t in terms):
                        out[str(sid)] = ln.strip()
                        break
        return out

    def graph(self, focus=None, depth=2):
        """Songs that have relations, and the relations between them. With focus: its neighbourhood."""
        edges = [(r[0], r[1]) for r in self.conn.execute("SELECT a, b FROM relations")]
        if focus:
            keep, frontier = {int(focus)}, {int(focus)}
            for _ in range(int(depth)):
                nxt = set()
                for a, b in edges:
                    if a in frontier and b not in keep:
                        nxt.add(b)
                    if b in frontier and a not in keep:
                        nxt.add(a)
                keep |= nxt
                frontier = nxt
            edges = [(a, b) for a, b in edges if a in keep and b in keep]
            ids = keep
        else:
            ids = {x for e in edges for x in e}
        ids = list(ids)
        nodes = []
        if ids:
            qs = ",".join("?" * len(ids))
            first_tag = {}
            for r in self.conn.execute(f"""SELECT st.song_id, MIN(t.name) FROM song_tags st JOIN tags t ON t.id=st.tag_id
                                           WHERE st.song_id IN ({qs}) GROUP BY st.song_id""", ids):
                first_tag[r[0]] = r[1]
            for r in self.conn.execute(f"SELECT id, name, artists, language, year, rating, cover_url FROM songs WHERE id IN ({qs})", ids):
                nodes.append({"id": str(r["id"]), "name": r["name"] or str(r["id"]), "artists": r["artists"], "language": r["language"],
                              "year": r["year"], "rating": r["rating"], "tag": first_tag.get(r["id"]), "cover": r["cover_url"] or None})
        return {"nodes": nodes, "edges": [[str(a), str(b)] for a, b in edges]}

    def _artists_of(self, ids):
        out = {}
        if not ids:
            return out
        qs = ",".join("?" * len(ids))
        for r in self.conn.execute(f"SELECT song_id, name FROM song_artists WHERE song_id IN ({qs}) ORDER BY song_id, pos", ids):
            out.setdefault(str(r[0]), []).append(r[1])
        return out

    def song_meta(self, ids):
        """Per-song info for the native list columns."""
        ids = [int(i) for i in ids][:600]
        if not ids:
            return {}
        qs = ",".join("?" * len(ids))
        out = {str(i): {"rating": None, "tags": [], "note": False, "rel": 0, "year": None, "languages": [],
                        "bpm": None, "artists": [], "genres": [], "rectags": [], "first_listen": None, "play_count": None,
                        "comment_count": None, "edited": False} for i in ids}
        for r in self.conn.execute(f"""SELECT id, rating, note, year, language, bpm, artists, genres, rec_tags, first_listen,
                                              play_count, comment_count, user_year, user_language, user_bpm, user_genres, {REL_SQL} AS rel, {LINK_SQL} AS links, {FAV_SQL} AS fav
                                       FROM songs s WHERE id IN ({qs})""", ids):
            m = out[str(r["id"])]
            sp = lambda v: v.split(" / ") if v else []
            m.update(rating=r["rating"], note=bool(r["note"]), year=r["year"], languages=sp(r["language"]),
                     bpm=r["bpm"], genres=sp(r["genres"]), rectags=sp(r["rec_tags"]), first_listen=r["first_listen"],
                     play_count=r["play_count"], comment_count=r["comment_count"], links=r["links"], artists=sp(r["artists"]), release=r["rel"], fav=r["fav"],
                     edited=any(r[k] is not None for k in ("user_year", "user_language", "user_bpm", "user_genres")))
        for sid, names in self._artists_of(ids).items():
            out[sid]["artists"] = names
        for r in self.conn.execute(
                f"""SELECT st.song_id, t.id, t.name, t.color FROM song_tags st JOIN tags t ON t.id = st.tag_id
                    WHERE st.song_id IN ({qs}) ORDER BY t.name""", ids):
            out[str(r["song_id"])]["tags"].append({"id": r["id"], "name": r["name"], "color": r["color"]})
        for r in self.conn.execute(
                f"""SELECT s, COUNT(*) n FROM (SELECT a s FROM relations WHERE a IN ({qs})
                    UNION ALL SELECT b s FROM relations WHERE b IN ({qs})) GROUP BY s""", ids + ids):
            out[str(r["s"])]["rel"] = r["n"]
        return out

    def get_song(self, song_id):
        sid = int(song_id)
        row = self.conn.execute("SELECT * FROM songs WHERE id=?", (sid,)).fetchone()
        song = dict(row) if row else {"id": sid}
        song["id"] = str(sid)
        song["artist_list"] = self._artists_of([sid]).get(str(sid), [])
        song["notes"] = self.notes_of(sid)
        song["fav"] = self.conn.execute(f"SELECT {FAV_SQL} FROM songs s WHERE s.id=?", (sid,)).fetchone()[0]
        song["release"] = self.conn.execute(f"SELECT {REL_SQL} FROM songs s WHERE s.id=?", (sid,)).fetchone()[0]
        song["genre_list"] = [r[0] for r in self.conn.execute("SELECT value FROM song_attrs WHERE song_id=? AND kind='genre'", (sid,))]
        song["rectag_list"] = [r[0] for r in self.conn.execute("SELECT value FROM song_attrs WHERE song_id=? AND kind='rectag'", (sid,))]
        song["language_list"] = [r[0] for r in self.conn.execute("SELECT value FROM song_attrs WHERE song_id=? AND kind='language'", (sid,))]
        song["tags"] = [dict(r) for r in self.conn.execute(
            "SELECT t.id, t.name, t.color, t.kind FROM song_tags st JOIN tags t ON t.id=st.tag_id "
            "WHERE st.song_id=? ORDER BY t.name", (sid,))]
        song["relations"] = [dict(r, id=str(r["id"])) for r in self.conn.execute(
            """SELECT s.id, s.name, s.artists, s.cover_url AS cover, r.note FROM relations r
               JOIN songs s ON s.id = CASE WHEN r.a=? THEN r.b ELSE r.a END
               WHERE r.a=? OR r.b=? ORDER BY s.name""", (sid, sid, sid))]
        song["playlists"] = self.playlists_for_song(sid)
        return song

    def playlists_for_song(self, song_id):
        return [dict(r, playlist_id=str(r["playlist_id"])) for r in self.conn.execute(
            """SELECT ps.playlist_id, p.name, ps.position, COALESCE(p.is_master,0) AS is_master, p.own FROM playlist_songs ps
               JOIN playlists p ON p.id = ps.playlist_id WHERE ps.song_id=?
               ORDER BY COALESCE(p.is_master,0) DESC, p.name""", (int(song_id),))]

    def set_rating(self, song, rating):
        self.ensure_song(song)
        rating = int(rating) if rating else None
        with self.conn:
            self.conn.execute("UPDATE songs SET rating=?, updated_at=? WHERE id=?", (rating, _now(), int(song["id"])))
        return rating

    def notes_of(self, song_id):
        return [dict(r) for r in self.conn.execute(
            "SELECT id, text, created_at, updated_at FROM song_notes WHERE song_id=? ORDER BY COALESCE(created_at, 0), id", (int(song_id),))]

    def _join_notes(self, sid):
        texts = [r[0] for r in self.conn.execute(
            "SELECT text FROM song_notes WHERE song_id=? ORDER BY COALESCE(created_at, 0), id", (sid,))]
        self.conn.execute("UPDATE songs SET note=?, updated_at=? WHERE id=?", ("\n\n".join(texts) or None, _now(), sid))

    def add_note(self, song, text):
        text = (text or "").strip()
        if not text:
            return None
        self.ensure_song(song)
        sid, now = int(song["id"]), _now()
        with self.conn:
            cur = self.conn.execute("INSERT INTO song_notes(song_id, text, created_at, updated_at) VALUES(?,?,?,?)", (sid, text, now, now))
            self._join_notes(sid)
        return {"id": cur.lastrowid, "text": text, "created_at": now, "updated_at": now}

    def edit_note(self, note_id, text):
        """Change one note; an emptied note is removed."""
        row = self.conn.execute("SELECT song_id, text FROM song_notes WHERE id=?", (int(note_id),)).fetchone()
        if not row:
            return None
        text, sid = (text or "").strip(), row[0]
        with self.conn:
            if not text:
                self.conn.execute("DELETE FROM song_notes WHERE id=?", (int(note_id),))
            elif text != row[1]:
                self.conn.execute("UPDATE song_notes SET text=?, updated_at=? WHERE id=?", (text, _now(), int(note_id)))
            self._join_notes(sid)
        return self.notes_of(sid)

    def set_note(self, song, note):
        """Older single-note call: replaces the first note (or adds one)."""
        self.ensure_song(song)
        first = self.notes_of(song["id"])[:1]
        if first:
            self.edit_note(first[0]["id"], note)
        else:
            self.add_note(song, note)
        return True

    def search_songs(self, q, limit=20, exclude=None):
        q = (q or "").strip()
        if not q:
            return []
        like = f"%{q}%"
        rows = self.conn.execute(
            "SELECT id, name, artists, album FROM songs WHERE (name LIKE ? OR artists LIKE ? OR album LIKE ?) "
            "AND name IS NOT NULL ORDER BY (rating IS NULL), rating DESC, name LIMIT ?",
            (like, like, like, int(limit) + 1))
        return [dict(r, id=str(r["id"])) for r in rows if str(r["id"]) != str(exclude)][:int(limit)]

    # ------------------------------------------------------------ playlists
    def get_playlists(self):
        return [dict(r, id=str(r["id"])) for r in self.conn.execute(
            "SELECT id, name, own, special, track_count, update_time, is_master, synced_at FROM playlists WHERE id > 0 ORDER BY name")]

    def prune_playlists(self, keep_ids):
        keep = {int(x) for x in keep_ids}
        gone = [r[0] for r in self.conn.execute("SELECT id FROM playlists WHERE own=1") if r[0] not in keep]
        with self.conn:
            for pid in gone:
                self.conn.execute("DELETE FROM playlist_songs WHERE playlist_id=?", (pid,))
                self.conn.execute("DELETE FROM playlists WHERE id=?", (pid,))
        return len(gone)

    def playlist_song_ids(self, playlist_id):
        return [str(r[0]) for r in self.conn.execute(
            "SELECT song_id FROM playlist_songs WHERE playlist_id=? ORDER BY position", (int(playlist_id),))]

    def song_names(self, ids):
        ids = [int(i) for i in ids][:2000]
        if not ids:
            return {}
        qs = ",".join("?" * len(ids))
        return {str(r[0]): {"name": r[1], "artists": r[2]} for r in self.conn.execute(
            f"SELECT id, name, artists FROM songs WHERE id IN ({qs})", ids)}

    def source_playlists_of(self, ids, master_id):
        """{song_id: [{playlist_id, name, special}]} over the user's own playlists, master excluded."""
        ids = [int(i) for i in ids][:2000]
        out = {str(i): [] for i in ids}
        if not ids:
            return out
        qs = ",".join("?" * len(ids))
        for r in self.conn.execute(
                f"""SELECT ps.song_id, p.id, p.name, p.special FROM playlist_songs ps JOIN playlists p ON p.id=ps.playlist_id
                    WHERE p.own=1 AND p.id != ? AND COALESCE(p.is_master,0)=0 AND ps.song_id IN ({qs})""",
                [int(master_id or 0)] + ids):
            out[str(r[0])].append({"playlist_id": str(r[1]), "name": r[2], "special": r[3]})
        return out

    def master_union(self, master_id):
        """All songs of the user's own playlists (except the master), newest additions first."""
        rows = self.conn.execute(
            """SELECT ps.song_id, MAX(COALESCE(ps.added_at, 0)) AS at FROM playlist_songs ps
               JOIN playlists p ON p.id=ps.playlist_id
               WHERE p.own=1 AND p.id != ? AND COALESCE(p.is_master,0)=0
               GROUP BY ps.song_id ORDER BY at DESC""", (int(master_id or 0),))
        return [str(r[0]) for r in rows]

    # ------------------------------------------------------------ tags
    def list_tags(self):
        return [dict(r) for r in self.conn.execute(
            """SELECT t.id, t.name, t.color, t.kind, COUNT(st.song_id) AS n FROM tags t
               LEFT JOIN song_tags st ON st.tag_id = t.id GROUP BY t.id ORDER BY t.kind, t.name""")]

    def add_tag(self, song, name, color=None, kind=None):
        name = (name or "").strip()
        if not name:
            raise ValueError("标签名不能为空")
        self.ensure_song(song)
        with self.conn:
            self.conn.execute("INSERT OR IGNORE INTO tags(name, color, kind) VALUES(?,?,?)", (name, color, kind))
            tid = self.conn.execute("SELECT id FROM tags WHERE name=?", (name,)).fetchone()[0]
            self.conn.execute("INSERT OR IGNORE INTO song_tags(song_id, tag_id) VALUES(?,?)", (int(song["id"]), tid))
        return tid

    def remove_tag(self, song_id, tag_id):
        with self.conn:
            self.conn.execute("DELETE FROM song_tags WHERE song_id=? AND tag_id=?", (int(song_id), int(tag_id)))
        return True

    def update_tag(self, tag_id, name=None, color=None, kind=None):
        with self.conn:
            if name:
                self.conn.execute("UPDATE tags SET name=? WHERE id=?", (name.strip(), int(tag_id)))
            if color is not None:
                self.conn.execute("UPDATE tags SET color=? WHERE id=?", (color or None, int(tag_id)))
            if kind is not None:
                self.conn.execute("UPDATE tags SET kind=? WHERE id=?", (kind or None, int(tag_id)))
        return True

    def delete_tag(self, tag_id):
        with self.conn:
            self.conn.execute("DELETE FROM tags WHERE id=?", (int(tag_id),))
        return True

    # ------------------------------------------------------------ relations
    def add_relation(self, a, b, note=None):
        a, b = int(a), int(b)
        if a == b:
            raise ValueError("不能关联自己")
        a, b = min(a, b), max(a, b)
        with self.conn:
            for x in (a, b):
                self.conn.execute("INSERT OR IGNORE INTO songs(id, created_at, updated_at) VALUES(?,?,?)", (x, _now(), _now()))
            self.conn.execute("INSERT OR IGNORE INTO relations(a, b, note, created_at) VALUES(?,?,?,?)", (a, b, note, _now()))
        return True

    def remove_relation(self, a, b):
        a, b = int(a), int(b)
        with self.conn:
            self.conn.execute("DELETE FROM relations WHERE a=? AND b=?", (min(a, b), max(a, b)))
        return True

    # ------------------------------------------------------------ filtering
    # A filter is a list of conditions, ANDed together. Values inside one condition are ORed.
    #   {"field": "tag",      "op": "in"|"not_in", "values": [tag ids]}
    #   {"field": "artist" | "language" | "genre" | "rectag" | "playlist", "op": "in"|"not_in", "values": [...]}
    #   {"field": "year" | "bpm" | "play_count", "op": "between", "values": [min, max]}   (either may be null)
    #   {"field": "rating", "op": "gte", "values": [n]}      {"field": "rating", "op": "none"}
    #   {"field": "note",   "op": "has" | "none"}
    #   {"field": "text",   "op": "contains", "values": ["..."]}
    def _cond_sql(self, c):
        f, op, vals = c.get("field"), c.get("op", "in"), c.get("values") or []
        neg = op == "not_in"
        if f == "ids":   # an explicit set of songs (e.g. one song's neighbourhood in the graph)
            ids = [int(v) for v in vals if str(v).isdigit()]
            if not ids:
                return "0", []
            return f"s.id {'NOT ' if neg else ''}IN ({','.join('?' * len(ids))})", ids
        if f in ("tag", "artist", "genre", "rectag", "playlist", "language") and not vals:
            return None, []
        qs = ",".join("?" * len(vals))
        if f == "tag":
            sql, args = f"EXISTS (SELECT 1 FROM song_tags x WHERE x.song_id=s.id AND x.tag_id IN ({qs}))", [int(v) for v in vals]
        elif f == "artist":
            sql, args = f"EXISTS (SELECT 1 FROM song_artists x WHERE x.song_id=s.id AND x.name IN ({qs}))", list(vals)
        elif f in ("genre", "rectag"):
            sql, args = f"EXISTS (SELECT 1 FROM song_attrs x WHERE x.song_id=s.id AND x.kind=? AND x.value IN ({qs}))", [f] + list(vals)
        elif f == "language":
            named = [v for v in vals if v != "未知"]
            parts, args = [], []
            if named:
                parts.append(f"EXISTS (SELECT 1 FROM song_attrs x WHERE x.song_id=s.id AND x.kind='language' AND x.value IN ({','.join('?' * len(named))}))")
                args += named
            if "未知" in vals:
                parts.append("NOT EXISTS (SELECT 1 FROM song_attrs x WHERE x.song_id=s.id AND x.kind='language')")
            sql = "(" + " OR ".join(parts) + ")"
        elif f == "playlist":
            sql, args = f"EXISTS (SELECT 1 FROM playlist_songs x WHERE x.song_id=s.id AND x.playlist_id IN ({qs}))", [int(v) for v in vals]
        elif f == "album":
            sql, args = f"s.album IN ({qs})", list(vals)
        elif f in ("first_listen", "year", "fav"):
            col = "s.first_listen" if f == "first_listen" else self._fav_expr(getattr(self, "_ctx_pid", None)) if f == "fav" else f"({REL_SQL})"
            lo = vals[0] if len(vals) > 0 else None
            hi = vals[1] if len(vals) > 1 else None
            parts, args = [f"{col} IS NOT NULL"], []
            if lo not in (None, ""):
                parts.append(f"{col} >= ?")
                args.append(parse_date(lo))
            if hi not in (None, ""):
                parts.append(f"{col} <= ?")
                args.append(parse_date(hi, end=True))
            return "(" + " AND ".join(parts) + ")", args
        elif f in ("bpm", "play_count", "comment_count"):
            lo = vals[0] if len(vals) > 0 else None
            hi = vals[1] if len(vals) > 1 else None
            parts, args = [f"s.{f} IS NOT NULL"], []
            if lo not in (None, ""):
                parts.append(f"s.{f} >= ?")
                args.append(int(lo))
            if hi not in (None, ""):
                parts.append(f"s.{f} <= ?")
                args.append(int(hi))
            return "(" + " AND ".join(parts) + ")", args
        elif f == "rating":
            if op == "none":
                return "s.rating IS NULL", []
            if op in ("in", "not_in"):     # any of the chosen star counts; "none" = not rated
                stars = [int(v) for v in vals if str(v).isdigit()]
                parts = []
                if stars:
                    parts.append(f"s.rating IN ({','.join('?' * len(stars))})")
                if "none" in vals:
                    parts.append("s.rating IS NULL")
                if not parts:
                    return None, []
                sql = "(" + " OR ".join(parts) + ")"
                return (f"NOT {sql}" if neg else sql), stars
            return "s.rating >= ?", [int(vals[0] if vals else 1)]
        elif f == "liked":
            return (LIKED_SQL if op != "none" else "NOT " + LIKED_SQL), []
        elif f == "links":
            lo = vals[0] if len(vals) > 0 else None
            hi = vals[1] if len(vals) > 1 else None
            parts, args = ["1"], []
            if lo not in (None, ""):
                parts.append(f"{LINK_SQL} >= ?"); args.append(int(lo))
            if hi not in (None, ""):
                parts.append(f"{LINK_SQL} <= ?"); args.append(int(hi))
            return "(" + " AND ".join(parts) + ")", args
        elif f == "duration":
            lo = vals[0] if len(vals) > 0 else None
            hi = vals[1] if len(vals) > 1 else None
            parts, args = ["s.duration_ms IS NOT NULL"], []
            if lo not in (None, ""):
                parts.append(f"{DUR_SQL} >= ?")
                args.append(int(float(lo)))
            if hi not in (None, ""):
                parts.append(f"{DUR_SQL} <= ?")
                args.append(int(float(hi)))
            return "(" + " AND ".join(parts) + ")", args
        elif f == "note":
            return ("(s.note IS NOT NULL AND s.note != '')" if op != "none" else "(s.note IS NULL OR s.note = '')"), []
        elif f == "lyric":
            terms = [t for t in (vals[0] if vals else "").split() if t]
            if not terms:
                return None, []
            return "(" + " AND ".join(["EXISTS (SELECT 1 FROM lyrics l WHERE l.song_id=s.id AND l.text LIKE ?)"] * len(terms)) + ")", [f"%{t}%" for t in terms]
        elif f == "relation":
            sql = "EXISTS (SELECT 1 FROM relations r WHERE r.a=s.id OR r.b=s.id)"
            return (sql if op != "none" else "NOT " + sql), []
        elif f == "text":
            q = (vals[0] if vals else "").strip()
            if not q:
                return None, []
            like = f"%{q}%"
            return "(s.name LIKE ? OR s.artists LIKE ? OR s.album LIKE ? OR s.note LIKE ?)", [like] * 4
        else:
            return None, []
        return (f"NOT {sql}" if neg else sql), args

    def _fav_expr(self, playlist_id=None):
        """收藏时间: in one of your own playlists, when the song was added to it (我喜欢: when it was liked);
        anywhere else, the earliest time it was ever saved to any of your playlists."""
        if playlist_id and str(playlist_id).lstrip("-").isdigit() and int(playlist_id) > 0:
            p = self.conn.execute("SELECT own, is_master FROM playlists WHERE id=?", (int(playlist_id),)).fetchone()
            if p and p[0] and not p[1]:
                return f"(SELECT x.added_at FROM playlist_songs x WHERE x.playlist_id={int(playlist_id)} AND x.song_id=s.id)"
        return FAV_SQL

    SORTS = {"year": REL_SQL, "bpm": "s.bpm", "rating": "s.rating", "name": "s.name", "artist": "s.artists",
             "language": "s.language", "genre": "s.genres", "rectag": "s.rec_tags",
             "tags": "(SELECT MIN(t.name) FROM song_tags st JOIN tags t ON t.id=st.tag_id WHERE st.song_id=s.id)",
             "play_count": "s.play_count", "comment_count": "s.comment_count", "first_listen": "s.first_listen", "added": "ps.added_at",
             "album": "s.album", "duration": "s.duration_ms", "liked": LIKED_SQL, "links": LINK_SQL}

    def _cond_full(self, c):
        """One condition = the values it includes AND none of the values it excludes."""
        parts, args = [], []
        if c.get("values") or c.get("op") not in ("in", "not_in"):
            sql, a = self._cond_sql(c)
            if sql:
                parts.append(sql)
                args += a
        if c.get("excl"):
            sql, a = self._cond_sql(dict(c, op="not_in", values=c["excl"]))
            if sql:
                parts.append(sql)
                args += a
        return (" AND ".join(f"({p})" for p in parts), args) if parts else (None, [])

    def _search_sql(self, search):
        """The list's search box: one mode at a time (title / lyric / note)."""
        if not search:
            return None, []
        q = (search.get("text") or "").strip()
        if not q:
            return None, []
        mode = search.get("mode") or "title"
        if mode == "lyric":
            return self._cond_sql({"field": "lyric", "values": [q]})
        if mode == "note":
            return "(s.note LIKE ?)", [f"%{q}%"]
        like = f"%{q}%"
        return "(s.name LIKE ? OR s.artists LIKE ? OR s.album LIKE ?)", [like] * 3

    def filter_ids(self, playlist_id=None, conditions=None, sort=None, match="all", search=None):
        """Ids of matching songs. With a playlist, keeps that playlist's order unless sorted.
        match="all": every condition must hold; "any": at least one."""
        self._ctx_pid = playlist_id
        where, args = [], []
        for c in conditions or []:
            sql, a = self._cond_full(c)
            if sql:
                where.append(f"({sql})")
                args += a
        join = ""
        order = "s.id"
        if playlist_id:
            join = "JOIN playlist_songs ps ON ps.song_id = s.id AND ps.playlist_id = ?"
            args = [int(playlist_id)] + args
            order = "ps.position"
        if sort and sort.get("field") == "fav":
            col = self._fav_expr(playlist_id)
            order = f"({col} IS NULL), {col} {'DESC' if sort.get('dir') == 'desc' else 'ASC'}, " + order
        elif sort and sort.get("field") in self.SORTS and (playlist_id or sort["field"] != "added"):
            col = self.SORTS[sort["field"]]
            d = "DESC" if sort.get("dir") == "desc" else "ASC"
            order = f"({col} IS NULL), {col} {d}, " + order
        glue = " OR " if match == "any" else " AND "
        clause = "(" + glue.join(where) + ")" if where else ""
        ssql, sargs = self._search_sql(search)
        if ssql:
            clause = (clause + " AND " if clause else "") + ssql
            args += sargs
        sql = f"SELECT s.id FROM songs s {join} {'WHERE ' + clause if clause else ''} ORDER BY {order}"
        return [str(r[0]) for r in self.conn.execute(sql, args)]

    def facets(self, field, playlist_id=None, q=None, limit=60):
        """Distinct values (with counts) of one field, within a playlist when given."""
        scope, args = "", []
        if playlist_id:
            scope = "JOIN playlist_songs ps ON ps.song_id = s.id AND ps.playlist_id = ?"
            args = [int(playlist_id)]
        like = f"%{q.strip()}%" if q and q.strip() else None
        if field == "tag":
            sql = f"""SELECT t.id AS value, t.name AS label, COUNT(*) n FROM songs s {scope}
                      JOIN song_tags st ON st.song_id = s.id JOIN tags t ON t.id = st.tag_id
                      {'WHERE t.name LIKE ?' if like else ''} GROUP BY t.id ORDER BY n DESC, t.name LIMIT ?"""
        elif field == "artist":
            sql = f"""SELECT a.name AS value, a.name AS label, COUNT(DISTINCT s.id) n FROM songs s {scope}
                      JOIN song_artists a ON a.song_id = s.id {'WHERE a.name LIKE ?' if like else ''}
                      GROUP BY a.name ORDER BY n DESC, a.name LIMIT ?"""
        elif field in ("genre", "rectag"):
            sql = f"""SELECT x.value AS value, x.value AS label, COUNT(DISTINCT s.id) n FROM songs s {scope}
                      JOIN song_attrs x ON x.song_id = s.id AND x.kind = '{field}' {'WHERE x.value LIKE ?' if like else ''}
                      GROUP BY x.value ORDER BY n DESC, x.value LIMIT ?"""
        elif field == "language":
            sql = f"""SELECT value, value AS label, COUNT(DISTINCT sid) n FROM (
                        SELECT s.id AS sid, COALESCE(x.value, '未知') AS value FROM songs s {scope}
                        LEFT JOIN song_attrs x ON x.song_id = s.id AND x.kind = 'language')
                      {'WHERE value LIKE ?' if like else ''} GROUP BY value ORDER BY n DESC LIMIT ?"""
        elif field == "album":
            sql = f"""SELECT s.album AS value, s.album AS label, COUNT(DISTINCT s.id) n FROM songs s {scope}
                      WHERE s.album IS NOT NULL AND s.album != '' {'AND s.album LIKE ?' if like else ''}
                      GROUP BY s.album ORDER BY n DESC, s.album LIMIT ?"""
        elif field == "links":
            row = self.conn.execute(f"SELECT MIN({LINK_SQL}), MAX({LINK_SQL}), COUNT(*) FROM songs s {scope}", args).fetchone()
            return {"min": row[0], "max": row[1], "count": row[2]}
        elif field == "duration":
            row = self.conn.execute(f"SELECT MIN({DUR_SQL}), MAX({DUR_SQL}), COUNT(s.duration_ms) FROM songs s {scope}", args).fetchone()
            return {"min": row[0], "max": row[1], "count": row[2]}
        elif field == "playlist":
            sql = f"""SELECT p.id AS value, p.name AS label, COUNT(*) n FROM songs s {scope}
                      JOIN playlist_songs x ON x.song_id = s.id JOIN playlists p ON p.id = x.playlist_id
                      WHERE p.own = 1 {'AND p.name LIKE ?' if like else ''}
                      GROUP BY p.id ORDER BY COALESCE(p.is_master,0), n DESC LIMIT ?"""
        elif field in ("bpm", "play_count", "comment_count"):
            row = self.conn.execute(f"SELECT MIN(s.{field}), MAX(s.{field}), COUNT(s.{field}) FROM songs s {scope}", args).fetchone()
            return {"min": row[0], "max": row[1], "count": row[2]}
        elif field in ("first_listen", "year"):
            col = "s.first_listen" if field == "first_listen" else f"({REL_SQL})"
            row = self.conn.execute(f"SELECT MIN({col}), MAX({col}), COUNT({col}) FROM songs s {scope}", args).fetchone()
            return {"min": fmt_date(row[0]), "max": fmt_date(row[1]), "count": row[2], "date": True}
        else:
            return []
        if like:
            args.append(like)
        args.append(int(limit))
        return [dict(r, value=str(r["value"])) for r in self.conn.execute(sql, args)]

    # legacy (v0.2 panel)
    def query(self, f):
        conds = []
        if f.get("all"):
            conds += [{"field": "tag", "values": [t]} for t in f["all"]]
        if f.get("any"):
            conds.append({"field": "tag", "values": f["any"]})
        if f.get("none"):
            conds.append({"field": "tag", "op": "not_in", "values": f["none"]})
        if f.get("rating_min"):
            conds.append({"field": "rating", "op": "gte", "values": [f["rating_min"]]})
        if f.get("has_note"):
            conds.append({"field": "note", "op": "has"})
        if f.get("text"):
            conds.append({"field": "text", "values": [f["text"]]})
        ids = self.filter_ids(f.get("playlist_id"), conds)
        rows = []
        if ids:
            sub = [int(i) for i in ids[:1000]]
            qs = ",".join("?" * len(sub))
            got = {str(r["id"]): dict(r, id=str(r["id"])) for r in self.conn.execute(
                f"SELECT id, name, artists, album, rating FROM songs WHERE id IN ({qs})", sub)}
            meta = self.song_meta(sub)
            for i in ids[:1000]:
                if i in got:
                    got[i]["tags"] = meta.get(i, {}).get("tags", [])
                    rows.append(got[i])
        return {"total": len(ids), "rows": rows}


# ---------------------------------------------------------------- v3: properties, auto links, graph

PROP_TYPES = {"tags": "标签", "number": "数字", "date": "日期", "relation": "关联"}
AUTO_KINDS = ("similar", "artist", "album", "lyrics", "feel")
_CJK = re.compile(r"[぀-ヿ㐀-鿿]+")
_LATIN = re.compile(r"[a-zA-ZÀ-ɏ']{3,}")
_CREDIT = re.compile(r"[:：]|版权|未经|授权|翻唱|翻录|监制|出品|发行|企划|制作|录音|混音|编曲|作词|作曲|和声|吉他|贝斯|鼓手|弦乐|"
                     r"母带|音轨|统筹|策划|美术|设计|宣传|营销|推广|本歌曲|主题曲|官方|激励|扶持|流量|计划|合作|商务|邮箱|联系|@|OP\b|SP\b|produc|record|mix|master|arrang|lyric|compos|vocal|guitar|bass|drum", re.I)
_KANA2 = re.compile(r"[\u3040-\u30ff]{2}")
_STOP = set("the and you your for are with that this not but all can was have what when will just like don't i'm it's you're "
            "from they his her she him our out get got its into one now way how too who why yeah ooh oh la na".split())


def _grow_phrase(term, ta, tb, cap=8):
    """Extend a shared character pair to the longest phrase both lyrics contain (for display)."""
    if not _CJK.fullmatch(term or ""):
        return term
    best = term
    for i in [m.start() for m in re.finditer(re.escape(term), ta)][:6]:
        lo, hi = i, i + len(term)
        while lo > 0 and hi - lo < cap and _CJK.fullmatch(ta[lo - 1]) and ta[lo - 1:hi] in tb:
            lo -= 1
        while hi < len(ta) and hi - lo < cap and _CJK.fullmatch(ta[hi]) and ta[lo:hi + 1] in tb:
            hi += 1
        if hi - lo > len(best):
            best = ta[lo:hi]
    return best


class Library(Library):  # noqa: F811  (extends the class above)

    # ------------------------------------------------------------ custom properties
    def list_props(self):
        return [dict(r) for r in self.conn.execute("SELECT id, name, type, color, position FROM props ORDER BY position, id")]

    def create_prop(self, name, typ):
        name = (name or "").strip()
        if not name:
            raise ValueError("属性名不能为空")
        if typ not in PROP_TYPES:
            raise ValueError("未知的属性类型")
        pos = (self.conn.execute("SELECT MAX(position) FROM props").fetchone()[0] or 0) + 1
        with self.conn:
            cur = self.conn.execute("INSERT INTO props(name, type, position, created_at) VALUES(?,?,?,?)", (name, typ, pos, _now()))
        return cur.lastrowid

    def update_prop(self, pid, name=None, color=None):
        with self.conn:
            if name:
                self.conn.execute("UPDATE props SET name=? WHERE id=?", (name.strip(), int(pid)))
            if color is not None:
                self.conn.execute("UPDATE props SET color=? WHERE id=?", (color or None, int(pid)))
        return True

    def delete_prop(self, pid):
        with self.conn:
            self.conn.execute("DELETE FROM prop_values WHERE prop_id=?", (int(pid),))
            self.conn.execute("DELETE FROM prop_links WHERE prop_id=?", (int(pid),))
            self.conn.execute("DELETE FROM props WHERE id=?", (int(pid),))
        return True

    def _prop(self, pid):
        r = self.conn.execute("SELECT id, name, type FROM props WHERE id=?", (int(pid),)).fetchone()
        if not r:
            raise ValueError("属性不存在")
        return dict(r)

    def set_prop(self, song, pid, value):
        """number / year: value or null. tags: full list of values."""
        p = self._prop(pid)
        self.ensure_song(song)
        sid = int(song["id"])
        with self.conn:
            self.conn.execute("DELETE FROM prop_values WHERE prop_id=? AND song_id=?", (p["id"], sid))
            if p["type"] in ("date", "year"):
                if value not in (None, ""):
                    self.conn.execute("INSERT INTO prop_values(prop_id, song_id, value) VALUES(?,?,?)", (p["id"], sid, norm_date_text(value)))
            elif p["type"] == "number":
                if value not in (None, ""):
                    v = float(value)
                    v = int(v) if v.is_integer() else v
                    self.conn.execute("INSERT INTO prop_values(prop_id, song_id, value) VALUES(?,?,?)", (p["id"], sid, str(v)))
            elif p["type"] == "tags":
                vals = split_langs(value) if not isinstance(value, list) else [str(x).strip() for x in value if str(x).strip()]
                self.conn.executemany("INSERT OR IGNORE INTO prop_values(prop_id, song_id, value) VALUES(?,?,?)",
                                      [(p["id"], sid, v) for v in vals])
            self.conn.execute("UPDATE songs SET updated_at=? WHERE id=?", (_now(), sid))
        return True

    def batch_set_fields(self, ids, fields):
        """批量修改: the same manual correction (e.g. artists) on many songs."""
        n = 0
        for x in ids:
            if str(x).isdigit():
                self.set_fields({"id": int(x)}, dict(fields))
                n += 1
        return n

    def batch_artist(self, ids, name, remove=False):
        """批量: add one artist name to, or take it off, many songs; their other artists stay."""
        name = str(name or "").strip()
        if not name:
            raise ValueError("歌手不能为空")
        n = 0
        for x in ids:
            if not str(x).isdigit():
                continue
            sid = int(x)
            cur = [r[0] for r in self.conn.execute("SELECT name FROM song_artists WHERE song_id=? ORDER BY pos", (sid,))]
            if not cur:
                t = self.conn.execute("SELECT artists FROM songs WHERE id=?", (sid,)).fetchone()
                cur = [a.strip() for a in ((t and t[0]) or "").split(" / ") if a.strip()]
            nxt = [a for a in cur if a != name] if remove else (cur if name in cur else cur + [name])
            if nxt == cur:
                continue
            self.set_fields({"id": sid}, {"artists": " / ".join(nxt) if nxt else None})
            n += 1
        return n

    def batch_prop_tag(self, pid, ids, value, remove=False):
        """批量标签: add (or remove) one value of a tags property on many songs at once."""
        p = self._prop(pid)
        if p["type"] != "tags":
            raise ValueError("只能批量设置标签类型的属性")
        v = str(value or "").strip()
        if not v:
            raise ValueError("标签不能为空")
        sids = [int(x) for x in ids if str(x).isdigit()]
        now = _now()
        with self.conn:
            for sid in sids:
                if remove:
                    self.conn.execute("DELETE FROM prop_values WHERE prop_id=? AND song_id=? AND value=?", (p["id"], sid, v))
                else:
                    self.conn.execute("INSERT OR IGNORE INTO songs(id, created_at, updated_at) VALUES(?,?,?)", (sid, now, now))
                    self.conn.execute("INSERT OR IGNORE INTO prop_values(prop_id, song_id, value) VALUES(?,?,?)", (p["id"], sid, v))
                self.conn.execute("UPDATE songs SET updated_at=? WHERE id=?", (now, sid))
        return len(sids)

    def add_prop_link(self, pid, a, b):
        p = self._prop(pid)
        a, b = int(a), int(b)
        if a == b:
            raise ValueError("不能关联自己")
        with self.conn:
            for x in (a, b):
                self.conn.execute("INSERT OR IGNORE INTO songs(id, created_at, updated_at) VALUES(?,?,?)", (x, _now(), _now()))
            self.conn.execute("INSERT OR IGNORE INTO prop_links(prop_id, a, b, created_at) VALUES(?,?,?,?)", (p["id"], min(a, b), max(a, b), _now()))
        return True

    def remove_prop_link(self, pid, a, b):
        a, b = int(a), int(b)
        with self.conn:
            self.conn.execute("DELETE FROM prop_links WHERE prop_id=? AND a=? AND b=?", (int(pid), min(a, b), max(a, b)))
        return True

    def prop_values_of(self, ids):
        """{song_id: {prop_id: value}} — tags: [..], number/year: n, relation: [{id, name}]"""
        ids = [int(i) for i in ids][:600]
        out = {str(i): {} for i in ids}
        if not ids:
            return out
        qs = ",".join("?" * len(ids))
        types = {r[0]: r[1] for r in self.conn.execute("SELECT id, type FROM props")}
        for r in self.conn.execute(f"SELECT prop_id, song_id, value FROM prop_values WHERE song_id IN ({qs}) ORDER BY value", ids):
            t = types.get(r[0])
            d = out[str(r[1])]
            if t == "tags":
                d.setdefault(str(r[0]), []).append(r[2])
            elif t in ("date", "year"):
                d[str(r[0])] = r[2]
            elif t == "number":
                v = float(r[2])
                d[str(r[0])] = int(v) if v.is_integer() else v
        for r in self.conn.execute(
                f"""SELECT l.prop_id, l.a, l.b, sa.name AS na, sb.name AS nb FROM prop_links l
                    LEFT JOIN songs sa ON sa.id = l.a LEFT JOIN songs sb ON sb.id = l.b
                    WHERE l.a IN ({qs}) OR l.b IN ({qs})""", ids + ids):
            for me, other, oname in ((r["a"], r["b"], r["nb"]), (r["b"], r["a"], r["na"])):
                if str(me) in out:
                    out[str(me)].setdefault(str(r["prop_id"]), []).append({"id": str(other), "name": oname or str(other)})
        return out

    def song_meta(self, ids):
        out = super().song_meta(ids)
        pv = self.prop_values_of(list(out.keys()))
        for k, m in out.items():
            m["props"] = pv.get(k, {})
        return out

    def get_song(self, song_id):
        song = super().get_song(song_id)
        song["props"] = self.prop_values_of([song_id]).get(str(song_id), {})
        return song

    # props in filters / sorting / facets
    def _cond_sql(self, c):
        f = c.get("field") or ""
        if not f.startswith("prop:"):
            if f == "auto":   # has a computed link of some kind
                kinds = [k for k in (c.get("values") or []) if k in AUTO_KINDS] or list(AUTO_KINDS)
                q = ",".join("?" * len(kinds))
                sql = f"EXISTS (SELECT 1 FROM auto_links x WHERE (x.a=s.id OR x.b=s.id) AND x.kind IN ({q}))"
                return (sql if c.get("op") != "none" else "NOT " + sql), kinds
            return super()._cond_sql(c)
        pid = int(f.split(":", 1)[1])
        p = self._prop(pid)
        op, vals = c.get("op", "in"), c.get("values") or []
        if p["type"] == "relation":
            sql = "EXISTS (SELECT 1 FROM prop_links x WHERE x.prop_id=? AND (x.a=s.id OR x.b=s.id))"
            return (sql if op != "none" else "NOT " + sql), [pid]
        if op in ("has", "none"):
            sql = "EXISTS (SELECT 1 FROM prop_values x WHERE x.prop_id=? AND x.song_id=s.id)"
            return (sql if op == "has" else "NOT " + sql), [pid]
        if p["type"] == "tags":
            if not vals:
                return None, []
            sql = f"EXISTS (SELECT 1 FROM prop_values x WHERE x.prop_id=? AND x.song_id=s.id AND x.value IN ({','.join('?' * len(vals))}))"
            return ("NOT " + sql if op == "not_in" else sql), [pid] + list(vals)
        lo = vals[0] if len(vals) > 0 else None
        hi = vals[1] if len(vals) > 1 else None
        parts, args = ["x.prop_id=?", "x.song_id=s.id"], [pid]
        if p["type"] in ("date", "year"):
            if lo not in (None, ""):
                parts.append("x.value >= ?")
                args.append(norm_date_text(lo))
            if hi not in (None, ""):
                parts.append("x.value <= ?")
                args.append(norm_date_text(hi) + "\uffff")
            return "EXISTS (SELECT 1 FROM prop_values x WHERE " + " AND ".join(parts) + ")", args
        if lo not in (None, ""):
            parts.append("CAST(x.value AS REAL) >= ?")
            args.append(float(lo))
        if hi not in (None, ""):
            parts.append("CAST(x.value AS REAL) <= ?")
            args.append(float(hi))
        return "EXISTS (SELECT 1 FROM prop_values x WHERE " + " AND ".join(parts) + ")", args

    def filter_ids(self, playlist_id=None, conditions=None, sort=None, match="all", search=None):
        if sort and str(sort.get("field", "")).startswith("prop:"):
            pid = int(sort["field"].split(":", 1)[1])
            t = self._prop(pid)["type"]
            if t == "relation":
                col = f"(SELECT COUNT(*) FROM prop_links x WHERE x.prop_id={pid} AND (x.a=s.id OR x.b=s.id))"
            elif t in ("tags", "date", "year"):
                col = f"(SELECT MIN(x.value) FROM prop_values x WHERE x.prop_id={pid} AND x.song_id=s.id)"
            else:
                col = f"(SELECT CAST(x.value AS REAL) FROM prop_values x WHERE x.prop_id={pid} AND x.song_id=s.id)"
            self.SORTS = dict(type(self).SORTS, **{sort["field"]: col})
        return super().filter_ids(playlist_id, conditions, sort, match, search)

    def facets(self, field, playlist_id=None, q=None, limit=60):
        if not str(field).startswith("prop:"):
            return super().facets(field, playlist_id, q, limit)
        pid = int(field.split(":", 1)[1])
        p = self._prop(pid)
        scope, args = "", []
        if playlist_id:
            scope = "JOIN playlist_songs ps ON ps.song_id = x.song_id AND ps.playlist_id = ?"
            args = [int(playlist_id)]
        if p["type"] == "tags":
            like = f"%{q.strip()}%" if q and q.strip() else None
            sql = f"""SELECT x.value AS value, x.value AS label, COUNT(DISTINCT x.song_id) n FROM prop_values x {scope}
                      WHERE x.prop_id=? {'AND x.value LIKE ?' if like else ''} GROUP BY x.value ORDER BY n DESC LIMIT ?"""
            args += [pid] + ([like] if like else []) + [int(limit)]
            return [dict(r) for r in self.conn.execute(sql, args)]
        if p["type"] in ("date", "year"):
            r = self.conn.execute(f"SELECT MIN(x.value), MAX(x.value), COUNT(*) FROM prop_values x {scope} WHERE x.prop_id=?", args + [pid]).fetchone()
            return {"min": r[0], "max": r[1], "count": r[2], "date": True}
        if p["type"] == "number":
            r = self.conn.execute(f"SELECT MIN(CAST(x.value AS REAL)), MAX(CAST(x.value AS REAL)), COUNT(*) FROM prop_values x {scope} WHERE x.prop_id=?",
                                  args + [pid]).fetchone()
            conv = (lambda v: int(v) if v is not None and float(v).is_integer() else v)
            return {"min": conv(r[0]), "max": conv(r[1]), "count": r[2]}
        return []

    def histogram(self, field, playlist_id=None, buckets=24):
        """Counts per value bucket for a numeric field, for the range picker."""
        scope, args = "", []
        if playlist_id:
            scope = "JOIN playlist_songs ps ON ps.song_id = s.id AND ps.playlist_id = ?"
            args = [int(playlist_id)]
        if field == "year":
            rows = [_year(r[0]) for r in self.conn.execute(f"SELECT {REL_SQL} FROM songs s {scope}", args)]
        elif field in ("bpm", "play_count", "comment_count"):
            rows = [r[0] for r in self.conn.execute(f"SELECT s.{field} FROM songs s {scope} WHERE s.{field} IS NOT NULL", args)]
        elif field == "duration":
            rows = [r[0] for r in self.conn.execute(f"SELECT {DUR_SQL} FROM songs s {scope} WHERE s.duration_ms > 0", args)]
        elif field == "links":
            rows = [r[0] for r in self.conn.execute(f"SELECT {LINK_SQL} FROM songs s {scope}", args)]
        elif field == "first_listen":
            rows = [_year(r[0]) for r in self.conn.execute(f"SELECT s.first_listen FROM songs s {scope} WHERE s.first_listen IS NOT NULL", args)]
        elif field == "fav":
            col = self._fav_expr(playlist_id)
            rows = [_year(r[0]) for r in self.conn.execute(f"SELECT {col} FROM songs s {scope}", args) if r[0]]
            field = "year"
        elif str(field).startswith("prop:"):
            pid = int(field.split(":", 1)[1])
            sc = scope.replace("s.id", "x.song_id")
            vals = [r[0] for r in self.conn.execute(f"SELECT x.value FROM prop_values x {sc} WHERE x.prop_id=?", args + [pid])]
            if self._prop(pid)["type"] in ("date", "year"):
                rows = [int(v[:4]) for v in vals if v[:4].isdigit()]
                field = "year"
            else:
                rows = [float(v) for v in vals]
        else:
            return []
        rows = [r for r in rows if r is not None]
        if not rows:
            return []
        if field in ("comment_count", "duration"):   # fixed steps (comments: roughly logarithmic; length: by the minute / half minute)
            edges = DUR_EDGES if field == "duration" else [0, 10, 50, 100, 500, 1000, 5000, 10000, 50000, 100000, 500000, 1000000]
            out = [{"lo": a, "hi": (edges[i + 1] - 1) if i + 1 < len(edges) else max(rows), "n": 0} for i, a in enumerate(edges)]
            for v in rows:
                k = max(i for i, a in enumerate(edges) if v >= a)
                out[k]["n"] += 1
            while len(out) > 1 and not out[-1]["n"]:
                out.pop()
            while len(out) > 1 and not out[0]["n"]:
                out.pop(0)
            return out
        lo, hi = min(rows), max(rows)
        if field in ("year", "first_listen") or hi - lo <= buckets:
            counts = {}
            for v in rows:
                counts[int(v)] = counts.get(int(v), 0) + 1
            return [{"lo": k, "hi": k, "n": counts[k]} for k in sorted(counts)]
        step = (hi - lo) / buckets
        out = [{"lo": round(lo + i * step), "hi": round(lo + (i + 1) * step), "n": 0} for i in range(buckets)]
        for v in rows:
            out[min(buckets - 1, int((v - lo) / step))]["n"] += 1
        return out

    # ------------------------------------------------------------ computed ("auto") links
    def _library_ids(self):
        return {r[0] for r in self.conn.execute(
            "SELECT DISTINCT ps.song_id FROM playlist_songs ps JOIN playlists p ON p.id=ps.playlist_id WHERE p.own=1")}

    def _graph_ids(self):
        """Songs the graph can link: every list we know (own playlists, 每日推荐, 最近播放, 听歌排行, others viewed)."""
        return {r[0] for r in self.conn.execute("SELECT DISTINCT song_id FROM playlist_songs")}

    def auto_signature(self):
        q = lambda sql: self.conn.execute(sql).fetchone()[0]
        return "|".join(str(x) for x in (q("SELECT COUNT(*) FROM songs WHERE wiki_at IS NOT NULL"),
                                         q("SELECT COUNT(*) FROM similar"), len(self._graph_ids()), 6))

    def build_auto_links(self, force=False):
        sig = self.auto_signature()
        if not force and self.get_meta("auto_signature") == sig:
            return {"cached": True}
        t0 = time.time()
        lib = self._graph_ids()
        links = {}   # (kind, a, b) -> (score, info)

        def put(kind, a, b, score, info=None):
            if a == b:
                return
            key = (kind, min(a, b), max(a, b))
            if key not in links or links[key][0] < score:
                links[key] = (round(score, 3), info)

        songs = {r["id"]: dict(r) for r in self.conn.execute(
            "SELECT id, year, bpm, album_id, album FROM songs WHERE id IN (SELECT DISTINCT song_id FROM playlist_songs)")}

        # NetEase similar songs (both ends in the library)
        for r in self.conn.execute("SELECT song_id, other_id, rank FROM similar"):
            if r[0] in lib and r[1] in lib:
                put("similar", r[0], r[1], 1 - (r[2] or 0) / 25.0, "网易云相似推荐")

        def group_links(kind, groups, label):
            for name, ids in groups.items():
                ids = sorted(set(ids), key=lambda i: (songs.get(i, {}).get("year") or 0, i))
                if len(ids) < 2:
                    continue
                if len(ids) <= 10:
                    for i in range(len(ids)):
                        for j in range(i + 1, len(ids)):
                            put(kind, ids[i], ids[j], 1.0, f"{label}：{name}")
                else:   # big groups: link each song to its neighbours in release order
                    for i in range(len(ids)):
                        for j in range(i + 1, min(len(ids), i + 4)):
                            put(kind, ids[i], ids[j], 1.0, f"{label}：{name}")

        groups = {}
        for r in self.conn.execute("SELECT song_id, name FROM song_artists"):
            if r[0] in lib:
                groups.setdefault(r[1], []).append(r[0])
        group_links("artist", groups, "同歌手")
        groups = {}
        for sid, s in songs.items():
            if s.get("album_id"):
                groups.setdefault(s["album"] or str(s["album_id"]), []).append(sid)
        group_links("album", groups, "同专辑")

        # feel: genre + recommended tags (rare ones count more), tempo (half/double time counts as close), language
        import math
        attrs = {}
        for sid, kind, val in self.conn.execute("SELECT song_id, kind, value FROM song_attrs"):
            if sid in lib:
                attrs.setdefault(sid, {}).setdefault(kind, set()).add(val)
        tagsets = {sid: a.get("genre", set()) | a.get("rectag", set()) for sid, a in attrs.items()}
        df = {}
        for ts in tagsets.values():
            for t in ts:
                df[t] = df.get(t, 0) + 1
        N = max(1, len(tagsets))
        idf = {t: math.log((N + 1) / (d + 1)) + 0.1 for t, d in df.items()}
        index = {}
        for sid, ts in tagsets.items():
            for t in ts:
                index.setdefault(t, []).append(sid)
        common = N * 0.25                      # very common tags (治愈、放松…) don't make two songs candidates on their own

        def tempo(b1, b2):
            if not b1 or not b2:
                return 0.5
            d = min(abs(math.log(b1 / b2)), abs(math.log(2 * b1 / b2)), abs(math.log(b1 / (2 * b2))))
            return max(0.0, 1 - d / 0.18)

        FEEL_MIN, FEEL_TOP = 0.55, 5
        for sid, ts in tagsets.items():
            if not ts:
                continue
            cands = set()
            for t in ts:
                if df[t] <= common:
                    cands.update(index.get(t, ()))
            if not cands:                      # only common tags: fall back to the rarest one
                cands.update(index.get(min(ts, key=lambda t: df[t]), ()))
            cands.discard(sid)
            b1 = (songs.get(sid) or {}).get("bpm")
            l1 = attrs[sid].get("language", set())
            w1 = sum(idf[t] for t in ts)
            scored = []
            for o in cands:
                to = tagsets.get(o, set())
                shared = ts & to
                inter = sum(idf[t] for t in shared)
                union = w1 + sum(idf[t] for t in to) - inter
                wj = inter / union if union else 0
                b2 = (songs.get(o) or {}).get("bpm")
                ls = 1.0 if l1 & attrs.get(o, {}).get("language", set()) else 0.0
                sc = 0.6 * wj + 0.25 * tempo(b1, b2) + 0.15 * ls
                if sc >= FEEL_MIN:
                    rare = sorted(shared, key=lambda t: -idf[t])[:2]
                    info = " · ".join(filter(None, ["、".join(rare), f"BPM {b1}/{b2}" if b1 and b2 else "",
                                                    "、".join(sorted(l1 & attrs.get(o, {}).get("language", set())))]))
                    scored.append((sc, o, info))
            for sc, o, info in sorted(scored, reverse=True)[:FEEL_TOP]:
                put("feel", sid, o, sc, "听感相近：" + info)

        with self.conn:
            self.conn.execute("DELETE FROM auto_links")
            self.conn.executemany("INSERT INTO auto_links(kind, a, b, score, info) VALUES(?,?,?,?,?)",
                                  [(k, a, b, sc, info) for (k, a, b), (sc, info) in links.items()])
        self.set_meta("auto_signature", sig)
        counts = {}
        for (k, _a, _b) in links:
            counts[k] = counts.get(k, 0) + 1
        return {"cached": False, "seconds": round(time.time() - t0, 2), "counts": counts}

    KIND_WEIGHT = {"similar": 1.0, "cooc": 0.9, "lyrics": 0.8, "feel": 0.7, "album": 0.5, "artist": 0.45}

    def suggestions(self, song_id, limit=8):
        sid = int(song_id)
        self.build_auto_links()
        manual = {r[0] for r in self.conn.execute(
            "SELECT CASE WHEN a=? THEN b ELSE a END FROM relations WHERE a=? OR b=?", (sid, sid, sid))}
        gone = {r[0] for r in self.conn.execute("SELECT CASE WHEN a=? THEN b ELSE a END FROM dismissed WHERE a=? OR b=?", (sid, sid, sid))}
        # only songs in the user's own playlists, with a real title (not daily picks never listened to, not bare ids)
        lib = self._library_ids()
        named = {r[0] for r in self.conn.execute("SELECT id FROM songs WHERE name IS NOT NULL AND TRIM(name) != ''")}
        agg = {}
        for r in self.conn.execute("SELECT kind, a, b, score, info FROM auto_links WHERE (a=? OR b=?) AND kind != 'lyrics'", (sid, sid)):
            other = r["b"] if r["a"] == sid else r["a"]
            if other in manual or other in gone or other not in lib or other not in named:
                continue
            e = agg.setdefault(other, {"score": 0.0, "kinds": []})
            e["kinds"].append({"kind": r["kind"], "score": r["score"], "info": r["info"]})
            e["score"] += (r["score"] or 0) * self.KIND_WEIGHT.get(r["kind"], 0.5)
        top = sorted(agg.items(), key=lambda kv: -kv[1]["score"])[:int(limit)]
        names = {}
        if top:
            ids = [k for k, _ in top]
            qs = ",".join("?" * len(ids))
            names = {r[0]: dict(r) for r in self.conn.execute(f"SELECT id, name, artists, cover_url FROM songs WHERE id IN ({qs})", ids)}
        return [{"id": str(k), "name": (names.get(k) or {}).get("name") or str(k), "artists": (names.get(k) or {}).get("artists"),
                 "cover": (names.get(k) or {}).get("cover_url"), "score": round(v["score"], 3), "kinds": v["kinds"]} for k, v in top]

    def dismiss(self, a, b):
        a, b = int(a), int(b)
        with self.conn:
            self.conn.execute("INSERT OR IGNORE INTO dismissed(a, b) VALUES(?,?)", (min(a, b), max(a, b)))
        return True

    def graph2(self, o):
        """o: {scope:'all'|'ids'|'focus', ids, focus, depth, kinds:[...], min_score, attrs:['artist','genre','tag']}"""
        kinds = o.get("kinds") or ["manual"]
        min_score = float(o.get("min_score") or 0)
        lib = self._library_ids()
        if any(k in AUTO_KINDS for k in kinds) and (o.get("fresh") or not self.get_meta("auto_signature")):
            self.build_auto_links()
        edges = []
        if "manual" in kinds:
            edges += [(r[0], r[1], "manual", 1.0, None) for r in self.conn.execute("SELECT a, b FROM relations")]
        for k in kinds:
            if k.startswith("prop:"):
                pid = int(k.split(":", 1)[1])
                edges += [(r[0], r[1], k, 1.0, None) for r in self.conn.execute("SELECT a, b FROM prop_links WHERE prop_id=?", (pid,))]
        auto = [k for k in kinds if k in AUTO_KINDS]
        counts = {}
        if auto:
            q = ",".join("?" * len(auto))
            for r in self.conn.execute(f"SELECT kind, a, b, score, info FROM auto_links WHERE kind IN ({q})", auto):
                counts[r[0]] = counts.get(r[0], 0) + 1
                # the threshold is about how alike two songs sound; NetEase's own list is already a curated top list
                if r[0] != "feel" or (r[3] or 0) >= min_score:
                    edges.append((r[1], r[2], r[0], r[3], r[4]))
        scope = o.get("scope") or "all"
        keep = None
        if scope == "all":   # only your own library (links also reach songs from 每日推荐 etc., which don't belong here)
            edges = [e for e in edges if e[0] in lib and e[1] in lib]
        if scope == "liked":
            scope = "ids"
            o = dict(o, ids=[r[0] for r in self.conn.execute(
                "SELECT ps.song_id FROM playlist_songs ps JOIN playlists p ON p.id=ps.playlist_id WHERE p.special=5 AND p.own=1")])
        if scope == "ids":
            keep = {int(i) for i in (o.get("ids") or [])}
            edges = [e for e in edges if e[0] in keep and e[1] in keep]
        elif scope == "focus" and o.get("focus"):
            seen, frontier = {int(o["focus"])}, {int(o["focus"])}
            adj = {}
            for a, b, *_ in edges:
                adj.setdefault(a, set()).add(b)
                adj.setdefault(b, set()).add(a)
            for _ in range(int(o.get("depth") or 2)):
                nxt = set()
                for x in frontier:
                    nxt |= adj.get(x, set()) - seen
                seen |= nxt
                frontier = nxt
            keep = seen
            edges = [e for e in edges if e[0] in keep and e[1] in keep]
        ids = {x for e in edges for x in e[:2]}
        if scope == "ids":
            ids |= keep
        elif o.get("all_nodes"):
            ids |= set(lib)
        elif scope == "focus":
            ids.add(int(o["focus"]))
        ids = list(ids)[:3000]
        nodes = []
        if ids:
            qs = ",".join("?" * len(ids))
            first_tag = {r[0]: r[1] for r in self.conn.execute(
                f"SELECT st.song_id, MIN(t.name) FROM song_tags st JOIN tags t ON t.id=st.tag_id WHERE st.song_id IN ({qs}) GROUP BY st.song_id", ids)}
            fav_col = self._fav_expr(o.get("fav_pid"))
            for r in self.conn.execute(f"""SELECT id, name, artists, language, year, rating, cover_url, play_count, first_listen, genres, {REL_SQL} AS rel_ms,
                                                  bpm, comment_count, duration_ms, {fav_col} AS fav
                                           FROM songs s WHERE id IN ({qs})""", ids):
                if not r["name"]:
                    continue   # no details yet: an unnamed dot helps nobody
                nodes.append({"id": str(r["id"]), "type": "song", "name": r["name"] or str(r["id"]), "artists": r["artists"],
                              "language": (r["language"] or "").split(" / ")[0] or None, "year": r["year"], "rating": r["rating"],
                              "cover": r["cover_url"] or None, "plays": r["play_count"], "listen": _year(r["first_listen"]),
                              "genre": (r["genres"] or "").split(" / ")[0] or None, "tag": first_tag.get(r["id"]), "release": r["rel_ms"],
                              "listen_ms": r["first_listen"], "bpm": r["bpm"], "comments": r["comment_count"],
                              "duration": (r["duration_ms"] or 0) // 1000 or None, "fav": r["fav"]})
            # number-type properties, for sizing the dots
            nprops = [p["id"] for p in self.list_props() if p["type"] == "number"] if hasattr(self, "list_props") else []
            if nprops and nodes:
                byid = {n["id"]: n for n in nodes if n["type"] == "song"}
                pq = ",".join("?" * len(nprops))
                for r in self.conn.execute(f"SELECT prop_id, song_id, value FROM prop_values WHERE prop_id IN ({pq})", nprops):
                    n = byid.get(str(r[1]))
                    if n is not None:
                        try: n.setdefault("nums", {})[str(r[0])] = float(r[2])
                        except (TypeError, ValueError): pass
        counts = {}
        for e in edges:   # how many lines of each kind the graph actually holds (after scope and threshold)
            counts[e[2]] = counts.get(e[2], 0) + 1
        out_edges = [[str(a), str(b), k, sc, info] for a, b, k, sc, info in edges]
        # attribute nodes (artists / genres / my tags as hubs)
        attrs = o.get("attrs") or []
        if ids and attrs:
            qs = ",".join("?" * len(ids))
            rows = []
            if "artist" in attrs:
                rows += [("artist", r[0], r[1]) for r in self.conn.execute(f"SELECT song_id, name FROM song_artists WHERE song_id IN ({qs})", ids)]
            if "genre" in attrs:
                rows += [("genre", r[0], r[1]) for r in self.conn.execute(f"SELECT song_id, value FROM song_attrs WHERE kind='genre' AND song_id IN ({qs})", ids)]
            if "tag" in attrs:
                rows += [("tag", r[0], r[1]) for r in self.conn.execute(
                    f"SELECT st.song_id, t.name FROM song_tags st JOIN tags t ON t.id=st.tag_id WHERE st.song_id IN ({qs})", ids)]
            cnt = {}
            for kind, sid, name in rows:
                cnt[(kind, name)] = cnt.get((kind, name), 0) + 1
            for (kind, name), c in cnt.items():
                if c >= 2:
                    nodes.append({"id": f"{kind}:{name}", "type": kind, "name": name, "count": c})
            for kind, sid, name in rows:
                if cnt[(kind, name)] >= 2:
                    out_edges.append([str(sid), f"{kind}:{name}", "attr:" + kind, 1.0, None])
        fp = o.get("fav_pid")
        liked = fp and str(fp).isdigit() and self.conn.execute("SELECT 1 FROM playlists WHERE id=? AND special=5", (int(fp),)).fetchone()
        return {"nodes": nodes, "edges": out_edges, "counts": counts, "fav_label": "喜欢时间" if liked else "收藏时间"}

    def export_props(self):
        props = self.list_props()
        return props


# ---------------------------------------------------------------- backup

_BAD_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _col(n):
    s = ""
    n += 1
    while n:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def _sheet_xml(headers, rows, widths):
    out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
           '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
           '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>',
           '<cols>' + "".join(f'<col min="{i + 1}" max="{i + 1}" width="{w}" customWidth="1"/>' for i, w in enumerate(widths)) + '</cols>',
           '<sheetData>']

    def cell(ref, v, style=0):
        st = f' s="{style}"' if style else ""
        if v is None or v == "":
            return ""
        if isinstance(v, bool):
            v = int(v)
        if isinstance(v, (int, float)):
            return f'<c r="{ref}"{st}><v>{v}</v></c>'
        text = _xml_escape(_BAD_XML.sub("", str(v)))
        return f'<c r="{ref}" t="inlineStr"{st}><is><t xml:space="preserve">{text}</t></is></c>'

    out.append('<row r="1">' + "".join(cell(f"{_col(i)}1", h, 1) for i, h in enumerate(headers)) + "</row>")
    for r, row in enumerate(rows, start=2):
        out.append(f'<row r="{r}">' + "".join(cell(f"{_col(i)}{r}", v) for i, v in enumerate(row)) + "</row>")
    out.append("</sheetData>")
    if rows:
        out.append(f'<autoFilter ref="A1:{_col(len(headers) - 1)}{len(rows) + 1}"/>')
    out.append("</worksheet>")
    return "".join(out)


def write_xlsx(path, sheets):
    """sheets: [(name, headers, rows, widths)]"""
    tmp = path + ".tmp"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   '<Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                   '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                   + "".join(f'<Override PartName="/xl/worksheets/sheet{i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                             for i in range(len(sheets))) + "</Types>")
        z.writestr("_rels/.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
                   '</Relationships>')
        z.writestr("xl/workbook.xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
                   'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
                   + "".join(f'<sheet name="{_xml_escape(n)}" sheetId="{i + 1}" r:id="rId{i + 1}"/>' for i, (n, *_r) in enumerate(sheets))
                   + "</sheets></workbook>")
        z.writestr("xl/_rels/workbook.xml.rels",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + "".join(f'<Relationship Id="rId{i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i + 1}.xml"/>'
                             for i in range(len(sheets)))
                   + f'<Relationship Id="rId{len(sheets) + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
                   + "</Relationships>")
        z.writestr("xl/styles.xml",
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                   '<fonts count="2"><font><sz val="12"/><name val="PingFang SC"/></font><font><b/><sz val="12"/><name val="PingFang SC"/></font></fonts>'
                   '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
                   '<fill><patternFill patternType="solid"><fgColor rgb="FFF1F1EF"/></patternFill></fill></fills>'
                   '<borders count="1"><border/></borders>'
                   '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
                   '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
                   '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>'
                   '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
                   '</styleSheet>')
        for i, (name, headers, rows, widths) in enumerate(sheets):
            z.writestr(f"xl/worksheets/sheet{i + 1}.xml", _sheet_xml(headers, rows, widths))
    os.replace(tmp, path)


def _fmt_time(ms):
    try:
        return datetime.datetime.fromtimestamp(int(ms) / 1000, CN_TZ).strftime("%Y-%m-%d %H:%M") if ms else None
    except (ValueError, OverflowError, OSError):
        return None


def export_xlsx(db_path, out_path):
    """Write a spreadsheet copy of the whole library. Uses its own connection (safe from any thread)."""
    conn = sqlite3.connect(db_path, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        tags = {}
        for r in conn.execute("SELECT st.song_id, t.name FROM song_tags st JOIN tags t ON t.id=st.tag_id ORDER BY t.name"):
            tags.setdefault(r[0], []).append(r[1])
        pls = {}
        for r in conn.execute("""SELECT ps.song_id, p.name FROM playlist_songs ps JOIN playlists p ON p.id=ps.playlist_id
                                 WHERE COALESCE(p.is_master,0)=0 ORDER BY p.name"""):
            pls.setdefault(r[0], []).append(r[1])
        names = {r[0]: r[1] for r in conn.execute("SELECT id, name FROM songs")}
        rel = {}
        for r in conn.execute("SELECT a, b FROM relations"):
            rel.setdefault(r[0], []).append(names.get(r[1]) or str(r[1]))
            rel.setdefault(r[1], []).append(names.get(r[0]) or str(r[0]))
        props = [dict(r) for r in conn.execute("SELECT id, name, type FROM props ORDER BY position, id")] \
            if conn.execute("SELECT name FROM sqlite_master WHERE name='props'").fetchone() else []
        pvals = {}
        for p in props:
            if p["type"] == "relation":
                for r in conn.execute("SELECT a, b FROM prop_links WHERE prop_id=?", (p["id"],)):
                    pvals.setdefault((p["id"], r[0]), []).append(names.get(r[1]) or str(r[1]))
                    pvals.setdefault((p["id"], r[1]), []).append(names.get(r[0]) or str(r[0]))
            else:
                for r in conn.execute("SELECT song_id, value FROM prop_values WHERE prop_id=? ORDER BY value", (p["id"],)):
                    pvals.setdefault((p["id"], r[0]), []).append(r[1])
        songs = []
        for s in conn.execute("""SELECT * FROM songs WHERE name IS NOT NULL OR rating IS NOT NULL OR note IS NOT NULL
                                 ORDER BY (rating IS NULL), rating DESC, artists, name"""):
            sid = s["id"]
            dur = s["duration_ms"]
            rel_ms = s["user_release"] or (s["publish_time"] if (s["publish_time"] or 0) > VALID_MS else None) or (s["album_time"] if (s["album_time"] or 0) > VALID_MS else None)
            songs.append([str(sid), s["name"], s["artists"], s["album"], fmt_date(rel_ms), s["language"], s["bpm"],
                          s["genres"], s["rec_tags"], s["rating"], " / ".join(tags.get(sid, [])), s["note"],
                          " / ".join(rel.get(sid, [])), " / ".join(pls.get(sid, [])), len(pls.get(sid, [])),
                          fmt_date(s["first_listen"]), s["play_count"], s["comment_count"],
                          f"{dur // 60000}:{dur // 1000 % 60:02d}" if dur else None] +
                         [(lambda v, t: (float(v[0]) if t == "number" else " / ".join(v)) if v else None)(pvals.get((p["id"], sid)), p["type"]) for p in props])
        tag_rows = [[r["name"], r["kind"], r["n"]] for r in conn.execute(
            "SELECT t.name, t.kind, COUNT(st.song_id) n FROM tags t LEFT JOIN song_tags st ON st.tag_id=t.id GROUP BY t.id ORDER BY n DESC")]
        rel_rows = [[names.get(r["a"]) or str(r["a"]), names.get(r["b"]) or str(r["b"]), r["note"], str(r["a"]), str(r["b"])]
                    for r in conn.execute("SELECT a, b, note FROM relations")]
        pl_rows = [[r["pname"], r["position"] + 1, r["name"], r["artists"], str(r["song_id"]), str(r["playlist_id"])]
                   for r in conn.execute("""SELECT p.name pname, ps.position, s.name, s.artists, ps.song_id, ps.playlist_id
                                             FROM playlist_songs ps JOIN playlists p ON p.id=ps.playlist_id
                                             LEFT JOIN songs s ON s.id=ps.song_id
                                             ORDER BY COALESCE(p.is_master,0), p.name, ps.position""")]
    finally:
        conn.close()
    write_xlsx(out_path, [
        ("歌曲", ["歌曲ID", "歌名", "歌手", "专辑", "发行日期", "语种", "BPM", "曲风", "推荐标签", "评分", "我的标签", "备注",
                 "关联歌曲", "所在歌单", "歌单数", "第一次听", "累计播放", "评论数", "时长"] + [p["name"] for p in props], songs,
         [12, 30, 22, 26, 12, 8, 7, 18, 14, 6, 22, 36, 30, 36, 7, 17, 9, 9, 7] + [16 for _ in props]),
        ("标签", ["标签", "分组", "歌曲数"], tag_rows, [20, 12, 9]),
        ("关联", ["歌曲A", "歌曲B", "备注", "A的ID", "B的ID"], rel_rows, [30, 30, 30, 12, 12]),
        ("歌单", ["歌单", "位置", "歌名", "歌手", "歌曲ID", "歌单ID"], pl_rows, [24, 7, 30, 22, 12, 13]),
    ])
    return {"path": out_path, "songs": len(songs)}


def snapshot_db(db_path, snap_dir, keep=14):
    """Daily copy of the database, keeping the most recent `keep` days."""
    os.makedirs(snap_dir, exist_ok=True)
    target = os.path.join(snap_dir, time.strftime("music-%Y%m%d.db"))
    if os.path.exists(target):
        return None
    src = sqlite3.connect(db_path, timeout=10)
    dst = sqlite3.connect(target)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    snaps = sorted(f for f in os.listdir(snap_dir) if f.startswith("music-") and f.endswith(".db"))
    for old in snaps[:-keep]:
        try:
            os.remove(os.path.join(snap_dir, old))
        except OSError:
            pass
    return target


# ---------------------------------------------------------------- RPC table
# Panel method name -> function(library, params). Edits to this file are picked up
# by the running bridge without a restart.

def _sync_playlist(lib, p):
    if p.get("songs"):
        lib.upsert_songs(p["songs"])
    return lib.save_playlist(p["id"], p.get("name"), p["song_ids"], p.get("added_at"),
                             own=p.get("own"), special=p.get("special"), update_time=p.get("update_time"),
                             is_master=p.get("is_master"))


RPC = {
    "stats": lambda lib, p: lib.stats(),
    "get_meta": lambda lib, p: lib.get_meta(p["key"]),
    "set_meta": lambda lib, p: lib.set_meta(p["key"], p.get("value")),
    "upsert_songs": lambda lib, p: lib.upsert_songs(p["songs"]),
    "save_playlist": lambda lib, p: lib.save_playlist(p["id"], p.get("name"), p["song_ids"]),
    "sync_playlist": _sync_playlist,
    "get_playlists": lambda lib, p: lib.get_playlists(),
    "prune_playlists": lambda lib, p: lib.prune_playlists(p["keep"]),
    "master_union": lambda lib, p: lib.master_union(p.get("master_id")),
    "songs_needing": lambda lib, p: lib.songs_needing(p["what"], p.get("limit", 500), p.get("prefer")),
    "stale_wiki": lambda lib, p: lib.stale_wiki(p.get("days", 30), p.get("limit", 200)),
    "upsert_song_details": lambda lib, p: lib.upsert_song_details(p["songs"]),
    "set_wiki": lambda lib, p: lib.set_wiki(p["items"]),
    "set_comments": lambda lib, p: lib.set_comments(p["items"]),
    "mark_due": lambda lib, p: lib.mark_due(p["ids"]),
    "missing_info": lambda lib, p: lib.missing_info(p["ids"]),
    "prop_choices": lambda lib, p: lib.prop_choices(p["prop_id"]),
    "song_meta": lambda lib, p: lib.song_meta(p["ids"]),
    "get_song": lambda lib, p: lib.get_song(p["id"]),
    "playlists_for_song": lambda lib, p: lib.playlists_for_song(p["id"]),
    "set_rating": lambda lib, p: lib.set_rating(p["song"], p.get("rating")),
    "set_note": lambda lib, p: lib.set_note(p["song"], p.get("note")),
    "add_note": lambda lib, p: lib.add_note(p["song"], p.get("text")),
    "edit_note": lambda lib, p: lib.edit_note(p["id"], p.get("text")),
    "search_songs": lambda lib, p: lib.search_songs(p.get("q"), p.get("limit", 20), p.get("exclude")),
    "list_tags": lambda lib, p: lib.list_tags(),
    "add_tag": lambda lib, p: lib.add_tag(p["song"], p["name"], p.get("color"), p.get("kind")),
    "remove_tag": lambda lib, p: lib.remove_tag(p["song_id"], p["tag_id"]),
    "update_tag": lambda lib, p: lib.update_tag(p["id"], p.get("name"), p.get("color"), p.get("kind")),
    "delete_tag": lambda lib, p: lib.delete_tag(p["id"]),
    "add_relation": lambda lib, p: (lib.ensure_song(p.get("song")), lib.ensure_song(p.get("other")),
                                    lib.add_relation(p["a"], p["b"], p.get("note")))[-1],
    "remove_relation": lambda lib, p: lib.remove_relation(p["a"], p["b"]),
    "filter_ids": lambda lib, p: lib.filter_ids(p.get("playlist_id"), p.get("conditions"), p.get("sort"), p.get("match") or "all", p.get("search")),
    "facets": lambda lib, p: lib.facets(p["field"], p.get("playlist_id"), p.get("q"), p.get("limit", 60)),
    "query": lambda lib, p: lib.query(p),
    "set_lyrics": lambda lib, p: lib.set_lyrics(p["items"]),
    "lyric_lines": lambda lib, p: lib.lyric_lines(p["id"], p.get("q"), p.get("limit", 3)),
    "lyric_lines_many": lambda lib, p: lib.lyric_lines_many(p.get("ids"), p.get("q")),
    "mark_played": lambda lib, p: lib.mark_played(p.get("ids") or []),
    "mark_all_memory": lambda lib, p: lib.mark_all_memory(),
    "graph": lambda lib, p: lib.graph(p.get("focus"), p.get("depth", 2)),
    "set_fields": lambda lib, p: lib.set_fields(p["song"], p.get("fields") or {}),
    "playlist_song_ids": lambda lib, p: lib.playlist_song_ids(p["id"]),
    "song_names": lambda lib, p: lib.song_names(p["ids"]),
    "source_playlists_of": lambda lib, p: lib.source_playlists_of(p["ids"], p.get("master_id")),
    "albums_missing_year": lambda lib, p: lib.albums_missing_year(p.get("limit", 40)),
    "set_album_years": lambda lib, p: lib.set_album_years(p["items"]),
    "list_props": lambda lib, p: lib.list_props(),
    "create_prop": lambda lib, p: lib.create_prop(p["name"], p["type"]),
    "update_prop": lambda lib, p: lib.update_prop(p["id"], p.get("name"), p.get("color")),
    "delete_prop": lambda lib, p: lib.delete_prop(p["id"]),
    "set_prop": lambda lib, p: lib.set_prop(p["song"], p["prop_id"], p.get("value")),
    "batch_set_fields": lambda lib, p: lib.batch_set_fields(p.get("ids") or [], p.get("fields") or {}),
    "batch_artist": lambda lib, p: lib.batch_artist(p.get("ids") or [], p.get("name"), bool(p.get("remove"))),
    "batch_prop_tag": lambda lib, p: lib.batch_prop_tag(p["prop_id"], p.get("ids") or [], p.get("value"), bool(p.get("remove"))),
    "add_prop_link": lambda lib, p: (lib.ensure_song(p.get("song")), lib.add_prop_link(p["prop_id"], p["a"], p["b"]))[-1],
    "remove_prop_link": lambda lib, p: lib.remove_prop_link(p["prop_id"], p["a"], p["b"]),
    "histogram": lambda lib, p: lib.histogram(p["field"], p.get("playlist_id")),
    "build_auto_links": lambda lib, p: lib.build_auto_links(p.get("force")),
    "suggestions": lambda lib, p: lib.suggestions(p["id"], p.get("limit", 8)),
    "dismiss": lambda lib, p: lib.dismiss(p["a"], p["b"]),
    "graph2": lambda lib, p: lib.graph2(p),
    "build_auto_links": lambda lib, p: lib.build_auto_links(),
    "auto_stale": lambda lib, p: lib.get_meta("auto_signature") != lib.auto_signature(),
}

# Methods that don't change data (everything else marks the backup as out of date).
READ_ONLY = {"auto_stale", "missing_info", "prop_choices", "stats", "get_meta", "get_playlists", "master_union", "songs_needing", "stale_wiki", "song_meta",
             "get_song", "playlists_for_song", "search_songs", "list_tags", "filter_ids", "facets", "query",
             "lyric_lines", "lyric_lines_many", "graph", "albums_missing_year", "playlist_song_ids", "song_names", "source_playlists_of",
             "list_props", "histogram", "suggestions", "graph2"}
