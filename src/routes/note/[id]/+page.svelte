<script>
	import { onMount, tick } from 'svelte';
	import { page } from '$app/stores';
	import { goto, beforeNavigate } from '$app/navigation';
	import { base } from '$app/paths';
	import { user } from '$lib/auth.js';
	import { odooClient } from '$lib/odoo.js';
	import ConfirmButton from '$lib/components/ConfirmButton.svelte';
	import FileViewer from '$lib/components/FileViewer.svelte';
	import Skeleton from '$lib/components/Skeleton.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import { toast } from '$lib/toast.js';
	import { downloadBlob } from '$lib/download.js';
	import { toggleWrap, toggleLinePrefix, indentLines, continueList, toggleTask, isUrl } from '$lib/md-edit.js';
	import { ArrowLeft, Bell, Download, Share2 } from 'lucide-svelte';
	import { marked } from 'marked';
	import DOMPurify from 'dompurify';
	import TurndownService from 'turndown';

	marked.setOptions({ gfm: true, breaks: true });

	const noteId = Number($page.params.id);

	let note = $state(null);
	let error = $state('');
	let syncState = $state('idle'); // idle | saving | saved | error

	// note body: source in either markdown or html, rendered view for both.
	// Mode inferred from content (html starts with '<'), switchable while editing.
	let editing = $state(false);
	let preview = $state(false); // md editor: Write / Preview tab
	let editorMode = $state('md'); // 'md' | 'html'
	let src = $state('');
	let mdEl = $state(null); // markdown textarea, for toolbar syntax insertion
	let bodyEl = $state(null); // contenteditable div (html mode)
	let rendered = $derived(DOMPurify.sanitize(editorMode === 'md' ? marked.parse(src) : src));

	let turndown;
	function td() {
		// core turndown has no rule for the tags the rich-text toolbar emits below —
		// without keep() it silently drops them and leaves only the text behind.
		// markdown allows inline html, marked renders it back, DOMPurify sanitises it.
		turndown ??= new TurndownService({
			headingStyle: 'atx',
			codeBlockStyle: 'fenced',
			bulletListMarker: '-',
			emDelimiter: '*'
		})
			.keep(['u', 's', 'strike', 'del', 'mark', 'sub', 'sup', 'table'])
			// the colour/highlight pickers emit <span style="color:…"> or <font color>
			// depending on browser; keep only those, not every contenteditable wrapper
			.addRule('coloredInline', {
				filter: (n) =>
					(n.nodeName === 'SPAN' || n.nodeName === 'FONT') &&
					!!(n.getAttribute('color') || /color/i.test(n.getAttribute('style') || '')),
				replacement: (_content, node) => node.outerHTML
			})
			// turndown only fences <pre><code>; the toolbar's formatBlock <pre> emits a
			// bare <pre>, which would otherwise degrade to a plain paragraph
			.addRule('barePre', {
				filter: (n) => n.nodeName === 'PRE' && !n.querySelector('code'),
				replacement: (_content, node) =>
					'\n\n```\n' + node.textContent.replace(/\n+$/, '') + '\n```\n\n'
			});
		return turndown;
	}

	const htmlToMarkdown = (html) => td().turndown(html);

	// legacy load path only: x_studio_notes may hold raw markdown from before
	// x_studio_notes_md existed, so sniff before turndowning. never use this on
	// contenteditable output — its innerHTML routinely starts with a bare text node.
	const sniffToMarkdown = (s) => (/^\s*</.test(s) ? htmlToMarkdown(s) : s);

	function switchMode(to) {
		if (to === editorMode) return;
		src = to === 'md' ? htmlToMarkdown(src) : marked.parse(src);
		editorMode = to;
		saveBody();
	}

	async function startWriting() {
		editing = true;
		preview = false;
		await tick();
		(editorMode === 'md' ? mdEl : bodyEl)?.focus();
	}

	// Enter in the title jumps to the body, like any notes app
	function titleKeydown(e) {
		if (e.key !== 'Enter' || e.isComposing || !canEdit) return;
		e.preventDefault();
		startWriting();
	}

	// body edits always persist the mode too, so a reload restores the same editor.
	// x_studio_notes is an Odoo html field whose server-side sanitizer mangles raw
	// markdown, so md source lives in x_studio_notes_md (text) and x_studio_notes
	// gets the rendered html (keeps the Odoo backend view readable).
	function saveBody() {
		scheduleSave(
			editorMode === 'md'
				? { x_studio_notes_md: src, x_studio_notes: marked.parse(src), x_studio_editor_mode: 'md' }
				: { x_studio_notes: src, x_studio_editor_mode: 'html' }
		);
	}

	// contenteditable mounts empty when html editing starts — fill it once
	$effect(() => {
		if (editing && editorMode === 'html' && bodyEl && bodyEl.dataset.filled !== '1') {
			bodyEl.innerHTML = src;
			bodyEl.dataset.filled = '1';
		}
	});

	/* ── code block copy buttons ─────────────────────────────────────── */
	// decorated in the DOM after render rather than via a marked renderer, because
	// saveBody() runs the same marked.parse() and would persist the buttons to Odoo.
	let mdViewEl = $state(null);

	// read at click time off a clone, so the text can never go stale if svelte
	// reuses a <pre> across renders, and the button label never lands in the
	// clipboard. fenced markdown gives <pre><code>; the toolbar gives a bare <pre>
	function codeTextOf(pre) {
		const clone = pre.cloneNode(true);
		clone.querySelector('.code-copy')?.remove();
		return (clone.querySelector('code') ?? clone).textContent.replace(/\n$/, '');
	}

	async function copyCode(btn, pre) {
		try {
			await navigator.clipboard.writeText(codeTextOf(pre));
			btn.textContent = 'Copied';
			setTimeout(() => (btn.textContent = 'Copy'), 1500);
		} catch {
			toast.error('Could not copy');
		}
	}

	function decorateCodeBlocks(el) {
		for (const pre of el.querySelectorAll('pre')) {
			if (pre.querySelector('.code-copy')) continue;
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.className = 'code-copy';
			btn.textContent = 'Copy';
			btn.addEventListener('click', () => copyCode(btn, pre));
			// append inside the <pre> — never wrap it. <pre> is often a top-level child
			// of the {@html} region, whose node range Svelte tracks for teardown.
			pre.appendChild(btn);
		}
	}

	// gfm task items render as disabled checkboxes; for md notes the editor can
	// tick them straight from the view — flips the i-th "[ ]" in the source.
	function enableTasks(el) {
		el.querySelectorAll('input[type="checkbox"]').forEach((box, i) => {
			if (box.dataset.task) return;
			box.dataset.task = '1';
			box.disabled = false;
			box.addEventListener('change', () => {
				src = toggleTask(src, i);
				saveBody();
			});
		});
	}

	$effect(() => {
		rendered; // re-decorate whenever the rendered html is replaced
		if (!mdViewEl) return;
		decorateCodeBlocks(mdViewEl);
		if (canEdit && editorMode === 'md') enableTasks(mdViewEl);
	});

	let panel = $state(null); // share | rem | export — one open at a time
	const togglePanel = (p) => (panel = panel === p ? null : p);
	let exportComments = $state(true);

	const getNoteMD = () => (editorMode === 'md' ? src : htmlToMarkdown(src));

	function exportMarkdown() {
		const title = note.x_name || 'note';
		let md = `# ${title}\n\n${getNoteMD()}`;
		if (exportComments && comments.length) {
			md += '\n\n---\n\n## Comments\n\n';
			md += comments
				.map((c) => {
					const author = c.create_uid?.[1] || 'Unknown';
					const date = fmtWhen(c.create_date);
					return `**${author}** — ${date}\n\n${htmlToText(c.x_studio_body)}`;
				})
				.join('\n\n---\n\n');
		}
		downloadBlob(new Blob([md], { type: 'text/markdown' }), `${title}.md`);
		panel = null;
	}

	function exportPDF() {
		const title = note.x_name || 'Note';
		const noteHTML = marked.parse(getNoteMD());
		let commentsHTML = '';
		if (exportComments && comments.length) {
			commentsHTML =
				'<hr><h2>Comments</h2>' +
				comments
					.map((c) => {
						const author = c.create_uid?.[1] || 'Unknown';
						const date = fmtWhen(c.create_date);
						return `<div class="comment"><strong>${author}</strong><span class="meta">${date}</span>${DOMPurify.sanitize(c.x_studio_body)}</div>`;
					})
					.join('');
		}
		const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title><style>
body{font-family:system-ui,sans-serif;max-width:800px;margin:40px auto;padding:0 24px;color:#111;line-height:1.6}
h1{font-size:1.8em;margin-bottom:4px}
pre{background:#f5f5f5;padding:12px;border-radius:4px;overflow:auto}
code{background:#f5f5f5;padding:2px 4px;border-radius:2px}
img{max-width:100%}
.comment{border-left:3px solid #ddd;padding:4px 12px;margin:16px 0}
.meta{color:#666;font-size:0.85em;margin-left:8px}
hr{border:none;border-top:1px solid #eee;margin:24px 0}
@media print{body{margin:0}}
</style></head><body><h1>${title}</h1>${noteHTML}${commentsHTML}</body></html>`;
		const blob = new Blob([html], { type: 'text/html' });
		const url = URL.createObjectURL(blob);
		const win = window.open(url, '_blank');
		if (win) {
			win.addEventListener('load', () => {
				win.print();
				setTimeout(() => URL.revokeObjectURL(url), 5000);
			});
		} else {
			URL.revokeObjectURL(url);
		}
		panel = null;
	}

	// share panel
	let orgUsers = $state([]);
	let myGroups = $state([]);
	let followerIds = $state([]);
	let groupIds = $state([]);

	// reminders (Odoo activities + scheduled messages via /api/reminders)
	let reminders = $state([]);
	let remActivities = $state([]);
	let remAudience = $state([]);
	let remUserIds = $state([]);
	let remWhen = $state('');
	let remSummary = $state('');
	let remFreq = $state('once');
	let remCount = $state(30);
	let remShown = $state(5);
	let remBusy = $state(false);
	let showDone = $state(false);

	const FREQ_DEFAULT_COUNT = { daily: 30, weekly: 12, monthly: 12 };

	// comments
	let comments = $state([]);
	let attachments = $state([]); // flat list, joined by commentId
	let viewerAtt = $state(null); // attachment open in the FileViewer
	let commentText = $state('');
	let commentFiles = $state(null);
	let commenting = $state(false);
	let editingId = $state(null);
	let editText = $state('');
	let savingEdit = $state(false);

	let isOwner = $derived(note?.create_uid?.[0] === $user?.uid);
	let canEdit = $derived(isOwner || note?.x_studio_permission === 'contribute');

	onMount(async () => {
		try {
			const [n] = await odooClient.searchRecords([['id', '=', noteId]], [
				'x_name', 'x_studio_notes', 'x_studio_notes_md', 'x_studio_date', 'x_studio_permission',
				'x_studio_follower_ids', 'x_studio_group_ids', 'create_uid', 'x_studio_editor_mode'
			]);
			if (!n) { error = 'Note not found or not shared with you.'; return; }
			note = n;
			followerIds = n.x_studio_follower_ids || [];
			groupIds = n.x_studio_group_ids || [];
			const html = n.x_studio_notes || '';
			// stored preference wins; fall back to content sniff (pre-field notes)
			editorMode =
				n.x_studio_editor_mode || (html.trim() && /^\s*</.test(html) ? 'html' : 'md');
			// md notes saved before x_studio_notes_md existed only have the
			// sanitizer-mangled html — turndown them back as a best effort
			src = editorMode === 'md' ? n.x_studio_notes_md || sniffToMarkdown(html) : html;
			// nothing to read yet — open straight into the editor
			if (canEdit && !src.trim()) editing = true;
			await Promise.all([loadComments(), loadShareData(), loadReminders()]);
		} catch (e) {
			error = e.message;
		}
	});

	/* ── debounced autosave ──────────────────────────────────────────── */
	let saveTimer;
	let pendingValues = {};
	function scheduleSave(values) {
		pendingValues = { ...pendingValues, ...values };
		syncState = 'saving';
		clearTimeout(saveTimer);
		saveTimer = setTimeout(flushSave, 700);
	}

	async function flushSave() {
		clearTimeout(saveTimer);
		const vals = pendingValues;
		pendingValues = {};
		if (!Object.keys(vals).length) return;
		try {
			await odooClient.updateRecord(noteId, vals);
			syncState = 'saved';
			setTimeout(() => { if (syncState === 'saved') syncState = 'idle'; }, 1500);
		} catch (e) {
			syncState = 'error';
			toast.error(e.message);
		}
	}

	/* ── leaving the page ────────────────────────────────────────────── */
	// "New note" creates the record up front; one left completely untouched is
	// junk, so drop it on the way out instead of littering the list.
	let leaving = false;
	const isBlank = () =>
		isOwner && !note.x_name?.trim() && !src.trim() && !comments.length &&
		!followerIds.length && !groupIds.length && !reminders.length;

	beforeNavigate((nav) => {
		if (leaving || !note) return;
		const pending = Object.keys(pendingValues).length > 0;
		if (nav.type === 'leave') {
			// tab close/reload: start the save and let the browser ask to stay
			if (pending) { flushSave(); nav.cancel(); }
			return;
		}
		// in-app nav: hold it until the write lands so the list isn't stale
		let job = null;
		if (isBlank()) {
			clearTimeout(saveTimer);
			pendingValues = {};
			job = odooClient.deleteRecord(noteId).catch(() => {});
		} else if (pending) {
			job = flushSave();
		}
		if (!job || !nav.to) return;
		nav.cancel();
		leaving = true;
		job.finally(() => goto(nav.to.url));
	});

	/* ── sharing ─────────────────────────────────────────────────────── */
	async function loadShareData() {
		const res = await fetch(`${base}/api/org/users`);
		const d = await res.json();
		if (d.ok) orgUsers = d.users;
		myGroups = await odooClient.searchRecords([], ['x_name'], 'groups');
	}

	// always the replace-all command, including [[6,0,[]]] to clear
	const m2m = (ids) => [[6, 0, ids.map(Number)]];

	function toggleFollower(id) {
		followerIds = followerIds.includes(id)
			? followerIds.filter((f) => f !== id)
			: [...followerIds, id];
		scheduleSave({ x_studio_follower_ids: m2m(followerIds) });
	}

	function toggleGroup(id) {
		groupIds = groupIds.includes(id) ? groupIds.filter((g) => g !== id) : [...groupIds, id];
		scheduleSave({ x_studio_group_ids: m2m(groupIds) });
	}

	/* ── reminders ───────────────────────────────────────────────────── */
	async function loadReminders() {
		const res = await fetch(`${base}/api/reminders?noteId=${noteId}`);
		const d = await res.json();
		if (!d.ok) return; // panel just stays empty on failure
		reminders = d.reminders;
		remActivities = d.activities;
		remAudience = d.audience;
	}

	// datetime-local min: local "now" in the input's own format
	const localMin = () =>
		new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

	function toggleRemUser(id) {
		remUserIds = remUserIds.includes(id)
			? remUserIds.filter((u) => u !== id)
			: [...remUserIds, id];
	}

	// the assignee's activity for one occurrence (done ones are archived, not
	// deleted, so they still resolve here); missing = done (legacy/cancelled).
	// Resolve by the row's own activity ids — same-day reminders share deadline
	// dates, so date matching would tie one tick to every reminder that day.
	// Date fallback only for reminders created before act-id tracking.
	const occActivity = (userId, r) =>
		r.activityIds?.length
			? remActivities.find((a) => a.userId === userId && r.activityIds.includes(a.id))
			: remActivities.find((a) => a.userId === userId && a.deadline === String(r.when).slice(0, 10));
	const actState = (userId, r) => {
		const a = occActivity(userId, r);
		return !a || a.done ? 'done' : a.state;
	};
	// your own tick hides the reminder for you; non-assignees keep seeing it
	// until every assignee is done
	const doneForMe = (r) =>
		r.users.some((u) => u.id === $user?.uid)
			? actState($user?.uid, r) === 'done'
			: r.users.length > 0 && r.users.every((u) => actState(u.id, r) === 'done');
	let remPending = $derived(reminders.filter((r) => !doneForMe(r)));
	let remDone = $derived(reminders.filter((r) => doneForMe(r)));

	function setFreq(f) {
		remFreq = f;
		remCount = FREQ_DEFAULT_COUNT[f] || 1;
	}

	async function addReminder() {
		if (!remWhen || !remUserIds.length || remBusy) return;
		remBusy = true;
		try {
			const res = await fetch(`${base}/api/reminders`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					noteId,
					userIds: remUserIds,
					when: new Date(remWhen).toISOString(),
					summary: remSummary.trim(),
					frequency: remFreq,
					count: remCount
				})
			});
			const d = await res.json();
			if (!d.ok) throw new Error(d.error || 'Failed to set reminder');
			remWhen = '';
			remSummary = '';
			remUserIds = [];
			remFreq = 'once';
			await loadReminders();
		} catch (e) {
			toast.error(e.message);
		} finally {
			remBusy = false;
		}
	}

	async function markDone(activityId, undone = false) {
		try {
			const res = await fetch(`${base}/api/reminders`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ noteId, activityId, undone })
			});
			const d = await res.json();
			if (!d.ok) throw new Error(d.error || 'Failed to mark done');
			await loadReminders();
		} catch (e) {
			toast.error(e.message);
		}
	}

	async function cancelReminder(messageId, series = false) {
		try {
			const res = await fetch(`${base}/api/reminders`, {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ noteId, messageId, series })
			});
			const d = await res.json();
			if (!d.ok) throw new Error(d.error || 'Failed to cancel reminder');
			await loadReminders();
		} catch (e) {
			toast.error(e.message);
		}
	}

	/* ── comments ────────────────────────────────────────────────────── */
	async function loadComments() {
		comments = await odooClient.searchRecords(
			[['x_studio_note_id', '=', noteId]],
			['x_studio_body', 'create_uid', 'create_date'],
			'comments',
			{ order: 'create_date asc' }
		);
		if (comments.length) {
			const ids = comments.map((c) => c.id).join(',');
			const res = await fetch(`${base}/api/attachments?commentIds=${ids}`);
			const d = await res.json();
			attachments = d.ok ? d.attachments : [];
		} else {
			attachments = [];
		}
	}

	const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

	// inverse of the composer encoding: <p>…<br/>…</p> back to plain text
	const htmlToText = (h) =>
		String(h || '')
			.replace(/<br\s*\/?>/gi, '\n')
			.replace(/<\/p>\s*<p>/gi, '\n\n')
			.replace(/<[^>]*>/g, '')
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>')
			.replace(/&amp;/g, '&')
			.trim();

	async function addComment(e) {
		e.preventDefault();
		if (!commentText.trim() && !commentFiles?.length) return;
		commenting = true;
		try {
			const body = `<p>${esc(commentText.trim()).replace(/\n/g, '<br/>')}</p>`;
			const id = await odooClient.createRecord(
				{ x_studio_note_id: noteId, x_studio_body: body },
				'comments'
			);
			for (const file of commentFiles || []) {
				const dataBase64 = await fileToBase64(file);
				const res = await fetch(`${base}/api/attachments`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ commentId: id, name: file.name, mimetype: file.type, dataBase64 })
				});
				const d = await res.json();
				if (!d.ok) throw new Error(d.error || `Upload failed: ${file.name}`);
			}
			commentText = '';
			commentFiles = null;
			await loadComments();
		} catch (err) {
			toast.error(err.message);
		} finally {
			commenting = false;
		}
	}

	function fileToBase64(file) {
		return new Promise((resolve, reject) => {
			const r = new FileReader();
			r.onload = () => resolve(String(r.result).split(',')[1]);
			r.onerror = reject;
			r.readAsDataURL(file);
		});
	}

	async function deleteNote() {
		try {
			clearTimeout(saveTimer);
			await odooClient.deleteRecord(noteId);
			leaving = true; // already gone — skip the flush/discard guard
			goto(`${base}/`);
		} catch (e) {
			toast.error(e.message);
		}
	}

	async function deleteComment(id) {
		try {
			await odooClient.deleteRecord(id, 'comments');
			if (editingId === id) editingId = null;
			await loadComments();
		} catch (e) {
			toast.error(e.message);
		}
	}

	function startEdit(c) {
		editingId = c.id;
		editText = htmlToText(c.x_studio_body);
	}

	async function saveEdit() {
		const text = editText.trim();
		if (!text || savingEdit) return;
		savingEdit = true;
		try {
			const body = `<p>${esc(text).replace(/\n/g, '<br/>')}</p>`;
			await odooClient.updateRecord(editingId, { x_studio_body: body }, 'comments');
			editingId = null;
			editText = '';
			await loadComments();
		} catch (e) {
			toast.error(e.message);
		} finally {
			savingEdit = false;
		}
	}

	const fmtWhen = (d) => (d ? new Date(d + 'Z').toLocaleString() : '');
	// fired reminders only carry a date (the exact time went with the consumed
	// scheduled message) — format it as-is, no timezone shift
	const fmtRemWhen = (r) =>
		r.fired
			? new Date(r.when + 'T00:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC' })
			: fmtWhen(r.when);
	const commentAtts = (cid) => attachments.filter((a) => a.commentId === cid);

	// comments are editable/deletable only briefly, so histories stay honest;
	// the server enforces the same window
	const COMMENT_EDIT_WINDOW_MS = 5 * 60 * 1000;
	let now = $state(Date.now());
	$effect(() => {
		const t = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(t);
	});
	// 'T' instead of the raw space — Safari won't parse "YYYY-MM-DD HH:MM:SSZ"
	const commentTs = (c) => new Date(String(c.create_date).replace(' ', 'T') + 'Z').getTime();
	const canModify = (c) =>
		c.create_uid?.[0] === $user?.uid && now - commentTs(c) < COMMENT_EDIT_WINDOW_MS;
	// m:ss left to edit/delete, shown as a live countdown next to the buttons
	const editCountdown = (c) => {
		const left = COMMENT_EDIT_WINDOW_MS - (now - commentTs(c));
		if (left <= 0) return '';
		const s = Math.ceil(left / 1000);
		return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
	};

	/* ── markdown toolbar ────────────────────────────────────────────── */
	// apply a pure md-edit result to the textarea and restore its selection
	function applyMd(r) {
		const el = mdEl;
		if (!el || !r) return;
		src = r.text;
		saveBody();
		requestAnimationFrame(() => {
			el.focus();
			el.setSelectionRange(r.start, r.end);
		});
	}

	// wrap: toggles around the selection; prefix: toggles at each selected line's
	// start; insert: plain text at the cursor
	function insertMd({ wrap, prefix, insert }) {
		const el = mdEl;
		if (!el) return;
		const s = el.selectionStart;
		const e = el.selectionEnd;
		if (wrap) applyMd(toggleWrap(src, s, e, wrap[0], wrap[1]));
		else if (prefix) applyMd(toggleLinePrefix(src, s, e, prefix));
		else if (insert) applyMd({ text: src.slice(0, s) + insert + src.slice(e), start: s + insert.length, end: s + insert.length });
	}

	const CODE_BLOCK = { wrap: ['\n```\n', '\n```\n'] };
	const MD_KEYS = {
		b: { wrap: ['**', '**'] },
		i: { wrap: ['*', '*'] },
		d: CODE_BLOCK, // overrides the browser's bookmark shortcut
		j: { wrap: ['`', '`'] }, // not E: Chrome extensions (Claude) own ⌘E
		'&': { prefix: '1. ' }, // Shift+7
		'*': { prefix: '- ' } // Shift+8
	};

	function mdKeydown(ev) {
		const el = mdEl;
		const s = el.selectionStart;
		const e = el.selectionEnd;
		if (ev.metaKey || ev.ctrlKey) {
			const k = ev.key.toLowerCase();
			if (k === 'k') { ev.preventDefault(); addLink(); return; }
			const t = MD_KEYS[k];
			if (t) { ev.preventDefault(); insertMd(t); }
			return;
		}
		if (ev.key === 'Tab') {
			ev.preventDefault();
			applyMd(indentLines(src, s, e, ev.shiftKey));
		} else if (ev.key === 'Enter' && !ev.shiftKey && s === e && !ev.isComposing) {
			const r = continueList(src, s);
			if (r) { ev.preventDefault(); applyMd(r); }
		}
	}

	// paste a URL over selected text → markdown link
	function mdPaste(ev) {
		const url = ev.clipboardData?.getData('text/plain') || '';
		const s = mdEl.selectionStart;
		const e = mdEl.selectionEnd;
		if (s === e || !isUrl(url)) return;
		ev.preventDefault();
		applyMd(toggleWrap(src, s, e, '[', `](${url.trim()})`));
	}

	/* ── rich text (html) toolbar ────────────────────────────────────── */
	// ponytail: execCommand is deprecated but universally supported and dependency-free
	function exec(cmd, value = null) {
		bodyEl?.focus();
		document.execCommand(cmd, false, value);
		src = bodyEl.innerHTML;
		saveBody();
	}

	function addLink() {
		const url = prompt('Link URL (https://…)');
		if (!url) return;
		if (editorMode === 'md') insertMd({ wrap: ['[', `](${url})`] });
		else exec('createLink', url);
	}

	// shortcut prefix shown in toolbar hover tips
	const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

	let showKeys = $state(false);
	// [action, keys] for the shortcuts modal
	const SHORTCUTS = [
		['Bold', `${MOD}B`],
		['Italic', `${MOD}I`],
		['Inline code', `${MOD}J`],
		['Code block', `${MOD}D`],
		['Link', `${MOD}K`],
		['Numbered list', `${MOD}⇧7`],
		['Bullet list', `${MOD}⇧8`],
		['Indent / outdent', 'Tab / ⇧Tab'],
		['Continue list (empty item ends it)', 'Enter'],
		['Link from selection', 'Paste URL'],
		['Title → body', 'Enter'],
		['Post comment', `${MOD}↵`]
	];

	const HTML_TOOLBAR = [
		{ cmd: 'bold', label: 'B', title: 'Bold', key: 'B', style: 'font-weight:700' },
		{ cmd: 'italic', label: 'I', title: 'Italic', key: 'I', style: 'font-style:italic' },
		{ cmd: 'underline', label: 'U', title: 'Underline', key: 'U', style: 'text-decoration:underline' },
		{ cmd: 'strikeThrough', label: 'S', title: 'Strikethrough', style: 'text-decoration:line-through' },
		{ sep: true },
		{ cmd: 'formatBlock', value: '<h1>', label: 'H1', title: 'Heading 1' },
		{ cmd: 'formatBlock', value: '<h2>', label: 'H2', title: 'Heading 2' },
		{ cmd: 'formatBlock', value: '<h3>', label: 'H3', title: 'Heading 3' },
		{ cmd: 'formatBlock', value: '<p>', label: '¶', title: 'Paragraph' },
		{ sep: true },
		{ cmd: 'insertUnorderedList', label: '•', title: 'Bullet list' },
		{ cmd: 'insertOrderedList', label: '1.', title: 'Numbered list' },
		{ cmd: 'formatBlock', value: '<blockquote>', label: '❝', title: 'Quote' },
		{ cmd: 'formatBlock', value: '<pre>', label: '</>', title: 'Code block', key: 'D' },
		{ sep: true },
		{ cmd: 'justifyLeft', label: '⇤', title: 'Align left' },
		{ cmd: 'justifyCenter', label: '↔', title: 'Align center' },
		{ cmd: 'justifyRight', label: '⇥', title: 'Align right' },
		{ sep: true },
		{ link: true, label: '🔗', title: 'Insert link' }, // no ⌘K: contenteditable has no handler
		{ cmd: 'removeFormat', label: '✕', title: 'Clear formatting' }
	];

	const MD_TOOLBAR = [
		{ wrap: ['**', '**'], label: 'B', title: 'Bold', key: 'B', style: 'font-weight:700' },
		{ wrap: ['*', '*'], label: 'I', title: 'Italic', key: 'I', style: 'font-style:italic' },
		{ wrap: ['~~', '~~'], label: 'S', title: 'Strikethrough', style: 'text-decoration:line-through' },
		{ wrap: ['`', '`'], label: '`x`', title: 'Inline code', key: 'J' },
		{ sep: true },
		{ prefix: '# ', label: 'H1', title: 'Heading 1' },
		{ prefix: '## ', label: 'H2', title: 'Heading 2' },
		{ prefix: '### ', label: 'H3', title: 'Heading 3' },
		{ sep: true },
		{ prefix: '- ', label: '•', title: 'Bullet list', key: '⇧8' },
		{ prefix: '1. ', label: '1.', title: 'Numbered list', key: '⇧7' },
		{ prefix: '- [ ] ', label: '☐', title: 'Checklist' },
		{ prefix: '> ', label: '❝', title: 'Quote' },
		{ ...CODE_BLOCK, label: '</>', title: 'Code block', key: 'D' },
		{ insert: '\n\n---\n\n', label: '—', title: 'Divider' },
		{ sep: true },
		{ link: true, label: '🔗', title: 'Insert link', key: 'K' }
	];
</script>

<div class="note-page">
{#if error && !note}
	<p class="error-text" style="margin-top:40px;">{error}</p>
	<a href="{base}/" class="btn" style="margin-top:12px;">← Back to notes</a>
{:else if note}
	<div class="head-row">
		<a href="{base}/" class="btn btn--sm btn--ghost" aria-label="Back to notes" title="Back to notes"><ArrowLeft size={16} /></a>
		<span class="sync muted" aria-live="polite">
			{#if syncState === 'saving'}saving…{:else if syncState === 'saved'}saved ✓{:else if syncState === 'error'}save failed{/if}
		</span>
		<button
			class="btn btn--sm {panel === 'rem' ? 'btn--primary' : ''}"
			aria-label="Reminders"
			title="Reminders"
			aria-expanded={panel === 'rem'}
			onclick={() => togglePanel('rem')}
		>
			<Bell size={15} /> {remPending.length || ''}
		</button>
		<button
			class="btn btn--sm {panel === 'export' ? 'btn--primary' : 'btn--ghost'}"
			aria-label="Export note"
			title="Export note"
			aria-expanded={panel === 'export'}
			onclick={() => togglePanel('export')}
		><Download size={15} /></button>
		{#if isOwner}
			<button
				class="btn btn--sm {panel === 'share' ? 'btn--primary' : ''}"
				aria-label="Share"
				title="Share"
				aria-expanded={panel === 'share'}
				onclick={() => togglePanel('share')}
			>
				<Share2 size={15} /> {followerIds.length + groupIds.length || ''}
			</button>
			<ConfirmButton onconfirm={deleteNote} />
		{:else}
			<span class="chip">{note.create_uid?.[1]}</span>
			<span class="chip {note.x_studio_permission === 'contribute' ? 'chip--green' : ''}">
				{note.x_studio_permission === 'contribute' ? 'can edit' : 'read only'}
			</span>
		{/if}
	</div>

	{#if panel === 'share' && isOwner}
		<div class="card share-panel fade-in">
			<div class="label" style="margin-top:0;">Permission</div>
			<select
				class="select"
				value={note.x_studio_permission}
				onchange={(e) => { note.x_studio_permission = e.target.value; scheduleSave({ x_studio_permission: e.target.value }); }}
			>
				<option value="owner_edit">Owner only can edit — followers comment</option>
				<option value="contribute">Followers can contribute — edit the note too</option>
			</select>

			<div class="label">Followers</div>
			{#if orgUsers.length === 0}
				<p class="muted">No other members in your organization yet.</p>
			{/if}
			<div class="picker">
				{#each orgUsers as u (u.id)}
					<button
						class="chip {followerIds.includes(u.id) ? 'chip--accent' : ''}"
						onclick={() => toggleFollower(u.id)}
					>{u.name}</button>
				{/each}
			</div>

			<div class="label">Groups</div>
			{#if myGroups.length === 0}
				<p class="muted">No groups yet — create one on the Groups page.</p>
			{/if}
			<div class="picker">
				{#each myGroups as g (g.id)}
					<button
						class="chip {groupIds.includes(g.id) ? 'chip--accent' : ''}"
						onclick={() => toggleGroup(g.id)}
					>{g.x_name}</button>
				{/each}
			</div>
		</div>
	{/if}

	{#if panel === 'rem'}
		<div class="card share-panel fade-in">
			<div class="label" style="margin-top:0;">New reminder</div>
			<div class="rem-form">
				<input class="input" type="datetime-local" min={localMin()} bind:value={remWhen} />
				<input
					class="input rem-summary"
					placeholder="What to remind about (optional)"
					bind:value={remSummary}
				/>
			</div>
			<div class="rem-form" style="margin-top:8px;">
				<select class="select" value={remFreq} onchange={(e) => setFreq(e.target.value)}>
					<option value="once">Once</option>
					<option value="daily">Daily</option>
					<option value="weekly">Weekly</option>
					<option value="monthly">Monthly</option>
				</select>
				{#if remFreq !== 'once'}
					<label class="rem-count muted">
						repeat
						<input class="input" type="number" min="1" max="30" bind:value={remCount} />
						times
					</label>
				{/if}
			</div>
			<div class="label">Remind</div>
			<div class="picker">
				{#each remAudience as u (u.id)}
					<button
						class="chip {remUserIds.includes(u.id) ? 'chip--accent' : ''}"
						onclick={() => toggleRemUser(u.id)}
					>{u.name}</button>
				{/each}
			</div>
			<div class="edit-row">
				<button
					class="btn btn--primary btn--sm"
					disabled={remBusy || !remWhen || !remUserIds.length}
					onclick={addReminder}
				>
					{remBusy ? 'Saving…' : 'Set reminder'}
				</button>
			</div>

			{#snippet remRow(r)}
				<div class="rem-row {doneForMe(r) ? 'rem-row--done' : ''} {r.fired ? 'rem-row--fired' : ''}">
					{#if r.fired}<span class="sent-ribbon">sent</span>{/if}
					<div class="rem-info">
						<strong>{fmtRemWhen(r)}</strong>
						{#if r.frequency}<span class="chip chip--green">{r.frequency}</span>{/if}
						<span class="muted">{r.subject}</span>
						<div class="picker">
							{#each r.users as u (u.id)}
								{@const a = occActivity(u.id, r)}
								{#if u.id === $user?.uid && a && !a.done}
									<button
										class="chip"
										title="Mark done"
										onclick={() => markDone(a.id)}
									>☐ {u.name} · {a.state}</button>
								{:else if u.id === $user?.uid && a && a.done}
									<button
										class="chip chip--green"
										title="Mark not done — the reminder becomes visible again"
										onclick={() => markDone(a.id, true)}
									>✓ {u.name} · undo</button>
								{:else}
									<span class="chip {actState(u.id, r) === 'done' ? 'chip--green' : ''}">
										{actState(u.id, r) === 'done' ? '✓' : ''} {u.name} · {actState(u.id, r)}
									</span>
								{/if}
							{/each}
						</div>
					</div>
					{#if !r.fired}
						<div class="rem-actions">
							<ConfirmButton onconfirm={() => cancelReminder(r.id)} label="✕" />
							{#if r.seriesKey}
								<ConfirmButton onconfirm={() => cancelReminder(r.id, true)} label="✕ series" confirmLabel="All?" />
							{/if}
						</div>
					{/if}
				</div>
			{/snippet}

			{#if remPending.length}
				<div class="label">Scheduled ({remPending.length})</div>
				{#each remPending.slice(0, remShown) as r (r.id)}
					{@render remRow(r)}
				{/each}
				{#if remPending.length > remShown}
					<button class="btn btn--sm" style="margin-top:8px;" onclick={() => (remShown += 10)}>
						Show more ({remPending.length - remShown} more)
					</button>
				{/if}
			{:else}
				<p class="muted" style="margin-top:10px;">No reminders yet.</p>
			{/if}

			{#if remDone.length}
				<button class="btn btn--sm btn--ghost" style="margin-top:10px;" onclick={() => (showDone = !showDone)}>
					{showDone ? 'Hide done' : `Show done (${remDone.length})`}
				</button>
				{#if showDone}
					{#each remDone as r (r.id)}
						{@render remRow(r)}
					{/each}
				{/if}
			{/if}
		</div>
	{/if}

	{#if panel === 'export'}
		<div class="card share-panel fade-in">
			<label class="muted" style="display:flex;align-items:center;gap:8px;cursor:pointer">
				<input type="checkbox" bind:checked={exportComments} />
				Include comments
			</label>
			<div class="picker" style="margin-top:12px;">
				<button class="btn btn--sm" onclick={exportMarkdown}>Markdown (.md)</button>
				<button class="btn btn--sm" onclick={exportPDF}>PDF (print)</button>
			</div>
		</div>
	{/if}

	<!-- svelte-ignore a11y_autofocus -->
	<input
		class="title-input"
		value={note.x_name}
		readonly={!canEdit}
		autofocus={canEdit && !note.x_name}
		oninput={(e) => { note.x_name = e.target.value; scheduleSave({ x_name: e.target.value }); }}
		onkeydown={titleKeydown}
		placeholder="Note title"
	/>
	<input
		class="input date-input"
		type="date"
		value={note.x_studio_date || ''}
		readonly={!canEdit}
		onchange={(e) => scheduleSave({ x_studio_date: e.target.value || false })}
	/>

	{#if canEdit}
		<div class="edit-toggle">
			{#if editing}
				<button
					class="chip {editorMode === 'md' ? 'chip--accent' : ''}"
					onclick={() => switchMode('md')}
				>Markdown</button>
				<button
					class="chip {editorMode === 'html' ? 'chip--accent' : ''}"
					onclick={() => switchMode('html')}
				>Rich text</button>
				{#if editorMode === 'md'}
					<span class="tabs" role="tablist" aria-label="Editor view">
						<button role="tab" aria-selected={!preview} class:active={!preview} onclick={() => (preview = false)}>Write</button>
						<button role="tab" aria-selected={preview} class:active={preview} onclick={() => (preview = true)}>Preview</button>
					</span>
				{/if}
			{/if}
			<span class="spacer"></span>
			<button class="btn btn--sm {editing ? 'btn--primary' : ''}" onclick={() => { editing = !editing; preview = false; }}>
				{editing ? '✓ Done' : '✏️ Edit'}
			</button>
		</div>
	{/if}
	{#if canEdit && editing && editorMode === 'md' && preview}
		{#if src.trim()}
			<!-- eslint-disable-next-line svelte/no-at-html-tags — sanitized with DOMPurify above -->
			<div class="richtext md-view" bind:this={mdViewEl}>{@html rendered}</div>
		{:else}
			<div class="richtext md-view muted">Nothing to preview yet.</div>
		{/if}
	{:else if canEdit && editing}
		<div class="toolbar card">
			{#each editorMode === 'md' ? MD_TOOLBAR : HTML_TOOLBAR as t, i (editorMode + i)}
				{#if t.sep}
					<span class="tb-sep"></span>
				{:else}
					<button
						class="tb-btn"
						aria-label={t.title}
						onmousedown={(e) => e.preventDefault()}
						onclick={() => (t.link ? addLink() : editorMode === 'md' ? insertMd(t) : exec(t.cmd, t.value))}
					>
						<span style={t.style || ''}>{t.label}</span>
						<span class="tip" role="tooltip">{t.title}{#if t.key} <kbd>{MOD}{t.key}</kbd>{/if}</span>
					</button>
				{/if}
			{/each}
			{#if editorMode === 'html'}
				<span class="tb-sep"></span>
				<label class="tb-color tb-btn" aria-label="Text color">
					A<span class="tip" role="tooltip">Text color</span><input type="color" onchange={(e) => exec('foreColor', e.target.value)} />
				</label>
				<label class="tb-color tb-btn" aria-label="Highlight">
					🖊<span class="tip" role="tooltip">Highlight</span><input type="color" value="#fff59d" onchange={(e) => exec('hiliteColor', e.target.value)} />
				</label>
			{/if}
			<span class="tb-sep"></span>
			<button class="tb-btn" aria-label="Keyboard shortcuts" onmousedown={(e) => e.preventDefault()} onclick={() => (showKeys = true)}>
				<span>?</span>
				<span class="tip" role="tooltip">Keyboard shortcuts</span>
			</button>
		</div>
		{#if editorMode === 'md'}
			<textarea
				class="input md-input"
				bind:this={mdEl}
				bind:value={src}
				placeholder="Write your note in markdown…  (⌘B bold · ⌘I italic · ⌘K link · Tab indent)"
				oninput={saveBody}
				onkeydown={mdKeydown}
				onpaste={mdPaste}
			></textarea>
		{:else}
			<div
				class="richtext"
				bind:this={bodyEl}
				contenteditable="true"
				role="textbox"
				aria-multiline="true"
				tabindex="0"
				data-placeholder="Write your note…"
				oninput={() => { src = bodyEl.innerHTML; saveBody(); }}
				onkeydown={(e) => {
					if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') { e.preventDefault(); exec('formatBlock', '<pre>'); }
				}}
			></div>
		{/if}
	{:else if src.trim()}
		<!-- eslint-disable-next-line svelte/no-at-html-tags — sanitized with DOMPurify above -->
		<div class="richtext md-view" bind:this={mdViewEl}>{@html rendered}</div>
	{:else}
		{#if canEdit}
			<button class="richtext md-view muted empty-cta" onclick={startWriting}>Empty note — tap to write.</button>
		{:else}
			<div class="richtext md-view muted">Empty note.</div>
		{/if}
	{/if}

	<div class="section-title"><span class="emo">💬</span> Comments</div>
	{#each comments as c (c.id)}
		<div class="card comment fade-in">
			<div class="comment-head">
				<strong>{c.create_uid?.[1]}</strong>
				<span class="muted">{fmtWhen(c.create_date)}</span>
				<!-- edit/delete close after 5 minutes; keep Cancel reachable mid-edit -->
				{#if canModify(c) || editingId === c.id}
					<div class="comment-actions">
						{#if editingId === c.id}
							<button class="btn btn--sm btn--ghost" onclick={() => (editingId = null)}>
								Cancel
							</button>
						{:else}
							<span class="muted comment-timer" title="Time left to edit or delete">
								⏳ {editCountdown(c)}
							</span>
							<button class="btn btn--sm btn--ghost" onclick={() => startEdit(c)}>Edit</button>
							<ConfirmButton onconfirm={() => deleteComment(c.id)} />
						{/if}
					</div>
				{/if}
			</div>
			{#if editingId === c.id}
				<textarea class="input" rows="3" bind:value={editText}></textarea>
				<div class="edit-row">
					<button
						class="btn btn--primary btn--sm"
						disabled={savingEdit || !editText.trim()}
						onclick={saveEdit}
					>
						{savingEdit ? 'Saving…' : 'Save'}
					</button>
				</div>
			{:else}
				<!-- eslint-disable-next-line svelte/no-at-html-tags — comment bodies are escaped at write time -->
				<div class="comment-body">{@html c.x_studio_body || ''}</div>
			{/if}
			{#if commentAtts(c.id).length}
				<div class="atts">
					{#each commentAtts(c.id) as a (a.id)}
						<button type="button" class="chip" onclick={() => (viewerAtt = a)}>
							📎 {a.name}
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{:else}
		<p class="muted">No comments yet.</p>
	{/each}

	<form class="card composer" onsubmit={addComment}>
		<textarea
			class="input"
			rows="3"
			placeholder="Write a comment…  (⌘↵ to post)"
			bind:value={commentText}
			onkeydown={(e) => {
				if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form.requestSubmit(); }
			}}
		></textarea>
		<div class="composer-row">
			<input type="file" multiple bind:files={commentFiles} />
			<button class="btn btn--primary btn--sm" disabled={commenting}>
				{commenting ? 'Posting…' : 'Comment'}
			</button>
		</div>
	</form>
{:else}
	<div class="loading" aria-busy="true" aria-label="Loading note">
		<Skeleton h="2rem" w="35%" />
		<div style="margin-top:28px"><Skeleton h="2.2rem" w="60%" /></div>
		{#each ['92%', '85%', '70%', '88%'] as w}
			<div style="margin-top:14px"><Skeleton h="0.95rem" {w} /></div>
		{/each}
	</div>
{/if}
</div>

<Modal bind:open={showKeys} title="Keyboard shortcuts">
	<table class="keys">
		<tbody>
			{#each SHORTCUTS as [action, keys] (action)}
				<tr><td>{action}</td><td><kbd>{keys}</kbd></td></tr>
			{/each}
		</tbody>
	</table>
	<p class="muted keys-note">Markdown editor. Rich text supports {MOD}B, {MOD}I, {MOD}U, {MOD}D.</p>
</Modal>

<FileViewer
	bind:file={viewerAtt}
	href="{base}/api/attachments/{viewerAtt?.id}"
	downloadHref="{base}/api/attachments/{viewerAtt?.id}?download=1"
/>

<style>
	.head-row {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 14px 0;
	}
	.sync {
		flex: 1;
		font-size: 0.82rem;
	}
	.share-panel {
		padding: 18px;
		margin-bottom: 16px;
	}
	.picker {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.rem-form {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.rem-summary {
		flex: 1 1 180px;
		min-width: 0;
	}
	.rem-row {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		padding: 10px 0 4px;
		border-top: 1px solid var(--border);
		margin-top: 10px;
	}
	.rem-row--done {
		opacity: 0.65;
	}
	/* fired rows: clip the corner ribbon; padding keeps text from under it */
	.rem-row--fired {
		position: relative;
		overflow: hidden;
		padding-right: 48px;
	}
	.sent-ribbon {
		position: absolute;
		top: 12px;
		right: -30px;
		transform: rotate(45deg);
		background: #d64545;
		color: #fff;
		font-size: 0.62rem;
		font-weight: 700;
		letter-spacing: 0.12em;
		text-transform: uppercase;
		padding: 3px 32px;
		pointer-events: none;
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.25);
	}
	.rem-info {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.rem-actions {
		display: flex;
		flex-direction: column;
		gap: 6px;
		align-items: flex-end;
	}
	.rem-count {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 0.85rem;
	}
	.rem-count input {
		width: 64px;
	}
	.title-input {
		width: 100%;
		border: none;
		background: transparent;
		color: var(--text);
		font-family: var(--font-display);
		font-size: 1.7rem;
		font-weight: 700;
		letter-spacing: -0.015em;
		padding: 6px 2px;
	}
	.title-input:focus {
		outline: none;
	}
	.date-input {
		width: auto;
		margin: 4px 0 14px;
	}
	.toolbar {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 2px;
		padding: 6px 8px;
		margin-bottom: 8px;
		position: sticky;
		top: 8px;
		z-index: 5;
	}
	.tb-btn {
		min-width: 32px;
		height: 30px;
		padding: 0 7px;
		border-radius: 8px;
		font-size: 0.88rem;
		color: var(--text-dim);
		display: inline-flex;
		align-items: center;
		justify-content: center;
	}
	.keys {
		width: 100%;
		border-collapse: collapse;
		font-size: 0.9rem;
	}
	.keys td {
		padding: 7px 4px;
		border-bottom: 1px solid var(--border);
	}
	.keys td:last-child {
		text-align: right;
		white-space: nowrap;
	}
	.keys kbd {
		padding: 2px 7px;
		border-radius: 5px;
		border: 1px solid var(--border);
		background: var(--surface-2);
		font-family: ui-monospace, 'SF Mono', Menlo, monospace;
		font-size: 0.82rem;
		font-weight: 700;
	}
	.keys-note {
		margin-top: 12px;
		font-size: 0.8rem;
	}
	.note-page {
		max-width: 860px;
		margin: 0 auto;
	}
	.tb-btn {
		position: relative;
	}
	/* hover tip: name + shortcut, below the button so the sticky toolbar never clips it */
	.tip {
		position: absolute;
		top: calc(100% + 6px);
		left: 50%;
		transform: translateX(-50%);
		z-index: 10;
		padding: 4px 8px;
		border-radius: 6px;
		background: var(--text);
		color: var(--bg);
		font-size: 0.75rem;
		font-weight: 600;
		font-style: normal;
		text-decoration: none;
		white-space: nowrap;
		pointer-events: none;
		opacity: 0;
		transition: opacity 0.12s;
	}
	.tb-btn:hover .tip,
	.tb-btn:focus-visible .tip {
		opacity: 1;
	}
	.tip kbd {
		margin-left: 4px;
		padding: 1px 5px;
		border-radius: 4px;
		border: 1px solid color-mix(in srgb, var(--bg) 35%, transparent);
		background: color-mix(in srgb, var(--bg) 18%, transparent);
		font-family: ui-monospace, 'SF Mono', Menlo, monospace;
		font-weight: 700;
	}
	@media (hover: none) {
		.tip {
			display: none;
		}
	}
	.tb-btn:hover {
		background: var(--surface-2);
		color: var(--text);
	}
	.tb-sep {
		width: 1px;
		height: 20px;
		background: var(--border);
		margin: 0 5px;
	}
	.edit-toggle {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
		margin-bottom: 8px;
	}
	.edit-toggle .spacer {
		flex: 1;
	}
	.tabs {
		display: inline-flex;
		margin-left: 6px;
		padding: 2px;
		border-radius: 8px;
		background: var(--surface-2);
	}
	.tabs button {
		padding: 3px 10px;
		border-radius: 6px;
		font-size: 0.8rem;
		color: var(--text-dim);
	}
	.tabs button.active {
		background: var(--surface);
		color: var(--text);
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.08);
	}
	.empty-cta {
		display: block;
		width: 100%;
		text-align: left;
		cursor: text;
	}
	.loading {
		margin-top: 18px;
	}
	/* gfm task lists: drop the bullet, keep the box */
	.md-view :global(li:has(> input[type='checkbox'])) {
		list-style: none;
		margin-left: -1.2em;
	}
	.md-view :global(input[type='checkbox']) {
		margin-right: 6px;
		cursor: pointer;
	}
	.tb-color {
		position: relative;
		min-width: 32px;
		height: 30px;
		border-radius: 8px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font-size: 0.88rem;
		color: var(--text-dim);
		cursor: pointer;
	}
	.tb-color:hover {
		background: var(--surface-2);
		color: var(--text);
	}
	.tb-color input[type='color'] {
		position: absolute;
		inset: 0;
		opacity: 0;
		cursor: pointer;
	}
	.md-input {
		width: 100%;
		min-height: 220px;
		field-sizing: content; /* grow with the text; unsupported browsers keep manual resize */
		font-family: ui-monospace, 'SF Mono', Menlo, monospace;
		font-size: 0.9rem;
		line-height: 1.55;
		resize: vertical;
	}
	/* rendered note content */
	.richtext :global(h1),
	.richtext :global(h2),
	.richtext :global(h3) {
		margin: 0.6em 0 0.3em;
		font-family: var(--font-display);
		letter-spacing: -0.015em;
	}
	.richtext :global(h1) {
		font-size: 1.45rem;
	}
	.richtext :global(h2) {
		font-size: 1.2rem;
	}
	.richtext :global(h3) {
		font-size: 1.05rem;
	}
	.richtext :global(p) {
		margin: 0.5em 0;
	}
	.richtext :global(code) {
		background: var(--surface-2);
		border-radius: 5px;
		padding: 1px 5px;
		font-size: 0.86em;
	}
	.richtext :global(pre code) {
		background: none;
		padding: 0;
	}
	.richtext :global(hr) {
		border: none;
		border-top: 1px solid var(--border);
		margin: 1em 0;
	}
	.richtext :global(table) {
		border-collapse: collapse;
		margin: 0.6em 0;
		max-width: 100%;
		overflow-x: auto;
		display: block;
	}
	.richtext :global(th),
	.richtext :global(td) {
		border: 1px solid var(--border);
		padding: 5px 10px;
		font-size: 0.9rem;
	}
	.richtext :global(th) {
		background: var(--surface-2);
	}
	.richtext :global(ul),
	.richtext :global(ol) {
		padding-left: 1.4em;
		margin: 0.4em 0;
	}
	.richtext :global(blockquote) {
		margin: 0.6em 0;
		padding: 4px 14px;
		border-left: 3px solid var(--accent);
		color: var(--text-dim);
	}
	.richtext :global(pre) {
		background: var(--surface-2);
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		padding: 10px 12px;
		overflow-x: auto;
		font-size: 0.88rem;
	}
	.richtext :global(a) {
		color: var(--accent);
	}
	/* scoped to .md-view, not .richtext — .richtext is shared with the
	   contenteditable editor, which must not get the copy button layout */
	.md-view :global(pre) {
		position: relative;
		padding-top: 36px;
	}
	.md-view :global(.code-copy) {
		position: absolute;
		top: 6px;
		left: 6px;
		padding: 3px 8px;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--surface);
		color: var(--text-dim);
		font-family: inherit;
		font-size: var(--fs-xs);
		line-height: 1.4;
		cursor: pointer;
		user-select: none; /* keep the label out of a select-all copy */
	}
	.md-view :global(.code-copy:hover) {
		border-color: var(--border-strong);
		color: var(--text);
	}
	.comment {
		padding: 14px 16px;
		margin-bottom: 10px;
	}
	.comment-head {
		display: flex;
		flex-wrap: wrap;
		gap: 6px 10px;
		align-items: center;
		font-size: 0.88rem;
		margin-bottom: 6px;
	}
	.comment-actions {
		display: flex;
		gap: 6px;
		margin-left: auto;
		align-items: center;
	}
	.comment-timer {
		font-size: 0.8rem;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.edit-row {
		display: flex;
		justify-content: flex-end;
		margin-top: 8px;
	}
	.comment-body :global(p) {
		margin: 0 0 6px;
	}
	.atts {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin-top: 8px;
	}
	.atts a {
		text-decoration: none;
	}
	.composer {
		padding: 14px 16px;
		margin-top: 14px;
	}
	.composer-row {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 10px;
		margin-top: 10px;
	}
	.composer-row input[type='file'] {
		flex: 1 1 160px;
		min-width: 0;
		max-width: 100%;
		font-size: 0.82rem;
		color: var(--text-dim);
	}
	.composer-row .btn {
		flex-shrink: 0;
		margin-left: auto;
	}
</style>
