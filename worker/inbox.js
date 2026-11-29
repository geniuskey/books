import { ownerHash } from './ownership.js';
import { verifyAdminToken, verifyGoogleToken, isAdminAccount } from './auth.js';
import { mineColumn } from './manage.js';

export async function inbox(request, env, headers) {
  const url = new URL(request.url);
  const mine = url.pathname === '/api/feedback/mine';
  const admin = url.pathname.startsWith('/api/admin/');
  const reply = (status, data) => new Response(JSON.stringify(data), { status, headers });
  let adminSub = null;
  if (admin) {
    if (!env.GOOGLE_CLIENT_ID) return reply(503, { error: '관리자 로그인을 준비 중입니다.' });
    const token = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/)?.[1];
    if (!token || token.length > 8192) return reply(401, { error: '관리자 Google 로그인이 필요합니다.' });
    try { adminSub = (await verifyAdminToken(token, env.GOOGLE_CLIENT_ID)).sub; }
    catch { return reply(401, { error: '관리자 계정으로 다시 로그인해 주세요.' }); }
  }
  try {
    if (request.method === 'GET' && ['/api/feedback/public', '/api/feedback/mine', '/api/admin/feedback'].includes(url.pathname)) {
      const type = url.searchParams.get('type') || '';
      const page = url.searchParams.get('page') || '0';
      const scope = admin ? url.searchParams.get('scope') || 'all' : 'public';
      const visitorId = url.searchParams.get('visitorId') || '';
      if (visitorId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(visitorId)) return reply(400, { error: '브라우저 식별 정보를 확인해 주세요.' });
      if ((type && !['error', 'request', 'cheer'].includes(type)) || !/^\d{1,5}$/.test(page) || !['all', 'public', 'private'].includes(scope)) {
        return reply(400, { error: '검색 조건을 확인해 주세요.' });
      }
      let owner, sub, adminAccount = false;
      if (mine) {
        // A Google sign-in finds posts from every device; the browser key finds anonymous ones.
        const bearer = request.headers.get('Authorization');
        if (bearer !== null) {
          const token = bearer.match(/^Bearer ([^\s]+)$/)?.[1];
          if (!env.GOOGLE_CLIENT_ID || !token || token.length > 8192) return reply(401, { error: 'Google 로그인이 만료되었습니다. 다시 로그인해 주세요.' });
          try { const payload = await verifyGoogleToken(token, env.GOOGLE_CLIENT_ID); sub = payload.sub; adminAccount = isAdminAccount(payload); }
          catch { return reply(401, { error: 'Google 로그인이 만료되었습니다. 다시 로그인해 주세요.' }); }
        }
        try { owner = await ownerHash(request); } catch {}
        if (!owner && !sub) return reply(401, { error: '이 브라우저의 내 글 확인 정보가 없습니다.' });
      } else if (!admin) {
        // Optional on the public board, only to mark the reader's own posts as editable; bad credentials are ignored.
        try { owner = await ownerHash(request); } catch {}
        const bearer = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/)?.[1];
        if (bearer && env.GOOGLE_CLIENT_ID && bearer.length <= 8192) {
          try { sub = (await verifyGoogleToken(bearer, env.GOOGLE_CLIENT_ID)).sub; } catch {}
        }
      } else sub = adminSub;
      const mineCondition = owner && sub ? '(owner_hash = ? OR author_sub = ?)' : owner ? 'owner_hash = ?' : 'author_sub = ?';
      const conditions = mine ? [mineCondition] : admin ? [] : ["visibility = 'public'"];
      if (admin && ['public', 'private'].includes(scope)) conditions.push(`visibility = '${scope}'`);
      const args = mine ? [owner, sub].filter(Boolean) : [];
      if (type) { conditions.push('type = ?'); args.push(type); }
      const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      // Public rows intentionally omit page URLs, private state and moderation data.
      const columns = admin ? 'id, type, nickname, message, book_id, page_url, visibility, created_at, email' : mine ? 'id, type, nickname, message, book_id, visibility, created_at' : 'id, type, nickname, message, book_id, created_at';
      const counts = `, edited_at, is_admin, author_sub IS NOT NULL AS google, ${mineColumn('feedback')}, `
        + '(SELECT COUNT(*) FROM feedback_likes WHERE feedback_id = feedback.id) AS like_count, (SELECT COUNT(*) FROM feedback_comments WHERE feedback_id = feedback.id) AS comment_count, EXISTS(SELECT 1 FROM feedback_likes WHERE feedback_id = feedback.id AND visitor_id = ?) AS liked';
      const { results } = await env.DB.prepare(`SELECT ${columns}${counts} FROM feedback${where} ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET ?`).bind(sub ?? null, owner ?? null, visitorId, ...args, Number(page) * 20).all();
      // Only the aggregate includes private posts; their contents remain authenticated.
      const { results: totals } = await env.DB.prepare('SELECT COUNT(*) AS total FROM feedback').bind().all();
      // Tells only the token holder that their own account manages the board.
      return reply(200, { ok: true, total: totals[0].total, items: results.slice(0, 20), hasMore: results.length > 20, ...(adminAccount ? { admin: true } : {}) });
    }
    return reply(405, { error: '지원하지 않는 요청입니다.' });
  } catch { return reply(503, { error: '글을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' }); }
}
