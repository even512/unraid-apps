// Rahmen-Daten jeder angemeldeten Seite: Konto, CSRF-Token, Zaehler fuer das Menue.
import { unreadCount } from '../events.js';

export function buildShell({ db, config }, { user, session }, active) {
  const isAdmin = user.role === 'admin';
  return {
    user,
    csrf: session.csrfToken,
    active,
    isAdmin,
    unread: unreadCount(db, user.id),
    openRequests: isAdmin ? db.get("SELECT COUNT(*) AS n FROM requests WHERE status = 'open'").n : 0,
    tmdb: config.tmdbConfigured,
    // Ansprechperson in Hinweisen („Sag Tim kurz Bescheid“). Ohne eigenen Anzeigenamen steht in display_name der
    // Login-Name; der gehoert nicht auf Seiten anderer Konten, die Hinweise sind dann neutral.
    adminName: db.get("SELECT display_name AS name FROM users WHERE role = 'admin' AND disabled = 0 AND display_name != username COLLATE BINARY ORDER BY id LIMIT 1")?.name ?? '',
  };
}
