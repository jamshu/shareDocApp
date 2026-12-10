// run: node src/lib/md-edit.test.js
import assert from 'node:assert/strict';
import { toggleWrap, toggleLinePrefix, indentLines, continueList, toggleTask } from './md-edit.js';

// wrap / unwrap
assert.equal(toggleWrap('a foo b', 2, 5, '**', '**').text, 'a **foo** b');
assert.equal(toggleWrap('a **foo** b', 4, 7, '**', '**').text, 'a foo b');
assert.equal(toggleWrap('a **foo** b', 2, 9, '**', '**').text, 'a foo b');
assert.equal(toggleWrap('', 0, 0, '*', '*').text, '*text*');

// prefix at line start, toggles, swaps headings
assert.equal(toggleLinePrefix('hello world', 5, 5, '# ').text, '# hello world');
assert.equal(toggleLinePrefix('# hello', 3, 3, '# ').text, 'hello');
assert.equal(toggleLinePrefix('# hello', 3, 3, '## ').text, '## hello');
assert.equal(toggleLinePrefix('a\nb\nc', 0, 3, '- ').text, '- a\n- b\nc');
assert.equal(toggleLinePrefix('- a\n- b', 0, 7, '- ').text, 'a\nb');
assert.equal(toggleLinePrefix('a\nb', 0, 3, '1. ').text, '1. a\n2. b');
assert.equal(toggleLinePrefix('- a', 1, 1, '- [ ] ').text, '- [ ] a');

// indent
assert.equal(indentLines('a\nb', 0, 3).text, '  a\n  b');
assert.equal(indentLines('  a\n b', 0, 6, true).text, 'a\nb');

// list continuation
assert.equal(continueList('- a', 3).text, '- a\n- ');
assert.equal(continueList('3. a', 4).text, '3. a\n4. ');
assert.equal(continueList('- [x] a', 7).text, '- [x] a\n- [ ] ');
assert.equal(continueList('  * a', 5).text, '  * a\n  * ');
assert.equal(continueList('- a\n- ', 6).text, '- a\n');
assert.equal(continueList('plain', 5), null);

// tasks
assert.equal(toggleTask('- [ ] a\n- [ ] b', 1), '- [ ] a\n- [x] b');
assert.equal(toggleTask('- [x] a', 0), '- [ ] a');

console.log('md-edit ok');
