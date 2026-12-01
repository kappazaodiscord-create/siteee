// discord-webhook.js — para usares no server.js (Node 18+). O URL fica em variável de ambiente, nunca no site.
//   DISCORD_WEBHOOK="https://discord.com/api/webhooks/..." node server.js
//
// No server.js:
//   const { notifyDiscord } = require('./discord-webhook');
//   • no POST /tickets      → depois de guardar:  notifyDiscord('ticket', ticket, ticket.texto, ticket);
//   • no POST /ticket/reply → depois de guardar:  notifyDiscord('reply',  ticket, text,         body);
const cut = (v, n) => { v = String(v == null ? '' : v); return v.length > n ? v.slice(0, n - 1) + '…' : v; };

function notifyDiscord(kind, t, text, x = {}) {
  const url = process.env.DISCORD_WEBHOOK;
  if (!url) return;
  const isNew = kind === 'ticket';
  const links = (x.links || []).slice(0, 8), nImg = (x.imgs || []).length;
  const fields = [
    { name: 'Cliente', value: cut(t.nome || '?', 200), inline: true },
    { name: 'Discord', value: cut(t.discord || '?', 200), inline: true },
    { name: 'Tipo', value: cut(t.tipo || '?', 100), inline: true },
  ];
  if (links.length) fields.push({ name: 'Links', value: cut(links.map(l => '<' + l + '>').join('\n'), 1000) });
  if (nImg) fields.push({ name: 'Imagens', value: nImg + ' anexada(s)', inline: true });
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'Kappa · Tickets',
      allowed_mentions: { parse: [] },
      embeds: [{
        title: (isNew ? '🎫 Novo ticket #' : '💬 Nova mensagem no ticket #') + t.id,
        description: cut(text, 1800),
        color: isNew ? 0x8b5cf6 : 0x22e07a,
        fields, footer: { text: 'Kappa' }, timestamp: new Date().toISOString(),
      }],
    }),
  }).catch(e => console.error('Webhook Discord falhou:', e.message));
}

module.exports = { notifyDiscord };
