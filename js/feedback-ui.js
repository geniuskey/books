/* Layout controls for the feedback and admin pages: composer, folded options and board tabs. */
(() => {
  const $ = (id) => document.getElementById(id);
  // Open at desktop widths once, without resetting a reader's choice on resize.
  if (matchMedia('(min-width: 1000px)').matches) $('feedback-compose').open = true;

  // Each tab is one choice over two filters: my posts, or the board narrowed to a type.
  const view = $('inbox-view'), type = $('inbox-type');
  const tabs = document.querySelector('.inbox-tabs');
  const showTab = () => tabs.querySelectorAll('button').forEach((tab) => {
    const active = view.value === 'mine' ? tab.dataset.view === 'mine' : tab.dataset.type === type.value;
    tab.setAttribute('aria-pressed', String(active));
  });
  tabs.addEventListener('click', (event) => {
    const tab = event.target.closest('button');
    if (!tab || tab.getAttribute('aria-pressed') === 'true') return;
    const nextView = tab.dataset.view || 'public';
    const changed = nextView === view.value ? type : view;
    view.value = nextView;
    type.value = tab.dataset.type || '';
    showTab();
    changed.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // Reply notification emails link straight to the reader's own posts.
  if (new URLSearchParams(location.search).get('view') === 'mine') view.value = 'mine';
  showTab();

  const form = $('feedback-form'), options = $('compose-options');
  const { nickname, bookId, email, visibility } = form.elements;
  const showChoices = () => {
    const parts = [`작성자 ${nickname.value.trim() || '익명'}`];
    if (bookId.value) parts.push(bookId.selectedOptions[0].text.split(' · ')[0]);
    if (email.value.trim()) parts.push('답글 알림');
    $('compose-options-current').textContent = parts.join(' · ');
    options.querySelector('.compose-options-hint').textContent = parts.length > 1 ? '변경' : '닉네임·책·답글 알림';
    $('feedback-privacy').textContent = visibility.value === 'public'
      ? '게시판에 공개됩니다. 개인 정보는 적지 마세요.'
      : '저자와 나만 봅니다. 작성한 브라우저나 로그인한 Google 계정의 ‘내 글’에서 확인하세요.';
  };
  form.addEventListener('input', showChoices);
  form.addEventListener('change', showChoices);
  // A browser cannot point at an invalid field inside closed details.
  form.addEventListener('invalid', (event) => { if (options.contains(event.target)) options.open = true; }, true);
  showChoices();
})();
