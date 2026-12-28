// Coordinates use image edges (0..1), in clockwise order from the top left.
const square = [{x:0,y:0}, {x:1,y:0}, {x:1,y:1}, {x:0,y:1}];
const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

export function validQuad(quad) {
  return Array.isArray(quad) && quad.length === 4 && quad.every(p => p &&
    Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) &&
    quad.every((p, i) => cross(p, quad[(i + 1) % 4], quad[(i + 2) % 4]) > 0.00001);
}

// Projective map from the unit square to a quadrilateral. The denominator
// varies over the output, so ruling and diagram edges remain straight.
function projectiveMap([a,b,c,d]) {
  const dx = b.x - c.x, dy = b.y - c.y, ex = d.x - c.x, ey = d.y - c.y;
  const sx = a.x - b.x + c.x - d.x, sy = a.y - b.y + c.y - d.y;
  const det = dx * ey - dy * ex;
  const g = (sx * ey - sy * ex) / det, h = (dx * sy - dy * sx) / det;
  return {ax:b.x - a.x + g * b.x, bx:d.x - a.x + h * d.x, cx:a.x,
    ay:b.y - a.y + g * b.y, by:d.y - a.y + h * d.y, cy:a.y, g, h};
}

function mapped(m, u, v) {
  const z = 1 + m.g * u + m.h * v;
  return {x:(m.ax*u + m.bx*v + m.cx)/z, y:(m.ay*u + m.by*v + m.cy)/z};
}

function inversePoint(m, p) {
  const a = m.ax - p.x*m.g, b = m.bx - p.x*m.h, x = p.x - m.cx;
  const c = m.ay - p.y*m.g, d = m.by - p.y*m.h, y = p.y - m.cy;
  const det = a*d - b*c;
  return {x:(x*d - b*y)/det, y:(a*y - x*c)/det};
}

function grayscale(image) {
  const scale = Math.min(1, 560 / Math.max(image.width, image.height));
  const w = Math.max(1, Math.round(image.width * scale)), h = Math.max(1, Math.round(image.height * scale));
  const gray = new Uint8Array(w*h), histogram = new Uint32Array(256), border = [];
  for (let y = 0; y < h; y++) {
    const row = Math.floor((y + 0.5)*image.height/h) * image.width;
    for (let x = 0; x < w; x++) {
      const i = 4*(row + Math.floor((x + 0.5)*image.width/w));
      const luma = (77*image.data[i] + 150*image.data[i+1] + 29*image.data[i+2]) / 256;
      const v = Math.round(255 - (255 - luma)*image.data[i+3]/255);
      gray[y*w + x] = v;
      histogram[v]++;
      if (!y || !x || y === h-1 || x === w-1) border.push(v);
    }
  }
  return {w, h, gray, histogram, border};
}

function median(values) {
  return values.sort((a,b) => a-b)[Math.floor(values.length/2)];
}

function otsu(histogram, n) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += histogram[i]*i;
  let dark = 0, weight = 0, best = 0, threshold = 255;
  for (let i = 0; i < 255; i++) {
    weight += histogram[i];
    dark += histogram[i]*i;
    if (!weight || weight === n) continue;
    const difference = dark/weight - (sum-dark)/(n-weight);
    const score = weight*(n-weight)*difference*difference;
    if (score > best) { best = score; threshold = i; }
  }
  return threshold;
}

// Take the convex hull of the largest light region. Only the leftmost and
// rightmost pixel in each row can lie on its hull, even with ink holes inside.
function paperCorners(points) {
  points.sort((a,b) => a.x-b.x || a.y-b.y);
  function half(points) {
    const hull = [];
    for (const p of points) {
      while (hull.length >= 2 && cross(hull[hull.length-2], hull[hull.length-1], p) <= 0) hull.pop();
      hull.push(p);
    }
    hull.pop();
    return hull;
  }
  const hull = [...half(points), ...half(points.reverse())];
  while (hull.length > 4) {
    let cheapest = 0, area = Infinity;
    for (let i = 0; i < hull.length; i++) {
      const loss = cross(hull[(i+hull.length-1)%hull.length], hull[i], hull[(i+1)%hull.length]);
      if (loss < area) { cheapest = i; area = loss; }
    }
    hull.splice(cheapest, 1);
  }
  if (hull.length !== 4) return null;
  let start = 0;
  for (let i = 1; i < 4; i++) if (hull[i].x+hull[i].y < hull[start].x+hull[start].y) start = i;
  return hull.slice(start).concat(hull.slice(0, start));
}

function paperAtThreshold({w,h,gray}, threshold) {
  const visited = new Uint8Array(w*h), queue = new Int32Array(w*h);
  let largest = w*h*0.16, corners = null;
  for (let i = 0; i < gray.length; i++) {
    if (visited[i] || gray[i] <= threshold) continue;
    let end = 1;
    visited[i] = 1;
    queue[0] = i;
    for (let j = 0; j < end; j++) {
      const p = queue[j], x = p % w;
      for (let dir = 0; dir < 4; dir++) {
        if ((!x && dir === 0) || (x === w-1 && dir === 1)) continue;
        const q = dir < 2 ? p + (dir ? 1 : -1) : p + (dir === 2 ? w : -w);
        if (q >= 0 && q < gray.length && !visited[q] && gray[q] > threshold) {
          queue[end++] = q; visited[q] = 1;
        }
      }
    }
    if (end < largest) continue;
    const left = new Int16Array(h).fill(w), right = new Int16Array(h).fill(-1);
    for (let j = 0; j < end; j++) {
      const x = queue[j]%w, y = (queue[j]-x)/w;
      left[y] = Math.min(left[y], x); right[y] = Math.max(right[y], x);
    }
    const points = [];
    for (let y = 0; y < h; y++) if (right[y] >= left[y]) {
      points.push({x:(left[y]+0.5)/w, y:(y+0.5)/h}, {x:(right[y]+0.5)/w, y:(y+0.5)/h});
    }
    largest = end;
    corners = paperCorners(points);
  }
  if (!validQuad(corners)) return null;
  const area = (cross(corners[0],corners[1],corners[2]) + cross(corners[0],corners[2],corners[3])) / 2;
  if (area > 0.98 || largest/(w*h) < area*0.66 || largest/(w*h) > area*1.12) return null;
  // Check that the sides actually separate light paper from the desk. This
  // rejects a rectangular highlight on an otherwise featureless sheet.
  const read = (x,y) => gray[clamp(Math.floor(y),0,h-1)*w + clamp(Math.floor(x),0,w-1)];
  let supported = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i+1)%4], dx = (b.x-a.x)*w, dy = (b.y-a.y)*h;
    const step = Math.max(2, Math.min(w,h)*0.012)/Math.hypot(dx,dy);
    let visible = 0, separated = 0;
    for (let j = 1; j < 16; j++) {
      const x = a.x*w + dx*j/16, y = a.y*h + dy*j/16;
      const ox = x+dy*step, oy = y-dx*step;
      if (ox < 0 || oy < 0 || ox >= w || oy >= h) continue;
      visible++;
      if (read(x-dy*step,y+dx*step) - read(ox,oy) >= 15) separated++;
    }
    if (visible >= 6 && separated/visible >= 0.6) supported++;
    else if (visible >= 6) return null;
  }
  return supported >= 2 ? corners : null;
}

function findPaper(frame) {
  const {histogram, w, h} = frame;
  let total = 0, paper = 0;
  while (paper < 255 && (total += histogram[paper]) < w*h*0.8) paper++;
  const desk = median(frame.border);
  const threshold = otsu(histogram, w*h);
  if (paper-desk > 18) {
    const candidate = paperAtThreshold(frame, (paper+desk)/2);
    if (candidate) return candidate;
  }
  return paperAtThreshold(frame, threshold);
}

function dimensions(w, h, quad) {
  const side = (a,b) => Math.hypot((a.x-b.x)*w, (a.y-b.y)*h);
  const [a,b,c,d] = quad;
  return [Math.max(side(a,b),side(d,c)), Math.max(side(a,d),side(b,c))];
}

// A diagram beside its prompt also creates a white gutter. Split only when
// both columns show multiple separate rows of text across much of the page.
function looksLikeColumn(ink, w, h, left, right) {
  let first = h, last = -1, rows = 0, run = 0;
  for (let y = 0; y < h; y++) {
    let count = 0;
    for (let x = left; x < right; x++) count += ink[y*w+x];
    if (count >= Math.max(3,(right-left)*0.016)) {
      if (!run) rows++;
      run++;
      first = Math.min(first,y);
      last = y;
    } else run = 0;
  }
  return rows >= 4 && last-first >= h*0.46;
}

function questionQuad(frame, page, point) {
  const map = projectiveMap(page), tap = point ? inversePoint(map, point) : {x:0.5,y:0.5};
  if (tap.x < 0 || tap.y < 0 || tap.x > 1 || tap.y > 1) return null;
  const [w,h] = dimensions(frame.w, frame.h, page).map(Math.round);
  if (w < 24 || h < 24) return null;
  const stride = w+1, sums = new Uint32Array(stride*(h+1)), pixels = new Uint8Array(w*h);
  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = 0; x < w; x++) {
      const p = mapped(map, (x+0.5)/w, (y+0.5)/h);
      const v = frame.gray[clamp(Math.floor(p.y*frame.h),0,frame.h-1)*frame.w + clamp(Math.floor(p.x*frame.w),0,frame.w-1)];
      pixels[y*w+x] = v;
      sum += v;
      sums[(y+1)*stride+x+1] = sum + sums[y*stride+x+1];
    }
  }
  // Local contrast separates ink from shadows across the paper. Suppress
  // narrow gutters only when ink on both sides confirms a two-column layout.
  const r = Math.max(5,Math.round(Math.min(w,h)*0.024)), margin = Math.max(2,Math.ceil(Math.min(w,h)*0.013));
  const columns = new Uint16Array(w);
  const ink = new Uint8Array(w*h);
  for (let y = margin; y < h-margin; y++) {
    const y0 = Math.max(0,y-r)*stride, y1 = Math.min(h,y+r+1)*stride;
    for (let x = margin; x < w-margin; x++) {
      const x0 = Math.max(0,x-r), x1 = Math.min(w,x+r+1);
      const avg = (sums[y1+x1]-sums[y0+x1]-sums[y1+x0]+sums[y0+x0])/((x1-x0)*(y1-y0)/stride);
      if (avg - pixels[y*w+x] > Math.max(15, avg*0.095)) { ink[y*w+x] = 1; columns[x]++; }
    }
  }
  let xStart = margin, xEnd = w-margin;
  if (point) {
    const limit = Math.floor(w*0.7);
    let x = Math.floor(w*0.3);
    while (x < limit) {
      if (columns[x]) { x++; continue; }
      const start = x;
      while (x < limit && !columns[x]) x++;
      if (x-start < w*0.046) continue;
      const mid = Math.floor((x+start)/2);
      if (!looksLikeColumn(ink,w,h,margin,start) || !looksLikeColumn(ink,w,h,x,w-margin)) continue;
      if (tap.x*w < mid) xEnd = mid; else xStart = mid;
      break;
    }
  }
  const lines = [];
  let line;
  for (let y = margin; y < h-margin; y++) {
    let hits = 0, left = xEnd, right = xStart;
    for (let x = xStart; x < xEnd; x++) if (ink[y*w+x]) {
      left = Math.min(left,x); right = x; hits++;
    }
    if (hits < Math.max(2,(xEnd-xStart)*0.006)) continue;
    if (!line || y-line.bottom > 2) {
      line = {left,right,top:y,bottom:y}; lines.push(line);
    } else { line.left = Math.min(line.left,left); line.right = Math.max(line.right,right); line.bottom = y; }
  }
  if (lines.length < 2) return null;
  const lineHeight = median(lines.map(l => l.bottom-l.top+1));
  const gaps = lines.slice(1).map((l,i) => l.top-lines[i].bottom-1).sort((a,b) => a-b);
  const gap = Math.max(h*0.046, lineHeight*2.5, gaps[Math.floor((gaps.length-1)*0.3)]*2.3);
  const blocks = [];
  for (const l of lines) {
    const b = blocks[blocks.length-1];
    if (!b || l.top-b.bottom-1 > gap) blocks.push({...l, lines:1});
    else { b.bottom = l.bottom; b.left = Math.min(b.left,l.left); b.right = Math.max(b.right,l.right); b.lines++; }
  }
  const y = tap.y*h;
  const dist = b => Math.max(b.top-y, y-b.bottom, 0);
  const b = blocks.reduce((best,b) => dist(b) < dist(best) ? b : best);
  if (b.lines < 2 || b.right-b.left < (xEnd-xStart)*0.13 || (point && dist(b) > Math.max(gap,h*0.055))) return null;
  // A detached equation, answer space, or diagram might belong to the tapped
  // block. With ambiguous neighbors the editor keeps its manual selection.
  const index = blocks.indexOf(b);
  if (blocks[index-1]?.lines === 1 || blocks[index+1]?.lines === 1) return null;
  // Keep whitespace around subscripts, handwriting, and small diagram marks.
  const px = Math.max(4,w*0.032,lineHeight), py = Math.max(4,h*0.025,lineHeight*0.9);
  const left = clamp(b.left-px, xStart === margin ? 0 : xStart, w)/w;
  const right = clamp(b.right+1+px,0, xEnd === w-margin ? w : xEnd)/w;
  const top = Math.max(0,b.top-py)/h, bottom = Math.min(h,b.bottom+1+py)/h;
  const quad = [mapped(map,left,top),mapped(map,right,top),mapped(map,right,bottom),mapped(map,left,bottom)];
  return validQuad(quad) ? quad : null;
}

export function suggestQuad(image, {mode='question', point} = {}) {
  if (!image || !Number.isInteger(image.width) || !Number.isInteger(image.height) ||
    Math.min(image.width,image.height) < 24 || image.data?.length !== image.width*image.height*4) return null;
  if (point && (!Number.isFinite(point.x) || !Number.isFinite(point.y))) return null;
  const frame = grayscale(image), page = findPaper(frame);
  if (mode === 'page') return page;
  return mode === 'question' ? questionQuad(frame, page || square, point) : null;
}

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  return canvas;
}

// Read one source patch per output tile. A 48 MP camera image never needs a
// second full-sized pixel array. Downsample very large patches in the browser.
function readPatch(source, ctx, scratch, corners) {
  const xs = corners.map(p => p.x*source.width-0.5), ys = corners.map(p => p.y*source.height-0.5);
  const x = clamp(Math.floor(Math.min(...xs)),0,source.width-1), y = clamp(Math.floor(Math.min(...ys)),0,source.height-1);
  const width = clamp(Math.ceil(Math.max(...xs))+1,x+1,source.width)-x;
  const height = clamp(Math.ceil(Math.max(...ys))+1,y+1,source.height)-y;
  const scale = Math.min(1, 1600/Math.max(width,height), Math.sqrt(512*1024/(width*height)));
  if (scale === 1) return {image:ctx.getImageData(x,y,width,height), x,y,sx:1,sy:1};
  scratch.width = Math.max(1,Math.round(width*scale)); scratch.height = Math.max(1,Math.round(height*scale));
  const tmp = scratch.getContext('2d', {willReadFrequently:true});
  tmp.imageSmoothingQuality = 'high';
  tmp.drawImage(source,x,y,width,height,0,0,scratch.width,scratch.height);
  return {image:tmp.getImageData(0,0,scratch.width,scratch.height), x,y,sx:scratch.width/width,sy:scratch.height/height};
}

function warpTile(source, map, width, height, left, top, tile, patch) {
  const {image,x,y,sx,sy} = patch, data = image.data;
  let out = 0;
  for (let j = 0; j < tile.height; j++) {
    const u = (left+0.5)/width, v = (top+j+0.5)/height;
    let X = map.ax*u + map.bx*v + map.cx, Y = map.ay*u + map.by*v + map.cy, Z = map.g*u + map.h*v + 1;
    for (let i = 0; i < tile.width; i++, X+=map.ax/width, Y+=map.ay/width, Z+=map.g/width) {
      const a = clamp((X/Z*source.width-x)*sx-0.5,0,image.width-1), b = clamp((Y/Z*source.height-y)*sy-0.5,0,image.height-1);
      const ax = Math.floor(a), by = Math.floor(b), fx = a-ax, fy = b-by;
      const tl = (by*image.width+ax)*4, tr = tl+(ax+1 < image.width ? 4 : 0);
      const offset = by+1 < image.height ? image.width*4 : 0;
      for (let k = 0; k < 4; k++) {
        tile.data[out++] = (data[tl+k]*(1-fx)+data[tr+k]*fx)*(1-fy) +
          (data[tl+offset+k]*(1-fx)+data[tr+offset+k]*fx)*fy;
      }
    }
  }
}

function checkCancelled(signal) {
  if (signal?.aborted) throw new DOMException('已取消图片处理。','AbortError');
}

export async function rectifiedCanvas(source, quad, {longEdge=2800, signal} = {}) {
  checkCancelled(signal);
  if (!source?.width || !source.height || !validQuad(quad) || !Number.isFinite(longEdge) || longEdge < 1) {
    throw new RangeError('请重新调整照片四角。');
  }
  const [w,h] = dimensions(source.width,source.height,quad);
  const scale = Math.min(1, Math.min(longEdge,4096)/Math.max(w,h));
  const width = Math.max(1,Math.round(w*scale)), height = Math.max(1,Math.round(h*scale));
  const result = makeCanvas(width,height), output = result.getContext('2d');
  const [a,b,c,d] = quad;
  if (a.y === b.y && c.y === d.y && a.x === d.x && b.x === c.x && b.x > a.x) {
    output.imageSmoothingQuality = 'high';
    output.drawImage(source,a.x*source.width,a.y*source.height,w,h,0,0,width,height);
    return result;
  }
  const map = projectiveMap(quad), ctx = source.getContext('2d'), scratch = makeCanvas(1,1);
  let lastYield = performance.now();
  try {
    for (let top = 0; top < height; top += 128) {
      for (let left = 0; left < width; left += 384) {
        checkCancelled(signal);
        const tw = Math.min(384,width-left), th = Math.min(128,height-top);
        const corners = square.map(p => mapped(map,(left+p.x*tw)/width,(top+p.y*th)/height));
        const patch = readPatch(source,ctx,scratch,corners), tile = output.createImageData(tw,th);
        warpTile(source,map,width,height,left,top,tile,patch);
        output.putImageData(tile,left,top);
        if (performance.now()-lastYield > 24) {
          await new Promise(resolve => setTimeout(resolve,0));
          lastYield = performance.now();
        }
      }
    }
    checkCancelled(signal);
  } catch (error) {
    result.width = result.height = 1;
    throw error;
  } finally { scratch.width = scratch.height = 1; }
  return result;
}
