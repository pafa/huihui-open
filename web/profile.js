import { avatarURL, paintAvatar } from './account.js';
import { fetchPrivate } from './session-data.js';
import { imageType } from './pictures.js';
import { profileDialog } from './profile-form.js';
import { beginLoading } from './loading.js';

async function squareAvatar(file) {
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error('请选择 20 MB 以内的头像。');
  const type = imageType(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  const url = URL.createObjectURL(file.slice(0, file.size, type));
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const {naturalWidth:w, naturalHeight:h} = image;
    if (!w || !h || w * h > 80_000_000) throw new Error();
    const side = Math.min(w, h);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 192;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 192, 192);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, (w-side)/2, (h-side)/2, side, side, 0, 0, 192, 192);
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch {
    throw new Error('这张头像无法读取，请换一张图片。');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function openProfile(session, onSave) {
  if (document.getElementById('profile-dialog')) return;
  document.body.insertAdjacentHTML('beforeend', profileDialog);
  const dialog = document.getElementById('profile-dialog');
  const field = key => dialog.querySelector('#profile-' + key);
  const name = field('name'), stage = field('stage'), bio = field('bio');
  const save = field('save'), message = field('message'), reload = field('reload');
  const headers = {'X-Notebook-User':session.userId};
  let saved, editedAvatar, processing = false, saving = false, conflict = false, reloading = false;

  function applyProfile(profile) {
    saved = profile;
    editedAvatar = undefined;
    name.value = profile.displayName;
    stage.value = profile.stage;
    bio.value = profile.bio;
  }
  function edited() {
    return saved && (name.value !== saved.displayName || stage.value !== saved.stage ||
      bio.value !== saved.bio || editedAvatar !== undefined || processing);
  }
  function protectEdits(event) {
    if (!dialog.open || !edited() || document.body.hidden || document.body.classList.contains('session-locked')) return;
    event.preventDefault();
    event.returnValue = true;
  }

  function sync() {
    if (edited() && dialog.open) window.addEventListener('beforeunload', protectEdits);
    else window.removeEventListener('beforeunload', protectEdits);
    const accessible = Boolean(saved) && !saving && !reloading;
    field('fields').disabled = !accessible;
    field('upload').disabled = field('remove').disabled = processing;
    save.disabled = !accessible || processing || conflict || !edited();
    field('close').disabled = field('cancel').disabled = saving;
    save.textContent = saving ? '正在保存…' : '保存';
    const source = editedAvatar === undefined ? (saved && avatarURL(session.userId, saved)) : editedAvatar;
    paintAvatar(field('preview'), name.value.trim() || session.username, source);
    field('remove').hidden = !source;
  }

  let readRequest;
  async function load(replace = false) {
    readRequest?.abort();
    const request = new AbortController();
    readRequest = request;
    reloading = replace;
    reload.hidden = true;
    message.textContent = '';
    const waiting = !saved || replace;
    const finish = waiting && beginLoading(field('fields'), {status:message, message:'正在读取资料…'});
    sync();
    try {
      const response = await fetchPrivate('/api/profile', {headers, signal:request.signal});
      if (request.signal.aborted || !dialog.open) return;
      // fetchPrivate rechecks the session. A single denied read must preserve edits.
      if (response.status === 401 || response.status === 403) throw new Error('暂时无法读取资料，请重试。');
      const data = await response.json();
      if (request.signal.aborted || !dialog.open) return;
      if (!response.ok) throw new Error(data.error || '资料读取失败，请重试。');
      if (!saved || replace || (data.version > saved.version && !edited() && !saving)) {
        applyProfile(data);
        conflict = false;
      }
      document.dispatchEvent(new CustomEvent('profile-loaded', {detail:{userId:session.userId, profile:data}}));
    } catch (error) {
      if (!request.signal.aborted && dialog.open) {
        message.textContent = error instanceof TypeError ? '网络暂时不可用，请重试。' : error.message || '资料读取失败，请重试。';
        reload.hidden = false;
      }
    } finally {
      if (finish) finish({reveal:true});
      if (readRequest === request) {
        reloading = false;
        sync();
      }
    }
  }

  const devices = field('devices'), deviceList = field('device-list'), deviceStatus = field('device-status');
  const refreshDevices = field('device-refresh');
  let deviceBusy = false;
  let resetConfirmation;
  function exitAction(device) {
    const actions = document.createElement('div');
    actions.className = 'device-actions';
    const exit = document.createElement('button'), cancel = document.createElement('button');
    exit.type = cancel.type = 'button';
    cancel.textContent = '取消';
    cancel.setAttribute('aria-label', '取消退出 ' + device.label);
    function setConfirm(confirm) {
      cancel.hidden = !confirm;
      exit.textContent = confirm ? '确认退出' : '退出';
      exit.setAttribute('aria-label', exit.textContent + ' ' + device.label);
      resetConfirmation = confirm ? () => setConfirm(false) : undefined;
    }
    setConfirm(false);
    cancel.addEventListener('click', () => { setConfirm(false); exit.focus(); });
    exit.addEventListener('click', () => {
      if (deviceBusy) return;
      if (!cancel.hidden) { void loadDevices(device.id); return; }
      resetConfirmation?.();
      setConfirm(true);
      cancel.focus();
    });
    actions.append(exit,cancel);
    return actions;
  }
  async function loadDevices(id) {
    if (deviceBusy) return;
    resetConfirmation?.();
    deviceBusy = true;
    deviceList.inert = true;
    refreshDevices.disabled = true;
    deviceStatus.textContent = id ? '正在退出设备…' : '正在读取…';
    try {
      if (id) {
        const changed = await fetchPrivate('/api/devices/' + encodeURIComponent(id), {method:'DELETE', headers});
        if (!changed.ok) throw new Error('退出未完成，请刷新设备列表。');
      }
      const response = await fetchPrivate('/api/devices', {headers, cache:'no-store'});
      if (!response.ok) throw new Error('设备列表暂时无法读取。');
      const data = await response.json();
      if (!dialog.open) return;
      deviceList.replaceChildren();
      for (const device of data.devices.sort((a,b) => Number(b.current) - Number(a.current))) {
        const row = document.createElement('li'), text = document.createElement('div');
        const title = document.createElement('strong'), date = document.createElement('small');
        title.textContent = device.label;
        date.textContent = '有效至 ' + new Intl.DateTimeFormat('zh-CN', {month:'long',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(device.expires * 1000);
        text.append(title, date);
        row.append(text);
        if (device.current) {
          const here = document.createElement('span');
          here.textContent = '当前设备';
          row.append(here);
        } else row.append(exitAction(device));
        deviceList.append(row);
      }
      deviceStatus.textContent = id ? '已退出所选设备。' : '';
    } catch (error) {
      deviceStatus.textContent = error instanceof TypeError ? '连接中断，请刷新设备列表。' : error.message;
    } finally {
      deviceBusy = false;
      deviceList.inert = false;
      refreshDevices.disabled = false;
    }
  }
  devices.addEventListener('toggle', () => {
    if (devices.open) void loadDevices();
    else resetConfirmation?.();
  });
  refreshDevices.addEventListener('click', () => { void loadDevices(); });
  name.placeholder = session.username;
  field('account').textContent = session.username;
  field('fields').addEventListener('input', sync);
  field('upload').addEventListener('click', () => field('file').click());
  field('file').addEventListener('change', async () => {
    const file = field('file').files[0];
    field('file').value = '';
    if (!file) return;
    processing = true;
    message.textContent = '正在处理头像…';
    sync();
    try {
      const jpeg = await squareAvatar(file);
      if (!dialog.open) return;
      editedAvatar = jpeg;
      message.textContent = '';
    } catch (error) {
      message.textContent = error.message;
    } finally {
      processing = false;
      sync();
    }
  });
  field('remove').addEventListener('click', () => {
    editedAvatar = saved.hasAvatar ? null : undefined;
    message.textContent = '';
    sync();
  });
  field('form').addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    const payload = {version:saved.version, displayName:name.value.trim(), stage:stage.value, bio:bio.value.trim()};
    if (editedAvatar !== undefined) payload.avatar = editedAvatar;
    readRequest?.abort();
    saving = true;
    message.textContent = '';
    sync();
    try {
      const response = await fetchPrivate('/api/profile', {method:'PUT', headers:{...headers, 'Content-Type':'application/json'},
        body:JSON.stringify(payload)});
      const data = await response.json();
      if (response.status === 409) { conflict = true; reload.hidden = false; }
      if (!response.ok) throw new Error(data.error);
      onSave(data);
      dialog.close();
    } catch (error) {
      message.textContent = error.message || '资料保存失败，可以重试。';
    } finally {
      saving = false;
      sync();
    }
  });
  const discard = field('discard');
  let reloadOnDiscard = false;
  function requestClose(replacing = false) {
    if (saving || discard.open) return;
    if (edited()) {
      reloadOnDiscard = replacing;
      discard.showModal();
    } else if (replacing) void load(true);
    else dialog.close();
  }
  field('continue').addEventListener('click', () => discard.close());
  field('abandon').addEventListener('click', () => {
    discard.close();
    if (reloadOnDiscard) void load(true);
    else dialog.close();
  });
  reload.addEventListener('click', () => conflict ? requestClose(true) : void load());
  for (const key of ['close','cancel']) field(key).addEventListener('click', () => requestClose());
  dialog.addEventListener('cancel', event => {
    if (event.target !== dialog) return;
    event.preventDefault();
    requestClose();
  });
  dialog.addEventListener('close', () => {
    window.removeEventListener('beforeunload', protectEdits);
    readRequest?.abort();
    dialog.remove();
  }, {once:true});
  if (typeof session.profile?.bio === 'string') applyProfile(session.profile);
  dialog.showModal();
  void load();
}
