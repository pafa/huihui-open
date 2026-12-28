import { beginLoading, loadStylesheet } from './loading.js';
import { tabHasUser } from './session-data.js';

export function avatarURL(userId, profile) {
  return profile.hasAvatar ? '/api/profile/' + encodeURIComponent(userId) + '/avatar?v=' + profile.version : '';
}

export function paintAvatar(node, name, url) {
  const initial = Array.from(name.trim())[0]?.toLocaleUpperCase() || '会';
  if (!url) { node.textContent = initial; return; }
  if (node.firstElementChild?.getAttribute('src') === url) return;
  const image = document.createElement('img');
  image.alt = '';
  image.addEventListener('error', () => {
    if (image.parentNode === node) node.textContent = initial;
  }, {once:true});
  image.src = url;
  node.replaceChildren(image);
}

export function bindAccount(session, closeNavigation) {
  const button = document.getElementById('account-settings');
  const status = document.getElementById('account-status');
  const opening = document.createElement('span');
  opening.className = 'account-wait';
  opening.setAttribute('role','status');
  button.append(opening);
  let currentProfile;
  let noticeTimer;
  let openingLocation;
  function update(profile) {
    if (currentProfile && profile.version < currentProfile.version) return;
    if (currentProfile?.version === profile.version && typeof currentProfile.bio === 'string') return;
    currentProfile = profile;
    const name = profile.displayName || session.username;
    document.getElementById('account-name').textContent = name;
    button.title = name + ' · 个人设置';
    paintAvatar(button.querySelector('.account-initial'), name, avatarURL(session.userId, profile));
  }
  update(session.profile || {version:0});
  document.addEventListener('profile-loaded', ({detail}) => {
    if (detail.userId === session.userId) update(detail.profile);
  });
  function prepare() {
    return Promise.all([import('./profile.js'), loadStylesheet(new URL('./profile.css', import.meta.url))]);
  }
  function notify(text) {
    clearTimeout(noticeTimer);
    status.textContent = text;
    noticeTimer = setTimeout(() => {status.textContent = '';}, 3200);
  }
  for (const event of ['pointerenter','focus','pointerdown']) {
    button.addEventListener(event, () => {void prepare().catch(() => {});}, {once:true});
  }
  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-busy') === 'true') return;
    openingLocation = location.href;
    const fromDrawer = document.body.classList.contains('drawer-open');
    const here = () => tabHasUser(session.userId) && location.href === openingLocation &&
      !document.body.classList.contains('session-locked') && (!fromDrawer || document.body.classList.contains('drawer-open'));
    const finish = beginLoading(button, {status:opening, message:'正在打开…',
      placeholder:() => button.classList.add('account-opening')});
    try {
      const [{openProfile}] = await prepare();
      if (!here()) return;
      closeNavigation();
      openProfile({...session, profile:currentProfile}, profile => {
        update(profile);
        notify('个人设置已保存。');
      });
    } catch {
      if (here()) notify('个人设置暂时打不开，点击头像可重试。');
    } finally {
      openingLocation = null;
      finish();
      button.classList.remove('account-opening');
    }
  });
  // A cold start can assign the current page its canonical hash while the settings are loading.
  return function keepOpeningOnCurrentPage(previousURL) {
    if (openingLocation === previousURL) openingLocation = location.href;
  };
}
