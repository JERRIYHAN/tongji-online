import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../skills/tongji-online/scripts/run.mjs';

const address = 'sender@tongji.edu.cn';
const password = 'test-only-credential';
const env = { TONGJI_ONLINE_MAIL_ADDRESS: address, TONGJI_ONLINE_MAIL_PASSWORD: password };
const draft = { from: address, to: ['reader@example.org'], subject: '问候', text: '第一行\n第二行' };

async function run(args, runtime = {}) {
  let output = '';
  const status = await main(args, { env, ...runtime, stdout: { write: chunk => { output += chunk; } } });
  assert.ok(!output.includes(password));
  return { status, ...JSON.parse(output) };
}

async function writeDraft(t, message) {
  const root = await mkdtemp(join(tmpdir(), 'tongji-online-mail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'draft.json');
  await writeFile(path, '\uFEFF' + JSON.stringify(message), 'utf8');
  return path;
}

test('mail verify authenticates using the fixed TLS endpoint without sending', async t => {
  const verify = t.mock.fn(async () => true);
  const sendMail = t.mock.fn();
  const createMailTransport = t.mock.fn(() => ({ verify, sendMail }));
  assert.deepEqual(await run(['mail', 'verify'], { createMailTransport }), {
    status: 0, ok: true, data: { authenticated: true, address }
  });
  const [options] = createMailTransport.mock.calls[0].arguments;
  assert.equal(options.host, 'smtp.tongji.edu.cn');
  assert.equal(options.port, 465);
  assert.equal(options.secure, true);
  assert.equal(options.tls.rejectUnauthorized, true);
  assert.deepEqual(options.auth, { user: address, pass: password });
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(sendMail.mock.callCount(), 0);
});

test('mail send preserves UTF-8 draft fields and reports partial SMTP acceptance', async t => {
  const cc = ['other@example.org'];
  const path = await writeDraft(t, { ...draft, cc });
  const sendMail = t.mock.fn(async () => ({ accepted: draft.to, rejected: cc }));
  const result = await run(['mail', 'send', '--draft', path], { createMailTransport: () => ({ sendMail }) });
  assert.deepEqual(result.data, { status: 'partially-accepted', accepted: draft.to, rejected: cc });
  assert.equal(sendMail.mock.callCount(), 1);
  assert.deepEqual(sendMail.mock.calls[0].arguments, [{ ...draft, cc, bcc: [] }]);
});

test('mail rejects missing credentials, a mismatched sender, unsafe drafts, and arbitrary SMTP options', async t => {
  const createMailTransport = t.mock.fn();
  const mismatch = await writeDraft(t, { ...draft, from: 'other@tongji.edu.cn' });
  const unsafe = await writeDraft(t, { ...draft, to: ['reader@example.org\nBcc: other@example.org'] });
  for (const [args, override, code] of [
    [['mail', 'verify'], { env: {} }, 'MAIL_CREDENTIALS_REQUIRED'],
    [['mail', 'send', '--draft', mismatch], {}, 'MAIL_FROM_MISMATCH'],
    [['mail', 'send', '--draft', unsafe], {}, 'MAIL_INVALID_DRAFT'],
    [['mail', 'verify', '--host', 'example.org'], {}, 'INVALID_ARGUMENT'],
    [['mail', 'verify', '--password', password], {}, 'INVALID_ARGUMENT']
  ]) {
    const result = await run(args, { createMailTransport, ...override });
    assert.equal(result.status, 1);
    assert.equal(result.error.code, code);
  }
  assert.equal(createMailTransport.mock.callCount(), 0);
});

test('mail send accepts an explicitly empty text field', async t => {
  const path = await writeDraft(t, { ...draft, text: '' });
  const sendMail = t.mock.fn(async () => ({ accepted: draft.to, rejected: [] }));
  const result = await run(['mail', 'send', '--draft', path], { createMailTransport: () => ({ sendMail }) });
  assert.equal(result.data.status, 'accepted');
  assert.equal(sendMail.mock.calls[0].arguments[0].text, '');
});

test('mail distinguishes authentication rejection, explicit submission failure, and unknown outcomes without retry', async t => {
  const path = await writeDraft(t, draft);
  const args = ['mail', 'send', '--draft', path];
  const outcomes = [
    [{ code: 'EAUTH', responseCode: 535 }, 'MAIL_AUTH_FAILED'],
    [{ code: 'EMESSAGE', responseCode: 550 }, 'MAIL_REJECTED'],
    [{ code: 'ETIMEDOUT' }, 'MAIL_SEND_UNCERTAIN']
  ];
  for (const [fields, expected] of outcomes) {
    const submit = t.mock.fn(async () => { throw Object.assign(new Error(password), fields); });
    const result = await run(args, { createMailTransport: () => ({ sendMail: submit }) });
    assert.equal(result.error.code, expected);
    assert.equal(submit.mock.callCount(), 1);
  }
});
