// Mozilla PDF.js is loaded locally only when a student chooses a PDF.
const library = '/vendor/pdfjs-5.6.205/';

export async function pdfPages(file, remaining = 12, onPage = () => {}) {
  if (!remaining) throw new Error('已达到每份 12 页的上限。');
  if (!file.size || file.size > 40 * 1024 * 1024) throw new Error('请选择 40 MB 以内的非空 PDF。');
  const pdf = await import(library + 'pdf.js');
  pdf.GlobalWorkerOptions.workerSrc = library + 'pdf.worker.js';
  const task = pdf.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    cMapUrl: library + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: library + 'standard_fonts/', wasmUrl: library + 'wasm/',
    iccUrl: library + 'iccs/', disableFontFace: true, isEvalSupported: false,
    stopAtErrors: true, maxImageSize: 32 * 1024 * 1024,
  });
  try {
    const document = await task.promise;
    if (document.numPages > remaining) throw new RangeError('这份 PDF 有 ' + document.numPages + ' 页，当前还能添加 ' + remaining + ' 页。请拆分后上传。');
    const pages = [];
    for (let i = 1; i <= document.numPages; i++) {
      onPage(i,document.numPages);
      const page = await document.getPage(i);
      const natural = page.getViewport({scale:1});
      const viewport = page.getViewport({scale:2600 / Math.max(natural.width, natural.height)});
      const canvas = window.document.createElement('canvas');
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      try {
        await page.render({canvas, viewport, background:'white'}).promise;
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.94));
        if (!blob) throw new Error();
        pages.push(new File([blob], file.name.replace(/\.pdf$/i, '') + '-第' + i + '页.jpg', {type:'image/jpeg'}));
      } finally {
        page.cleanup();
        canvas.width = canvas.height = 0;
      }
    }
    return pages;
  } catch (error) {
    if (error instanceof RangeError) throw error;
    if (error.name === 'PasswordException') throw new Error('这份 PDF 已加密。请先解锁，或上传各页的照片。');
    throw new Error('无法读取这份 PDF。请重新导出，或拍照上传。');
  } finally {
    await task.destroy();
  }
}
