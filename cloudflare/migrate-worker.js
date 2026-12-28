// A short-lived authenticated Wrangler remote development session runs this relay.
// The public notebook Worker never dispatches an HTTP request to the migration RPC.
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || path !== "/v1/transfer" || !request.headers.has("X-Huihui-Signature"))
      return new Response(null, {status:404});
    const notebook = env.NOTEBOOK.get(env.NOTEBOOK.idFromName("huihui"));
    return notebook.migration(request);
  },
};
