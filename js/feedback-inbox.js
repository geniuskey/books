// Build links with DOM nodes so submitted HTML remains plain text.
function appendFeedbackLinks(element, text) {
  const pattern = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    let label = match[0].replace(/[.,!?;:。！？、]+$/, '');
    // Keep balanced parentheses in URLs, but leave surrounding punctuation outside.
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      while (label.endsWith(close) && label.split(close).length > label.split(open).length) label = label.slice(0, -1);
    }
    let url;
    try { url = new URL(/^www\./i.test(label) ? `https://${label}` : label); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) continue;
    element.append(text.slice(offset, match.index));
    const link = document.createElement('a');
    link.href = url.href;
    link.textContent = label;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    element.append(link);
    offset = match.index + label.length;
  }
  if (offset === 0) element.textContent = text;
  else element.append(text.slice(offset));
}

function feedbackTime(value) {
  const date = new Date(value);
  const time = document.createElement('time');
  time.dateTime = value;
  time.title = date.toLocaleString('ko-KR');
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  const units = [[31536000, '년'], [2592000, '달'], [86400, '일'], [3600, '시간'], [60, '분']];
  const unit = units.find(([size]) => seconds >= size);
  time.textContent = unit ? `${Math.floor(seconds / unit[0])}${unit[1]} 전` : '방금';
  return time;
}

/* Public and authenticated inbox on the same feedback page. Admin credentials exist only on /admin/; readers may sign in with Google on the public page. Both survive reloads of that tab until Google token expiry. */
globalThis.FeedbackInbox = (() => {
  let refresh = () => {};
  let authHeaders = () => ({});
  function start(config, catalog, { admin = false, onUnavailable = () => {}, onSession = () => {} } = {}) {
    const $ = (id) => document.getElementById(id);
    const base = new URL(config.endpoint).origin;
    const books = new Map([...catalog.books, ...(catalog.sisterBooks || [])].map((book) => [book.id, book]));
    const types = { error: '오류 제보', request: '의견·건의', cheer: '응원' };
    let visitorId;
    try { visitorId = localStorage.getItem('feedback-visitor'); } catch {}
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(visitorId || '')) {
      visitorId = crypto.randomUUID();
      try { localStorage.setItem('feedback-visitor', visitorId); } catch {}
    }
    let token = '', page = 0, generation = 0, expiryTimer, signingIn = false, authGeneration = 0;
    authHeaders = () => token ? { Authorization: `Bearer ${token}` } : {};
    const list = $('inbox-list');
    const status = $('inbox-status');
    const login = $('admin-login');
    const scope = $('inbox-scope');
    const sessionKey = admin ? 'feedback-admin-session' : 'feedback-reader-session';
    const authStatus = () => $(admin ? 'admin-status' : 'reader-status');
    const verifyPath = admin ? '/api/admin/feedback?page=0' : '/api/feedback/mine?page=0';
    function claims(credential) {
      try {
        const json = atob(credential.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
        return JSON.parse(decodeURIComponent(Array.from(json, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join('')));
      } catch { return {}; }
    }
    const expiry = (credential) => { const { exp } = claims(credential); return Number.isFinite(exp) ? exp * 1000 : 0; };
    function remember(credential) {
      token = credential;
      try { sessionStorage.setItem(sessionKey, credential); } catch {}
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(() => {
        session(false); refresh();
        authStatus().textContent = '로그인 유효기간이 끝났습니다. 다시 로그인해 주세요.';
      }, Math.max(0, expiry(credential) - Date.now()));
      session(true);
    }
    function session(active) {
      if (!admin) {
        const { name = '', email = '' } = active ? claims(token) : {};
        onSession(active, { reader: true, name: String(name).slice(0, 40), email: String(email) });
        $('reader-signed-in').hidden = !active;
        $('reader-signin').hidden = active;
        $('reader-name').textContent = name || email;
        if (active) $('reader-status').textContent = '';
        if (!active) { token = ''; clearTimeout(expiryTimer); try { sessionStorage.removeItem(sessionKey); } catch {} }
        return;
      }
      onSession(active);
      $('admin-session').hidden = !active;
      $('inbox-scope-label').hidden = !active || $('inbox-view').value === 'mine';
      login.hidden = active;
      if (!active) {
        token = ''; scope.value = 'all'; clearTimeout(expiryTimer);
        try { sessionStorage.removeItem(sessionKey); } catch {}
      }
    }
    async function api(path, options = {}, credential = token) {
      const response = await fetch(base + path, {
        ...options, credentials: 'omit', signal: AbortSignal.timeout(15000),
        headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...options.headers },
      });
      const result = await response.json();
      if (!response.ok) { const error = new Error(result.error || '요청을 처리하지 못했습니다.'); error.status = response.status; throw error; }
      return result;
    }
    const ownerHeaders = (create = false) => globalThis.FeedbackOwner?.headers(create) || {};
    // Edit (own text only) and delete (own, or anything for the admin) controls. Delete needs a second click.
    function manageControls({ path, canEdit, canDelete, limit, messageEl, getText, setText, onDeleted, onEdited }) {
      const box = document.createElement('span'); box.className = 'inbox-manage';
      const notice = document.createElement('span'); notice.className = 'inbox-manage-status'; notice.setAttribute('role', 'status');
      const button = (label) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'inbox-manage-action'; b.textContent = label; box.append(b); return b; };
      let editing = false;
      if (canEdit) {
        const edit = button('수정');
        edit.addEventListener('click', () => {
          if (editing) return;
          editing = true;
          const original = getText();
          const editor = document.createElement('div'); editor.className = 'inbox-editor';
          const area = document.createElement('textarea'); area.className = 'field'; area.maxLength = limit; area.rows = 3; area.value = original; area.setAttribute('aria-label', '내용 수정');
          const save = document.createElement('button'); save.type = 'button'; save.className = 'btn primary'; save.textContent = '저장';
          const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn'; cancel.textContent = '취소';
          const done = () => { editing = false; setText(getText()); };
          cancel.addEventListener('click', done);
          save.addEventListener('click', async () => {
            if (!area.value.trim()) { notice.textContent = '내용을 입력해 주세요.'; return; }
            save.disabled = cancel.disabled = area.disabled = true; notice.textContent = '저장하는 중…';
            try {
              const result = await api(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...ownerHeaders() }, body: JSON.stringify({ message: area.value }) });
              editing = false; notice.textContent = '';
              onEdited(area.value.trim(), result.edited_at);
            } catch (error) { notice.textContent = error.message || '저장하지 못했습니다. 다시 시도해 주세요.'; save.disabled = cancel.disabled = area.disabled = false; }
          });
          editor.append(area, save, cancel);
          messageEl.replaceChildren(editor);
          area.focus();
        });
      }
      if (canDelete) {
        const remove = button('삭제');
        let armed = false, timer;
        remove.addEventListener('click', async () => {
          if (!armed) {
            armed = true; remove.textContent = '정말 삭제'; remove.classList?.add('is-armed');
            timer = setTimeout(() => { armed = false; remove.textContent = '삭제'; remove.classList?.remove('is-armed'); }, 4000);
            return;
          }
          clearTimeout(timer); remove.disabled = true; notice.textContent = '삭제하는 중…';
          try { await api(path, { method: 'DELETE', headers: ownerHeaders() }); onDeleted(); }
          catch (error) { notice.textContent = error.message || '삭제하지 못했습니다. 다시 시도해 주세요.'; remove.disabled = false; armed = false; remove.textContent = '삭제'; }
        });
      }
      box.append(notice);
      return box;
    }
    const editedMark = () => { const mark = document.createElement('span'); mark.className = 'inbox-edited'; mark.textContent = '수정됨'; return mark; };
    const googleBadge = () => { const mark = document.createElement('span'); mark.className = 'author-google'; mark.title = 'Google 로그인 작성자'; mark.textContent = 'G'; return mark; };
    function actionContent(button, iconClass, label) {
      const icon = document.createElement('span'); icon.className = `reaction-icon ${iconClass}`; icon.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span'); text.textContent = label;
      const count = document.createElement('span'); count.className = 'reaction-count';
      button.append(icon, text, count);
      return { text, count };
    }
    // Shared by posts and comments; a comment shows only the heart, and its count once someone likes it.
    function likeButton(path, item, notice, { compact = false } = {}) {
      const like = document.createElement('button'); like.type = 'button'; like.className = 'reaction-action reaction-like';
      const content = actionContent(like, 'reaction-heart', compact ? '' : '좋아요');
      let liked = Boolean(item.liked);
      function show(count) {
        content.count.textContent = compact && !count ? '' : String(count);
        like.setAttribute('aria-label', `${compact ? '댓글 ' : ''}좋아요 ${count}개`);
        like.setAttribute('aria-pressed', String(liked));
        like.title = liked ? '좋아요 취소' : '좋아요 남기기';
      }
      show(item.like_count || 0);
      like.addEventListener('click', async () => {
        like.disabled = true; notice.textContent = '';
        try {
          const result = await api(`${path}/likes`, { method: liked ? 'DELETE' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ visitorId }) }, '');
          liked = result.liked; show(result.count);
        } catch (error) { notice.textContent = error.message || '좋아요를 저장하지 못했습니다. 다시 시도해 주세요.'; }
        finally { like.disabled = false; }
      });
      return like;
    }
    // Long posts start folded; the button shows only while text is actually cut off.
    function foldButton(message) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'inbox-fold'; button.hidden = true;
      const show = (open) => { button.textContent = open ? '접기' : '더 보기'; button.setAttribute('aria-expanded', String(open)); };
      show(false);
      button.addEventListener('click', () => show(message.classList.toggle('is-open')));
      if (globalThis.ResizeObserver) new ResizeObserver(() => {
        if (!message.classList.contains('is-open')) button.hidden = message.scrollHeight <= message.clientHeight + 1;
      }).observe(message);
      return button;
    }
    function render(item, admin) {
      const card = document.createElement('article');
      card.className = 'inbox-item';
      if (Object.hasOwn(types, item.type)) card.className += ` inbox-tone-${item.type}`;
      const meta = document.createElement('p');
      meta.className = 'inbox-meta';
      const badge = document.createElement('span');
      badge.className = 'inbox-type';
      badge.textContent = types[item.type] || '의견';
      const author = document.createElement('span');
      author.textContent = item.is_admin ? '관리자' : item.nickname || '익명';
      if (item.is_admin) author.className = 'author-admin';
      else if (!item.nickname) author.className = 'author-anonymous';
      const date = feedbackTime(item.created_at);
      const identity = document.createElement('span');
      identity.className = 'inbox-identity';
      identity.append(author);
      if (item.google && !item.is_admin) identity.append(googleBadge());
      meta.append(badge, identity);
      if (admin || item.visibility) {
        const state = document.createElement('span');
        state.className = `inbox-visibility inbox-visibility-${item.visibility === 'public' ? 'public' : 'private'}`;
        state.textContent = item.visibility === 'public' ? '공개' : '비공개';
        identity.append(state);
      }
      meta.append(date);
      if (item.edited_at) meta.append(editedMark());
      const message = document.createElement('p');
      message.className = 'inbox-message';
      appendFeedbackLinks(message, item.message);
      card.append(meta, message);
      message.after?.(foldButton(message));
      let text = item.message;
      if (item.mine || admin) {
        meta.append(manageControls({
          path: `/api/feedback/${item.id}`, canEdit: Boolean(item.mine), canDelete: true, limit: 3000, messageEl: message,
          getText: () => text, setText: (value) => { message.replaceChildren(); appendFeedbackLinks(message, value); },
          onEdited: (value) => { text = value; message.replaceChildren(); appendFeedbackLinks(message, value); if (!meta.querySelector?.('.inbox-edited')) date.after?.(editedMark()); },
          onDeleted: () => card.remove?.(),
        }));
      }
      if (admin && item.email) {
        const contact = document.createElement('p');
        contact.className = 'inbox-email';
        const address = document.createElement('a');
        address.href = `mailto:${encodeURIComponent(item.email)}`;
        address.textContent = item.email;
        contact.append('답장 이메일 · ', address, ' (관리자 전용)');
        card.append(contact);
      }
      const book = books.get(item.book_id);
      if (book) {
        const link = document.createElement('a');
        link.className = 'inbox-book tint';
        link.style.setProperty('--c-l', book.color);
        link.style.setProperty('--c-d', book.colorDark || book.color);
        link.href = book.url;
        link.textContent = book.title;
        meta.append(link);
        if (admin && item.page_url) {
          try {
            const url = new URL(item.page_url);
            const base = new URL(book.url);
            if (url.protocol === 'https:' && url.origin === base.origin && url.pathname.startsWith(base.pathname) && !url.username && !url.password) {
              const pageLink = document.createElement('a');
              pageLink.href = url.href; pageLink.textContent = '제보 페이지';
              pageLink.target = '_blank'; pageLink.rel = 'noopener'; pageLink.className = 'inbox-page'; meta.append(pageLink);
            }
          } catch {}
        }
      }
      card.append(renderReactions(item));
      return card;
    }
    function renderReactions(item) {
      const area = document.createElement('div'); area.className = 'inbox-reactions';
      const notice = document.createElement('p'); notice.className = 'feedback-status'; notice.setAttribute('role', 'status');
      // Private posts only get a thread between the author and the admin; it needs their credentials.
      const privateThread = item.visibility === 'private';
      const threadHeaders = (create = false) => ownerHeaders(create);
      const path = `/api/feedback/${item.id}`;
      const like = likeButton(path, item, notice);
      const thread = document.createElement('div'); thread.className = 'inbox-thread';
      const summary = document.createElement('p'); summary.className = 'inbox-comment-count';
      let count = item.comment_count || 0, composeLabel, commentContent;
      const showCount = () => {
        summary.textContent = `댓글 ${count}`;
        if (commentContent) {
          commentContent.count.textContent = count ? String(count) : '';
          composeLabel.title = form.hidden ? '댓글 쓰기' : '입력창 닫기';
          composeLabel.setAttribute('aria-label', `댓글 ${count}개 · ${composeLabel.title}`);
        }
        showFold();
      };
      const comments = document.createElement('div');
      // Comments read top to bottom, oldest first. Folded, only the latest shows, cut to two lines.
      const unfold = document.createElement('button'); unfold.type = 'button'; 
      const more = document.createElement('button'); more.type = 'button'; more.className = 'btn inbox-more-comments'; more.textContent = '이전 댓글 더 보기';
      let folded = true, previewCut = false, hasMore = false;
      function showFold() {
        comments.className = folded ? 'inbox-comments is-folded' : 'inbox-comments';
        unfold.textContent = !folded ? '댓글 접기' : count > 1 ? `이전 댓글 ${count - 1}개 보기` : '댓글 전체 보기';
        // Earlier comments open above the latest one; a single long comment opens downwards.
        unfold.className = count > 1 ? 'inbox-fold inbox-thread-fold' : 'inbox-fold inbox-thread-fold is-below';
        unfold.setAttribute('aria-expanded', String(!folded));
        unfold.hidden = count < 2 && !previewCut;
        more.hidden = folded || !hasMore;
      }
      unfold.addEventListener('click', () => { folded = !folded; showFold(); });
      const previewObserver = globalThis.ResizeObserver && new ResizeObserver(([{ target }]) => {
        if (!folded || !target.isConnected) return;
        previewCut = target.scrollHeight > target.clientHeight + 1;
        showFold();
      });
      function watchPreview() {
        if (!previewObserver) return;
        previewObserver.disconnect();
        const preview = comments.lastElementChild?.querySelector('.inbox-message');
        if (preview) previewObserver.observe(preview);
      }
      showCount();
      const commentStatus = document.createElement('p'); commentStatus.className = 'feedback-status'; commentStatus.setAttribute('role', 'status');
      let nextPage = 0, loading = false, commentGeneration = 0;
      // Pages arrive newest first and stack upwards. A reset keeps the current rows until the new ones arrive.
      async function loadComments(reset = false) {
        if (loading && !reset) return;
        const current = ++commentGeneration;
        loading = true; more.disabled = true;
        const page = reset ? 0 : nextPage;
        commentStatus.textContent = '댓글을 불러오는 중…';
        try {
          const result = await api(`${path}/comments?${new URLSearchParams({ page: String(page), order: 'desc', visitorId })}`, { headers: threadHeaders() });
          if (current !== commentGeneration) return;
          if (reset) comments.replaceChildren();
          const rows = [];
          for (const comment of result.items) {
            const row = document.createElement('article'); row.className = 'inbox-comment';
            const meta = document.createElement('p'); meta.className = 'inbox-meta';
            const date = feedbackTime(comment.created_at);
            const author = document.createElement('span');
            author.textContent = comment.is_admin ? '관리자' : comment.nickname || '익명';
            if (comment.is_admin) author.className = 'author-admin';
            else if (!comment.nickname) author.className = 'author-anonymous';
            meta.append(author);
            if (comment.google && !comment.is_admin) meta.append(googleBadge());
            const message = document.createElement('p'); message.className = 'inbox-message'; appendFeedbackLinks(message, comment.message);
            row.append(meta, message, date); rows.unshift(row);
            if (!privateThread) row.append(likeButton(`${path}/comments/${comment.id}`, comment, commentStatus, { compact: true }));
            if (comment.edited_at) row.append(editedMark());
            if (comment.mine || (token && admin)) {
              let text = comment.message;
              row.append(manageControls({
                path: `${path}/comments/${comment.id}`, canEdit: Boolean(comment.mine), canDelete: true, limit: 1000, messageEl: message,
                getText: () => text, setText: (value) => { message.replaceChildren(); appendFeedbackLinks(message, value); },
                onEdited: (value) => { text = value; message.replaceChildren(); appendFeedbackLinks(message, value); },
                onDeleted: () => { row.remove?.(); count = Math.max(0, count - 1); showCount(); watchPreview(); },
              }));
            }
          }
          comments.prepend(...rows);
          if (reset) watchPreview();
          nextPage = page + 1; hasMore = Boolean(result.hasMore); showFold();
          commentStatus.textContent = comments.children.length ? '' : '첫 댓글을 남겨 주세요.';
        } catch (error) { if (current === commentGeneration) commentStatus.textContent = error.message || '댓글을 불러오지 못했습니다. 새로고침해 주세요.'; }
        finally { if (current === commentGeneration) { loading = false; more.disabled = false; } }
      }
      more.addEventListener('click', () => loadComments());
      const form = document.createElement('form'); form.className = 'inbox-comment-form';
      form.id = `comment-form-${item.id}`; form.hidden = true;
      const nicknameLabel = document.createElement('label'); nicknameLabel.textContent = '닉네임 (선택)';
      const nickname = document.createElement('input'); nickname.className = 'field'; nickname.name = 'nickname'; nickname.maxLength = 40; nickname.autocomplete = 'nickname'; nickname.placeholder = '익명'; nicknameLabel.append(nickname);
      if (token && admin) { nickname.value = '관리자'; nickname.readOnly = true; }
      else if (token) nickname.value = String(claims(token).name || '').slice(0, 40);
      const messageLabel = document.createElement('label'); messageLabel.textContent = '댓글';
      const message = document.createElement('textarea'); message.className = 'field'; message.name = 'message'; message.required = true; message.maxLength = 1000; message.rows = 1; message.placeholder = '함께 나누고 싶은 이야기를 남겨 주세요. (최대 1,000자)'; messageLabel.append(message);
      const trap = document.createElement('input'); trap.name = 'website'; trap.tabIndex = -1; trap.autocomplete = 'off';
      const trapLabel = document.createElement('label'); trapLabel.className = 'feedback-honeypot'; trapLabel.setAttribute('aria-hidden', 'true'); trapLabel.append('Website', trap);
      const note = document.createElement('p'); note.className = 'feedback-note'; note.textContent = privateThread ? '비공개 글의 댓글은 작성자와 관리자만 볼 수 있습니다.' : '댓글은 누구나 볼 수 있습니다. 개인 정보는 적지 마세요.';
      const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn primary'; submit.textContent = '등록';
      const formStatus = document.createElement('p'); formStatus.className = 'feedback-status'; formStatus.setAttribute('role', 'status');
      let pending, submitting = false;
      form.addEventListener('submit', async (event) => {
        event.preventDefault(); if (submitting) return;
        const payload = { nickname: nickname.value, message: message.value, website: trap.value };
        if (!payload.message.trim()) { formStatus.textContent = '댓글 내용을 입력해 주세요.'; return; }
        const signature = JSON.stringify(payload);
        if (!pending || pending.signature !== signature) pending = { signature, id: crypto.randomUUID() };
        submitting = true; submit.disabled = true; nickname.disabled = true; message.disabled = true;
        formStatus.textContent = '댓글을 보내는 중…';
        try {
          await api(`${path}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...threadHeaders(true) }, body: JSON.stringify({ ...payload, id: pending.id }) });
          message.value = ''; pending = null; count++; folded = false; showCount();
          formStatus.textContent = '댓글을 남겼습니다.';
          await loadComments(true);
        } catch (error) { formStatus.textContent = error.message || '댓글을 보내지 못했습니다. 다시 시도해 주세요.'; }
        finally { submitting = false; submit.disabled = false; nickname.disabled = false; message.disabled = false; }
      });
      form.append(nicknameLabel, messageLabel, trapLabel, note, submit, formStatus);
      const compose = document.createElement('div'); compose.className = 'comment-compose';
      composeLabel = document.createElement('button'); composeLabel.type = 'button'; composeLabel.className = 'reaction-action reaction-comment';
      commentContent = actionContent(composeLabel, 'reaction-bubble', '댓글');
      composeLabel.setAttribute('aria-controls', form.id);
      composeLabel.setAttribute('aria-expanded', 'false');
      composeLabel.addEventListener('click', () => {
        form.hidden = !form.hidden;
        composeLabel.setAttribute('aria-expanded', String(!form.hidden));
        showCount();
        if (!form.hidden) message.focus();
      });
      showCount();
      compose.append(composeLabel, form);
      thread.append(summary, unfold, more, comments, commentStatus, compose);
      if (privateThread) area.append(thread); else area.append(like, notice, thread);
      if (count) loadComments(true);
      return area;
    }
    function handleError(error) {
      if (error instanceof TypeError || error.name === 'TimeoutError') {
        onUnavailable();
        return;
      }
      if (error.status === 401 && token) {
        session(false); list.replaceChildren(); generation++;
        $('inbox-more').hidden = true;
        authStatus().textContent = admin ? '관리자 계정으로 다시 로그인해 주세요.' : 'Google 로그인이 만료되었습니다. 다시 로그인해 주세요.';
      }
      status.textContent = error.message || '글을 불러오지 못했습니다. 다시 시도해 주세요.';
    }
    async function load(reset = true) {
      if (reset) { page = 0; list.replaceChildren(); }
      const current = ++generation;
      const mine = $('inbox-view').value === 'mine';
      // Admin tokens list everything; reader tokens only find the reader's own posts.
      const credential = mine === admin ? '' : token;
      $('inbox-more').hidden = true;
      status.textContent = '글을 불러오는 중…';
      const query = new URLSearchParams({ page: String(page), type: $('inbox-type').value, visitorId });
      if (credential && !mine) query.set('scope', scope.value);
      try {
        // The owner key and a reader's sign-in also mark the reader's own posts on the public board.
        const listHeaders = !credential || mine ? ownerHeaders() : {};
        if (mine && !listHeaders['X-Feedback-Owner'] && !credential) {
          status.textContent = admin ? '이 브라우저에서 새로 작성한 글이 없습니다. 기능 추가 전에 쓴 글은 확인할 수 없습니다.' : '이 브라우저에서 새로 작성한 글이 없습니다. Google로 로그인하면 다른 기기에서 쓴 글도 볼 수 있습니다.';
          return;
        }
        const result = await api(`${mine ? '/api/feedback/mine' : credential ? '/api/admin/feedback' : '/api/feedback/public'}?${query}`, { headers: listHeaders }, admin ? credential : token);
        if (current !== generation) return;
        if (Number.isSafeInteger(result.total) && result.total >= 0) {
          $('inbox-total').textContent = `전체 ${result.total.toLocaleString('ko-KR')}개 · 비공개 포함`;
        }
        const adminView = Boolean(credential) && !mine;
        result.items.forEach((item) => list.append(render(item, adminView)));
        status.textContent = mine ? (list.children.length ? (credential ? 'Google 계정과 이 브라우저에서 작성한 글입니다.' : '이 브라우저에서 작성한 글입니다.') + ' 비공개 글은 작성자와 관리자만 볼 수 있습니다.' : '이 조건에 맞는 내 글이 없습니다.') : list.children.length ? (credential ? '관리자에게만 비공개 글이 표시됩니다.' : '') : ($('inbox-type').value || credential ? '이 조건에 맞는 글이 없습니다. 다른 조건으로 살펴보세요.' : '아직 공개된 글이 없습니다. ‘의견 남기기’에서 첫 이야기를 나눠 주세요.');
        $('inbox-more').hidden = !result.hasMore;
        page++;
      } catch (error) { if (current === generation) handleError(error); }
    }
    refresh = () => load(true);
    $('inbox-refresh').addEventListener('click', refresh);
    $('inbox-more').addEventListener('click', () => load(false));
    $('inbox-type').addEventListener('change', refresh);
    $('inbox-view').addEventListener('change', () => {
      $('inbox-scope-label').hidden = !token || $('inbox-view').value === 'mine';
      refresh();
    });
    scope.addEventListener('change', refresh);
    $('admin-logout').addEventListener('click', () => {
      authGeneration++;
      globalThis.google?.accounts.id.disableAutoSelect();
      session(false); refresh();
    });
    let googleLoaded = false;
    function loadGoogle() {
      if (googleLoaded) return;
      if (!config.googleClientId) { authStatus().textContent = 'Google 로그인 설정을 준비 중입니다.'; return; }
      googleLoaded = true;
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client?hl=ko'; script.async = true;
      script.onerror = () => { googleLoaded = false; authStatus().textContent = 'Google 로그인을 불러오지 못했습니다. 새로고침해 주세요.'; };
      script.onload = () => {
        google.accounts.id.initialize({
          client_id: config.googleClientId, auto_select: false,
          callback: async ({ credential }) => {
            if (signingIn) return;
            signingIn = true;
            const attempt = ++authGeneration;
            authStatus().textContent = admin ? '관리자 권한을 확인하는 중…' : 'Google 계정을 확인하는 중…';
            try {
              const verified = await api(verifyPath, { headers: admin ? {} : globalThis.FeedbackOwner?.headers() || {} }, credential);
              if (attempt !== authGeneration) return;
              // The server says this is the admin account: continue on /admin/, which re-verifies the token.
              if (!admin && verified.admin === true) {
                try { sessionStorage.setItem('feedback-admin-session', credential); } catch {}
                authStatus().textContent = '관리자 계정입니다. 관리 페이지로 이동합니다…';
                location.assign('/admin/');
                return;
              }
              remember(credential);
              await refresh();
            } catch (error) { authStatus().textContent = error.message || '로그인하지 못했습니다.'; }
            finally { signingIn = false; }
          },
        });
        // The button lives in Google's iframe, so it is drawn again when the page turns dark or light.
        const root = document.documentElement, system = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
        const drawButton = () => {
          const dark = root?.dataset?.theme ? root.dataset.theme === 'dark' : Boolean(system?.matches);
          const host = $(admin ? 'google-signin' : 'reader-signin');
          host.replaceChildren?.();
          google.accounts.id.renderButton(host, { theme: dark ? 'filled_black' : 'outline', size: admin ? 'large' : 'medium', text: 'signin_with', locale: 'ko' });
        };
        drawButton();
        system?.addEventListener?.('change', drawButton);
        if (root && globalThis.MutationObserver) new MutationObserver(drawButton).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
      };
      document.head.append(script);
    }
    login.addEventListener('toggle', () => { if (admin && login.open) loadGoogle(); });
    $('reader-logout')?.addEventListener('click', () => {
      authGeneration++;
      globalThis.google?.accounts.id.disableAutoSelect();
      session(false); refresh();
    });
    // A stored token is only a candidate: verify it on the server before trusting it.
    async function restore() {
      const attempt = authGeneration;
      let saved;
      try { saved = sessionStorage.getItem(sessionKey); } catch {}
      if (saved && expiry(saved) > Date.now()) {
        try {
          await api(verifyPath, { headers: admin ? {} : globalThis.FeedbackOwner?.headers() || {} }, saved);
          if (attempt !== authGeneration) return;
          remember(saved);
        } catch (error) {
          if (attempt !== authGeneration) return;
          if (error.status === 401) session(false);
        }
      } else if (saved) session(false);
      await refresh();
    }
    // Public pages never read or keep the admin token; management happens only on /admin/.
    if (!admin) { try { sessionStorage.removeItem('feedback-admin-session'); } catch {} loadGoogle(); }
    restore();
  }
  return { start, refresh: () => refresh(), authHeaders: () => authHeaders() };
})();
