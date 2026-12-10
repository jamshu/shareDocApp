// Download target of the bot's "Download in browser" button. Auth is the signed,
// 1-hour link from signedFileUrl (no cookie in Telegram's in-app browser).
import { assertConfigured, adminExecute } from '$lib/server/odoo.js';
import { verifyFileUrl } from '$lib/server/telegram.js';
import { extFromMime } from '$lib/server/bytes.js';

export const prerender = false;

export async function GET({ params, url }) {
	try {
		assertConfigured();
		const uid = await verifyFileUrl(params.id, url.searchParams);
		if (!uid) return new Response('Link expired or invalid — tap the file in Telegram again for a new one', { status: 403 });
		// same scope as the bot's docScope: files the user owns
		const [d] = await adminExecute('documents.document', 'search_read', [[
			['id', '=', Number(params.id)], ['type', '=', 'binary'], ['active', '=', true], ['owner_id', '=', uid]
		]], { fields: ['name', 'mimetype', 'datas'] });
		if (!d?.datas) return new Response('Not found', { status: 404 });
		const bytes = Uint8Array.from(atob(d.datas), (c) => c.charCodeAt(0));
		const name = d.name || 'file';
		const fileName = /\.\w{1,5}$/.test(name) ? name : `${name}.${extFromMime(d.mimetype)}`;
		return new Response(bytes, {
			headers: {
				'Content-Type': d.mimetype || 'application/octet-stream',
				'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
				'Cache-Control': 'private, no-store'
			}
		});
	} catch (e) {
		return new Response(e?.message || 'Failed', { status: e?.status || 500 });
	}
}
