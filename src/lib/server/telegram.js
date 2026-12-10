// Minimal Telegram Bot API client for the /api/telegram webhook. Workers-safe
// (fetch + FormData/Blob, no SDK).
import { env } from '$env/dynamic/private';

const base = () => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;

export async function tg(method, body) {
	const res = await fetch(`${base()}/${method}`, {
		method: 'POST',
		...(body instanceof FormData
			? { body }
			: { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
	});
	const data = await res.json();
	if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
	return data.result;
}

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function sendFile(chatId, bytes, name, mime = 'application/octet-stream', caption, extra = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(extra)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
	fd.append('chat_id', String(chatId));
	fd.append('document', new Blob([bytes], { type: mime }), name);
	if (caption) fd.append('caption', caption.slice(0, 1024));
	return tg('sendDocument', fd);
}

/** Plain text; over Telegram's 4096 limit it goes out as a .md file instead. */
export function sendText(chatId, text, extra = {}, fileName = 'note.md') {
	if (text.length > 4000) {
		return sendFile(chatId, new TextEncoder().encode(text), fileName, 'text/markdown', fileName);
	}
	return tg('sendMessage', { chat_id: chatId, text: text || '(empty)', link_preview_options: { is_disabled: true }, ...extra });
}

/** Bytes of a file the user sent. Bot API caps downloads at 20MB. */
export async function downloadFile(fileId) {
	const f = await tg('getFile', { file_id: fileId });
	const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${f.file_path}`);
	if (!res.ok) throw new Error('Could not download file from Telegram');
	return res.arrayBuffer();
}

// Short-lived signed download links for the "Download in browser" button: the
// Telegram in-app browser has no app session cookie, and the upload token is a
// long-lived credential we don't want sitting in chat history.
const LINK_TTL_S = 3600;

async function hmac(msg) {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.TELEGRAM_WEBHOOK_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
	return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signedFileUrl(origin, docId, uid) {
	const exp = Math.floor(Date.now() / 1000) + LINK_TTL_S;
	return `${origin}/api/telegram/file/${docId}?u=${uid}&exp=${exp}&sig=${await hmac(`${docId}.${uid}.${exp}`)}`;
}

/** uid when the link is authentic and unexpired, else null. */
export async function verifyFileUrl(docId, params) {
	const uid = params.get('u'), exp = params.get('exp'), sig = params.get('sig');
	if (!uid || !exp || !sig || !env.TELEGRAM_WEBHOOK_SECRET || Number(exp) < Date.now() / 1000) return null;
	return sig === (await hmac(`${docId}.${uid}.${exp}`)) ? Number(uid) : null;
}
