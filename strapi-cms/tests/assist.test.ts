// Site assistant: retrieval → answer, with and without an LLM. The LLM is a
// local mock of the OpenAI-compatible /chat/completions endpoint LiteLLM
// serves, so no real model, key or account is involved.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rank, type Doc } from '../src/utils/retrieval';
import { composeAnswer, checkCitations } from '../src/utils/answer';
import { llmChat, llmConfig } from '../src/utils/llm';

const docs: Doc[] = [
  { id: 'faq-1', kind: 'faq', title: 'What is the EGDI?', text: 'The UN E-Government Development Index (EGDI) measures online services, telecom infrastructure and human capital.', url: '/en/acmehub/knowledge' },
  { id: 'ds-1', kind: 'dataset', title: 'UN EGDI: score and rank', text: 'THA 2024 0.8351 52; THA 2026 0.7732 72', url: '/en/acmehub/indices' },
  { id: 'page-1', kind: 'page', title: 'Open data', text: 'Download every dataset as CSV or JSON.', url: '/en/acmehub/open-data' },
];

// Mock LiteLLM: records requests, answers per scenario set in `reply`. `hang` is the scenario of a model that
// never answers: the connection stays open until the client gives up.
let reply: (body: any) => { status?: number; content?: string; hang?: boolean } = () => ({ content: '' });
const seen: any[] = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    seen.push({ url: req.url, auth: req.headers.authorization, body });
    const r = reply(body);
    if (r.hang) return;
    res.writeHead(r.status || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: r.content ?? '' } }] }));
  });
});
// How long the client waits is the only thing here that depends on the speed of the machine, so no test depends on it:
//   - every case where the model answers gets a generous limit, which the mock (it answers at once) never comes near.
//     A short one failed "Thai questions get the Thai system prompt" on a machine that was busy with other builds:
//     the answer took 488 ms against a limit of 300 ms, and the test saw the fall-back instead of the model's answer;
//   - the timeout case gets a short limit and a mock that never answers, so it ends at the limit and takes about as long.
let env: Record<string, string> = {};
let cfg: NonNullable<ReturnType<typeof llmConfig>>;
let quick: NonNullable<ReturnType<typeof llmConfig>>;
before(async () => {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  env = { LITELLM_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, LITELLM_KEY: 'sk-test', LITELLM_ASK_MODEL: 'webx-thai', LITELLM_TIMEOUT_MS: '30000' };
  cfg = llmConfig(env, 'ask')!;
  quick = llmConfig({ ...env, LITELLM_TIMEOUT_MS: '100' }, 'ask')!;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
const ask = (s: string, p: string) => llmChat(cfg, s, p, 600);
const askQuickly = (s: string, p: string) => llmChat(quick, s, p, 600);

test('config: no LITELLM_URL means no LLM; ask model and timeout are configurable', () => {
  assert.equal(llmConfig({}), null);
  assert.equal(cfg.model, 'webx-thai');
  assert.equal(llmConfig({ ...env, LITELLM_ASK_MODEL: '' }, 'ask')!.model, 'webx-default');
  assert.equal(cfg.timeoutMs, 30000);
  assert.equal(quick.timeoutMs, 100);
  assert.equal(llmConfig({ LITELLM_URL: env.LITELLM_URL })!.timeoutMs, 20000, 'the default is 20 seconds');
});

test('without an LLM the answer quotes the best passage and still lists sources', async () => {
  const hits = rank(docs, 'what is the EGDI');
  const a = await composeAnswer(hits, 'what is the EGDI', 'en', null);
  assert.equal(a.mode, 'extractive');
  assert.match(a.answer!, /^The UN E-Government Development Index/);
  assert.ok(a.sources.length >= 1);
  assert.deepEqual(a.sources[0], { n: 1, kind: 'faq', title: 'What is the EGDI?', url: '/en/acmehub/knowledge' });
});

test('with an LLM: OpenAI-shaped request with numbered sources, answer keeps valid citations only', async () => {
  reply = () => ({ content: "Thailand's 2026 EGDI score is 0.7732 [2], rank 72 [2] [9]." });
  const q = "Thailand EGDI score 2026";
  const hits = docs.map((d) => ({ ...d, score: 1 })); // three numbered sources
  const a = await composeAnswer(hits, q, 'en', ask);
  assert.equal(a.mode, 'llm');
  assert.equal(a.answer, "Thailand's 2026 EGDI score is 0.7732 [2], rank 72 [2].");
  assert.ok(a.sources.length >= 2, 'sources always returned');
  assert.deepEqual(a.cited, [2]);
  const req = seen.at(-1);
  assert.equal(req.url, '/chat/completions');
  assert.equal(req.auth, 'Bearer sk-test');
  assert.equal(req.body.model, 'webx-thai');
  assert.equal(req.body.messages[0].role, 'system');
  assert.match(req.body.messages[0].content, /ONLY the numbered sources/);
  assert.match(req.body.messages[1].content, /^Sources:\n\[1\] /);
  assert.match(req.body.messages[1].content, /Question: Thailand EGDI score 2026$/);
});

test('Thai questions get the Thai system prompt', async () => {
  reply = () => ({ content: 'คะแนน 0.7732 [1]' });
  const a = await composeAnswer(rank(docs, 'EGDI 2026'), 'EGDI 2026', 'th', ask);
  assert.equal(a.mode, 'llm');
  assert.match(seen.at(-1).body.messages[0].content, /ตอบเป็นภาษาไทย/);
});

// The 10 s on the timeout case is for a break in the product (a call with no limit would wait for ever), not for the machine.
for (const [name, r, llm, limit] of [
  ['an HTTP error', { status: 500 }, ask, undefined],
  ['an empty reply', { content: '   ' }, ask, undefined],
  ['a timeout', { hang: true }, askQuickly, 10_000],
] as const) {
  test(`LLM failure (${name}) falls back to the quote, with sources`, { timeout: limit }, async () => {
    reply = () => r;
    const hits = rank(docs, 'what is the EGDI');
    const a = await composeAnswer(hits, 'what is the EGDI', 'en', llm);
    assert.equal(a.mode, 'extractive');
    assert.ok(a.answer && a.sources.length);
  });
}

test('nothing relevant: no answer and no sources, the LLM is not called', async () => {
  const before = seen.length;
  const a = await composeAnswer(rank(docs, 'zzzz qqqq'), 'zzzz qqqq', 'en', ask);
  assert.deepEqual(a, { answer: null, mode: 'none', sources: [], cited: [] });
  assert.equal(seen.length, before);
});

test('checkCitations drops numbers outside the source list', () => {
  assert.deepEqual(checkCitations('A [1] B [3] C [0]', 2), { text: 'A [1] B C', cited: [1] });
});

test('the quote skips a too-short passage (e.g. a glossary label) for a real sentence', async () => {
  const hits = [
    { id: 'g', kind: 'page', title: 'EGDI', text: 'E-Government Development Index (UN)', url: '/a', score: 3 },
    { ...docs[0], score: 2 },
  ];
  const a = await composeAnswer(hits, 'what is the EGDI', 'en', null);
  assert.match(a.answer!, /^The UN E-Government Development Index/);
  assert.deepEqual(a.cited, [2]);
  assert.equal(a.sources.length, 2, 'both still listed as sources');
});
