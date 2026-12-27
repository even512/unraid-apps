// SQLite (node:sqlite): oeffnen, Migrationen, Statement-Cache, Transaktionen, Sicherung.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Migrationen in aufsteigender Reihenfolge. Neue Schemaaenderungen NUR als neue Migration
 * anhaengen, nie eine bestehende aendern. Zeiten sind Unix-Sekunden (INTEGER).
 */
const MIGRATIONS = [
  {
    version: 1,
    up(db) {
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY,
          username TEXT NOT NULL COLLATE NOCASE UNIQUE,
          display_name TEXT NOT NULL DEFAULT '',
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
          must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
          disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
          last_login_at INTEGER
        ) STRICT;

        -- id_hash = SHA-256 der Session-ID; die Klartext-ID liegt nur im Cookie
        CREATE TABLE sessions (
          id_hash TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          csrf_token TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
          expires_at INTEGER NOT NULL,
          absolute_expires_at INTEGER NOT NULL,
          user_agent TEXT NOT NULL DEFAULT ''
        ) STRICT;
        CREATE INDEX sessions_user_idx ON sessions(user_id);
        CREATE INDEX sessions_expires_idx ON sessions(expires_at);

        CREATE TABLE shows (
          id INTEGER PRIMARY KEY,
          tvmaze_id INTEGER UNIQUE,
          plex_rating_key TEXT UNIQUE,
          plex_guid TEXT,
          tvdb_id INTEGER,
          imdb_id TEXT,
          tmdb_id INTEGER,
          title TEXT NOT NULL,
          title_de TEXT,
          summary TEXT,
          summary_de TEXT,
          premiered TEXT,
          status TEXT,
          language TEXT,
          network TEXT,
          poster_url TEXT,
          poster_url_de TEXT,
          in_plex INTEGER NOT NULL DEFAULT 0 CHECK (in_plex IN (0, 1)),
          match_state TEXT NOT NULL DEFAULT 'pending' CHECK (match_state IN ('pending', 'matched', 'unmatched')),
          baseline_done INTEGER NOT NULL DEFAULT 0 CHECK (baseline_done IN (0, 1)),
          tvmaze_updated INTEGER,
          fetched_at INTEGER,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        ) STRICT;
        CREATE INDEX shows_tvdb_idx ON shows(tvdb_id);
        CREATE INDEX shows_imdb_idx ON shows(imdb_id);
        CREATE INDEX shows_tmdb_idx ON shows(tmdb_id);
        CREATE INDEX shows_in_plex_idx ON shows(in_plex);

        CREATE TABLE seasons (
          id INTEGER PRIMARY KEY,
          show_id INTEGER NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
          number INTEGER NOT NULL,
          tvmaze_season_id INTEGER,
          premiere_date TEXT,
          end_date TEXT,
          episode_order INTEGER,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          UNIQUE (show_id, number)
        ) STRICT;

        CREATE TABLE episodes (
          id INTEGER PRIMARY KEY,
          show_id INTEGER NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
          tvmaze_id INTEGER NOT NULL UNIQUE,
          season INTEGER NOT NULL,
          number INTEGER,
          name TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL DEFAULT 'regular',
          airdate TEXT,
          airtime TEXT NOT NULL DEFAULT '',
          airstamp TEXT,
          release_at INTEGER,
          runtime INTEGER,
          image_url TEXT
        ) STRICT;
        CREATE INDEX episodes_show_idx ON episodes(show_id, season, number);
        CREATE INDEX episodes_release_idx ON episodes(release_at);

        -- gemeinsame Watchlist des Haushalts: eine Zeile je Serie
        CREATE TABLE watchlist (
          show_id INTEGER PRIMARY KEY REFERENCES shows(id) ON DELETE CASCADE,
          added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          added_at INTEGER NOT NULL DEFAULT (unixepoch())
        ) STRICT;

        -- status: open (offen), obtained (besorgt), rejected (abgelehnt), in_plex
        CREATE TABLE requests (
          id INTEGER PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          show_id INTEGER REFERENCES shows(id) ON DELETE SET NULL,
          tvmaze_id INTEGER,
          tmdb_id INTEGER,
          title TEXT NOT NULL,
          year INTEGER,
          poster_url TEXT,
          overview TEXT,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'obtained', 'rejected', 'in_plex')),
          admin_note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        ) STRICT;
        CREATE INDEX requests_user_idx ON requests(user_id);
        CREATE INDEX requests_status_idx ON requests(status);
        -- je Serie nur eine laufende Anfrage
        CREATE UNIQUE INDEX requests_active_tvmaze_uq ON requests(tvmaze_id)
          WHERE tvmaze_id IS NOT NULL AND status IN ('open', 'obtained');

        -- kind z. B. episode_aired, season_announced, premiere_date, request_new,
        -- request_status, request_in_plex. recipient_user_id NULL = alle Konten.
        -- Dedup: derselbe (kind, dedup_key) kann nur einmal gespeichert werden.
        CREATE TABLE events (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL,
          dedup_key TEXT NOT NULL,
          show_id INTEGER REFERENCES shows(id) ON DELETE CASCADE,
          request_id INTEGER REFERENCES requests(id) ON DELETE CASCADE,
          recipient_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          data TEXT NOT NULL DEFAULT '{}',
          event_at INTEGER,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          pushed_at INTEGER,
          UNIQUE (kind, dedup_key)
        ) STRICT;
        CREATE INDEX events_created_idx ON events(created_at DESC, id DESC);
        CREATE INDEX events_show_idx ON events(show_id);
        CREATE INDEX events_recipient_idx ON events(recipient_user_id);

        CREATE TABLE event_reads (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          read_at INTEGER NOT NULL DEFAULT (unixepoch()),
          PRIMARY KEY (user_id, event_id)
        ) STRICT;

        CREATE TABLE push_subscriptions (
          id INTEGER PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          user_agent TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          last_success_at INTEGER,
          failures INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX push_subscriptions_user_idx ON push_subscriptions(user_id);
      `);
    },
  },
  {
    version: 2,
    up(db) {
      db.exec(`
        -- Login-Bremse: key_hash = SHA-256 ueber Konto+IP bzw. IP (kein Klartext)
        CREATE TABLE login_attempts (
          key_hash TEXT PRIMARY KEY,
          fail_count INTEGER NOT NULL DEFAULT 0,
          last_fail_at INTEGER NOT NULL,
          locked_until INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX login_attempts_last_idx ON login_attempts(last_fail_at);
      `);
    },
  },
  {
    version: 3,
    up(db) {
      db.exec(`
        -- Plex-Erscheinungsjahr (Rueckfall-Zuordnung per Titelsuche) und letzter Zuordnungsversuch
        ALTER TABLE shows ADD COLUMN plex_year INTEGER;
        ALTER TABLE shows ADD COLUMN match_checked_at INTEGER;
      `);
    },
  },
  {
    version: 4,
    up(db) {
      db.exec(`
        -- Erkennung: Zeitpunkt, ab dem eine Folge als gemeldet gilt (auch still bei der Grundaufnahme).
        -- NULL = noch nicht gemeldet. Bleibt beim erneuten Speichern der Folge erhalten.
        ALTER TABLE episodes ADD COLUMN notified_at INTEGER;
        CREATE INDEX episodes_pending_idx ON episodes(show_id, release_at) WHERE notified_at IS NULL;
        CREATE INDEX events_pending_push_idx ON events(id) WHERE pushed_at IS NULL;
      `);
    },
  },
  {
    version: 5,
    up(db) {
      db.exec(`
        -- Zustellstand je Ereignis und Geraet, nur solange das Ereignis offen ist (events.pushed_at NULL)
        CREATE TABLE push_deliveries (
          event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          subscription_id INTEGER NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (event_id, subscription_id)
        ) STRICT;
        CREATE INDEX push_deliveries_subscription_idx ON push_deliveries(subscription_id);
        -- Wartezeit (z. B. Retry-After) gilt fuer das ganze Geraet
        ALTER TABLE push_subscriptions ADD COLUMN paused_until INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 6,
    up(db) {
      db.exec(`
        -- Sitzung, die das Abo zuletzt angemeldet hat (wie sessions.id_hash). Bewusst kein Fremdschluessel:
        -- laeuft die Sitzung nur ab, bleibt das Abo bestehen; nur Logout und Passwortwechsel loeschen es.
        ALTER TABLE push_subscriptions ADD COLUMN session_hash TEXT;
        CREATE INDEX push_subscriptions_session_idx ON push_subscriptions(session_hash);
      `);
    },
  },
  {
    version: 7,
    up(db) {
      db.exec(`
        -- Verknuepftes Plex-Home-Profil je Konto (ID von plex.tv, Anzeigename). Tokens liegen nie in der DB.
        ALTER TABLE users ADD COLUMN plex_home_user_id TEXT;
        ALTER TABLE users ADD COLUMN plex_home_title TEXT;
        -- Genres als JSON-Liste: TVmaze (englisch) und TMDB (deutsch)
        ALTER TABLE shows ADD COLUMN genres TEXT;
        ALTER TABLE shows ADD COLUMN genres_de TEXT;

        -- Gesehen-Stand je Konto, roh aus Plex (Staffel/Folge/Datum); Anzeige ordnet ueber show_id+season+number zu.
        -- Wird je Konto nur nach einem vollstaendigen Abgleich komplett ersetzt.
        CREATE TABLE watched (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          show_id INTEGER NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
          season INTEGER NOT NULL,
          number INTEGER NOT NULL,
          airdate TEXT,
          viewed_at INTEGER,
          PRIMARY KEY (user_id, show_id, season, number)
        ) STRICT;
        CREATE INDEX watched_show_idx ON watched(show_id);

        -- synced_at = letzter vollstaendiger Abgleich, error = letzter Fehler (NULL = in Ordnung)
        CREATE TABLE watched_sync (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          synced_at INTEGER,
          error TEXT
        ) STRICT;
      `);
    },
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export class Db {
  #stmts = new Map();
  #depth = 0;

  constructor(conn) {
    this.conn = conn;
  }

  /** Vorbereitetes Statement (gecacht je SQL-Text). Werte immer als Parameter binden. */
  stmt(sql) {
    let s = this.#stmts.get(sql);
    if (!s) {
      s = this.conn.prepare(sql);
      this.#stmts.set(sql, s);
    }
    return s;
  }

  run(sql, ...params) {
    return this.stmt(sql).run(...params);
  }

  get(sql, ...params) {
    return this.stmt(sql).get(...params);
  }

  all(sql, ...params) {
    return this.stmt(sql).all(...params);
  }

  /** Nur fuer feste SQL-Texte (DDL, PRAGMA), nie mit Eingabewerten. */
  exec(sql) {
    this.conn.exec(sql);
  }

  /** Synchrone Transaktion; verschachtelt ueber SAVEPOINT. Async-Funktionen sind verboten. */
  transaction(fn) {
    const nested = this.#depth > 0;
    const name = `sp_${this.#depth}`;
    this.conn.exec(nested ? `SAVEPOINT ${name}` : 'BEGIN IMMEDIATE');
    const rollback = () => {
      try {
        if (nested) this.conn.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
        else this.conn.exec('ROLLBACK');
      } catch {
        // Verbindung bereits zurueckgesetzt
      }
    };
    this.#depth += 1;
    let result;
    try {
      result = fn(this);
      if (result && typeof result.then === 'function') {
        throw new TypeError('transaction() erwartet eine synchrone Funktion');
      }
    } catch (err) {
      this.#depth -= 1;
      rollback();
      throw err;
    }
    // Tiefe genau einmal verringern, auch wenn COMMIT/RELEASE scheitert
    this.#depth -= 1;
    try {
      this.conn.exec(nested ? `RELEASE ${name}` : 'COMMIT');
    } catch (err) {
      rollback();
      throw err;
    }
    return result;
  }

  getMeta(key) {
    return this.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
  }

  setMeta(key, value) {
    this.run(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      String(value),
    );
  }

  get isOpen() {
    return this.conn.isOpen;
  }

  close() {
    this.#stmts.clear();
    if (this.conn.isOpen) this.conn.close();
  }
}

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
  const current = Number(db.getMeta('schema_version') ?? 0);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Datenbank hat Schema-Version ${current}, dieses Programm kennt nur ${SCHEMA_VERSION}. Bitte neuere Programmversion verwenden.`,
    );
  }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.transaction((d) => {
      m.up(d);
      d.setMeta('schema_version', m.version);
    });
  }
  return SCHEMA_VERSION;
}

/** Datenbank oeffnen (Datei oder ':memory:'), PRAGMAs setzen, migrieren. */
export function openDatabase(file) {
  const isMemory = file === ':memory:';
  if (!isMemory) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const conn = new DatabaseSync(file);
  const db = new Db(conn);
  try {
    // DELETE statt WAL: sicherer auf dem Unraid-Share (FUSE)
    conn.exec('PRAGMA journal_mode = DELETE');
    conn.exec('PRAGMA foreign_keys = ON');
    conn.exec('PRAGMA busy_timeout = 5000');
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  if (!isMemory) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Dateisystem ohne Rechte (z. B. Windows): ignorieren
    }
  }
  return db;
}

const BACKUP_RE = /^backup-\d{4}-\d{2}-\d{2}\.sqlite$/;

/**
 * Konsistente Sicherung per VACUUM INTO nach <backupDir>/backup-YYYY-MM-DD.sqlite (UTC-Datum),
 * danach rotieren (die neuesten `keep` bleiben). Eine bereits vorhandene Tagesdatei wird ersetzt.
 * @returns {{file: string, removed: string[]}}
 */
export function backupDatabase(db, backupDir, { keep = 7, now = new Date() } = {}) {
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const day = now.toISOString().slice(0, 10);
  const target = path.join(backupDir, `backup-${day}.sqlite`);
  const tmp = `${target}.tmp`;
  fs.rmSync(tmp, { force: true });
  db.conn.prepare('VACUUM INTO ?').run(tmp);
  fs.rmSync(target, { force: true });
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // ignorieren
  }
  const files = fs.readdirSync(backupDir).filter((f) => BACKUP_RE.test(f)).sort().reverse();
  const removed = files.slice(Math.max(1, keep));
  for (const f of removed) fs.rmSync(path.join(backupDir, f), { force: true });
  return { file: target, removed };
}
