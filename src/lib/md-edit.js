// Pure markdown textarea edits. Each takes the text + selection and returns
// { text, start, end } — the new value and the selection to restore.

// full-line range covering the selection
function lineRange(text, start, end) {
	const ls = text.lastIndexOf('\n', start - 1) + 1;
	let le = text.indexOf('\n', end > start && text[end - 1] === '\n' ? end - 1 : end);
	if (le === -1) le = text.length;
	return [ls, le];
}

// surround the selection; unwrap when it is already surrounded
export function toggleWrap(text, start, end, before, after) {
	const sel = text.slice(start, end);
	if (text.slice(start - before.length, start) === before && text.slice(end, end + after.length) === after) {
		const t = text.slice(0, start - before.length) + sel + text.slice(end + after.length);
		return { text: t, start: start - before.length, end: end - before.length };
	}
	if (sel.startsWith(before) && sel.endsWith(after) && sel.length >= before.length + after.length) {
		const inner = sel.slice(before.length, sel.length - after.length);
		return { text: text.slice(0, start) + inner + text.slice(end), start, end: start + inner.length };
	}
	const inner = sel || 'text';
	const t = text.slice(0, start) + before + inner + after + text.slice(end);
	return { text: t, start: start + before.length, end: start + before.length + inner.length };
}

const HEADING = /^#{1,6} /;
// block markers a line prefix replaces instead of stacking onto
const BLOCK = /^(#{1,6} |- \[[ x]\] |[-*+] |\d+\. |> )/;

// add the prefix at the start of every selected line; remove it when all have it.
// headings/lists/quotes swap for each other rather than stacking ("## # foo").
export function toggleLinePrefix(text, start, end, prefix) {
	const [ls, le] = lineRange(text, start, end);
	const lines = text.slice(ls, le).split('\n');
	const has = (l) => (/^\d+\. $/.test(prefix) ? /^\d+\. /.test(l) : l.startsWith(prefix));
	const all = lines.every(has);
	const out = lines.map((l, i) => {
		if (all) return l.replace(/^\d+\. $/.test(prefix) ? /^\d+\. / : prefix, '');
		const bare = HEADING.test(prefix) || BLOCK.test(prefix) ? l.replace(BLOCK, '') : l;
		return (/^\d+\. $/.test(prefix) ? `${i + 1}. ` : prefix) + bare;
	});
	const block = out.join('\n');
	return { text: text.slice(0, ls) + block + text.slice(le), start: ls, end: ls + block.length };
}

// Tab / Shift+Tab over the selected lines (2 spaces)
export function indentLines(text, start, end, outdent = false) {
	if (!outdent && start === end) {
		return { text: text.slice(0, start) + '  ' + text.slice(end), start: start + 2, end: start + 2 };
	}
	const [ls, le] = lineRange(text, start, end);
	const block = text
		.slice(ls, le)
		.split('\n')
		.map((l) => (outdent ? l.replace(/^ {1,2}/, '') : '  ' + l))
		.join('\n');
	return { text: text.slice(0, ls) + block + text.slice(le), start: ls, end: ls + block.length };
}

const LIST = /^(\s*)([-*+]|\d+\.)( \[[ xX]\])? /;

// Enter inside a list item: continue the list, or exit it when the item is empty.
// null = not in a list, let the browser insert the newline.
export function continueList(text, pos) {
	const ls = text.lastIndexOf('\n', pos - 1) + 1;
	const line = text.slice(ls, pos);
	const m = line.match(LIST);
	if (!m) return null;
	let le = text.indexOf('\n', pos);
	if (le === -1) le = text.length;
	if (text.slice(ls, le).trim() === m[0].trim()) {
		// empty item: drop the marker, leave a blank line
		return { text: text.slice(0, ls) + text.slice(le), start: ls, end: ls };
	}
	const marker = /\d/.test(m[2]) ? `${parseInt(m[2]) + 1}.` : m[2];
	const ins = `\n${m[1]}${marker}${m[3] ? ' [ ]' : ''} `;
	return { text: text.slice(0, pos) + ins + text.slice(pos), start: pos + ins.length, end: pos + ins.length };
}

// flip the i-th task checkbox (document order, matching marked's rendered inputs)
export function toggleTask(text, i) {
	let n = -1;
	return text.replace(/^(\s*(?:[-*+]|\d+\.) \[)([ xX])(\])/gm, (all, a, c, b) =>
		++n === i ? a + (c === ' ' ? 'x' : ' ') + b : all
	);
}

export const isUrl = (s) => /^https?:\/\/\S+$/.test(s.trim());
