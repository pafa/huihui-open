import {toBase64} from "./http.js";

// The payload has one user message. Read and encode at most one original JPEG per lane.
// A chunk divisible by three only needs base64 padding at the end of each image.
function* jsonParts(payload, readImages) {
  const {input, messages, ...options} = payload;
  if (messages) {
    yield JSON.stringify(options).slice(0, -1) + ',"messages":[' + JSON.stringify(messages[0]) +
      ',{"role":"user","content":[' + JSON.stringify(messages[1].content[0]);
  } else {
    yield JSON.stringify(options).slice(0, -1) + ',"input":[{"role":"user","content":[' + JSON.stringify(input[0].content[0]);
  }
  const chunkSize = 48 * 1024;
  for (const read of readImages) {
    const bytes = read();
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("Missing original image");
    yield messages ? ',{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,' :
      ',{"type":"input_image","image_url":"data:image/jpeg;base64,';
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      yield toBase64(bytes.subarray(offset, offset + chunkSize));
    }
    yield messages ? '"}}' : '","detail":"high"}';
  }
  yield ']}]}';
}

export function imageRequestBody(payload, readImages) {
  const encoder = new TextEncoder();
  const parts = jsonParts(payload, readImages);
  return new ReadableStream({
    pull(controller) {
      const step = parts.next();
      if (step.done) controller.close();
      else controller.enqueue(encoder.encode(step.value));
    },
    cancel() { parts.return(); },
  });
}
