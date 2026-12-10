// Telegram bot webhook (registered by scripts/setup-telegram.js).
// The bot has no Odoo session, so like /api/inbox it works with the admin key on
// behalf of the user linked to the sender's Telegram id (/link <upload token>),
// and scopes every read itself: notes via noteVisibilityDomain, documents by
// owner_id. Private chats only.
import { env } from '$env/dynamic/private';
import { marked } from 'marked';
import { assertConfigured, adminExecute, noteVisibilityDomain } from '$lib/server/odoo.js';
import { requireTokenUser, requireTelegramUser } from '$lib/server/auth.js';
import { assertSecretsConfigured, listSecrets, getSecret, storeSecret } from '$lib/server/secrets.js';
import { bufToB64, extFromMime } from '$lib/server/bytes.js';
import { tg, esc, sendText, sendFile, downloadFile, signedFileUrl } from '$lib/server/telegram.js';

export const prerender = false;

const NOTES = () => env.ODOO_MODEL || 'x_notes';
const SECRET_TTL_MS = 25_000; // Worker waitUntil runs at most ~30s past the response
const MAX_UPLOAD = 20 * 1024 * 1024; // Bot API getFile limit

const HELP = `/s text – search everything (or just type the text)

Notes
/n – recent · /n 12 – read #12 · /n text – search
/nn Title
body on next lines – new note
/a 12 text – add text to note #12

Files
/d – recent · /d 12 – get #12 · /d text – search
/u – how to upload + your folders
Send a file/photo to upload (caption: name and/or "folder: X")

Secrets
/k – list · /k 12 or /k name – show (deletes in 25s)
/kn key value – save (your message is deleted)

/h – help · /unlink – disconnect`;

const LINK_HELP = `Link your account first:
1. Open the app → Account → upload shortcut and copy the token (or the whole URL).
2. Send: /link <token>`;

function htmlToText(html) {
	return String(html || '')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<li[^>]*>/gi, '- ')
		.replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, '\n')
		.replace(/<[^>]+>/g, '')
		.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

const buttons = (rows) => ({ reply_markup: { inline_keyboard: rows.map((r) => [r]) } });
const fmtSize = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.ceil((n || 0) / 1024)}KB`);

/* ---------------- notes ---------------- */

const noteSearch = (q) =>
	q ? ['|', '|', ['x_name', 'ilike', q], ['x_studio_notes', 'ilike', q], ['x_studio_notes_md', 'ilike', q]] : [];

async function findNotes(u, q, limit = 10) {
	return adminExecute(NOTES(), 'search_read', [[...noteVisibilityDomain(u.uid, u.companyId), ...noteSearch(q)]], {
		fields: ['x_name', 'write_date'],
		order: 'write_date desc',
		limit
	});
}

const noteButtons = (rows) => rows.map((n) => ({ text: `📝 ${n.x_name || 'Untitled'}`, callback_data: `note:${n.id}` }));

async function listNotes(u, q) {
	const rows = await findNotes(u, q);
	if (!rows.length) return sendText(u.chatId, q ? `No notes match "${q}".` : 'No notes yet.');
	return sendText(u.chatId, q ? `Notes matching "${q}":` : 'Recent notes:', buttons(noteButtons(rows)));
}

async function loadNote(u, id) {
	const [n] = await adminExecute(NOTES(), 'search_read', [[...noteVisibilityDomain(u.uid, u.companyId), ['id', '=', Number(id)]]], {
		fields: ['x_name', 'x_studio_notes', 'x_studio_notes_md', 'x_studio_editor_mode', 'x_studio_permission', 'create_uid', 'write_date']
	});
	if (!n) throw new Error(`Note ${id} not found`);
	return n;
}

async function readNote(u, id) {
	const n = await loadNote(u, id);
	const body = n.x_studio_editor_mode === 'md' && n.x_studio_notes_md ? n.x_studio_notes_md : htmlToText(n.x_studio_notes);
	const name = n.x_name || 'Untitled';
	return sendText(u.chatId, `${name}\n\n${body}\n\n#${n.id} · by ${n.create_uid?.[1] || '?'} · ${n.write_date}`, {},
		`${name.replace(/[^\w.-]+/g, '_')}.md`);
}

async function newNote(u, args) {
	const [title, ...rest] = args.split('\n');
	if (!title.trim()) return sendText(u.chatId, 'Usage: /nn Title\nbody on next lines');
	const md = rest.join('\n').trim();
	// ponytail: admin key can't set create_uid, so the bot-created note is owned by
	// admin; the user follows it with 'contribute' so they can see and edit it.
	const id = await adminExecute(NOTES(), 'create', [{
		x_name: title.trim(),
		x_studio_notes_md: md,
		x_studio_notes: marked.parse(md),
		x_studio_editor_mode: 'md',
		x_studio_date: new Date().toISOString().slice(0, 10),
		x_studio_permission: 'contribute',
		x_studio_follower_ids: [[6, 0, [u.uid]]],
		...(u.companyId && { x_studio_company_id: u.companyId })
	}]);
	return sendText(u.chatId, `Created note #${id}.`, buttons([{ text: '📝 Open', callback_data: `note:${id}` }]));
}

async function appendNote(u, args) {
	const m = args.match(/^(\d+)\s+([\s\S]+)$/);
	if (!m) return sendText(u.chatId, 'Usage: /a 12 text');
	const n = await loadNote(u, m[1]);
	// same rule as the web editor's canEdit
	if (n.create_uid?.[0] !== u.uid && n.x_studio_permission !== 'contribute') throw new Error('This note is read-only for you');
	const text = m[2].trim();
	const vals = n.x_studio_editor_mode === 'md'
		? (() => {
			const md = n.x_studio_notes_md ? `${n.x_studio_notes_md}\n\n${text}` : text;
			return { x_studio_notes_md: md, x_studio_notes: marked.parse(md) };
		})()
		: { x_studio_notes: `${n.x_studio_notes || ''}${marked.parse(text)}` };
	await adminExecute(NOTES(), 'write', [[n.id], vals]);
	return sendText(u.chatId, `Appended to "${n.x_name}".`);
}

/* ---------------- documents ---------------- */

// ponytail: admin key bypasses Documents record rules, so the bot only shows files
// the user owns. Widen (e.g. shared folders) if needed.
const docScope = (u) => [['type', '=', 'binary'], ['active', '=', true], ['owner_id', '=', u.uid]];

async function findDocs(u, q, limit = 15) {
	return adminExecute('documents.document', 'search_read', [[
		...docScope(u),
		...(q ? ['|', ['name', 'ilike', q], ['tag_ids.name', 'ilike', q]] : [])
	]], { fields: ['name', 'file_size', 'folder_id'], order: 'write_date desc', limit });
}

const docButtons = (rows) => rows.map((d) => ({ text: `📄 ${d.name} (${fmtSize(d.file_size)})`, callback_data: `doc:${d.id}` }));

async function listDocs(u, q) {
	const rows = await findDocs(u, q);
	if (!rows.length) return sendText(u.chatId, q ? `No files match "${q}".` : 'No files yet.');
	return sendText(u.chatId, q ? `Files matching "${q}":` : 'Recent files:', buttons(docButtons(rows)));
}

async function getDoc(u, id) {
	const [d] = await adminExecute('documents.document', 'search_read', [[...docScope(u), ['id', '=', Number(id)]]], {
		fields: ['name', 'mimetype', 'datas']
	});
	if (!d?.datas) throw new Error(`File ${id} not found`);
	const bytes = Uint8Array.from(atob(d.datas), (c) => c.charCodeAt(0));
	// Telegram clients can't open/preview an extension-less file ("JAMSHID" pdf):
	// the download just spins. Add one from the mimetype.
	const name = d.name || 'file';
	// Fallback when the Telegram client can't reach Telegram's media servers:
	// a signed 1-hour link served by this Worker (no login needed).
	const link = { inline_keyboard: [[{ text: '⬇️ Download in browser (1h)', url: await signedFileUrl(u.origin, d.id, u.uid) }]] };
	return sendFile(u.chatId, bytes, /\.\w{1,5}$/.test(name) ? name : `${name}.${extFromMime(d.mimetype)}`,
		d.mimetype || undefined, undefined, { reply_markup: link });
}

// Folders the bot may upload into. Admin key bypasses record rules, so mirror the
// app: my own folders, or shared ones open for editing.
const folderScope = (u) => [['type', '=', 'folder'], ['active', '=', true],
	'|', ['create_uid', '=', u.uid], ['access_internal', '=', 'edit']];

async function listFolders(u) {
	const rows = await adminExecute('documents.document', 'search_read', [folderScope(u)], { fields: ['name'], order: 'name' });
	return rows.map((r) => r.name);
}

const UPLOAD_HELP = `Send any file or photo to upload it to Odoo Documents (max 20MB).
Caption (optional):
  invoice march – file name
  folder: Contracts – pick a folder (default Inbox)
  folder: Contracts | invoice march – both
Tip: send photos as "File" to keep full quality.`;

async function uploadHelp(u) {
	const names = await listFolders(u);
	return sendText(u.chatId, `${UPLOAD_HELP}\n\nYour folders: ${names.join(', ') || '(none)'}`);
}

async function uploadDoc(u, msg) {
	const photo = msg.photo?.at(-1);
	const f = msg.document || msg.video || msg.audio || msg.voice || photo;
	if (f.file_size > MAX_UPLOAD) throw new Error('Telegram only lets bots download files up to 20MB');
	const mimetype = f.mime_type || (photo ? 'image/jpeg' : 'application/octet-stream');
	const ext = extFromMime(mimetype);

	// caption: "folder: X", a file name, or both separated by | or a new line
	let folderName = 'Inbox';
	const nameParts = [];
	for (const part of (msg.caption || '').split(/[|\n]/).map((p) => p.trim()).filter(Boolean)) {
		const m = part.match(/^folder\s*:\s*(.+)$/i);
		if (m) folderName = m[1].trim();
		else nameParts.push(part);
	}
	let name = nameParts.join(' ') || f.file_name || `telegram-${Date.now()}.${ext}`;
	if (nameParts.length && !/\.\w{1,5}$/.test(name)) name += `.${(f.file_name?.split('.').pop()) || ext}`;

	// Inbox is my own folder created by /api/inbox/link; others by name within folderScope.
	const domain = folderName.toLowerCase() === 'inbox'
		? [['type', '=', 'folder'], ['name', '=', 'Inbox'], ['create_uid', '=', u.uid], ['active', '=', true]]
		: [...folderScope(u), ['name', '=ilike', folderName]];
	// ponytail: same-named folders -> first one; show paths if that ever bites
	const [folderId] = await adminExecute('documents.document', 'search', [domain], { limit: 1 });
	if (!folderId) {
		if (folderName.toLowerCase() === 'inbox') throw new Error('No Inbox folder — open the app once (Account → upload shortcut)');
		const names = await listFolders(u);
		throw new Error(`No folder "${folderName}" you can upload to.\nYour folders: ${names.join(', ') || '(none)'}`);
	}
	const buf = await downloadFile(f.file_id);
	const id = await adminExecute('documents.document', 'create', [{
		name, type: 'binary', folder_id: folderId, mimetype, datas: bufToB64(buf), owner_id: u.uid
	}]);
	return sendText(u.chatId, `Saved "${name}" to ${folderName} (#${id}).`);
}

/* ---------------- secrets ---------------- */

const secretMatch = (q) => (s) => !q || s.name.toLowerCase().includes(q.toLowerCase()) ||
	s.tags.some((t) => t.toLowerCase().includes(q.toLowerCase()));

const secretButtons = (rows) => rows.map((s) => ({ text: `🔑 ${s.name}`, callback_data: `sec:${s.id}` }));

async function listSecretsCmd(u, q) {
	assertSecretsConfigured();
	const rows = (await listSecrets()).filter(secretMatch(q));
	if (!rows.length) return sendText(u.chatId, q ? `No secrets match "${q}".` : 'No secrets yet.');
	const more = rows.length > 20 ? `\n(${rows.length - 20} more — narrow the search)` : '';
	return sendText(u.chatId, `Secrets${q ? ` matching "${q}"` : ''}:${more}`, buttons(secretButtons(rows.slice(0, 20))));
}

async function showSecret(u, arg) {
	assertSecretsConfigured();
	if (!arg) return sendText(u.chatId, 'Usage: /k 12 or /k name');
	const all = await listSecrets();
	let s = /^\d+$/.test(arg) ? all.find((x) => x.id === Number(arg)) : null;
	if (!s) {
		const exact = all.find((x) => x.name.toLowerCase() === arg.toLowerCase());
		const hits = exact ? [exact] : all.filter(secretMatch(arg));
		if (hits.length !== 1) {
			if (!hits.length) return sendText(u.chatId, `No secret "${arg}".`);
			return sendText(u.chatId, 'Which one?', buttons(secretButtons(hits.slice(0, 20))));
		}
		s = hits[0];
	}
	const { value, fields } = await getSecret(s.id);
	const lines = [`🔑 <b>${esc(s.name)}</b>`, `<tg-spoiler><code>${esc(value)}</code></tg-spoiler>`];
	for (const [k, v] of Object.entries(fields)) lines.push(`${esc(k)}: <tg-spoiler><code>${esc(v)}</code></tg-spoiler>`);
	lines.push(`<i>Deletes in ${SECRET_TTL_MS / 1000}s</i>`);
	const sent = await tg('sendMessage', { chat_id: u.chatId, text: lines.join('\n'), parse_mode: 'HTML' });
	u.waitUntil(
		new Promise((r) => setTimeout(r, SECRET_TTL_MS))
			.then(() => tg('deleteMessage', { chat_id: u.chatId, message_id: sent.message_id }))
			.catch(() => {})
	);
}

async function addSecret(u, args, msg) {
	// plaintext secret in the chat: remove it before anything else can fail
	await tg('deleteMessage', { chat_id: u.chatId, message_id: msg.message_id }).catch(() => {});
	assertSecretsConfigured();
	const m = args.trim().match(/^(\S+)\s+([\s\S]+)$/);
	if (!m) return sendText(u.chatId, 'Usage: /kn key value\n(your message was deleted)');
	const id = await storeSecret(m[1], m[2].trim());
	return sendText(u.chatId, `Saved secret "${m[1]}" (#${id}). Your message was deleted.`);
}

/* ---------------- search everything ---------------- */

async function searchAll(u, q) {
	const [notes, docs, secrets] = await Promise.all([
		findNotes(u, q, 5),
		findDocs(u, q, 5),
		(async () => { assertSecretsConfigured(); return (await listSecrets()).filter(secretMatch(q)).slice(0, 5); })().catch(() => [])
	]);
	const rows = [...noteButtons(notes), ...docButtons(docs), ...secretButtons(secrets)];
	if (!rows.length) return sendText(u.chatId, `Nothing matches "${q}". /help for commands.`);
	return sendText(u.chatId, `Results for "${q}":`, buttons(rows));
}

/* ---------------- linking ---------------- */

async function link(chatId, fromId, args, msg) {
	// the token is a credential: don't leave it in the chat
	await tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
	const token = args.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
	const { uid } = await requireTokenUser(token);
	const prev = await adminExecute('res.users', 'search', [[['x_studio_telegram_id', '=', String(fromId)]]]);
	if (prev.length) await adminExecute('res.users', 'write', [prev, { x_studio_telegram_id: false }]);
	await adminExecute('res.users', 'write', [[uid], { x_studio_telegram_id: String(fromId) }]);
	return sendText(chatId, `Linked ✅ (your token message was deleted)\n\n${HELP}`);
}

/* ---------------- dispatch ---------------- */

async function handle(update, waitUntil, origin) {
	const msg = update.message;
	const cb = update.callback_query;
	const chat = msg?.chat ?? cb?.message?.chat;
	const from = msg?.from ?? cb?.from;
	if (!chat || chat.type !== 'private' || !from) return;
	const chatId = chat.id;
	if (cb) await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});

	const text = msg?.text?.trim() || '';
	const [, cmd = '', args = ''] = text.match(/^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/) || [];
	const arg = args.trim();

	if (cmd === 'link') return link(chatId, from.id, arg, msg);

	let user;
	try {
		user = await requireTelegramUser(from.id);
	} catch (e) {
		if (e.status === 401) return sendText(chatId, cmd === 'start' || cmd === 'help' ? `Hi! ${LINK_HELP}` : LINK_HELP);
		throw e;
	}
	const u = { ...user, chatId, waitUntil, origin };

	if (cb) {
		const [kind, id] = String(cb.data || '').split(':');
		if (kind === 'note') return readNote(u, id);
		if (kind === 'doc') return getDoc(u, id);
		if (kind === 'sec') return showSecret(u, id);
		return;
	}
	if (msg.document || msg.photo || msg.video || msg.audio || msg.voice) return uploadDoc(u, msg);
	if (!text) return;

	switch (cmd) {
		case '':
			return searchAll(u, text);
		case 's':
			return arg ? searchAll(u, arg) : sendText(chatId, 'Usage: /s text');
		case 'start':
		case 'h':
		case 'help':
			return sendText(chatId, HELP);
		case 'unlink':
			await adminExecute('res.users', 'write', [[u.uid], { x_studio_telegram_id: false }]);
			return sendText(chatId, 'Unlinked. Send /link <token> to connect again.');
		// one letter per type; the argument decides: none = list, number = open, text = search
		case 'n':
			return /^\d+$/.test(arg) ? readNote(u, arg) : listNotes(u, arg);
		case 'nn':
		case 'newnote':
			return newNote(u, args);
		case 'a':
		case 'append':
			return appendNote(u, arg);
		case 'd':
			return /^\d+$/.test(arg) ? getDoc(u, arg) : listDocs(u, arg);
		case 'u':
		case 'upload':
		case 'folders':
			return uploadHelp(u);
		case 'k':
			return arg ? showSecret(u, arg) : listSecretsCmd(u, '');
		case 'kn':
		case 'addsecret':
			return addSecret(u, args, msg);
		// old long names, kept as aliases
		case 'notes':
			return listNotes(u, arg);
		case 'search':
			return arg ? listNotes(u, arg) : sendText(chatId, 'Usage: /n text');
		case 'note':
			return /^\d+$/.test(arg) ? readNote(u, arg) : sendText(chatId, 'Usage: /n 12');
		case 'docs':
			return listDocs(u, arg);
		case 'doc':
			return /^\d+$/.test(arg) ? getDoc(u, arg) : sendText(chatId, 'Usage: /d 12');
		case 'secrets':
			return listSecretsCmd(u, arg);
		case 'secret':
			return showSecret(u, arg);
		default:
			return sendText(chatId, `Unknown command /${cmd}\n\n${HELP}`);
	}
}

export async function POST({ request, platform }) {
	const secret = env.TELEGRAM_WEBHOOK_SECRET;
	if (!env.TELEGRAM_BOT_TOKEN || !secret || request.headers.get('x-telegram-bot-api-secret-token') !== secret) {
		return new Response('Forbidden', { status: 401 });
	}
	const update = await request.json().catch(() => null);
	const waitUntil = (p) => (platform?.context?.waitUntil ? platform.context.waitUntil(p) : p);
	try {
		assertConfigured();
		if (update) await handle(update, waitUntil, new URL(request.url).origin);
	} catch (e) {
		const chatId = update?.message?.chat?.id ?? update?.callback_query?.message?.chat?.id;
		if (chatId) await sendText(chatId, `⚠️ ${e?.message || 'Failed'}`).catch(() => {});
	}
	// Always 200: a non-2xx makes Telegram redeliver the same update over and over.
	return new Response('ok');
}
