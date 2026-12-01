export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 凡是访问 /api/ 的请求，交给后端接口处理
    if (url.pathname.startsWith('/api/')) {
      try {
        const mod = await import('./functions/api/[[path]].js');
        if (typeof mod.onRequest === 'function') {
          return await mod.onRequest({
            request,
            env,
            ctx,
            params: { path: url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean) }
          });
        }
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // 其他网页请求，交给静态网页文件（如 index.html）
    return env.ASSETS.fetch(request);
  }
};
