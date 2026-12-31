import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

class Element {
  constructor() { this.children = []; this.events = {}; this.value = ''; this.hidden = false; this.textContent = ''; }
  focus() { this.focused = true; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, fn) { this.events[name] = fn; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function setup({ deferAdmin = false, authorized = true, isAdmin = 0, reactionFetch, commentCount = 0, storage = new Map(), total = 42, ownerKey = "", deferMine = false, admin = true, adminAccount = false, mine = 0, manageFetch } = {}) {
  const nodes = new Map();
  const get = id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); };
  let callback, release, adminRequests = 0;
  const mineAuth = [], assigned = [];
  const publicItem = { mine, comment_count: commentCount, is_admin: isAdmin, id: 'public', type: 'cheer', nickname: '독자', message: '<img src=x onerror=alert(1)>', created_at: '2026-10-05T00:00:00Z' };
  const privateItem = { ...publicItem, id: 'private', message: '비공개 내용', visibility: 'private' };
  const fetch = async (url, options) => {
    if (/\/api\/feedback\/public\//.test(url)) return reactionFetch(url, options);
    if (['PATCH', 'DELETE'].includes(options.method)) return manageFetch(url, options);
    if (url.includes('/api/feedback/mine')) {
      assert.equal(options.headers['X-Feedback-Owner'], ownerKey || undefined);
      if (admin) assert.equal(options.headers.Authorization, undefined);
      else mineAuth.push(options.headers.Authorization);
      if (!admin && options.headers.Authorization && !authorized) return { ok: false, status: 401, json: async () => ({ error: 'Google 로그인이 만료되었습니다.' }) };
      if (deferMine) await new Promise(resolve => { release = resolve; });
      return { ok: true, json: async () => ({ items: [privateItem], hasMore: false, total, ...(adminAccount && options.headers.Authorization ? { admin: true } : {}) }) };
    }
    if (options.headers.Authorization) assert.equal(options.headers['X-Feedback-Owner'], undefined); // admin listings never carry the browser key
    if (options.headers.Authorization) {
      if (!authorized) return { ok: false, status: 401, json: async () => ({ error: '관리자가 아닙니다.' }) };
      adminRequests++;
      if (deferAdmin && adminRequests === 2) await new Promise(resolve => { release = resolve; });
      return { ok: true, json: async () => ({ items: [privateItem], hasMore: false }) };
    }
    return { ok: true, json: async () => ({ items: [publicItem], hasMore: false, total }) };
  };
  const head = { append: script => script.onload() };
  const google = { accounts: { id: { initialize: options => { callback = options.callback; }, renderButton() {}, disableAutoSelect() {} } } };
  const timers = [];
  const sessionStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  const context = vm.createContext({ FeedbackOwner: { headers: () => ownerKey ? { 'X-Feedback-Owner': ownerKey } : {} }, atob, sessionStorage, location: { assign: url => assigned.push(url) }, document: { getElementById: get, createElement: () => new Element(), head }, fetch, google, crypto, URL, URLSearchParams, AbortSignal, setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; }, clearTimeout() {} });
  vm.runInContext(readFileSync(new URL('../../js/feedback-inbox.js', import.meta.url), 'utf8'), context);
  const sessions = [];
  context.FeedbackInbox.start({ endpoint: 'https://feedback.example/api/feedback', googleClientId: 'client' }, { books: [] }, { admin, onSession: (...args) => sessions.push(args) });
  await tick();
  get('admin-login').open = true;
  get('admin-login').events.toggle();
  return { get, mineAuth, sessions, assigned, api: context.FeedbackInbox, signIn: (credential = 'signed-token') => callback({ credential }), release: () => release?.(), storage, timers };
}

test('reader messages are literal text, and a rejected Google account never enters admin mode', async () => {
  const { get, signIn } = await setup({ authorized: false });
  const message = get('inbox-list').children[0].children[1];
  assert.equal(message.textContent, '<img src=x onerror=alert(1)>');
  assert.equal(message.children.length, 0);
  await signIn();
  assert.equal(get('admin-status').textContent, '관리자가 아닙니다.');
  assert.equal(get('inbox-list').children[0].children[1].textContent, '<img src=x onerror=alert(1)>');
});

test('logging out discards an in-flight private response and replaces private DOM content', async () => {
  const { get, signIn, release } = await setup({ deferAdmin: true });
  const pending = signIn();
  await tick();
  assert.equal(get('admin-login').hidden, true);
  get('admin-logout').events.click();
  await tick();
  release(); await pending;
  assert.equal(get('admin-login').hidden, false);
  assert.equal(get('admin-session').hidden, true);
  assert.ok(get('inbox-list').children.every(card => card.children[1].textContent !== '비공개 내용'));
});

test('likes toggle with the same visitor ID and recover from a failed request', async () => {
  const requests = [];
  let fail = false;
  const { get } = await setup({ reactionFetch: async (url, options) => {
    requests.push({ url, ...options });
    if (fail) throw new TypeError('연결 실패');
    return { ok: true, json: async () => ({ count: options.method === 'PUT' ? 1 : 0, liked: options.method === 'PUT' }) };
  } });
  const area = get('inbox-list').children[0].children[2];
  const like = area.children[0];
  assert.equal(like['aria-pressed'], 'false');
  await like.events.click();
  assert.equal(like['aria-pressed'], 'true'); assert.equal(like['aria-label'], '좋아요 1개');
  fail = true; await like.events.click();
  assert.equal(like['aria-pressed'], 'true'); assert.equal(like.disabled, false);
  fail = false; await like.events.click();
  assert.equal(like['aria-pressed'], 'false');
  assert.deepEqual(requests.map(r => r.method), ['PUT', 'DELETE', 'DELETE']);
  assert.equal(new Set(requests.map(r => JSON.parse(r.body).visitorId)).size, 1);
  assert.ok(requests.every(r => !r.headers.Authorization));
});

test('comments load immediately as literal text and failed submissions preserve the draft and ID', async () => {
  const writes = [];
  let fail = true, reads = 0;
  const { get } = await setup({ commentCount: 1, reactionFetch: async (url, options) => {
    if (options.method === 'POST') {
      writes.push(JSON.parse(options.body));
      if (fail) throw new TypeError('연결 실패');
      return { ok: true, json: async () => ({ ok: true }) };
    }
    reads++;
    return { ok: true, json: async () => ({ items: [{ nickname: '<b>독자</b>', message: '<script>unsafe()</script>', created_at: '2026-10-17T00:00:00Z' }], hasMore: false }) };
  } });
  assert.equal(reads, 1);
  const thread = get('inbox-list').children[0].children[2].children[2];
  assert.equal(thread.events.toggle, undefined);
  assert.equal(reads, 1);
  assert.equal(thread.children[1].children[0].children[1].textContent, '<script>unsafe()</script>');
  assert.equal(thread.children[1].children[0].children[1].children.length, 0);
  const compose = thread.children[4];
  assert.equal(compose.className, 'comment-compose');
  assert.equal(compose.children[0]['aria-label'], '댓글 1개 · 댓글 쓰기');
  const form = compose.children[1], message = form.children[1].children[0];
  assert.equal(form.hidden, true);
  compose.children[0].events.click();
  assert.equal(form.hidden, false);
  assert.equal(compose.children[0]['aria-expanded'], 'true');
  assert.equal(message.focused, true);
  message.value = '제 댓글입니다';
  compose.children[0].events.click();
  assert.equal(form.hidden, true);
  assert.equal(message.value, '제 댓글입니다');
  compose.children[0].events.click();
  await form.events.submit({ preventDefault() {} });
  assert.equal(message.value, '제 댓글입니다'); assert.equal(form.children[4].disabled, false);
  fail = false; await form.events.submit({ preventDefault() {} });
  assert.equal(writes[0].id, writes[1].id); assert.equal(message.value, '');
  assert.equal(thread.children[0].textContent, '댓글 2');
  assert.equal(reads, 2);
});


test('comments can be liked and re-sorted, and a failed re-sort keeps the current list', async () => {
  const reads = [], likes = [];
  let fail = false;
  const { get } = await setup({ commentCount: 2, reactionFetch: async (url, options) => {
    if (url.endsWith('/likes')) { likes.push([options.method, new URL(url).pathname]); return { ok: true, json: async () => ({ count: 1, liked: options.method === 'PUT' }) }; }
    const order = new URL(url).searchParams.get('order'); reads.push(order);
    if (fail) throw new TypeError('연결 실패');
    const items = ['old', 'new'].map(id => ({ id, message: id, google: 1, created_at: '2026-10-17T00:00:00Z' }));
    return { ok: true, json: async () => ({ items: order === 'asc' ? items : items.reverse(), hasMore: false }) };
  } });
  const thread = get('inbox-list').children[0].children[2].children[2];
  const rows = () => thread.children[1].children.map(row => row.children[1].textContent);
  const sort = thread.children[4].children[2];
  assert.equal(sort.hidden, false); assert.equal(sort.textContent, '최신순 ↓');
  assert.deepEqual(rows(), ['new', 'old']);
  await sort.events.click();
  assert.deepEqual(rows(), ['old', 'new']); assert.equal(sort.textContent, '오래된순 ↑');
  fail = true; await sort.events.click();
  assert.deepEqual(rows(), ['old', 'new']); assert.equal(sort.textContent, '오래된순 ↑');
  fail = false; await sort.events.click();
  assert.deepEqual(rows(), ['new', 'old']);
  assert.deepEqual(reads, ['desc', 'asc', 'desc', 'desc']);
  const like = thread.children[1].children[0].children[3];
  assert.equal(like['aria-label'], '댓글 좋아요 0개'); assert.equal(like.children[2].textContent, '');
  await like.events.click();
  assert.deepEqual(likes, [['PUT', '/api/feedback/public/comments/new/likes']]);
  assert.equal(like['aria-pressed'], 'true'); assert.equal(like.children[2].textContent, '1');
});

test('verified authors have a distinct badge and credentials clear on logout', async () => {
  const { get, api, signIn } = await setup({ isAdmin: 1 });
  const author = get('inbox-list').children[0].children[0].children[1].children[0];
  assert.equal(author.textContent, '관리자');
  assert.equal(author.className, 'author-admin');
  assert.equal(api.authHeaders().Authorization, undefined);
  await signIn();
  assert.equal(api.authHeaders().Authorization, 'Bearer signed-token');
  get('admin-logout').events.click();
  assert.equal(api.authHeaders().Authorization, undefined);
  const reader = await setup();
  assert.equal(reader.get('inbox-list').children[0].children[0].children[1].children[0].className, undefined);
});

test('relative dates use compact units and retain the full timestamp tooltip', () => {
  const now = Date.parse('2026-10-17T12:00:00Z');
  class FixedDate extends Date { static now() { return now; } }
  const context = vm.createContext({ Date: FixedDate, document: { createElement: () => new Element() } });
  vm.runInContext(readFileSync(new URL('../../js/feedback-inbox.js', import.meta.url), 'utf8'), context);
  for (const [seconds, expected] of [[0, '방금'], [60, '1분전'], [3600, '1시간전'], [86400, '1일전'], [2592000, '1달전'], [31536000, '1년전']]) {
    const value = new Date(now - seconds * 1000).toISOString();
    const time = context.feedbackTime(value);
    assert.equal(time.textContent, expected);
    assert.equal(time.dateTime, value);
    assert.equal(time.title, new Date(value).toLocaleString('ko-KR'));
  }
});

const credential = exp => `header.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`;

test('navigation restores a stored session only after server verification; logout removes it', async () => {
  const saved = credential(Math.floor(Date.now() / 1000) + 1200);
  const first = await setup();
  await first.signIn(saved);
  assert.equal(first.storage.get('feedback-admin-session'), saved);
  const returned = await setup({ storage: first.storage });
  assert.equal(returned.api.authHeaders().Authorization, `Bearer ${saved}`);
  assert.equal(returned.get('admin-session').hidden, false);
  assert.equal(returned.get('inbox-list').children[0].children[1].textContent, '비공개 내용');
  assert.ok(returned.timers[0].delay > 1190000 && returned.timers[0].delay <= 1200000);
  returned.get('admin-logout').events.click();
  assert.equal(first.storage.has('feedback-admin-session'), false);
  const loggedOut = await setup({ storage: first.storage });
  assert.equal(loggedOut.api.authHeaders().Authorization, undefined);
});

test('public pages never restore an admin session; Google sign-in there is a reader session', async () => {
  const saved = credential(Math.floor(Date.now() / 1000) + 1200);
  const storage = new Map([['feedback-admin-session', saved]]);
  const page = await setup({ storage, admin: false });
  assert.equal(storage.has('feedback-admin-session'), false);
  assert.equal(page.api.authHeaders().Authorization, undefined);
  assert.ok(page.get('inbox-list').children.every(card => card.children[1].textContent !== '비공개 내용'));
  const reader = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 1200, name: '김독자', email: 'reader@example.com' })).toString('base64url')}.signature`;
  await page.signIn(reader);
  assert.equal(page.mineAuth.at(-1), `Bearer ${reader}`);
  assert.equal(storage.get('feedback-reader-session'), reader);
  assert.equal(storage.has('feedback-admin-session'), false);
  assert.equal(page.get('reader-signed-in').hidden, false);
  assert.equal(page.get('reader-name').textContent, '김독자');
  assert.equal(JSON.stringify(page.sessions.at(-1)), JSON.stringify([true, { reader: true, name: '김독자', email: 'reader@example.com' }]));
  // The public board stays public even while signed in; my posts use the Google account.
  page.get('inbox-view').value = 'mine';
  page.get('inbox-view').events.change(); await tick();
  assert.equal(page.mineAuth.at(-1), `Bearer ${reader}`);
  page.get('reader-logout').events.click(); await tick();
  assert.equal(storage.has('feedback-reader-session'), false);
  assert.equal(page.api.authHeaders().Authorization, undefined);
  assert.equal(page.sessions.at(-1)[0], false);
});

test('signing in on the public page with the admin account moves to /admin/ with the session', async () => {
  const reader = credential(Math.floor(Date.now() / 1000) + 1200);
  const storage = new Map();
  const page = await setup({ storage, admin: false, adminAccount: true });
  await page.signIn(reader);
  assert.deepEqual([...page.assigned], ['/admin/']);
  assert.equal(storage.get('feedback-admin-session'), reader);
  assert.equal(storage.has('feedback-reader-session'), false);
  const ordinary = await setup({ admin: false });
  await ordinary.signIn(reader);
  assert.equal(ordinary.assigned.length, 0);
});

test('a rejected reader token is not kept', async () => {
  const reader = credential(Math.floor(Date.now() / 1000) + 1200);
  const storage = new Map([['feedback-reader-session', reader]]);
  const page = await setup({ storage, admin: false, authorized: false });
  assert.equal(storage.has('feedback-reader-session'), false);
  assert.equal(page.api.authHeaders().Authorization, undefined);
});

test('expired, malformed and server-rejected stored tokens cannot restore admin access', async () => {
  for (const saved of ['broken', credential(1), credential(Math.floor(Date.now() / 1000) + 1200)]) {
    const storage = new Map([['feedback-admin-session', saved]]);
    const page = await setup({ storage, authorized: false });
    assert.equal(page.api.authHeaders().Authorization, undefined);
    assert.equal(storage.has('feedback-admin-session'), false);
    assert.ok(page.get('inbox-list').children.every(card => card.children[1].textContent !== '비공개 내용'));
  }
});

test('actual token expiry removes stored credentials and private content', async () => {
  const page = await setup();
  await page.signIn(credential(Math.floor(Date.now() / 1000) + 60));
  page.timers[0].fn();
  await tick();
  assert.equal(page.storage.has('feedback-admin-session'), false);
  assert.equal(page.api.authHeaders().Authorization, undefined);
  assert.ok(page.get('inbox-list').children.every(card => card.children[1].textContent !== '비공개 내용'));
});

test('board reports the aggregate count including private posts, including zero', async () => {
  for (const total of [0, 1234]) {
    const page = await setup({ total });
    assert.equal(page.get('inbox-total').textContent, `전체 ${total.toLocaleString('ko-KR')}개 · 비공개 포함`);
  }
});

test('my posts show private contents with a private thread instead of public reactions, and switching discards a late private response', async () => {
  const page = await setup({ ownerKey: 'a'.repeat(64) });
  page.get('inbox-view').value = 'mine';
  page.get('inbox-view').events.change(); await tick();
  const card = page.get('inbox-list').children[0];
  assert.equal(card.children[1].textContent, '비공개 내용');
  // A private post gets only the author–admin thread, never a public like button.
  assert.equal(card.children.length, 3);
  assert.equal(card.children[2].children.length, 1);
  assert.equal(card.children[2].children[0].className, 'inbox-thread');
  assert.equal(card.children[0].children[1].children[1].textContent, '비공개');
  const late = await setup({ ownerKey: 'a'.repeat(64), deferMine: true });
  late.get('inbox-view').value = 'mine';
  late.get('inbox-view').events.change(); await tick();
  late.get('inbox-view').value = 'public';
  late.get('inbox-view').events.change(); await tick();
  late.release(); await tick();
  assert.ok(late.get('inbox-list').children.every(card => card.children[1].textContent !== '비공개 내용'));
});
test('my posts without a browser key explain why old posts cannot be recovered', async () => {
  const page = await setup();
  page.get('inbox-view').value = 'mine';
  page.get('inbox-view').events.change(); await tick();
  assert.equal(page.get('inbox-list').children.length, 0);
  assert.match(page.get('inbox-status').textContent, /기능 추가 전에/);
});

test('own posts offer edit and a two-step delete; others only see controls as admin', async () => {
  const calls = [];
  const manageFetch = async (url, options) => { calls.push([options.method, url, options.body]); return { ok: true, json: async () => ({ ok: true, edited_at: '2026-11-29T00:00:00Z' }) }; };
  const page = await setup({ admin: false, mine: 1, manageFetch, ownerKey: '3'.repeat(64) });
  const card = page.get('inbox-list').children[0];
  const manage = card.children[0].children.find(child => child.className === 'inbox-manage');
  const [edit, remove] = manage.children;
  assert.equal(edit.textContent, '수정');
  edit.events.click();
  const editor = card.children[1].children[0];
  editor.children[0].value = '고친 내용';
  await editor.children[1].events.click();
  assert.deepEqual(calls[0].slice(0, 2), ['PATCH', 'https://feedback.example/api/feedback/public']);
  assert.equal(JSON.parse(calls[0][2]).message, '고친 내용');
  assert.equal(card.children[1].textContent, '고친 내용');
  await remove.events.click();
  assert.equal(calls.length, 1, 'first click only arms delete');
  assert.equal(remove.textContent, '정말 삭제');
  await remove.events.click();
  assert.equal(calls[1][0], 'DELETE');
  const other = await setup({ admin: false });
  assert.ok(!other.get('inbox-list').children[0].children[0].children.some(child => child.className === 'inbox-manage'));
});

test('a thread starts folded to its first comment and one button opens and closes the rest', async () => {
  const comment = id => ({ id, message: id, created_at: '2026-10-17T00:00:00Z' });
  const open = async (count) => {
    const { get } = await setup({ commentCount: count, reactionFetch: async () => ({ ok: true, json: async () => ({ items: Array.from({ length: count }, (_, i) => comment(`c${i}`)), hasMore: false }) }) });
    const thread = get('inbox-list').children[0].children[2].children[2];
    return { comments: thread.children[1], unfold: thread.children[5] };
  };
  const { comments, unfold } = await open(3);
  assert.equal(comments.className, 'inbox-comments is-folded');
  assert.equal(unfold.textContent, '댓글 2개 더 보기'); assert.equal(unfold.hidden, false);
  unfold.events.click();
  assert.equal(comments.className, 'inbox-comments');
  assert.equal(unfold.textContent, '댓글 접기'); assert.equal(unfold['aria-expanded'], 'true');
  unfold.events.click();
  assert.equal(comments.className, 'inbox-comments is-folded');
  assert.equal((await open(1)).unfold.hidden, true);
});
