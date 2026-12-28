import { fetchPrivate } from './session-data.js';

const LONG_EDGE = 1750;
const JPEG_LIMIT = 1_100_000;
export const SOURCE_LIMIT = 30 * 1024 * 1024;
const JPEG_PREFIX = 'data:image/jpeg;base64,';
let pictureUser = null;
let pictureSession = 0;

export function setPictureUser(userId) {
  if (pictureUser !== (userId || null)) pictureSession++;
  pictureUser = userId || null;
}

export function imageType(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n)) return 'image/png';
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  if (String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp' &&
      ['heic','heix','hevc','hevx','mif1','msf1'].includes(String.fromCharCode(...bytes.slice(8, 12)))) return 'image/heif';
  throw new Error('请选择 JPG、PNG、WebP 或设备支持的 HEIF 照片。');
}

export function photoSourceURL(file, type) {
  const nativeHEIF = type === 'image/heif' && /^image\/hei[cf](-sequence)?$/i.test(file.type);
  return URL.createObjectURL(file.type === type || nativeHEIF ? file : file.slice(0, file.size, type));
}

function encode(canvas, quality) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob?.type === 'image/jpeg') resolve(blob);
    else reject(new Error('图片压缩失败，请重新选图。'));
  }, 'image/jpeg', quality));
}

export function asDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('题图读取失败，请重新选图。'));
    reader.readAsDataURL(blob);
  });
}

export async function preparePicture(file, id = crypto.randomUUID(), {longEdge = LONG_EDGE, turns = 0} = {}) {
  if (!(file instanceof Blob) || !file.size) throw new Error('请选择一张非空的题图。');
  if (file.size > SOURCE_LIMIT) throw new Error('题图超过 30 MB，请先裁剪到题目区域。');
  let header;
  try {
    header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  } catch {
    throw new Error('无法读取这张题图，请重新选图。');
  }
  const type = imageType(header);
  const source = photoSourceURL(file, type);
  const photo = new Image();
  const canvas = document.createElement('canvas');
  try {
    // The browser applies the camera's EXIF orientation when drawing an HTML image.
    photo.src = source;
    try {
      await photo.decode();
    } catch {
      throw new Error('题图无法解码，请换一张图片或重新拍照。');
    }
    const {naturalWidth: width, naturalHeight: height} = photo;
    if (!width || !height || width * height > 80_000_000) {
      throw new Error('题图尺寸无法处理，请先裁剪到题目区域。');
    }
    let scale = Math.min(1, longEdge / Math.max(width, height));
    while (true) {
      const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
      canvas.width = turns % 2 ? h : w;
      canvas.height = turns % 2 ? w : h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('当前浏览器无法处理题图。');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingQuality = 'high';
      if (turns % 4) {
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(turns * Math.PI / 2);
        ctx.drawImage(photo, -w / 2, -h / 2, w, h);
      } else {
        ctx.drawImage(photo, 0, 0, w, h);
      }
      let jpeg = await encode(canvas, 0.91);
      if (jpeg.size > JPEG_LIMIT) jpeg = await encode(canvas, 0.8);
      if (jpeg.size <= JPEG_LIMIT) return {id, url: await asDataURL(jpeg), jpeg};
      scale *= 0.94 * Math.sqrt(JPEG_LIMIT / jpeg.size);
    }
  } finally {
    URL.revokeObjectURL(source);
    canvas.width = canvas.height = 0;
  }
}

// A bad file must not prevent processing the remaining files in the same selection.
export async function preparePictureBatch(files, active, prepare = preparePicture) {
  const photos = [], failures = [];
  for (const [index, file] of files.entries()) {
    if (!active()) return null;
    try {
      photos.push(await prepare(file));
    } catch (error) {
      failures.push(`本次选择的第 ${index + 1} 张未添加：${error.message || "无法读取图片，请重新选择。"}`);
    }
  }
  return active() ? {photos, failures} : null;
}

async function pictureRequest(id, method, url, retried = false) {
  const user = pictureUser;
  const session = pictureSession;
  if (!user) throw Object.assign(new Error('请先登录后再使用题图。'), {status:401});
  let response;
  try {
    response = await fetchPrivate('/api/pictures/' + encodeURIComponent(id), {
      method, credentials: 'same-origin', cache: 'no-store',
      signal:AbortSignal.timeout(30000),
      headers: {'X-Notebook-User': user, ...(url ? {'Content-Type': 'application/json'} : {}),
        ...(retried ? {'X-Huihui-Upload-Retried':'1'} : {})},
      ...(url ? {body: JSON.stringify({url})} : {})
    });
  } catch {
    throw Object.assign(new Error('无法连接题图存储服务，请检查连接后重试。'), {retryable:true});
  }
  if (method === 'GET' && response.status === 404) return null;
  if (response.status === 401) throw Object.assign(new Error('登录已过期，请重新登录后再试。'), {status:401});
  const data = await response.json().catch(() => ({}));
  if (session !== pictureSession) throw Object.assign(new Error('账号已切换，请重新打开这道题。'), {status:403});
  if (!response.ok) {
    const {status} = response;
    const after = response.headers.get('Retry-After');
    const seconds = after && /^\d+$/.test(after.trim()) ? Number(after) : NaN;
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(after) - Date.now();
    throw Object.assign(new Error(data.error || '题图读取或保存失败，请重试。'), {
      status, retryable:[408,425,429,500,502,503,504].includes(status),
      retryAfterMs: Number.isFinite(delay) ? Math.max(0, delay) : 0
    });
  }
  if (method === 'PUT' && data.ok !== true) {
    throw Object.assign(new Error('图片保存回执不完整。'), {retryable:true});
  }
  if (method === 'GET') {
    if (typeof data.url !== 'string' || !data.url.startsWith(JPEG_PREFIX)) {
      throw Object.assign(new Error('保存的题图暂时无法读取。'), {retryable:true});
    }
    return data.url;
  }
}

export async function readPicture(id) {
  return pictureRequest(id, 'GET');
}

export async function putPicture(id, url, {retry = true, retried = false} = {}) {
  if (typeof id !== 'string' || !id || typeof url !== 'string' || !url.startsWith(JPEG_PREFIX) ||
      url.length <= JPEG_PREFIX.length || url.length > JPEG_PREFIX.length + 4 * Math.ceil(JPEG_LIMIT / 3)) {
    throw new Error('题图数据无效，请重新选图。');
  }
  // Retry an uncertain receipt using the same picture ID and bytes. Switching
  // accounts or logging out retires all outstanding retries from this session.
  const session = pictureSession;
  for (let attempt = 0; ; attempt++) {
    if (session !== pictureSession) throw new Error('账号已切换，请重新选择图片。');
    try {
      await pictureRequest(id, 'PUT', url, retried || attempt > 0);
      return;
    } catch (error) {
      if (!retry || !error.retryable || attempt >= 2 || error.retryAfterMs > 30000) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.max(500 * 2 ** attempt, error.retryAfterMs || 0)));
    }
  }
}

export async function removePicture(id) {
  await pictureRequest(id, 'DELETE');
}
