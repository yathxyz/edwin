import assert from 'node:assert/strict';
import type { HeadlessEdwin } from './headless.mts';
import type { Fixture, Workload } from './scheme-editor-bench-types.mts';

interface FileCandidate { text: string; score: number; ann: string }
interface EditorModules {
  Markdown: { headingLevel(buffer: unknown, lineStart: number): number };
  Complete: { fileCandidates(text: string): FileCandidate[] };
}

const headingTS = 'bench-scan-headings-ts', headingSCM = 'bench-scan-headings-scheme';
const filesTS = 'bench-file-candidates-ts', filesSCM = 'bench-file-candidates-scheme';
const headingResult = 'bench-heading-result', fileResult = 'bench-file-result';
const query = './bench-notes/sec';

export function reading(h: HeadlessEdwin, fixture: Fixture, variant: 'ts' | 'scheme'): Workload[] {
  const { Ed, E, L } = h;
  const { Markdown, Complete } = globalThis as typeof globalThis & EditorModules;
  let headings: [number, number][] | undefined, candidates: FileCandidate[] | undefined;

  // src/markdown-outline.ts:nextHeadline searches for column-zero '#' on the rope.
  // src/markdown.ts:headingLevel validates the marker and excludes front matter and fenced code.
  // Scan the first line too. Return one-based (start, level) for every heading, in source order.
  if (variant === 'ts') {
    L.CMD(headingTS, '', '', 'Collect outline headings.', () => {
      const b = E.current, out: [number, number][] = [];
      for (let p = 0; ; ) {
        const level = Markdown.headingLevel(b, p);
        if (level) out.push([p + 1, level]);
        const next = b.rope.indexOf('\n#', p);
        if (next < 0) break;
        p = next + 1;
      }
      headings = out;
      return false;
    });
    // The actual in-buffer filename completion producer (src/complete.ts), not popup painting.
    L.CMD(filesTS, '', '', 'Collect matching file completions.', () => {
      candidates = Complete.fileCandidates(query);
      return false;
    });
  } else {
    // Use bulk literal search, not per-line/character Scheme dispatch. The existing public
    // predicate uses the very same headingLevel lexer but returns only a boolean; read the
    // accepted marker width with skip-chars-forward. save-excursion keeps the scan read-only.
    h.eval(`
      (define ${headingResult} #f)
      (define-command (${headingSCM})
        (set! ${headingResult}
          (save-excursion
            (filter-map
              (lambda (newline)
                (let ((start (+ newline 2)))
                  (goto-char start)
                  (and (markdown-at-heading-p) (vector start (skip-chars-forward "#")))))
              (cons -1 (string-search-all "\\n#" (buffer-string))))))
        #f)
      (define ${fileResult} #f)
      (define-command (${filesSCM})
        (let* ((text ${JSON.stringify(query)})
               (bare (if (or (string-prefix? "./" text) (string-prefix? "~/" text)) (substring text 2) text))
               (lower (string-downcase bare)))
          (set! ${fileResult}
            (take
              (filter-map
                (lambda (file)
                  (and (not (string=? file bare)) (string-prefix? lower (string-downcase file))
                       (vector file 0 "file")))
                (directory-files))
              200)))
        #f)`);
  }

  // Independent answers from the layout of the fixture, not from either scanner or completer.
  const positions: [number, number][] = [], fileNames: string[] = [], matching: string[] = [];
  for (let i = 0, pos = 1; i < fixture.lines.length; i++) {
    if (i % 10 === 0) {
      const section = i / 10;
      positions.push([pos, 1 + section % 6]);
      const name = section % 4 === 0 ? `bench-notes/Section-${section}.md` : `bench-notes/Archive-${section}.md`;
      fileNames.push(name);
      if (section % 4 === 0) matching.push(name);
    }
    pos += fixture.lines[i].length + 1;
  }
  const expectedFiles = matching.sort().slice(0, 200).map(name => [name, 0, 'file']);
  let seeded = false;
  return [
    {
      name: 'headings', ts: headingTS, scheme: headingSCM, count: 4,
      prepare() {
        if (E.current.mode !== 'markdown-mode') L.call('markdown-mode');
        E.current.pt = 1; // inside the first heading: a scan must leave point here, not at a match
        headings = undefined;
        if (variant === 'scheme') L.set(headingResult, false);
      },
      check() {
        assert.deepEqual(variant === 'ts' ? headings : L.arr(L.get(headingResult)), positions);
        assert.equal(h.point(), 1);
        assert.equal(h.text(), fixture.text);
      },
    },
    {
      name: 'candidates', ts: filesTS, scheme: filesSCM, count: 8,
      prepare() {
        // One saved note per section plus the exact prefix (which does not complete itself).
        // Only populate the real in-memory store here. *Both* timed bodies enumerate and sort it
        // afresh via Store.list (on the Node host directory-files calls it), then prefix-filter,
        // annotate, and apply the production 200-candidate cap. No cached candidate array.
        if (!seeded) {
          for (const name of fileNames) Ed.Store.set(name, '');
          Ed.Store.set('bench-notes/sec', '');
          seeded = true;
        }
        candidates = undefined;
        if (variant === 'scheme') L.set(fileResult, false);
      },
      check() {
        const rows = variant === 'ts' ? candidates?.map(c => [c.text, c.score, c.ann]) : L.arr(L.get(fileResult));
        assert.deepEqual(rows, expectedFiles);
      },
    },
  ];
}
