import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import axios from 'axios';
import { RfcService } from '../build/services/rfcService.js';

const originalGet = axios.get;

afterEach(() => {
  axios.get = originalGet;
});

test('fetches canonical RFC HTML and returns clean top-level and nested section text', async () => {
  let requestedUrl;
  axios.get = async url => {
    requestedUrl = url;
    return {
      data: `
        <html><body><nav>Navigation</nav><main>
          <h1>Example RFC</h1>
          <section><h2>1. Introduction</h2><p>Parent content.</p>
            <section><h3>1.1. Details</h3><p>Child content.</p>
              <section><h4>1.1.1. Nested</h4><p>Deep content.</p></section>
            </section>
          </section>
        </main></body></html>
      `,
    };
  };

  const service = new RfcService();
  const rfc = await service.fetchRfc('9000');

  assert.equal(requestedUrl, 'https://www.rfc-editor.org/rfc/rfc9000.html');
  assert.equal(rfc.sections.length, 1);
  assert.equal(rfc.sections[0].title, '1. Introduction');
  assert.match(rfc.sections[0].content, /Parent content/);
  assert.doesNotMatch(rfc.sections[0].content, /Child content/);
  assert.equal(rfc.sections[0].subsections?.[0].title, '1.1. Details');
  assert.match(rfc.sections[0].subsections?.[0].content || '', /Child content/);
  assert.doesNotMatch(rfc.sections[0].subsections?.[0].content || '', /Deep content/);
  assert.doesNotMatch(rfc.fullText, /Navigation/);
});

test('rejects invalid RFC numbers before making a request', async () => {
  axios.get = async () => {
    throw new Error('Unexpected request');
  };

  await assert.rejects(new RfcService().fetchRfc('../9000'), /Invalid RFC number/);
});

test('text format returns the document text without duplicate section data', () => {
  const service = new RfcService();
  const rfc = {
    metadata: { number: '9004', title: 'Large RFC' },
    sections: [{ title: '1. Introduction', content: 'Repeated text' }],
    fullText: 'Complete RFC text',
  };

  assert.equal(service.formatRfc(rfc, 'text'), 'Complete RFC text');
  assert.strictEqual(service.formatRfc(rfc, 'full'), rfc);
  assert.strictEqual(service.formatRfc(rfc, undefined), rfc);
});

test('shares concurrent fetches for the same RFC and reuses the cached result', async () => {
  let requestCount = 0;
  axios.get = async () => {
    requestCount++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return {
      data: '<main><h1>Cached RFC</h1><section><h2>1. Intro</h2><p>Text.</p></section></main>',
    };
  };

  const service = new RfcService();
  const [first, second] = await Promise.all([
    service.fetchRfc('9003'),
    service.fetchRfc('9003'),
  ]);

  assert.equal(requestCount, 1);
  assert.strictEqual(first, second);
  assert.strictEqual(await service.fetchRfc('9003'), first);
  assert.equal(requestCount, 1);
});

test('falls back to RFC Editor TXT when HTML is unavailable', async () => {
  const requestedUrls = [];
  axios.get = async url => {
    requestedUrls.push(url);
    if (url.endsWith('.html')) throw new Error('HTML unavailable');
    return {
      data: 'Title: Fallback Example\n\n1. Introduction\nText content\n',
    };
  };

  const rfc = await new RfcService().fetchRfc('9001');

  assert.deepEqual(requestedUrls, [
    'https://www.rfc-editor.org/rfc/rfc9001.html',
    'https://www.rfc-editor.org/rfc/rfc9001.txt',
  ]);
  assert.equal(rfc.metadata.title, 'Fallback Example');
});

test('parses TXT sections hierarchically and skips table-of-contents entries', async () => {
  const txt = [
    'Title: Hierarchical Example',
    '',
    'Table of Contents',
    '   1. Introduction ................................. 1',
    '      1.1. Overview ................................ 2',
    '         1.1.1. Details ............................ 3',
    '   2. Next Section ................................. 4',
    '',
    '1. Introduction',
    '',
    'Introduction body.',
    '',
    '1.1. Overview',
    '',
    'Overview body.',
    '',
    '1.1.1. Details',
    '',
    'Detailed body.',
    '',
    '2. Next Section',
    '',
    'Next section body.',
  ].join('\r\n');

  axios.get = async url => {
    if (url.endsWith('.html')) throw new Error('HTML unavailable');
    return { data: txt };
  };

  const rfc = await new RfcService().fetchRfc('9002');

  assert.deepEqual(rfc.sections.map(section => section.title), [
    '1. Introduction',
    '2. Next Section',
  ]);
  assert.equal(rfc.sections[0].content, 'Introduction body.');
  assert.doesNotMatch(rfc.sections[0].content, /1\.1\. Overview.*2/s);

  const overview = rfc.sections[0].subsections?.[0];
  assert.equal(overview?.title, '1.1. Overview');
  assert.equal(overview?.content, 'Overview body.');
  assert.equal(overview?.subsections?.[0].title, '1.1.1. Details');
  assert.equal(overview?.subsections?.[0].content, 'Detailed body.');
});

test('search parses RFC metadata and reports unexpected result pages instead of hiding them', async () => {
  axios.get = async () => ({
    data: `
      <table class="gridtable">
        <tr><th>Title</th><th>Status</th><th>Number</th><th>Date</th><th>Authors</th><th>Other</th><th>Other</th></tr>
        <tr><td>Example RFC</td><td>Proposed Standard</td><td><a href="/info/rfc9000">RFC 9000</a></td><td>July 2026</td><td>A. Author</td><td></td><td></td></tr>
      </table>
    `,
  });

  const results = await new RfcService().searchRfcs('example');
  assert.equal(results.length, 1);
  assert.equal(results[0].number, '9000');
  assert.equal(results[0].title, 'Example RFC');
  assert.deepEqual(results[0].authors, ['A. Author']);
  assert.equal(results[0].date, 'July 2026');
  assert.equal(results[0].status, 'Proposed Standard');
  assert.equal(results[0].url, 'https://www.rfc-editor.org/info/rfc9000');

  axios.get = async () => ({ data: '<html><body>Unexpected page</body></html>' });
  await assert.rejects(new RfcService().searchRfcs('example'), /results table was not found/);
});
