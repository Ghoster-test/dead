export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if ((url.searchParams.get('key') || '') !== env.DMS_KEY) {
      return json({ error: 'forbidden' }, 403);
    }

    if (p === '/status') {
      const until = parseInt((await env.DMS_KV.get('until')) || '0', 10);
      const now = Date.now();
      return json({ now, until, armed: !!until, expired: until ? now >= until : false });
    }

    if (request.method === 'POST' && p === '/set') {
      const form = await request.formData();
      const interval = parseInt(form.get('interval') || '0', 10);
      const until = parseInt(form.get('until') || '0', 10);
      let deadline = 0;
      if (interval > 0) deadline = Date.now() + interval * 60000;
      else if (until > 0) deadline = until;
      if (!deadline) return json({ error: 'podaj interval (minuty) lub until (ms)' }, 400);
      await env.DMS_KV.put('until', String(deadline));
      return json({ ok: true, until: deadline, expired: Date.now() >= deadline });
    }

    if (request.method === 'POST' && p === '/reset') {
      await env.DMS_KV.delete('until');
      return json({ ok: true });
    }

    return json({ error: 'nieznana trasa' }, 404);
  }
};

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    }
  });
}