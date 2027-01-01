// Startprogramm im Container. Als root: Datenordner an 99:100 (Unraid nobody:users) uebergeben, Rechte
// abgeben und erst dann den Server laden. Ohne root (lokal): direkt starten.
// Braucht als root genau die Capabilities CHOWN, SETUID und SETGID.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { errorCode, log } from './log.js';

export const RUN_UID = 99;
export const RUN_GID = 100;

/**
 * Datenordner samt Inhalt an RUN_UID:RUN_GID geben. Symlinks werden nie verfolgt (nur lchown): Der Inhalt
 * ist fuer die App schreibbar und darf root nicht auf andere Dateien lenken.
 */
export function takeOwnership(dir, fsImpl = fs) {
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (path.resolve(dir) === path.parse(path.resolve(dir)).root || !fsImpl.lstatSync(dir).isDirectory()) {
    throw new Error('DATA_DIR ist kein brauchbarer Ordner');
  }
  // Ohne DAC_OVERRIDE darf root fremde oder gesperrte Ordner nicht lesen: erst an root und u+rwx,
  // am Ende (tiefste zuerst) an die App
  const dirs = [dir];
  for (let i = 0; i < dirs.length; i += 1) {
    const current = dirs[i];
    fsImpl.lchownSync(current, 0, 0);
    fsImpl.chmodSync(current, current === dir ? 0o700 : (fsImpl.lstatSync(current).mode & 0o7777) | 0o700);
    for (const entry of fsImpl.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) dirs.push(full);
      else fsImpl.lchownSync(full, RUN_UID, RUN_GID);
    }
  }
  for (let i = dirs.length - 1; i >= 0; i -= 1) fsImpl.lchownSync(dirs[i], RUN_UID, RUN_GID);
}

/** Alle Threads pruefen: Benutzer und Gruppen gewechselt, keine nutzbaren Capabilities, NoNewPrivs. */
export function assertUnprivileged(fsImpl = fs) {
  const wanted = [
    new RegExp(`^Uid:(\\s+${RUN_UID}){4}$`, 'm'),
    new RegExp(`^Gid:(\\s+${RUN_GID}){4}$`, 'm'),
    new RegExp(`^Groups:[ \\t]*${RUN_GID}[ \\t]*$`, 'm'),
    /^CapPrm:\s+0+$/m,
    /^CapEff:\s+0+$/m,
    /^CapAmb:\s+0+$/m,
    /^NoNewPrivs:\s+1$/m, // setzt das Template (--security-opt=no-new-privileges)
  ];
  for (const tid of fsImpl.readdirSync('/proc/self/task')) {
    const status = fsImpl.readFileSync(`/proc/self/task/${tid}/status`, 'utf8');
    if (!wanted.every((re) => re.test(status))) {
      throw new Error(`Thread ${tid} hat noch Rechte oder no-new-privileges fehlt`);
    }
  }
}

export async function main({ proc = process, env = process.env, fsImpl = fs, load = () => import('./server.js') } = {}) {
  proc.umask(0o077); // Auch was die Bruecke anlegt, liest nur der eigene Benutzer
  if (proc.getuid?.() === 0) {
    const { dataDir } = loadConfig(env);
    try {
      takeOwnership(dataDir, fsImpl);
      // Reihenfolge zwingend: Gruppen brauchen noch root
      proc.setgroups([RUN_GID]);
      proc.setgid(RUN_GID);
      proc.setuid(RUN_UID); // Wechsel von 0 weg: der Kernel leert dabei die Capabilities
      assertUnprivileged(fsImpl);
    } catch (err) {
      log.error(
        'Start abgebrochen: Rechte konnten nicht eingerichtet werden (noetig: --security-opt=no-new-privileges, --cap-add=CHOWN, SETUID, SETGID)',
        { code: errorCode(err) },
      );
      proc.exitCode = 1;
      return;
    }
    log.info('Laeuft ohne root-Rechte', { uid: RUN_UID, gid: RUN_GID });
  }
  const { start } = await load();
  await start(env);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(fs.realpathSync(entry)).href) {
  main().catch((err) => {
    log.error('Start fehlgeschlagen', { code: errorCode(err) });
    process.exit(1);
  });
}
