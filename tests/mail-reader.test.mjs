import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { main } from '../skills/tongji-online/scripts/run.mjs';

const env = {
  TONGJI_ONLINE_MAIL_ADDRESS: 'reader@tongji.edu.cn',
  TONGJI_ONLINE_MAIL_PASSWORD: 'test-only-credential'
};
const envelope = { from: [{ address: 'sender@example.org' }], subject: '来信', date: new Date('2026-12-01') };
const mime = Buffer.from('Subject: test\r\n\r\nbody');

async function run(args, mailReader) {
  let output = '';
  await main(['mail', ...args], { env, mailReader, stdout: { write: chunk => { output += chunk; } } });
  assert.ok(!output.includes(env.TONGJI_ONLINE_MAIL_PASSWORD));
  return JSON.parse(output);
}

function reader(t, overrides = {}) {
  const release = t.mock.fn();
  const imap = {
    on() {}, close: t.mock.fn(), connect: t.mock.fn(async () => {}),
    mailbox: { exists: 8, uidValidity: 17n },
    getMailboxLock: t.mock.fn(async () => ({ release })),
    fetchAll: t.mock.fn(async () => [{ seq: 7, uid: 41, envelope }, { seq: 8, uid: 44, envelope }]),
    fetchOne: t.mock.fn(async () => ({ size: mime.length, source: mime })),
    ...overrides
  };
  const pop = {
    on() {}, QUIT: t.mock.fn(async () => {}),
    UIDL: t.mock.fn(async () => [['1', 'old'], ['2', 'recent']]),
    TOP: t.mock.fn(async () => Readable.from([mime])),
    LIST: t.mock.fn(async () => ['2', String(mime.length)]),
    RETR: t.mock.fn(async () => Readable.from([mime]))
  };
  const mailReader = {
    ImapFlow: t.mock.fn(function () { return imap; }),
    Pop3: t.mock.fn(function () { return pop; }),
    simpleParser: t.mock.fn(async () => ({ ...envelope, text: '正文', html: '<p>正文</p>', attachments: [{}] }))
  };
  return { imap, pop, mailReader, release };
}

test('mail inbox uses IMAP read-only, returning only recent envelope metadata', async t => {
  const { imap, mailReader, release } = reader(t);
  const result = await run(['inbox', '--limit', '2'], mailReader);
  assert.equal(result.data.protocol, 'imap');
  assert.deepEqual(result.data.messages.map(message => message.id), ['imap:17:44', 'imap:17:41']);
  assert.deepEqual(imap.getMailboxLock.mock.calls[0].arguments, ['INBOX', { readOnly: true }]);
  assert.deepEqual(imap.fetchAll.mock.calls[0].arguments, ['7:8', { envelope: true, internalDate: true }]);
  assert.equal(mailReader.Pop3.mock.callCount(), 0);
  assert.equal(mailReader.simpleParser.mock.callCount(), 0);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(imap.close.mock.callCount(), 1);
});

test('mail inbox uses POP3 UIDL and TOP only when IMAP is unavailable or POP3 was selected', async t => {
  const connect = async () => { throw new Error('offline'); };
  for (const args of [['inbox', '--limit', '1'], ['inbox', '--protocol', 'pop3', '--limit', '1']]) {
    const { imap, pop, mailReader } = reader(t, { connect });
    const { data } = await run(args, mailReader);
    assert.equal(data.protocol, 'pop3');
    assert.deepEqual(data.messages.map(({ id, subject }) => [id, subject]), [['pop3:cmVjZW50', '来信']]);
    assert.deepEqual(pop.TOP.mock.calls[0].arguments, [2, 0]);
    assert.equal(pop.RETR.mock.callCount(), 0);
    assert.equal(pop.QUIT.mock.callCount(), 1);
    assert.equal(imap.close.mock.callCount(), args.includes('pop3') ? 0 : 1);
  }
});

test('mail inbox does not fall back after a successful empty listing or an authentication rejection', async t => {
  const empty = reader(t, { mailbox: { exists: 0, uidValidity: 17n } });
  assert.deepEqual((await run(['inbox'], empty.mailReader)).data, { protocol: 'imap', messages: [] });
  assert.equal(empty.mailReader.Pop3.mock.callCount(), 0);
  const rejected = reader(t, { connect: async () => {
    throw Object.assign(new Error(env.TONGJI_ONLINE_MAIL_PASSWORD), { authenticationFailed: true });
  } });
  assert.equal((await run(['inbox'], rejected.mailReader)).error.code, 'MAIL_AUTH_FAILED');
  assert.equal(rejected.mailReader.Pop3.mock.callCount(), 0);
});

test('mail read resolves the selected ID using its original protocol without exporting raw MIME', async t => {
  const { imap, pop, mailReader } = reader(t);
  const imapResult = await run(['read', '--id', 'imap:17:44'], mailReader);
  assert.equal(imapResult.data.message.text, '正文');
  assert.equal(imapResult.data.message.html, undefined);
  assert.equal(imapResult.data.message.attachments, undefined);
  assert.equal(imap.fetchOne.mock.calls[0].arguments[0], 44);
  assert.deepEqual(imap.fetchOne.mock.calls[0].arguments[2], { uid: true });
  assert.equal((await run(['read', '--id', 'imap:16:44'], mailReader)).error.code, 'MAIL_NOT_FOUND');
  assert.equal(imap.fetchOne.mock.callCount(), 1);
  const popResult = await run(['read', '--id', 'pop3:cmVjZW50'], mailReader);
  assert.equal(popResult.data.message.text, '正文');
  assert.deepEqual(pop.RETR.mock.calls[0].arguments, [2]);
  assert.equal(imap.getMailboxLock.mock.callCount(), 2);
});
