// Web Push (VAPID) — keys generated once and stored in settings; subscriptions per browser / device.
// Only endpoints of real push services are accepted (the server POSTs to them: no SSRF into the LAN).
// Database access is async; sendTo() does network I/O, so callers fire it without awaiting (void … .catch()).
const webpush = require('web-push');

const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/, /^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /^push\.api\.chrome\.com$/,
];
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

function createPush({ db, util, config }) {
  let keysPromise = null; // Promise of {publicKey, privateKey}: generated / read once (concurrent callers share it)
  let sender = null; // test hook: fn(subscription, payloadString) -> Promise

  function vapid() {
    if (!keysPromise) {
      keysPromise = db.tx(async () => {
        let k = await db.getSetting('push.vapid', null);
        if (!k || !k.publicKey || !k.privateKey) {
          const gen = webpush.generateVAPIDKeys();
          k = { publicKey: gen.publicKey, privateKey: gen.privateKey, createdAt: Date.now() };
          await db.setSetting('push.vapid', k);
        }
        return k;
      });
      keysPromise.catch(() => { keysPromise = null; }); // a failed read is retried next time
    }
    return keysPromise;
  }
  async function subject() {
    if (config.PUBLIC_URL && /^https:\/\//.test(config.PUBLIC_URL)) return config.PUBLIC_URL;
    const owner = await db.get("SELECT email FROM users WHERE role = 'owner' AND is_bot = 0 ORDER BY created_at LIMIT 1");
    return `mailto:${owner && util.isEmail(owner.email) ? owner.email : 'notificaciones@bizmerk.app'}`;
  }

  function validEndpoint(endpoint) {
    try {
      const u = new URL(endpoint);
      return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') && PUSH_HOSTS.some((re) => re.test(u.hostname));
    } catch { return false; }
  }

  async function subscribe(user, sub, userAgent = '', sessionHash = null) {
    if (!util.isObj(sub) || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1000 || !validEndpoint(sub.endpoint)) {
      throw new util.AppError('Este navegador no es compatible con las notificaciones push', { code: 'bad_subscription' });
    }
    const k = util.isObj(sub.keys) ? sub.keys : {};
    const p256dh = String(k.p256dh || ''); const auth = String(k.auth || '');
    if (!B64URL.test(p256dh) || p256dh.length > 200 || !B64URL.test(auth) || auth.length > 100) {
      throw new util.AppError('La suscripción push es inválida', { code: 'bad_subscription' });
    }
    const now = Date.now();
    await db.tx(async () => {
      await db.run(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at, last_ok_at, failures, session_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
          user_agent = excluded.user_agent, failures = 0, session_hash = excluded.session_hash`,
      [util.newId('psh'), user.id, sub.endpoint, p256dh, auth, String(userAgent || '').replace(/\u0000/g, '').slice(0, 200), now, now, sessionHash || null]);
      // A person keeps at most 10 devices; the oldest are dropped.
      const extra = await db.all('SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, id OFFSET 10', [user.id]);
      for (const r of extra) await db.run('DELETE FROM push_subscriptions WHERE id = ?', [r.id]);
    });
    return true;
  }
  async function unsubscribe(user, endpoint) {
    return (await db.run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', [user.id, String(endpoint || '')])).changes > 0;
  }
  // Only devices whose session is still open (logged out / revoked devices get nothing, even if never unsubscribed).
  const LIVE = `user_id = ? AND EXISTS (SELECT 1 FROM sessions s WHERE s.token_hash = push_subscriptions.session_hash
    AND s.user_id = push_subscriptions.user_id)`;
  const count = async (userId) => (await db.get(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE ${LIVE}`, [userId])).n;

  async function sendTo(userId, payload) {
    const subs = await db.all(`SELECT * FROM push_subscriptions WHERE ${LIVE}`, [userId]);
    if (!subs.length) return 0;
    const k = await vapid();
    const subj = sender ? null : await subject();
    const body = JSON.stringify(payload);
    let ok = 0;
    await Promise.all(subs.map(async (s) => {
      const subscription = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
      try {
        if (sender) await sender(subscription, body);
        else {
          await webpush.sendNotification(subscription, body, {
            vapidDetails: { subject: subj, publicKey: k.publicKey, privateKey: k.privateKey },
            TTL: 60 * 60 * 6, urgency: payload.urgency || 'high', timeout: 10000,
            topic: payload.tag ? String(payload.tag).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) : undefined,
          });
        }
        ok++;
        if (db.isOpen) await db.run('UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE id = ?', [Date.now(), s.id]);
      } catch (e) {
        if (!db.isOpen) return;
        const code = e && e.statusCode;
        try {
          if (code === 404 || code === 410 || code === 403) await db.run('DELETE FROM push_subscriptions WHERE id = ?', [s.id]);
          else {
            await db.run('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?', [s.id]);
            await db.run('DELETE FROM push_subscriptions WHERE id = ? AND failures >= 20', [s.id]);
          }
        } catch (x) { if (db.isOpen) console.error('[push] bookkeeping', x && x.message); }
      }
    }));
    return ok;
  }

  return {
    vapid, publicKey: async () => (await vapid()).publicKey, subscribe, unsubscribe, count, sendTo, validEndpoint,
    setSender: (fn) => { sender = fn; },
  };
}

module.exports = { createPush };
