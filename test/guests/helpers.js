// Helpers for the guests test suites: invite guests through /api/guests/invites (type, org, expiry) and accept.
const { Client, me } = require('../core/helpers');

async function inviteGuest(inviter, { type = 'multi', channelIds, orgId, company, expiresAt, name, email, password = 'clave-cliente-1', uses = 'single' }) {
  const r = await inviter.post('/api/guests/invites', { type, channelIds, orgId, company, expiresAt, linkExpiresDays: 7, uses });
  if (r.status !== 200) throw new Error(`guest invite ${r.status} ${r.text}`);
  const token = new URL(r.body.url).searchParams.get('invite');
  const c = new Client(inviter.base);
  const a = await c.post(`/api/invites/${token}/accept`, { name, email, password });
  if (a.status !== 200) throw new Error(`accept ${a.status} ${a.text}`);
  c.email = email; c.password = password;
  c.id = (await me(c)).id;
  c.invite = r.body;
  return c;
}

// 1×1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

module.exports = { inviteGuest, PNG };
