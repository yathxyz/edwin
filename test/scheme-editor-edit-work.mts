import assert from 'node:assert/strict';
import type { Edwin, HeadlessEdwin } from './headless.mts';
import type { Fixture, Workload } from './scheme-editor-bench-types.mts';

export function editing(h: HeadlessEdwin, { text, lines }: Fixture, variant: 'ts' | 'scheme'): Workload[] {
  const { E, L } = h;
  const motionTS = 'bench-ts-forward-paragraphs', motionSCM = 'bench-scheme-forward-paragraphs';
  const joinSCM = 'bench-scheme-ex-join';

  // Paragraphs are runs of nonempty lines, like evil-forward-paragraph (scm/evil.scm).
  // Start at BOL. Use a counted motion so the sample traverses the *whole* fixture
  // without dispatching a thousand keys. The oracle uses lines, not the command's search.
  const ends: number[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i && !lines[i] && lines[i - 1]) ends.push(offset);
    offset += lines[i].length + 1;
  }
  if (lines.at(-1)) ends.push(text.length);
  const stride = Math.max(1, Math.ceil(ends.length / 64));
  const expectedStops = ends.filter((_, i) => (i + 1) % stride === 0 || i === ends.length - 1);
  const stops: number[] = new Array(expectedStops.length);
  let index = 0;

  if (variant === 'ts') {
    // Same line-walk destinations as the shipped Scheme }, not a matched dispatch-cost
    // control: the TS cursor is local; Scheme uses editor point, characters and save-excursion.
    L.CMD(motionTS + '-lines', '', '', 'Move by paragraphs one line at a time.', () => {
      const b = E.current, r = b.rope;
      let p = b.pt;
      const empty = () => r.at(h.Ed.bol(r, p)) === '\n';
      const advance = () => { p = Math.min(r.length, h.Ed.eol(r, p) + 1); };
      for (let i = 0; i < stride; i++) {
        while (p < r.length && empty()) advance();
        while (p < r.length && !empty()) advance();
      }
      b.pt = p;
      stops[index++] = p;
      return false;
    });
    L.CMD(motionTS, '', '', 'Move forward by a counted group of paragraphs.', () => {
      const b = E.current, s: string = b.text;
      let p = b.pt;
      for (let n = 0; p < s.length && n < stride; n++) {
        while (s[p] === '\n') p++;
        const sep = s.indexOf('\n\n', p);
        p = sep === -1 ? s.length : sep + 1;
      }
      b.pt = p;
      stops[index++] = p;
      return false;
    });
  } else {
    // Same cached buffer string, literal indexOf search (string-search-forward), point
    // write and one observation per command. No regexp, all-buffer split or per-char scan.
    h.eval(String.raw`
      (define bench-motion-stops #f)
      (define bench-motion-index 0)
      (define-command (${motionSCM}-lines)
        (evil-forward-paragraph ${stride})
        (vector-set! bench-motion-stops bench-motion-index (- (point) 1))
        (set! bench-motion-index (+ bench-motion-index 1)))
      (define-command (${motionSCM})
        (let* ((s (buffer-string)) (end (string-length s))
               (stop (let loop ((p (- (point) 1)) (n ${stride}))
                       (cond ((or (zero? n) (= p end)) p)
                             ((char=? (string-ref s p) #\newline) (loop (+ p 1) n))
                             (else (let ((sep (string-search-forward "\n\n" s p)))
                                     (if sep (loop (+ sep 1) (- n 1)) end)))))))
          (goto-char (+ stop 1))
          (vector-set! bench-motion-stops bench-motion-index stop)
          (set! bench-motion-index (+ bench-motion-index 1))))

      ;; The stock evil-ex-join (src/evil-ex.ts) joins the given line range, at least
      ;; two lines. Use the same interactive range/bang reader, but implement the edits
      ;; here, not by calling evil--join. The newline and indentation form the region.
      (define-command (${joinSCM} beg end raw?)
        (interactive "<L><!>")
        (goto-char beg)
        (let join ((n (max 1 (- (line-number-at-pos (max beg (- end 1)))
                                (line-number-at-pos beg)))))
          (let ((edge (line-end-position)))
            (when (< (+ edge 1) (point-max))
              (goto-char (+ edge 1))
              (unless raw? (skip-chars-forward " \t"))
              (let* ((left (char-before edge))
                     (space? (and (not raw?) (not (eolp)) (not (eqv? (char-after) #\)))
                                  left (not (memv left '(#\newline #\space #\tab))))))
                (delete-region edge (point))
                (goto-char edge)
                (when space? (insert " ") (goto-char edge))
                (when (> n 1) (join (- n 1))))))))`);
    L.S.gset('bench-motion-stops', stops);
  }

  // Repeated :join from one line near the midpoint: each dispatch removes a real
  // newline and can trim leading blanks and insert a space. Verify the untouched
  // prefix/suffix too. There is NO explicit undo group: each key is its own group.
  const joins = Math.min(64, Math.floor(lines.length / 2));
  const first = Math.floor((lines.length - joins - 1) / 2);
  let begin = 0;
  for (let i = 0; i < first; i++) begin += lines[i].length + 1;
  let joined = lines[first], oldEnd = begin + joined.length, lastPoint = begin;
  for (let i = first + 1; i <= first + joins; i++) {
    const right = lines[i].replace(/^[ \t]+/, '');
    const space = joined && right && !/[ \t]$/.test(joined) && !right.startsWith(')');
    lastPoint = begin + joined.length;
    joined += (space ? ' ' : '') + right;
    oldEnd += 1 + lines[i].length;
  }
  const joinedText = text.slice(0, begin) + joined + text.slice(oldEnd);
  const history = (globalThis as typeof globalThis & { EdHistory: { nodes(b: Edwin): unknown[] } }).EdHistory;
  let initialNodes = 0;

  const motion: Workload = {
    name: 'paragraph (line walk)', ts: motionTS + '-lines', scheme: motionSCM + '-lines', count: stops.length,
    prepare() {
      E.current.pt = 0;
      stops.fill(-1);
      if (variant === 'ts') index = 0;
      else L.S.gset('bench-motion-index', 0);
    },
    check() {
      assert.deepEqual(stops, expectedStops, 'every counted paragraph destination, in order');
      assert.equal(h.point(), text.length, 'final point at EOF');
      assert.ok(h.text() === text, 'motion preserved the whole fixture');
    },
  };
  return [motion, { ...motion, name: 'paragraph (bulk search)', ts: motionTS, scheme: motionSCM }, {
    name: 'join-lines', ts: 'evil-ex-join', scheme: joinSCM, count: joins,
    prepare() {
      E.current.pt = begin;
      initialNodes = history.nodes(E.current).length;
    },
    check() {
      assert.ok(h.text() === joinedText, 'joined text and both untouched sides of the region');
      assert.equal(h.point(), lastPoint, 'point on the final join');
      assert.equal(E.current.modified, true);
      assert.equal(history.nodes(E.current).length - initialNodes, joins, 'one undoable edit per key');
    },
  }];
}
