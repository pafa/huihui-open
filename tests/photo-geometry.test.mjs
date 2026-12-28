import assert from 'node:assert/strict';
import test from 'node:test';
import {rectifiedCanvas, suggestQuad, validQuad} from '../web/photo-geometry.js';

function raster(width,height,shade) {
  const data = new Uint8ClampedArray(width*height*4);
  for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
    const v = shade(x,y);
    const i = (y*width+x)*4;
    data[i] = data[i+1] = data[i+2] = v;
    data[i+3] = 255;
  }
  return {width,height,data};
}
const point = ([x,y]) => ({x,y});
const full = [[0,0],[1,0],[1,1],[0,1]].map(point);

test('only convex clockwise corners in bounds can be exported', () => {
  assert.ok(validQuad(full));
  for (const q of [null, [], [full[0],full[1],full[3],full[2]], [full[0],full[1],full[1],full[3]],
    [{x:0,y:-0.01},...full.slice(1)], [{x:NaN,y:0},...full.slice(1)], [...full].reverse()]) {
    assert.equal(validQuad(q), false);
  }
});

test('page follows the four slanted paper edges despite ink and a gradient on the desk', () => {
  const expected = [[0.18,0.12],[0.91,0.21],[0.77,0.94],[0.06,0.79]].map(point);
  const width = 420, height = 320;
  const sheet = raster(width,height,(x,y) => {
    const inside = expected.every((a,i) => {
      const b = expected[(i+1)%4];
      return (b.x-a.x)*(y/height-a.y) >= (b.y-a.y)*(x/width-a.x);
    });
    if (!inside) return 105+55*y/height;
    return y > 90 && y < 210 && x > 100 && x < 260 && y%17 < 4 && x%10 < 8 ? 35 : 244;
  });
  const got = suggestQuad(sheet,{mode:'page'});
  assert.ok(validQuad(got));
  expected.forEach((p,i) => assert.ok(Math.hypot(got[i].x-p.x,got[i].y-p.y)<0.016));
});

function inkLine(x,y,tops,left,right) {
  return x>=left && x<right && (x-left)%11<8 && tops.some(top => y>=top && y<top+6);
}

test('tap covers the prompt, answer lines and diagram without selecting its neighbor', () => {
  const image = raster(320,360,(x,y) => {
    const text = inkLine(x,y,[28,43,59,178,194,238],27,258);
    const diagram = y>=202 && y<=225 && x>=200 && x<=279 && (y%11<3 || x%18<3);
    return text || diagram ? 51 : 238-x*0.08;
  });
  for (const tapY of [185,218,240]) {
    const q = suggestQuad(image,{mode:'question',point:{x:0.7,y:tapY/360}});
    assert.ok(validQuad(q));
    assert.ok(q[0].y > 65/360 && q[0].y < 178/360 && q[2].y > 244/360);
    assert.ok(q[0].x < 27/320 && q[2].x > 279/320);
  }
  const first = suggestQuad(image,{mode:'question',point:{x:0.4,y:0.12}});
  assert.ok(first[0].y < 28/360 && first[2].y < 178/360 && first[2].y > 65/360);
});

test('a clear central gutter lets a tap select a question in the right column', () => {
  const image = raster(420,280,(x,y) => inkLine(x,y,[31,48,65,174,189,204],20,183) ||
    inkLine(x,y,[33,49,65,180,196,214],234,399) ? 50 : 238);
  const q = suggestQuad(image,{mode:'question',point:{x:0.84,y:0.72}});
  assert.ok(validQuad(q));
  assert.ok(q[0].x>183/420 && q[0].x<234/420 && q[2].x>399/420);
  assert.ok(q[0].y>71/280 && q[0].y<180/280 && q[2].y>220/280);
});

test('a prompt beside one diagram keeps the diagram across the white gutter', () => {
  const sheet = raster(420,300,(x,y) => {
    const prompt = inkLine(x,y,[30,45,60,230,245,260],22,175);
    const diagram = x>=245 && x<=380 && y>=36 && y<=67 && (x===245 || x===380 || y===36 || y===67);
    return prompt || diagram ? 35 : 240;
  });
  const q = suggestQuad(sheet,{mode:'question',point:{x:0.21,y:0.16}});
  assert.ok(validQuad(q));
  assert.ok(q[0].x<22/420 && q[2].x>380/420 && q[2].y<230/300);
});

test('a detached single equation leaves the full question available for manual selection', () => {
  const sheet = raster(300,300,(x,y) => inkLine(x,y,[20,34,48,91,168,184],28,220) ? 24 : 244);
  assert.equal(suggestQuad(sheet,{mode:'question',point:{x:0.3,y:0.12}}),null);
});

test('blank, ambiguous single-line and taps far from any text leave manual framing available', () => {
  const blank = raster(240,200,() => 246);
  assert.equal(suggestQuad(blank,{mode:'question'}),null);
  assert.equal(suggestQuad(blank,{mode:'page'}),null);
  const single = raster(240,200,(x,y) => inkLine(x,y,[45],20,200) ? 40 : 246);
  assert.equal(suggestQuad(single,{mode:'question'}),null);
  const top = raster(240,200,(x,y) => inkLine(x,y,[20,35,50],20,200) ? 40 : 246);
  assert.equal(suggestQuad(top,{mode:'question',point:{x:0.5,y:0.95}}),null);
});

test('perspective export samples the intersection of the diagonals at the output center', async t => {
  // Synthetic coordinate gradients provide a reference independent of the warp.
  const w=700, h=540;
  const source = {width:w,height:h,getContext:() => ({getImageData(left,top,width,height) {
    const data = new Uint8ClampedArray(width*height*4);
    for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
      const i = (y*width+x)*4;
      data[i] = (left+x+0.5)/w*255; data[i+1] = (top+y+0.5)/h*255; data[i+3] = 255;
    }
    return {data,width,height};
  }})};
  let cancelExport;
  const canvases = [];
  const original = Object.getOwnPropertyDescriptor(globalThis,'document');
  t.after(() => original ? Object.defineProperty(globalThis,'document',original) : delete globalThis.document);
  globalThis.document = {createElement() { const element = {
    getContext() { const canvas=this; return {
      createImageData:(width,height) => ({width,height,data:new Uint8ClampedArray(width*height*4)}),
      putImageData(tile,left,top) {
        cancelExport?.abort();
        canvas.data ??= new Uint8ClampedArray(canvas.width*canvas.height*4);
        for (let y=0; y<tile.height; y++) canvas.data.set(tile.data.subarray(y*tile.width*4,(y+1)*tile.width*4),
          ((top+y)*canvas.width+left)*4);
      }
    }; }
  }; canvases.push(element); return element; }};
  const quad = [[0.35,0.1],[0.65,0.1],[0.95,0.9],[0.05,0.9]].map(point);
  const out = await rectifiedCanvas(source,quad,{longEdge:550});
  assert.equal(out.width,550);
  const center = (Math.floor(out.height/2)*out.width+Math.floor(out.width/2))*4;
  assert.ok(Math.abs(out.data[center]/255-0.5)<0.01);
  assert.ok(Math.abs(out.data[center+1]/255-0.3)<0.01);
  assert.deepEqual([...out.data.slice(-4)].map(n => Math.round(n/25.5)),[9,9,0,10]);
  cancelExport = new AbortController();
  await assert.rejects(rectifiedCanvas(source,quad,{signal:cancelExport.signal}),{name:'AbortError'});
  assert.deepEqual(canvases.slice(-2).map(c => [c.width,c.height]),[[1,1],[1,1]]);
  await assert.rejects(rectifiedCanvas(source,[quad[0],quad[0],quad[0],quad[0]]),RangeError);
});
