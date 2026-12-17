// scm/markdown-html.scm: Markdown to HTML for mail (docs/design/mail-html.md, "Markdown compose"), in both
// evaluators. Its output goes to other people's mail clients, so besides the examples every output is checked to
// be well formed, made only of the allowed tags, escaped, and linking only to http:, https: and mailto:.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadSchemeIn, MODES, SCHEME_SOURCE } from './scheme-load.mts';

const source = readFileSync(new URL('../scm/markdown-html.scm', import.meta.url), 'utf8');

const BLOCK = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'ul', 'ol', 'li']);
const INLINE = new Set(['em', 'strong', 'code', 'a']);
const SAFE = /^(?:https?|mailto):[^\s\x00-\x1f\x7f]*$/i;

/* Throws unless HTML is a sequence of the allowed elements, properly nested, with no <a> in an <a>, every
   attribute an ol start or an a href to a safe target, and the text between tags escaped. */
function checkHtml(html: string) {
  const stack: string[] = [];
  const parts = html.split(/(<[^<>]*>)/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2 === 0) {
      assert.doesNotMatch(part, /[<>"]/, `raw markup in text: ${JSON.stringify(part)}`);
      assert.doesNotMatch(part, /&(?!(?:amp|lt|gt|quot);)/, `unescaped & in text: ${JSON.stringify(part)}`);
      continue;
    }
    if (part === '<br>' || part === '<hr>') continue;
    const close = /^<\/([a-z0-9]+)>$/.exec(part);
    if (close) {
      assert.equal(stack.pop(), close[1], `${part} closes ${stack.join('>')}`);
      continue;
    }
    const href = /^<a href="([^"]*)">$/.exec(part);
    const open = href ? 'a' : /^<ol start="\d+">$/.test(part) ? 'ol' : /^<([a-z0-9]+)>$/.exec(part)?.[1];
    assert.ok(open && (BLOCK.has(open) || INLINE.has(open)), `tag not allowed: ${part}`);
    if (href) {
      assert.doesNotMatch(href[1], /&(?!(?:amp|lt|gt|quot);)/, part);
      const target = href[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      assert.match(target, SAFE, part);
      assert.ok(!stack.includes('a'), `a link inside a link: ${html}`);
    }
    if (BLOCK.has(open!)) assert.ok(!stack.some(t => INLINE.has(t) || t === 'p' || /^h\d$/.test(t) || t === 'pre'), `${part} inside ${stack.join('>')}`);
    stack.push(open!);
  }
  assert.deepEqual(stack, [], `unclosed: ${stack.join('>')}`);
}

/* A seeded generator (mulberry32), so a failure names its case. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const PIECES = ['*', '**', '_', '__', '`', '```', '[', ']', '(', ')', '<', '>', '&', '"', '!', '#', '# ', '> ', '- ', '1. ',
  '-- ', '\n', '\n\n', '  ', '    ', '\\', 'a', 'b c', 'http://x.org/?a=1&b="2"', 'javascript:alert(1)', 'data:text/html,x',
  'mailto:a@b.c', 'x@y.z', '](', '](http://e.org)', '](javascript:x)', '~~~', '***', '\t', '\r', '\u0000', '\ud800', 'é'];

for (const mode of MODES) {
  function md() {
    const scheme = loadSchemeIn(SCHEME_SOURCE, { SCHEME_MODE: mode });
    scheme.evalString(source, 'markdown-html.scm');
    const proc = scheme.evalString('markdown->html', 'markdown-html-test');
    return (text: string): string => {
      const html = scheme.callProc(proc, [text]);
      assert.equal(typeof html, 'string');
      return html;
    };
  }

  test(`${mode}: empty and blank input give nothing`, () => {
    const html = md();
    assert.equal(html(''), '');
    assert.equal(html('\n\n   \n\t\n'), '');
  });

  test(`${mode}: paragraphs, a single newline as <br>, and headings`, () => {
    const html = md();
    assert.equal(html('one\ntwo  \n\nthree\n'), '<p>one<br>\ntwo</p>\n<p>three</p>\n');
    assert.equal(html('a\\\nb'), '<p>a<br>\nb</p>\n');
    assert.equal(html('a\r\nb\rc'), '<p>a<br>\nb<br>\nc</p>\n');
    assert.equal(html('# One\n## Two ##\n###### Six\n####### Seven\n#tag'),
      '<h1>One</h1>\n<h2>Two</h2>\n<h6>Six</h6>\n<p>####### Seven<br>\n#tag</p>\n');
    assert.equal(html('text\n# Head\nmore'), '<p>text</p>\n<h1>Head</h1>\n<p>more</p>\n');
    assert.equal(html('a\n\n---\n\n* * *\nb'), '<p>a</p>\n<hr>\n<hr>\n<p>b</p>\n');
  });

  test(`${mode}: every character of text and attributes is escaped, and raw HTML is text`, () => {
    const html = md();
    assert.equal(html('a & b < c > d "e" \'f\''), '<p>a &amp; b &lt; c &gt; d &quot;e&quot; \'f\'</p>\n');
    assert.equal(html('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n');
    assert.equal(html('<div onclick="x()">\n<style>p{}</style>\n</div>'),
      '<p>&lt;div onclick=&quot;x()&quot;&gt;<br>\n&lt;style&gt;p{}&lt;/style&gt;<br>\n&lt;/div&gt;</p>\n');
    assert.equal(html('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>\n');
    assert.equal(html('&amp; &#60; &lt;'), '<p>&amp;amp; &amp;#60; &amp;lt;</p>\n');
    assert.equal(html('`<b>&"`'), '<p><code>&lt;b&gt;&amp;&quot;</code></p>\n');
    assert.equal(html('```\n<b>&"\n```'), '<pre><code>&lt;b&gt;&amp;&quot;\n</code></pre>\n');
    assert.equal(html('[x](http://e.org/?a=1&b="2"&c=<3>)'), '<p>[x](http://e.org/?a=1&amp;b=&quot;2&quot;&amp;c=&lt;3&gt;)</p>\n');
    assert.equal(html('[x](http://e.org/?a=1&b="2")'), '<p><a href="http://e.org/?a=1&amp;b=&quot;2&quot;">x</a></p>\n');
    assert.equal(html('a\u0000b\u0007c\ud800d'), '<p>a\ufffdb\ufffdc\ufffdd</p>\n');
  });

  test(`${mode}: emphasis, strong and code spans, and what stays text`, () => {
    const html = md();
    assert.equal(html('*a* _b_ **c** __d__ ***e***'), '<p><em>a</em> <em>b</em> <strong>c</strong> <strong>d</strong> <em><strong>e</strong></em></p>\n');
    assert.equal(html('snake_case_name and 2*3*4'), '<p>snake_case_name and 2<em>3</em>4</p>\n');
    assert.equal(html('a * b * c'), '<p>a * b * c</p>\n');
    assert.equal(html('*a **b* c**'), '<p><em>a <em><em>b</em> c</em></em></p>\n');
    assert.equal(html('*a _b* c_'), '<p><em>a _b</em> c_</p>\n');
    assert.equal(html('\\*not\\* \\_this\\_ \\` \\q'), '<p>*not* _this_ ` \\q</p>\n');
    assert.equal(html('`a` ``b ` c`` ` d `'), '<p><code>a</code> <code>b ` c</code> <code>d</code></p>\n');
    assert.equal(html('`a\nb`'), '<p><code>a b</code></p>\n');
  });

  test(`${mode}: unclosed emphasis, code spans and fences end as text or code, never as an open tag`, () => {
    const html = md();
    assert.equal(html('*a'), '<p>*a</p>\n');
    assert.equal(html('**a *b'), '<p>**a *b</p>\n');
    assert.equal(html('_a __b'), '<p>_a __b</p>\n');
    assert.equal(html('*a\n\nb*'), '<p>*a</p>\n<p>b*</p>\n');
    assert.equal(html('`a ``b'), '<p>`a ``b</p>\n');
    assert.equal(html('```js\nlet x = "<y>";\n\n-- \n'), '<pre><code>let x = &quot;&lt;y&gt;&quot;;\n\n-- \n\n</code></pre>\n');
    assert.equal(html('> ```\n> a\nb'), '<blockquote>\n<pre><code>a\n</code></pre>\n</blockquote>\n<p>b</p>\n');
    assert.equal(html('~~~\na\n```\n~~~~\nb'), '<pre><code>a\n```\n</code></pre>\n<p>b</p>\n');
    assert.equal(html('``` a`b\nc'), '<p>``` a`b<br>\nc</p>\n');
  });

  test(`${mode}: fenced and indented code`, () => {
    const html = md();
    assert.equal(html('  ```py\n  def f():\n      pass\n  ```'), '<pre><code>def f():\n    pass\n</code></pre>\n');
    assert.equal(html('    a < b\n\n    c\n\nd'), '<pre><code>a &lt; b\n\nc\n</code></pre>\n<p>d</p>\n');
    assert.equal(html('\tx'), '<pre><code>x\n</code></pre>\n');
    assert.equal(html('para\n    not code'), '<p>para<br>\nnot code</p>\n');
    assert.equal(html('```\n```'), '<pre><code></code></pre>\n');
  });

  test(`${mode}: links only to http, https and mailto; any other target stays text`, () => {
    const html = md();
    assert.equal(html('[a *b*](https://e.org/x_(y)) [c](HTTP://E.ORG "t") [m](mailto:a@b.c) [d](<http://e.org/a b>)'),
      '<p><a href="https://e.org/x_(y)">a <em>b</em></a> <a href="HTTP://E.ORG">c</a> <a href="mailto:a@b.c">m</a> [d](&lt;http://e.org/a b&gt;)</p>\n');
    for (const target of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x', 'file:///etc/passwd',
      '/relative', 'page.html', '//e.org', 'ftp://e.org', '<javascript:alert(1)>', 'java\\script:x',
      // Case-insensitive Unicode matching would fold U+017F (long s) to s, and U+212A (Kelvin) to k.
      'httpſ://e.org/', 'HTTPſ://e.org/', 'mailto\u212a:a@b.c', 'ſhttp://e.org/'])
      for (const link of [`[x](${target})`, `![x](${target})`]) {
        const out = html(link);
        checkHtml(out);
        assert.doesNotMatch(out, /<a /, link);
        assert.equal(out, `<p>${link.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')}</p>\n`, link);
      }
    assert.equal(html('[x](http://e.org/\\)) [y](http://e.org/"onmouseover="alert(1))'),
      '<p><a href="http://e.org/)">x</a> <a href="http://e.org/&quot;onmouseover=&quot;alert(1)">y</a></p>\n');
    assert.equal(html('[](http://e.org) ![](https://e.org/i.png)'),
      '<p><a href="http://e.org">http://e.org</a> <a href="https://e.org/i.png">https://e.org/i.png</a></p>\n');
  });

  test(`${mode}: images become links with their alt text, never <img>`, () => {
    const html = md();
    assert.equal(html('![a cat](https://e.org/cat.png)'), '<p><a href="https://e.org/cat.png">a cat</a></p>\n');
    assert.doesNotMatch(html('![x](http://e.org/i.png)\n<img src="http://e.org/t.gif">'), /<img/);
  });

  test(`${mode}: autolinks`, () => {
    const html = md();
    assert.equal(html('<https://e.org/a?b&c> <me@e.org> <javascript:alert(1)> <data:x> <b>'),
      '<p><a href="https://e.org/a?b&amp;c">https://e.org/a?b&amp;c</a> <a href="mailto:me@e.org">me@e.org</a> &lt;javascript:alert(1)&gt; &lt;data:x&gt; &lt;b&gt;</p>\n');
  });

  test(`${mode}: no link inside a link`, () => {
    const html = md();
    for (const text of ['[a [b](http://b.org) c](http://a.org)', '[a <http://b.org>](http://a.org)', '[![i](http://i.org)](http://a.org)',
      '[a <b@c.d>](http://a.org)', '[[a](http://a.org)](http://b.org)']) checkHtml(html(text));
    assert.equal(html('[a <http://b.org>](http://a.org)'), '<p><a href="http://a.org">a http://b.org</a></p>\n');
    assert.equal(html('[a [b](http://b.org) c](http://a.org)'), '<p>[a <a href="http://b.org">b</a> c](http://a.org)</p>\n');
  });

  test(`${mode}: unbalanced brackets and parentheses stay text`, () => {
    const html = md();
    assert.equal(html('[a'), '<p>[a</p>\n');
    assert.equal(html('a]'), '<p>a]</p>\n');
    assert.equal(html('[[a]'), '<p>[[a]</p>\n');
    assert.equal(html('[a]('), '<p>[a](</p>\n');
    assert.equal(html('[a](http://e.org'), '<p>[a](http://e.org</p>\n');
    assert.equal(html('[a](http://e.org/(x)'), '<p>[a](http://e.org/(x)</p>\n');
    assert.equal(html('*a [b* c](http://e.org)'), '<p>*a <a href="http://e.org">b* c</a></p>\n');
    assert.equal(html('[a] (http://e.org)'), '<p>[a] (http://e.org)</p>\n');
    assert.equal(html('](http://e.org) [[[ ]]] (('), '<p>](http://e.org) [[[ ]]] ((</p>\n');
  });

  test(`${mode}: lists, one level nested, tight and loose, and ordered starts`, () => {
    const html = md();
    assert.equal(html('- a\n- b\n  continued\nlazy\n- c'),
      '<ul>\n<li>a</li>\n<li>b<br>\ncontinued<br>\nlazy</li>\n<li>c</li>\n</ul>\n');
    assert.equal(html('1. one\n2. two\n   - x\n   - y\n3. three'),
      '<ol>\n<li>one</li>\n<li>two\n<ul>\n<li>x</li>\n<li>y</li>\n</ul></li>\n<li>three</li>\n</ol>\n');
    assert.equal(html('3) a\n4) b'), '<ol start="3">\n<li>a</li>\n<li>b</li>\n</ol>\n');
    assert.equal(html('007. a'), '<ol start="7">\n<li>a</li>\n</ol>\n');
    assert.equal(html('* a\n\n* b'), '<ul>\n<li><p>a</p></li>\n<li><p>b</p></li>\n</ul>\n');
    assert.equal(html('- a\n+ b'), '<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>\n');
    assert.equal(html('Text:\n- a\n- b'), '<p>Text:</p>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n');
    assert.equal(html('In\n2024. we went'), '<p>In<br>\n2024. we went</p>\n');
    assert.equal(html('- a\n\n  more\n- b'), '<ul>\n<li><p>a</p>\n<p>more</p></li>\n<li><p>b</p></li>\n</ul>\n');
    assert.equal(html('-\n- > q'), '<ul>\n<li></li>\n<li><blockquote>\n<p>q</p>\n</blockquote></li>\n</ul>\n');
  });

  test(`${mode}: block quotes, nested, and the nesting limit`, () => {
    const html = md();
    assert.equal(html('> a\n> b\n>\n> > c\n\nd'),
      '<blockquote>\n<p>a<br>\nb</p>\n<blockquote>\n<p>c</p>\n</blockquote>\n</blockquote>\n<p>d</p>\n');
    assert.equal(html('>'), '<blockquote></blockquote>\n');
    const deep = html('>'.repeat(50) + ' x');
    checkHtml(deep);
    assert.equal(deep.split('<blockquote>').length - 1, 8);
    assert.match(deep, /<p>(?:&gt;){42} x<\/p>/);
  });

  test(`${mode}: a "-- " line at top level starts the signature, shown as <pre>`, () => {
    const html = md();
    assert.equal(html('Hi *there*\n\n-- \nA. Person <a@b.c>\n# not a heading\n'),
      '<p>Hi <em>there</em></p>\n<pre>-- \nA. Person &lt;a@b.c&gt;\n# not a heading\n</pre>\n');
    assert.equal(html('text\n--\nsig'), '<p>text</p>\n<pre>--\nsig</pre>\n');
    assert.equal(html('> -- \n> quoted sig'), '<blockquote>\n<p>--<br>\nquoted sig</p>\n</blockquote>\n');
    assert.equal(html('a\n---\nb'), '<p>a</p>\n<hr>\n<p>b</p>\n');
  });

  test(`${mode}: random text is always well formed, escaped and safe`, () => {
    const html = md();
    const next = random(7);
    for (let n = 0; n < 1500; n++) {
      let text = '';
      const length = 1 + Math.floor(next() * 40);
      for (let i = 0; i < length; i++) text += PIECES[Math.floor(next() * PIECES.length)];
      let out = '';
      try { out = html(text); checkHtml(out); }
      catch (e) { throw new Error(`case ${n}: ${JSON.stringify(text)} -> ${JSON.stringify(out)}: ${(e as Error).message}`); }
    }
  });

  // 200 KB each, at most about 1.8 s on ex44 (gen); a quadratic loop would take minutes. The bound leaves room for a loaded machine.
  const BOUND_MS = 10000;
  const SIZE = 200 * 1024;
  /* B(r) is a backslash, r + 1 backticks and x: m * m copies of B(1), then B(3), B(5) ... B(2m + 1). */
  const backticks = () => {
    const b = (r: number) => '\\' + '`'.repeat(r + 1) + 'x', m = 200;
    return b(1).repeat(m * m) + Array.from({ length: m }, (_, i) => b(2 * i + 3)).join('');
  };
  const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const mail = fill('# Heading\n\nSome *text* with `code`, a [link](https://e.org/x) and <me@e.org>.\n' +
    '> quoted **reply** line\n> more\n\n- item one\n- item _two_\n  1. nested\n\n```\ncode <b>\n```\n\n');
  for (const [name, text] of [['a mail', mail], ['[', fill('[')], ['*', fill('*')], ['_a', fill('_a')], ['*_', fill('*_ ')],
    ['`', fill('`')], ['backtick runs', Array.from({ length: 600 }, (_, i) => '`'.repeat(600 - i) + 'x').join('')],
    ['[a](', fill('[a](')], ['[a](x', fill('[a](x ')], ['](', fill('](')], ['<a:', fill('<a:')], ['<', fill('<')], ['\\', fill('\\')],
    ['>', fill('>')], ['- ', fill('- ')], ['nested lists', fill('- a\n  - b\n    - c\n      - d\n')], ['one line', fill('a ')],
    ['lines', fill('a\n')], ['```', fill('```\n')], ['blank', fill('\n')], ['[x](http://e.org/', fill('[x](http://e.org/' + '('.repeat(20))],
    // One run each, where a backtracking regexp or a rescan would be quadratic or worse.
    ['[x]( and spaces', '[x](' + ' '.repeat(SIZE) + 'x'], ['spaces inside a line', 'x' + ' '.repeat(SIZE) + 'y'],
    ['spaces before a heading #', '# x' + ' '.repeat(SIZE) + '#y'], ['tildes and U+2028', '~'.repeat(SIZE) + '\u2028x'],
    ['# and spaces and U+2028', '#' + ' '.repeat(SIZE) + 'x\u2028y'], ['- and spaces and U+2028', '-' + ' '.repeat(SIZE) + 'x\u2028y'],
    ['backtick runs after backslashes', backticks()]] as [string, string][]) {
    test(`${mode}: 200 KB of ${name} in under ${BOUND_MS} ms`, () => {
      const html = md();
      const start = performance.now();
      const out = html(text);
      const ms = performance.now() - start;
      checkHtml(out);
      assert.ok(ms < BOUND_MS, `${ms.toFixed(0)} ms`);
    });
  }
}
