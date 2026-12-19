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
        <tr><th>Number</th><th>Other</th><th>Title</th><th>Authors</th><th>Date</th><th>Other</th><th>Status</th></tr>
        <tr><td><a href="/info/rfc9000">RFC 9000</a></td><td></td><td>Example RFC</td><td>A. Author</td><td>July 2026</td><td></td><td>Proposed Standard</td></tr>
      </table>
    `,
  });

  const results = await new RfcService().searchRfcs('example');
  assert.equal(results.length, 1);
  assert.equal(results[0].number, '9000');
  assert.equal(results[0].title, 'Example RFC');
  assert.equal(results[0].status, 'Proposed Standard');
  assert.equal(results[0].url, 'https://www.rfc-editor.org/info/rfc9000');

  axios.get = async () => ({ data: '<html><body>Unexpected page</body></html>' });
  await assert.rejects(new RfcService().searchRfcs('example'), /results table was not found/);
});
