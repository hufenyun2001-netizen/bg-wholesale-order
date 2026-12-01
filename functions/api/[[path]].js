export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method;

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  };

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  try {
    // 1. 客户口令登录 + 设备数量校验（默认最多2台设备）
    if (path === 'login' && method === 'POST') {
      const { passcode, device_token, device_info } = await request.json();
      if (!passcode || !device_token) {
        return json({ error: '请输入口令' }, 400, headers);
      }

      const customer = await env.DB.prepare(
        'SELECT id, name, passcode, max_devices FROM customers WHERE passcode = ?'
      ).bind(passcode.trim()).first();

      if (!customer) {
        return json({ error: '口令无效，请核对后重试' }, 401, headers);
      }

      const devices = await env.DB.prepare(
        'SELECT id, device_token FROM customer_devices WHERE customer_id = ?'
      ).bind(customer.id).all();

      const existing = (devices.results || []).find(d => d.device_token === device_token);
      if (existing) {
        await env.DB.prepare(
          'UPDATE customer_devices SET last_seen = CURRENT_TIMESTAMP, device_info = ? WHERE id = ?'
        ).bind(device_info || 'Mobile', existing.id).run();
      } else {
        const currentCount = (devices.results || []).length;
        const limit = customer.max_devices || 2;
        if (currentCount >= limit) {
          return json({
            error: `该口令已绑定 ${currentCount} 台设备（上限 ${limit} 台）。如需增加设备数量，请联系批发商申请。`
          }, 403, headers);
        }
        await env.DB.prepare(
          'INSERT INTO customer_devices (customer_id, device_token, device_info) VALUES (?, ?, ?)'
        ).bind(customer.id, device_token, device_info || 'Mobile').run();
      }

      return json({
        ok: true,
        customer: { id: customer.id, name: customer.name }
      }, 200, headers);
    }

    // 2. 获取商品列表（需校验口令与已绑定设备）
    if (path === 'products' && method === 'GET') {
      const passcode = url.searchParams.get('passcode') || '';
      const device_token = url.searchParams.get('device_token') || '';
      const auth = await verifyCustomerDevice(env.DB, passcode, device_token);
      if (!auth.ok) return json({ error: auth.error }, 401, headers);

      const rows = await env.DB.prepare(
        'SELECT id, sku, name, price, image_url, colors, sizes FROM products WHERE active = 1 ORDER BY id DESC'
      ).all();

      return json({ ok: true, products: rows.results || [] }, 200, headers);
    }

    // 3. 提交订单（存入 D1 + 推送企业微信带单据链接）
    if (path === 'orders' && method === 'POST') {
      const { passcode, device_token, items, note } = await request.json();
      const auth = await verifyCustomerDevice(env.DB, passcode, device_token);
      if (!auth.ok) return json({ error: auth.error }, 401, headers);

      if (!Array.isArray(items) || items.length === 0) {
        return json({ error: '请先选择商品和数量' }, 400, headers);
      }

      let totalQty = 0;
      let totalAmount = 0;
      for (const item of items) {
        const q = Number(item.qty || 0);
        const p = Number(item.price || 0);
        if (q > 0) {
          totalQty += q;
          totalAmount += q * p;
        }
      }

      const orderNo = 'BG' + Date.now().toString().slice(-8);
      await env.DB.prepare(
        `INSERT INTO orders (order_no, customer_id, customer_name, items_json, total_qty, total_amount, note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        orderNo,
        auth.customer.id,
        auth.customer.name,
        JSON.stringify(items),
        totalQty,
        Number(totalAmount.toFixed(2)),
        note || ''
      ).run();

      const sheetUrl = `${url.origin}/#order=${orderNo}`;
      if (env.WECHAT_WEBHOOK) {
        const previewLines = items.slice(0, 8).map(it =>
          `• ${it.name}（${it.sku}）${it.color || ''}${it.size ? ' / ' + it.size : ''} × ${it.qty}`
        ).join('\n');
        const moreText = items.length > 8 ? `\n...共 ${items.length} 项明细` : '';
        const textMsg =
          `【新批发选货单】${orderNo}\n` +
          `客户：${auth.customer.name}\n` +
          `总件数：${totalQty} 件 | 合计：${totalAmount.toFixed(2)}\n` +
          (note ? `备注：${note}\n` : '') +
          `----------------\n` +
          `${previewLines}${moreText}\n` +
          `----------------\n` +
          `点开查看完整带缩略图订单：\n${sheetUrl}`;

        await fetch(env.WECHAT_WEBHOOK, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            msgtype: 'text',
            text: { content: textMsg }
          })
        }).catch(() => {});
      }

      return json({
        ok: true,
        order_no: orderNo,
        total_qty: totalQty,
        total_amount: Number(totalAmount.toFixed(2)),
        order_url: sheetUrl
      }, 200, headers);
    }

    // 4. 查看单张带缩略图订单单据
    if (path === 'order-detail' && method === 'GET') {
      const orderNo = url.searchParams.get('order_no') || '';
      const order = await env.DB.prepare(
        'SELECT order_no, customer_name, items_json, total_qty, total_amount, note, created_at FROM orders WHERE order_no = ?'
      ).bind(orderNo).first();

      if (!order) return json({ error: '订单不存在' }, 404, headers);
      return json({
        ok: true,
        order: {
          ...order,
          items: JSON.parse(order.items_json || '[]')
        }
      }, 200, headers);
    }

    // 5. 管理员接口（管理客户口令、设备上限、重置设备、商品、历史订单）
    if (path.startsWith('admin/')) {
      const adminPass = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') || '';
      if (!env.ADMIN_PASS || adminPass !== env.ADMIN_PASS) {
        return json({ error: '管理员密码错误' }, 401, headers);
      }

      const sub = path.replace('admin/', '');

      if (sub === 'dashboard' && method === 'GET') {
        const customers = await env.DB.prepare(
          `SELECT c.*, (SELECT COUNT(*) FROM customer_devices d WHERE d.customer_id = c.id) AS bound_devices
           FROM customers c ORDER BY c.id DESC`
        ).all();
        const products = await env.DB.prepare(
          'SELECT id, sku, name, price, image_url, colors, sizes, active FROM products ORDER BY id DESC'
        ).all();
        const orders = await env.DB.prepare(
          'SELECT id, order_no, customer_name, items_json, total_qty, total_amount, note, created_at FROM orders ORDER BY id DESC LIMIT 100'
        ).all();

        return json({
          ok: true,
          customers: customers.results || [],
          products: products.results || [],
          orders: (orders.results || []).map(o => ({ ...o, items: JSON.parse(o.items_json || '[]') }))
        }, 200, headers);
      }

      if (sub === 'customers' && method === 'POST') {
        const { name, passcode, max_devices } = await request.json();
        if (!name || !passcode) return json({ error: '请填写客户名称和口令' }, 400, headers);
        await env.DB.prepare(
          'INSERT INTO customers (name, passcode, max_devices) VALUES (?, ?, ?)'
        ).bind(name.trim(), passcode.trim(), Number(max_devices || 2)).run();
        return json({ ok: true }, 200, headers);
      }

      if (sub === 'customer-update' && method === 'POST') {
        const { id, max_devices, reset_devices } = await request.json();
        if (typeof max_devices === 'number') {
          await env.DB.prepare('UPDATE customers SET max_devices = ? WHERE id = ?').bind(max_devices, id).run();
        }
        if (reset_devices) {
          await env.DB.prepare('DELETE FROM customer_devices WHERE customer_id = ?').bind(id).run();
        }
        return json({ ok: true }, 200, headers);
      }

      if (sub === 'products' && method === 'POST') {
        const { sku, name, price, image_url, colors, sizes } = await request.json();
        if (!sku || !name || !image_url) return json({ error: '请填写款号、名称和商品图' }, 400, headers);
        await env.DB.prepare(
          `INSERT INTO products (sku, name, price, image_url, colors, sizes, active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`
        ).bind(
          sku.trim(),
          name.trim(),
          Number(price || 0),
          image_url,
          (colors || '默认色').trim(),
          (sizes || '').trim()
        ).run();
        return json({ ok: true }, 200, headers);
      }

      if (sub === 'product-delete' && method === 'POST') {
        const { id } = await request.json();
        await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
        return json({ ok: true }, 200, headers);
      }
    }

    return json({ error: '接口不存在' }, 404, headers);
  } catch (err) {
    return json({ error: err.message || '服务器异常' }, 500, headers);
  }
}

async function verifyCustomerDevice(db, passcode, device_token) {
  if (!passcode || !device_token) return { ok: false, error: '未登录或缺少设备信息' };
  const customer = await db.prepare(
    'SELECT id, name, max_devices FROM customers WHERE passcode = ?'
  ).bind(passcode.trim()).first();
  if (!customer) return { ok: false, error: '口令已失效' };

  const dev = await db.prepare(
    'SELECT id FROM customer_devices WHERE customer_id = ? AND device_token = ?'
  ).bind(customer.id, device_token).first();
  if (!dev) return { ok: false, error: '当前设备未授权，请重新输入口令验证' };

  return { ok: true, customer };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers });
}
