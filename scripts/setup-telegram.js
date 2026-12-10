// Registers the Telegram webhook + command menu. Idempotent; re-run after
// changing TELEGRAM_WEBHOOK_SECRET or the domain.
// Run: npm run setup:telegram   (reads .env via node --env-file)

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const APP_URL = (process.env.APP_URL || 'https://doc.deedapp.net').replace(/\/$/, '');
if (!TOKEN || !SECRET) {
	console.error('Set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET in .env');
	process.exit(1);
}

async function tg(method, body) {
	const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body || {})
	});
	const data = await res.json();
	if (!data.ok) throw new Error(`${method}: ${data.description}`);
	return data.result;
}

await tg('setWebhook', {
	url: `${APP_URL}/api/telegram`,
	secret_token: SECRET,
	allowed_updates: ['message', 'callback_query'],
	drop_pending_updates: true
});
await tg('setMyCommands', {
	commands: [
		['s', 'Search everything: /s text'],
		['n', 'Notes: /n · /n 12 · /n text'],
		['nn', 'New note: /nn Title + body'],
		['a', 'Append to note: /a 12 text'],
		['d', 'Files: /d · /d 12 · /d text'],
		['u', 'How to upload + folders'],
		['k', 'Secrets: /k · /k 12 · /k name'],
		['kn', 'New secret: /kn key value'],
		['h', 'Help'],
		['link', 'Link your account'],
		['unlink', 'Unlink this Telegram account']
	].map(([command, description]) => ({ command, description }))
});
const me = await tg('getMe');
const info = await tg('getWebhookInfo');
console.log(`Bot @${me.username} → ${info.url}`);
if (info.last_error_message) console.log('Last webhook error:', info.last_error_message);
