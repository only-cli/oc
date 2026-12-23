import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every session helper reads OC_HOME when it runs, so pointing it at a temp
// directory here keeps the suite offline and out of the real home directory.
process.env.OC_HOME = mkdtempSync(join(tmpdir(), 'oc-test-'));

const { distill } = await import('../src/distill.js');
const { activate, read, next, find } = await import('../src/act.js');
const { sessionFromPage, saveSession, loadSession, resolveHref } = await import('../src/session.js');
const { render } = await import('../src/render.js');

const html = readFileSync(new URL('./pages/news.html', import.meta.url), 'utf8');
const searchHTML = readFileSync(new URL('./pages/search.html', import.meta.url), 'utf8');
const page = () => distill(html, 'https://example.test/news');
const open = (name = 'default', budget = 500) => {
  const p = page();
  saveSession(name, sessionFromPage(p, loadSession(name), { cursor: render(p, { budget }).stats.next }));
};

test("read cuts even a first block bigger than its whole budget", () => {
  // The first line of a read always prints, but its text is the page's to
  // write, so alone-over-budget still cuts: 'up to N tokens' is a promise the
  // page must not be able to break.
  const wall = 'sentence after sentence of the same thing. '.repeat(500);
  const p = distill(`<html><body><p id="wall">${wall}</p></body></html>`, 'https://example.test/wall');
  saveSession('wall', sessionFromPage(p, null, { cursor: null }));
  const n = p.blocks.find((b) => b.type === 'text').n;
  const out = read(n, { session: 'wall', budget: 100 });
  assert.ok(out.length < 100 * 4 + 200, `read printed ${out.length} chars against a budget of 100 tokens`);
  assert.match(out, /cut at ~100 tokens, raise --budget/);
});

test('a rendered page is remembered with absolute URLs for every handle', () => {
  open();
  const state = loadSession('default');
  assert.equal(state.url, 'https://example.test/news');
  assert.equal(state.blocks.find((b) => b.n === 2).href, 'https://example.test/item?id=1');
  assert.equal(state.blocks.length, page().blocks.length, 'the whole page must survive for read and next');
});

test('do follows the link behind a number without the agent seeing a URL', () => {
  open();
  assert.deepEqual(activate(2), { url: 'https://example.test/item?id=1', text: 'Show HN: I built a tiny CSV toolkit' });
});

test('do and read accept the printed [n] form, not only a bare number', () => {
  // The compact view writes [2]. Agents copy that into argv. Number('[2]') is
  // NaN, so the printed form used to fail the usage check.
  open();
  assert.deepEqual(activate('[2]'), activate(2));
  const numbered = read('[9]');
  assert.equal(numbered, read(9));
  assert.ok(numbered.includes('safely does'));
});

test('relative links follow <base href>, not the page URL', () => {
  // Docs generators and mirrors put a <base href> in the head so relative
  // links point at the real tree, not at the URL that served the HTML.
  // Resolving only against the request URL sent `do` to the mirror.
  const html = readFileSync(new URL('./pages/base_href.html', import.meta.url), 'utf8');
  const p = distill(html, 'https://mirror.example.test/cached/guide.html');
  saveSession('base', sessionFromPage(p, null, { cursor: null }));
  const intro = p.blocks.find((b) => b.type === 'link' && b.text === 'Introduction');
  assert.equal(activate(intro.n, { session: 'base' }).url, 'https://docs.example.test/guide/intro.html');
  const chapter = p.blocks.find((b) => b.type === 'heading' && b.text === 'Chapter 2');
  assert.equal(activate(chapter.n, { session: 'base' }).url, 'https://docs.example.test/guide/chapter2.html');
  const api = p.blocks.find((b) => b.type === 'link' && b.text === 'the API');
  assert.equal(activate(api.n, { session: 'base' }).url, 'https://docs.example.test/api/index.html');
  const abs = p.blocks.find((b) => b.type === 'link' && b.text === 'an absolute page');
  assert.equal(activate(abs.n, { session: 'base' }).url, 'https://example.test/absolute');

  const rel = distill(
    '<html><head><base href="v2/"><title>T</title></head><body><a href="intro.html">Intro</a></body></html>',
    'https://example.test/docs/index.html',
  );
  saveSession('relbase', sessionFromPage(rel, null, { cursor: null }));
  assert.equal(
    activate(rel.blocks.find((b) => b.type === 'link').n, { session: 'relbase' }).url,
    'https://example.test/docs/v2/intro.html',
  );
});

test('the same-document check is against the page, not <base href>', () => {
  // Under <base href="/"> a link to / is the home page. Comparing against the
  // base dropped it as "this page", and kept an absolute link back to the
  // page itself.
  const p = distill(
    `<html><head><base href="/"><title>T</title></head><body>
      <a href="/">Home</a>
      <a href="https://example.test/docs/page#install">Install</a>
      <h2><a href="/">Start</a></h2>
    </body></html>`,
    'https://example.test/docs/page',
  );
  saveSession('basehome', sessionFromPage(p, null, { cursor: null }));
  const links = p.blocks.filter((b) => b.type === 'link' && b.href);
  assert.deepEqual(links.map((b) => b.text), ['Home']);
  assert.equal(activate(links[0].n, { session: 'basehome' }).url, 'https://example.test/');
  assert.equal(p.blocks.find((b) => b.type === 'heading').href, '/');

  assert.equal(resolveHref('./', 'https://example.test/docs/', 'https://example.test/docs/intro.html'), 'https://example.test/docs/');
  assert.equal(resolveHref('/docs/intro.html#x', 'https://example.test/', 'https://example.test/docs/intro.html'), null);
  // A bare fragment resolves against the base, as a browser would, so under
  // a base elsewhere it is a different page.
  assert.equal(resolveHref('#top', 'https://example.test/', 'https://example.test/docs/intro.html'), 'https://example.test/#top');
});

test('a self-anchored signature is the handle find and read agree on', () => {
  // rdoc links each method signature to its own id. As plain text it had no
  // number, so find borrowed the one above it, the previous method's source,
  // and read opened there: the Array#dig lookup ran out of turns on 0.5.7.
  const src = Array.from({ length: 40 }, (_, i) => `line ${i} of difference`).join('\n');
  const p = distill(
    `<html><head><title>class Array</title></head><body><main>
      <ul><li><a href="#method-i-difference">difference</a></li><li><a href="#method-i-dig">dig</a></li></ul>
      <div id="method-i-difference"><a href="#method-i-difference">difference(*other_arrays)</a><pre>${src}</pre></div>
      <div id="method-i-dig"><a href="#method-i-dig">dig(index, *identifiers)</a>
        <p>Finds and returns the object in nested objects.</p>
        <p>Returns nil when an intermediate step is nil.</p></div>
    </main></body></html>`,
    'https://example.test/Array.html',
  );
  saveSession('rdoc', sessionFromPage(p, null, { cursor: null }));
  const hit = find('dig(index', { session: 'rdoc' });
  const n = Number(hit.match(/region \[(\d+)\]|^\[(\d+)\]/m).slice(1).find(Boolean));
  assert.match(read(n, { session: 'rdoc' }), /intermediate step is nil/);
  // Nothing on this page leads anywhere, so neither footer offers do.
  assert.doesNotMatch(hit, /do <n>/);
  assert.doesNotMatch(render(p).text, /actions: do/);
  // do on a fragment reads it instead of refetching the page.
  const sig = p.blocks.find((b) => b.text === 'dig(index, *identifiers)');
  assert.equal(activate(sig.n, { session: 'rdoc' }).read, sig.n);
  const menu = p.blocks.find((b) => b.text === 'dig');
  assert.equal(activate(menu.n, { session: 'rdoc' }).url, undefined);
});

test('do still works on a session saved by an older version', () => {
  saveSession('legacy', { url: 'https://example.test/old', handles: { 1: { type: 'link', text: 'a', href: 'https://example.test/a' } } });
  assert.equal(activate(1, { session: 'legacy' }).url, 'https://example.test/a');
  assert.throws(() => next({ session: 'legacy' }), /older oc, run 'oc open https:\/\/example.test\/old'/);
});

test('read prints the region at a number in full, uncut', () => {
  open();
  const out = read(9);
  assert.ok(out.includes('safely does'), 'read must not stop at the compact cap');
  assert.ok(!out.includes('+144 chars'), 'read must not print a cut marker for text it printed whole');
  assert.ok(out.includes('## [8] About'), 'the heading above the block gives it context');
  assert.ok(!out.includes('Postgres 18 released'), 'the section before it is not part of the region');
});

test('read of a heading takes the section under it', () => {
  open();
  const out = read(8);
  assert.ok(out.startsWith('## [8] About'));
  assert.ok(out.includes('safely does'));
});

test('a region too big for the budget says where to pick it up', () => {
  open();
  const out = read(8, { budget: 20 });
  assert.match(out, /region cut at ~20 tokens, continue with 'oc read \d+'/);
});

test('read and next explain themselves when the number or the page is missing', () => {
  open();
  assert.throws(() => read(9999), /no \[9999\].*oc open/s);
  assert.throws(() => read(0), /usage: oc read <n>/);
  assert.throws(() => read(1, { session: 'never-opened' }), /oc open <url>' first/);
});

test('find reports where a string is, with a number to read it by', () => {
  open();
  const out = find('postgres');
  assert.ok(out.startsWith('1 match for "postgres"'));
  assert.ok(out.includes('[4] Postgres 18 released'), `wrong hit line:\n${out}`);
  assert.ok(out.includes('actions: do <n>'), 'a link hit should offer do');
});

test('find offers do when the hit is a heading that is a link', () => {
  // The compact view numbers a result title as a heading. do already follows
  // it; find still treated it as text and omitted do from the actions line.
  const html = `<html><head><title>Search</title></head><body>
    <h2><a href="https://a.example/one">Alpha result</a></h2>
    <h2><a href="https://a.example/two">Beta result</a></h2>
  </body></html>`;
  const p = distill(html, 'https://example.com/search');
  saveSession('headings', sessionFromPage(p, null, { cursor: null }));
  const one = find('Alpha result', { session: 'headings' });
  assert.match(one, /1 match for "Alpha result", region \[1\]/);
  assert.match(one, /actions: do <n> \| find <query>/);
  const many = find('result', { session: 'headings' });
  assert.match(many, /2 matches for "result"/);
  assert.match(many, /actions: do <n> \| find <query>/);
});

test('find opens the snippet on the match, not on the start of a long block', () => {
  // Several long blocks holding the same term is what puts find on its
  // snippet path: too much to print whole, too many to be the one answer.
  const filler = 'x'.repeat(300);
  saveSession('long', {
    url: 'https://example.test/long',
    blocks: [1, 2, 3].map((n) => ({ n, type: 'text', text: `${filler} needle ${filler}` })),
    cursor: null,
  });
  const out = find('needle', { session: 'long', budget: 40 });
  assert.match(out, /\[1\] \.\.\. .*needle/, 'the window must open on the match');
  assert.ok(!out.includes('x'.repeat(250)), `snippet was not trimmed:\n${out.slice(0, 200)}`);
});

test('neither edge of a find snippet nor a cut read splits an emoji', () => {
  // An emoji is two UTF-16 units. The snippet window opens 60 units before
  // the match and runs 200, so here it opened inside the first 😀 and closed
  // inside the second, and printed a lone half of each.
  const text = `ab😀${'x'.repeat(59)}needle${'y'.repeat(133)}😀${'z'.repeat(50)}`;
  saveSession('emoji', {
    url: 'https://example.test/emoji',
    blocks: [1, 2, 3].map((n) => ({ n, type: 'text', text: n === 1 ? text : `needle ${'w'.repeat(1000)}` })),
    cursor: null,
  });
  const out = find('needle', { session: 'emoji', budget: 40 });
  const line = out.split('\n')[1];
  assert.ok(line.isWellFormed(), `half an emoji in ${JSON.stringify(line)}`);
  // The opening edge takes the whole 😀, the closing one leaves it out.
  assert.ok(line.startsWith('[1] ... 😀x') && line.endsWith('y ...'), `the window moved: ${line}`);
  // read cuts a block over its whole budget at budget * 4 characters; the
  // 😀 here straddles character 40, after the "[1] " tag.
  saveSession('emoji-read', {
    url: 'https://example.test/emoji',
    blocks: [{ n: 1, type: 'text', text: `${'x'.repeat(35)}😀${'y'.repeat(100)}` }],
    cursor: null,
  });
  const cut = read(1, { session: 'emoji-read', budget: 10 });
  assert.ok(cut.isWellFormed(), `half an emoji in ${JSON.stringify(cut)}`);
});

test('find answers with the whole match when the matches fit', () => {
  open();
  // The point of the whole path: the text an agent would have spent a `read
  // <n>` on arrives in the command that found it.
  const many = find('fixture');
  assert.ok(!many.includes('...'), `nothing should be elided:\n${many}`);
  assert.ok(many.includes('which this sentence now safely does'), 'the block must arrive whole');
});

test('a single match is read, not pointed at', () => {
  open();
  // One hit means the agent has already said where it wants to look, so the
  // number alone would cost a turn to resolve into the region behind it.
  const out = find('lazy dog');
  assert.match(out, /1 match for "lazy dog", region \[9\]/);
  assert.ok(out.includes('which this sentence now safely does'), 'the region must arrive with it');
  assert.ok(out.includes('## [8] About'), 'and with the heading that gives it context');
});

// A heading, a code block over the budget of a read, and a short note under it
// that has no number of its own.
const longCode = () => {
  const code = Array.from({ length: 600 }, (_, i) => `option_${i} = "value ${i}"`).join('\n');
  const html = `<html><body><main><h1>Manual</h1><h2>Config</h2>
    <pre><code>${code}</code></pre>
    <p>Set the retries flag to three.</p></main></body></html>`;
  saveSession('code', sessionFromPage(distill(html, 'https://example.test/manual'), null, { cursor: null }));
  return loadSession('code').blocks.find((b) => b.text.startsWith('option_0')).n;
};

test('read prints the block it was asked for even when the run-up fills the budget', () => {
  const n = longCode();
  const out = read(n, { session: 'code', budget: 500 });
  assert.ok(out.startsWith(`[${n}] option_0`), `the block is missing:\n${out.slice(0, 200)}`);
  assert.ok(!out.includes(`oc read ${n}'`), 'it must not send the agent back to the same number');
  // Two lines of run-up that leave no room for the block they lead into.
  saveSession('run-up', {
    url: 'https://example.test/run-up',
    blocks: [1, 2, 3].map((n) => ({ n, type: 'text', text: `${n} `.repeat(150) })),
    cursor: null,
  });
  assert.ok(read(3, { session: 'run-up', budget: 100 }).includes('[3] 3 3'));
  // The nearer line stays when it fits.
  const near = read(3, { session: 'run-up', budget: 170 });
  assert.ok(near.startsWith('[2] 2 2') && near.includes('[3] 3 3'), near);
});

test('a single match past the cut of its region is still shown', () => {
  longCode();
  const below = find('retries flag', { session: 'code' });
  assert.match(below, /^1 match for "retries flag"/);
  assert.ok(below.includes('Set the retries flag to three.'), below.slice(0, 200));
  const deep = find('option_590', { session: 'code' });
  assert.ok(deep.includes('option_590 = "value 590"'), deep.slice(0, 200));
  assert.ok(deep.length < 500, 'a match deep in a long block is a snippet, not the block');
});

test('a phrase that matches nothing falls back to the words, and says so', () => {
  open();
  const out = find('dog quick');
  assert.ok(out.includes('matching the words separately'));
  assert.ok(out.includes('[9]'));
  assert.match(find('nothing here at all'), /no match .* as a phrase or as separate words/);
});

test('find caps its own output and says how many it held back', () => {
  open();
  const out = find('comments', { budget: 3 });
  assert.match(out, /\.\.\. \d+ more matches/);
});

test('find needs a query and a page', () => {
  open();
  assert.throws(() => find('  '), /usage: oc find <query>/);
  assert.throws(() => find('x', { session: 'never-opened' }), /oc open <url>' first/);
});

test('next continues where the budget stopped, then says the page is done', () => {
  // Small enough that the fixture stays well past the budget, or the finish
  // rule would hand the whole page over in one go and there would be no paging.
  open('paged', 25);
  const first = next({ session: 'paged', budget: 25 });
  assert.ok(first.startsWith('# Fixture News (continued)'));
  assert.ok(!first.includes('Show HN'), 'next must not reprint what open already charged for');
  let out = first;
  for (let i = 0; i < 10 && loadSession('paged').cursor != null; i++) {
    out = next({ session: 'paged', budget: 25 });
  }
  assert.equal(loadSession('paged').cursor, null, 'paging must reach the end of the page');
  assert.ok(out.includes('newest'), 'the last block of the page must come out eventually');
  assert.match(next({ session: 'paged' }), /end of https:\/\/example.test\/news/);
});

test('search result redirectors resolve to the page they wrap', () => {
  const wrapped = 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdoc.rust-lang.org%2Fbook%2F&rut=abc';
  assert.equal(resolveHref(wrapped, 'https://html.duckduckgo.com/html/'), 'https://doc.rust-lang.org/book/');
  assert.equal(resolveHref('https://www.google.com/url?q=https://example.test/a', ''), 'https://example.test/a');
  // A normal link that merely has a url-shaped query parameter is left alone.
  assert.equal(
    resolveHref('/search?url=https://example.test/a', 'https://example.test/'),
    'https://example.test/search?url=https://example.test/a',
  );
});

test('links a browser cannot follow are not offered as handles', () => {
  assert.equal(resolveHref('javascript:void(0)', 'https://example.test/'), null);
  assert.equal(resolveHref('', 'https://example.test/'), null);
  // mailto: is not a page. Prefixing https:// turned hi@example.com into a
  // GET of example.com with password "hi".
  assert.equal(resolveHref('mailto:hi@example.com', 'https://example.test/contact'), null);
  assert.equal(resolveHref('tel:+15551212', 'https://example.test/'), null);
  // A bare fragment is the page the agent is already reading, so following
  // it only refetched that page.
  assert.equal(resolveHref('#install', 'https://example.test/doc'), null);
  assert.equal(resolveHref('https://example.test/doc#install', 'https://example.test/doc'), null);
  // A hash on a different path is a real destination: HN comments, another
  // item's permalink.
  assert.equal(
    resolveHref('/item?id=1#comments', 'https://example.test/news'),
    'https://example.test/item?id=1#comments',
  );
  assert.equal(resolveHref('http://[', 'https://example.test/'), null);
});

test('every failure names the command that fixes it', () => {
  open();
  assert.throws(() => activate(9999), /handles 1-\d+.*oc open/s);
  assert.throws(() => activate(0), /usage: oc do <n>/);
  assert.throws(() => activate(1, { session: 'never-opened' }), /oc open <url>' first/);

  const input = page().blocks.find((b) => b.type === 'input');
  assert.throws(() => activate(input.n), /is an input.*oc fill/s);
  const button = page().blocks.find((b) => b.type === 'button');
  assert.throws(() => activate(button.n), /no link to follow/);
});

test('do on a heading or a text block reads it instead of refusing', () => {
  open();
  // Nothing to fetch, so the caller is told to read rather than to open. An
  // error here would cost a turn to say what the next command should be.
  assert.deepEqual(activate(1), { read: 1, text: 'Fixture News' });
  assert.equal(activate(9).read, 9);
  assert.ok(read(activate(9).read).includes('safely does'), 'the read must be the full text');
});

test('do on a search result title opens it instead of reading it back', () => {
  // What this costs when it goes wrong: `do` on the most obvious number on a
  // results page, the title, used to print the title back, so the agent spent
  // one turn learning nothing and another finding the number that navigates.
  const p = distill(searchHTML, 'https://fixture.test/html/?q=s3+cp+recursive');
  saveSession('search', sessionFromPage(p, null, { cursor: render(p, { budget: 500 }).stats.next }));
  const target = activate(1, { session: 'search' });
  assert.equal(target.read, undefined, 'a title that is a link must not be read back');
  // The engine wraps its results in a click tracker whose landing page is a
  // script, so the handle has to resolve to the destination itself.
  assert.equal(target.url, 'https://docs.example.test/s3/cp.html');

  const pilcrow = p.blocks.find((b) => b.type === 'heading' && b.text.startsWith('Options'));
  assert.equal(activate(pilcrow.n, { session: 'search' }).read, pilcrow.n, 'a permalink heading still reads');
});

test('named sessions keep separate page state', () => {
  open('work');
  saveSession('other', { url: 'https://example.test/other', blocks: [], cursor: null });
  assert.equal(activate(2, { session: 'work' }).url, 'https://example.test/item?id=1');
  assert.throws(() => activate(2, { session: 'other' }), /no \[2\]/);
});

test('history grows with each page and stays bounded', () => {
  let state = null;
  for (let i = 0; i < 25; i++) state = sessionFromPage(distill(html, `https://example.test/p${i}`), state);
  assert.equal(state.history.length, 20);
  assert.equal(state.history.at(-1), 'https://example.test/p24');
});

test('a snippet stays one line even when the block it came from is code', () => {
  // Code blocks keep their newlines. An index that prints one match per line
  // cannot, or the header's count stops matching what is on screen. Long
  // filler beside it is what keeps find on the snippet path.
  const filler = 'x'.repeat(600);
  saveSession('code', {
    url: 'https://fixture.test/c',
    blocks: [
      { n: 1, type: 'text', text: ['first();', 'needle();', 'third();'].join('\n') },
      { n: 2, type: 'text', text: `${filler} needle ${filler}` },
    ],
    cursor: null,
  });
  const out = find('needle', { session: 'code', budget: 20 });
  const lines = out.split('\n');
  assert.match(lines[0], /^2 matches for "needle"/);
  assert.equal(lines[1], '[1] first(); needle(); third();');
});

test('no footer names a command that is not available yet', async () => {
  // The footer is the line an agent reads to decide what to run next, so a
  // name in it that always throws costs a turn and returns nothing. Which
  // commands are stubs is probed here rather than listed, so the next stub to
  // land is covered without anyone remembering to come back and add it.
  const act = await import('../src/act.js');
  const stubs = Object.entries(act)
    .filter(([, value]) => typeof value === 'function')
    .filter(([, fn]) => {
      try {
        fn();
        return false;
      } catch (err) {
        return err instanceof act.NotImplemented;
      }
    })
    .map(([name]) => name);
  assert.ok(stubs.length, 'the probe found no stubs, so it is no longer testing anything');

  open();
  const loginHTML = readFileSync(new URL('./pages/login.html', import.meta.url), 'utf8');
  // One output per place that builds a footer: a render with inputs, which is
  // what used to offer fill and submit, and both of find's paths.
  const outputs = [
    render(page(), { budget: 500 }).text,
    render(distill(loginHTML, 'https://example.test/login'), { budget: 500 }).text,
    find('postgres'),
    find('a'),
  ];
  const footers = outputs.flatMap((out) => out.split('\n').filter((line) => line.startsWith('actions:')));
  assert.equal(footers.length, outputs.length, `every output should carry one footer:\n${footers.join('\n')}`);
  for (const footer of footers) {
    for (const stub of stubs) {
      assert.ok(!footer.includes(stub), `footer offers '${stub}', which throws NotImplemented:\n${footer}`);
    }
  }
});

test('every footer offers find, the cheapest way to go deeper on a page', () => {
  // SKILL.md lists find first under "going further, cheapest first", and the
  // footer is what an agent actually reads, so the two have to agree. Same
  // three footer sites as the stub probe above: a render, and both of find's
  // paths.
  open();
  const outputs = [
    render(page(), { budget: 500 }).text,
    find('postgres'),
    find('a'),
  ];
  const footers = outputs.map((out) => out.split('\n').find((line) => line.startsWith('actions:')));
  assert.equal(footers.filter(Boolean).length, outputs.length, `every output should carry a footer:\n${footers.join('\n')}`);
  for (const footer of footers) {
    assert.ok(footer.includes('find <query>'), `footer should offer find:\n${footer}`);
    // Cheapest first: find is listed ahead of read.
    assert.ok(footer.indexOf('find <query>') < footer.indexOf('read <n>'), `find should come before read:\n${footer}`);
  }
});
