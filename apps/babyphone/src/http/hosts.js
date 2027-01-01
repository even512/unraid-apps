// Unter welchen Namen darf die Seite aufgerufen werden? Schuetzt vor DNS-Rebinding: Eine fremde Webseite kann
// ihren eigenen Namen auf unsere Adresse zeigen lassen, steht dann aber mit diesem Namen im Host-Kopf.
import net from 'node:net';

const LOCAL_SUFFIX = /\.(local|lan|home\.arpa|internal|fritz\.box)$/;

export function isAllowedHost(header, extra = []) {
  if (typeof header !== 'string' || !/^[\w.:[\]-]+$/.test(header)) return false;
  let name;
  try {
    name = new URL(`http://${header}`).hostname;
  } catch {
    return false;
  }
  if (net.isIP(name.replace(/^\[|\]$/g, ''))) return true;
  return !name.includes('.') || LOCAL_SUFFIX.test(name) || extra.includes(name);
}
