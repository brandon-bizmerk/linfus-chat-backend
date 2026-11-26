// Client-side search fixes (review findings #13 and #15): cached results are refetched when access is revoked, and a
// query change during a pending "load more" never leaves pagination locked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', '..', 'public', 'js', 'features', 'search');
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(DIR, 'visibility.js'), 'utf8')));

// Minimal stand-in for public/js/core/state.js (same subscribe/emit contract).
function fakeState() {
  const subs = [];
  return {
    channels: new Map([['cnv_a', {}], ['cnv_b', {}]]),
    users: new Map([['usr_1', {}], ['usr_2', {}]]),
    subscribe(topics, fn) { const s = { topics, fn }; subs.push(s); return () => subs.splice(subs.indexOf(s), 1); },
    emit(topic) { for (const s of [...subs]) if (s.topics.includes(topic)) s.fn([topic]); },
    get subCount() { return subs.length; },
  };
}

test('#13 revoked channel access triggers a refetch of cached results', async () => {
  const { watchVisibility } = await load();
  const st = fakeState();
  let losses = 0;
  const off = watchVisibility(st, () => losses++);
  st.channels.get('cnv_a').unread = 3; st.emit('channels'); // unread change: no refetch
  st.channels.set('cnv_c', {}); st.emit('channels'); // new channel: no refetch
  assert.strictEqual(losses, 0);
  st.channels.delete('cnv_b'); st.emit('channels'); // removed from a private channel
  assert.strictEqual(losses, 1);
  st.users.delete('usr_2'); st.emit('users'); // person no longer visible to a guest
  assert.strictEqual(losses, 2);
  off();
  assert.strictEqual(st.subCount, 0);
  st.channels.delete('cnv_a'); st.emit('channels');
  assert.strictEqual(losses, 2, 'unsubscribed watcher stays quiet');
});

test('#15 changing the query during a pending page does not lock "load more"', async () => {
  const { createPager } = await load();
  const p = createPager();
  const old = p.begin();
  assert.ok(old && p.loading);
  assert.strictEqual(p.begin(), null, 'no double page loads');
  p.reset(); // user typed a new query / changed tab while the page was in flight
  assert.strictEqual(p.loading, false);
  const cur = p.begin();
  assert.ok(cur, 'pagination available for the new query');
  assert.strictEqual(p.end(old), false, 'stale page is dropped');
  assert.strictEqual(p.loading, true, 'stale completion does not clear the current page');
  assert.strictEqual(p.end(cur), true);
  assert.strictEqual(p.loading, false);
  assert.ok(p.begin(), 'still usable afterwards');
});

test('#13/#15 search views are wired to the visibility watcher and the pager', () => {
  const src = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');
  for (const f of ['results.js', 'directory.js']) {
    const s = src(f);
    assert.match(s, /watchVisibility\(state,/, `${f} refetches on revoked access`);
    assert.match(s, /pager\.reset\(\)/, `${f} resets pagination on new queries`);
    assert.doesNotMatch(s, /loadingMore/, `${f} has no unscoped loading flag`);
  }
  assert.match(src('switcher.js'), /state\.subscribe\(\['channels', 'users'\]/, 'open switcher rebuilds its list');
});
