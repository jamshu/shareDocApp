// Resolve the authenticated user from request cookies. The app_ctx cookie carries
// the Odoo call context plus org role/status captured at login (/me refreshes it).
// Throws 401/403-tagged Errors; API routes convert to responses.
import { env } from '$env/dynamic/private';
import { getSession, getContext, setContextCookie, refreshSessionCookie } from './session.js';
import { sessionInfo, buildSessionContext, getUserOrgInfo, adminExecute } from './odoo.js';

/**
 * Returns { uid, sid, ctx } where ctx = { lang, tz, uid, allowed_company_ids,
 * orgRole, orgStatus }. Falls back to a live session + admin lookup when the
 * ctx cookie is missing (e.g. sessions from before a deploy).
 */
export async function requireUser(cookies) {
	const sid = getSession(cookies);
	if (!sid) {
		const e = new Error('Not authenticated');
		e.status = 401;
		throw e;
	}
	let ctx = getContext(cookies);
	if (!ctx?.uid || !ctx.orgStatus) {
		const { result, sessionId } = await sessionInfo(sid);
		refreshSessionCookie(cookies, sessionId, sid);
		if (!result?.uid) {
			const e = new Error('Not authenticated');
			e.status = 401;
			throw e;
		}
		const org = await getUserOrgInfo(result.uid);
		ctx = { ...buildSessionContext(result), orgRole: org.role, orgStatus: org.status };
		setContextCookie(cookies, ctx);
	}
	return { uid: ctx.uid, sid, ctx };
}

/** Same, but rejects users still waiting for organization approval. */
export async function requireApprovedUser(cookies) {
	const u = await requireUser(cookies);
	if (u.ctx.orgStatus !== 'approved') {
		const e = new Error('Your organization access is pending admin approval');
		e.status = 403;
		throw e;
	}
	return u;
}

/**
 * Org admin only. Role is re-read with the admin key (not trusted from the
 * cookie) because this gates approving other users.
 */
export async function requireOrgAdmin(cookies) {
	const u = await requireApprovedUser(cookies);
	const org = await getUserOrgInfo(u.uid);
	if (org.role !== 'admin' || org.status !== 'approved') {
		const e = new Error('Organization admin only');
		e.status = 403;
		throw e;
	}
	return { ...u, org };
}

/**
 * Documents vault gate. Odoo Documents folders are shared instance-wide, so a
 * stranger who signs up their own org must not reach them: only users whose
 * company is in DOCS_ALLOWED_COMPANY_IDS (default "1") may use /api/documents*.
 */
export async function requireDocsUser(cookies) {
	const u = await requireApprovedUser(cookies);
	const allowed = (env.DOCS_ALLOWED_COMPANY_IDS || '1').split(',').map(Number);
	if (!allowed.includes(u.ctx.allowed_company_ids?.[0])) {
		const e = new Error('Documents are not available for your organization');
		e.status = 403;
		throw e;
	}
	return u;
}

/** Back-compat helper used by push subscribe route. */
export async function requireUid(cookies) {
	return (await requireUser(cookies)).uid;
}

/**
 * Cookie-less gate for the iPhone/Siri upload shortcut (/api/inbox). Resolves a
 * per-user bearer token (res.users.x_studio_upload_token) to the user via the
 * admin key, then applies the same approval + Documents-company gates as
 * requireDocsUser. Returns { uid, companyId }.
 */
export async function requireTokenUser(token) {
	const t = String(token || '').trim();
	// UUID shape (crypto.randomUUID). Cheap reject before hitting Odoo.
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) {
		const e = new Error('Invalid token');
		e.status = 401;
		throw e;
	}
	const ids = await adminExecute('res.users', 'search', [[['x_studio_upload_token', '=', t]]]);
	if (!ids.length) {
		const e = new Error('Invalid token');
		e.status = 401;
		throw e;
	}
	return gateDocsUid(ids[0]);
}

/** Telegram bot gate: res.users.x_studio_telegram_id (set by /link) -> user. */
export async function requireTelegramUser(tgId) {
	const ids = await adminExecute('res.users', 'search', [[['x_studio_telegram_id', '=', String(tgId)]]]);
	if (!ids.length) {
		const e = new Error('Not linked');
		e.status = 401;
		throw e;
	}
	return gateDocsUid(ids[0]);
}

/** Approval + Documents-company gate for cookie-less (admin-key) callers. */
async function gateDocsUid(uid) {
	const org = await getUserOrgInfo(uid);
	if (org.status !== 'approved') {
		const e = new Error('Account not approved');
		e.status = 403;
		throw e;
	}
	const allowed = (env.DOCS_ALLOWED_COMPANY_IDS || '1').split(',').map(Number);
	if (!allowed.includes(org.companyId)) {
		const e = new Error('Documents are not available for your organization');
		e.status = 403;
		throw e;
	}
	return { uid, companyId: org.companyId };
}
