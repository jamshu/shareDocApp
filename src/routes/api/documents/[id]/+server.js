// One document: download (inline or ?download) and archive.
//   GET    /api/documents/:id[?download]  -> file bytes
//   DELETE /api/documents/:id             -> { ok } (archive, never unlink)
import { json } from '@sveltejs/kit';
import { adminExecute, assertConfigured, sessionCallKw } from '$lib/server/odoo.js';
import { requireDocsUser } from '$lib/server/auth.js';
import { clearSessionCookie, refreshSessionCookie } from '$lib/server/session.js';

export const prerender = false;

async function userCall(cookies, sid, ctx, model, method, args, kwargs = {}) {
	const { orgRole, orgStatus, ...odooCtx } = ctx;
	const { result, sessionId } = await sessionCallKw(sid, model, method, args, {
		...kwargs,
		context: odooCtx
	});
	refreshSessionCookie(cookies, sessionId, sid);
	return result;
}

export async function GET({ params, cookies, url }) {
	try {
		assertConfigured();
		const { sid, ctx } = await requireDocsUser(cookies);
		const rows = await userCall(cookies, sid, ctx, 'documents.document', 'read', [
			[Number(params.id)], ['name', 'mimetype', 'datas']
		]);
		const doc = rows?.[0];
		if (!doc?.datas) return new Response('Not found', { status: 404 });
		// atob/Uint8Array, not Buffer — Buffer is absent on the Workers runtime.
		const bytes = Uint8Array.from(atob(doc.datas), (c) => c.charCodeAt(0));
		const disp = url.searchParams.has('download') ? 'attachment' : 'inline';
		return new Response(bytes, {
			headers: {
				'Content-Type': doc.mimetype || 'application/octet-stream',
				'Content-Disposition': `${disp}; filename="${encodeURIComponent(doc.name || 'file')}"`,
				'Cache-Control': 'private, max-age=3600'
			}
		});
	} catch (e) {
		if (e?.status === 401) clearSessionCookie(cookies);
		return new Response(e?.message || 'Failed', { status: e?.status || 500 });
	}
}

// Rename and/or change sharing. Same model for files and folders.
//   PATCH { name?, access_internal?, folder_id?, tags? }  -> { ok }
export async function PATCH({ params, request, cookies }) {
	try {
		assertConfigured();
		const { sid, ctx } = await requireDocsUser(cookies);
		const { name, access_internal, folder_id, tags } = await request.json();
		const vals = {};
		if (name !== undefined) {
			if (!name?.trim()) return json({ ok: false, error: 'name required' }, { status: 400 });
			vals.name = name.trim();
		}
		if (access_internal !== undefined) {
			if (!['none', 'edit'].includes(access_internal)) {
				return json({ ok: false, error: 'invalid access_internal' }, { status: 400 });
			}
			vals.access_internal = access_internal;
		}
		// Move to another folder (drag-and-drop). null/false/'root' -> My Drive root.
		if (folder_id !== undefined) {
			vals.folder_id = folder_id && folder_id !== 'root' ? Number(folder_id) : false;
		}
		// Tags by name: find or create. Plain docs users can't create documents.tag,
		// so creation goes through admin; the document write below stays as the user.
		if (tags !== undefined) {
			if (!Array.isArray(tags)) return json({ ok: false, error: 'tags must be a list' }, { status: 400 });
			const names = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
			const ids = [];
			for (const n of names) {
				const [found] = await adminExecute('documents.tag', 'search', [[['name', '=', n]]], { limit: 1 });
				ids.push(found ?? (await adminExecute('documents.tag', 'create', [{ name: n }])));
			}
			vals.tag_ids = [[6, 0, ids]];
		}
		if (!Object.keys(vals).length) return json({ ok: false, error: 'nothing to update' }, { status: 400 });
		await userCall(cookies, sid, ctx, 'documents.document', 'write', [[Number(params.id)], vals]);
		return json({ ok: true });
	} catch (e) {
		if (e?.status === 401) clearSessionCookie(cookies);
		return json({ ok: false, error: e?.message || 'Failed' }, { status: e?.status || 500 });
	}
}

export async function DELETE({ params, cookies }) {
	try {
		assertConfigured();
		const { sid, ctx } = await requireDocsUser(cookies);
		// Archive only — the vault holds family originals, hard delete stays in Odoo.
		await userCall(cookies, sid, ctx, 'documents.document', 'write', [
			[Number(params.id)], { active: false }
		]);
		return json({ ok: true });
	} catch (e) {
		if (e?.status === 401) clearSessionCookie(cookies);
		return json({ ok: false, error: e?.message || 'Failed' }, { status: e?.status || 500 });
	}
}
