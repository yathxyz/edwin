import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const { eval: ev, Ed, E } = await startEdwin({ workers: false });

test('table columns project, sort by successive keys, index and select without mutating source rows', () => {
  ev(`(define tasks '#(#("late" 2) #("Early" 1) #("early" 1) #("middle" 1)))
      (define ordered (order-by-columns tasks (table-column tasks 1) (map-columns string-downcase (table-column tasks 0))))`);
  assert.deepEqual(ev('(table-column ordered 0)'), ['Early', 'early', 'middle', 'late']);
  assert.equal(ev('(eq? (vector-ref tasks 1) (vector-ref ordered 0))'), true);
  assert.equal(ev('(vector-ref (vector-ref tasks 0) 0)'), 'late');
  assert.deepEqual(ev(`(select-by-columns (table-column ordered 0) #(#f 0 #f #f) #(#f #f #f #t))`), ['early', 'late']);
  assert.equal(ev(`(hash-ref (column-index #(20 50 20)) 20)`), 0);
  ev(`(define states (column-index #("one" "two"))) (hash-table-fill-keys! states #("two" "three") #f)
      (hash-table-fill-keys! states #("one" "unseen"))`);
  assert.equal(ev(`(hash-table-size states)`), 2);
  assert.equal(ev(`(hash-ref states "two" 'missing)`), false);
  assert.equal(ev(`(table-column #(#(2) #(4) #(8)) 0 even?)`), true, 'equal formatted values broadcast');
  assert.deepEqual(ev(`(table-column #(#(2) #(4) #(3)) 0 even?)`), [true, true, false]);
  assert.deepEqual(ev(`(table-column #() 0 #t)`), []);
  assert.equal(ev(`(map-columns + 10 5)`), 15);
  assert.deepEqual(ev(`(map-columns (lambda (a b) (string-append b a)) #("a" "a" "b") "!")`), ['!a', '!a', '!b']);
  assert.deepEqual(ev(`(map-columns + #() 2)`), []);
  assert.throws(() => ev('(map-columns + #(1) #())'), /different lengths/);
  assert.throws(() => ev('(table-column tasks 7)'), /No such column/);
  assert.throws(() => ev('(order-by-columns #(1 2) #(2 "a"))'), /sortable keys/);
});

test('a Scheme layout controls row groups, strings and faces, and invalid input leaves the display alone', () => {
  ev(`(switch-to-buffer (get-buffer-create "*Job table*")) (fundamental-mode)`);
  assert.deepEqual(ev(`(buffer-set-table! #(#("Jobs:" kw)) #() #(#(#("run" "done") #(#f st)) #(" | " cm) #(#("🚀" "x") fn)))`), [1, 7, 16]);
  assert.equal(ev('(buffer-string)'), 'Jobs:\nrun | 🚀\ndone | x\n');
  assert.equal(ev(`(get-text-property 7 'face)`), false);
  assert.equal(ev(`(symbol->string (get-text-property 16 'face))`), 'st');
  assert.match(Ed.renderBuffer(E.current, { count: 3 })[2].html, /class="st"[^>]*>done</);
  assert.throws(() => ev(`(buffer-set-table! #(#("Bad" no-such-face)))`), /built-in face/);
  assert.throws(() => ev(`(buffer-set-table! #(#("break\nrow" #f)))`), /single-line/);
  assert.equal(ev(`(symbol->string (get-text-property 16 'face))`), 'st');
  ev('(set-buffer-read-only! #t)');
  assert.throws(() => ev('(buffer-set-table!)'), /read.only/i);
  ev('(parameterize ((inhibit-read-only #t)) (buffer-set-table! #(#("new" #f))))');
  assert.equal(ev('(buffer-string)'), 'new\n');
  assert.equal(ev(`(get-text-property 1 'face)`), false);
});

test('a private display table is not limited by the daemon face-message budget', () => {
  ev(`(switch-to-buffer (get-buffer-create "*Big table*"))
      (define starts (buffer-set-table! (vector (vector (make-vector 8200 "a") 'kw) #("b" st) #("c" kw) #("d" st))))`);
  assert.equal(ev('(vector-length starts)'), 8200);
  assert.equal(ev(`(eq? (get-text-property (+ 3 (vector-ref starts 8199)) 'face) 'st)`), true);
});
