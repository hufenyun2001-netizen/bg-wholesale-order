export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      const mod = await import('./functions/api/[[path]].js');
      return mod.onRequest({ request, env, ctx });
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }

    const html = await import('./index.html', { with: { type: 'text' } }).catch(() => null);
    if (html && html.default) {
      return new Response(html.default, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    }

    return new Response('Not found', { status: 404 });
  }
};
