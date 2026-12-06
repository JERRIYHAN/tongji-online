import { CampusError } from '../core/errors.mjs';
import { mailCredentials } from './mail.mjs';

const maxMessageBytes = 5 * 1024 * 1024;
const maxTextLength = 12000;
const tlsOptions = { rejectUnauthorized: true, minVersion: 'TLSv1.2' };

export async function loadMailReader() {
  try {
    const [{ ImapFlow }, { default: Pop3 }, { simpleParser }] = await Promise.all([
      import('imapflow'), import('node-pop3'), import('mailparser')
    ]);
    return { ImapFlow, Pop3, simpleParser };
  } catch { throw new CampusError('MAIL_DEPENDENCY_MISSING'); }
}

function summary(id, { from, subject, date }) {
  return {
    id,
    from: (from?.value ?? from ?? []).map(({ name, address }) => ({ name, address })),
    subject: subject ?? '',
    date: date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : null
  };
}

async function parseDetail(parse, source, id) {
  const parsed = await parse(source, { skipImageLinks: true, skipTextToHtml: true });
  const text = parsed.text ?? '';
  return { ...summary(id, parsed), text: text.slice(0, maxTextLength), truncated: text.length > maxTextLength };
}

async function imapInbox({ ImapFlow, simpleParser }, { address, password }, { limit, id }) {
  const client = new ImapFlow({
    host: 'imap.tongji.edu.cn', port: 993, secure: true, tls: tlsOptions,
    auth: { user: address, pass: password }, logger: false, disableAutoIdle: true,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000
  });
  client.on('error', () => {});
  let lock;
  try {
    await client.connect();
    lock = await client.getMailboxLock('INBOX', { readOnly: true });
    const { exists, uidValidity } = client.mailbox;
    if (!id) {
      const recent = exists ? await client.fetchAll(`${Math.max(1, exists - limit + 1)}:${exists}`, {
        envelope: true, internalDate: true
      }) : [];
      return { protocol: 'imap', messages: recent.sort((a, b) => b.seq - a.seq).map(message =>
        summary(`imap:${uidValidity}:${message.uid}`, { ...message.envelope, date: message.internalDate ?? message.envelope?.date })) };
    }
    const [, validity, uid] = id.split(':');
    if (validity !== String(uidValidity)) throw new CampusError('MAIL_NOT_FOUND');
    const message = await client.fetchOne(Number(uid), {
      size: true, source: { start: 0, maxLength: maxMessageBytes + 1 }
    }, { uid: true });
    if (!message || !message.source) throw new CampusError('MAIL_NOT_FOUND');
    if (message.size > maxMessageBytes || message.source.length > maxMessageBytes) throw new CampusError('MAIL_MESSAGE_TOO_LARGE');
    return { protocol: 'imap', message: await parseDetail(simpleParser, message.source, id) };
  } catch (error) {
    if (error instanceof CampusError) throw error;
    throw new CampusError(error?.authenticationFailed ? 'MAIL_AUTH_FAILED' : 'MAIL_READ_UNAVAILABLE');
  } finally {
    lock?.release();
    client.close();
  }
}

async function popSource(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxMessageBytes) throw new CampusError('MAIL_MESSAGE_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function popInbox({ Pop3, simpleParser }, { address, password }, { limit, id }) {
  const client = new Pop3({
    host: 'pop.tongji.edu.cn', port: 995, tls: true, tlsOptions, timeout: 15000,
    user: address, password, parseStreamToString: false
  });
  client.on('error', () => {});
  try {
    // UIDL identifies the message independently of its session-local POP3 number.
    const entries = (await client.UIDL()).map(([number, uid]) => ({
      number: Number(number), id: `pop3:${Buffer.from(uid, 'ascii').toString('base64url')}`
    }));
    if (id) {
      const entry = entries.find(item => item.id === id);
      if (!entry) throw new CampusError('MAIL_NOT_FOUND');
      const [, bytes] = await client.LIST(entry.number);
      if (Number(bytes) > maxMessageBytes) throw new CampusError('MAIL_MESSAGE_TOO_LARGE');
      const source = await popSource(await client.RETR(entry.number));
      return { protocol: 'pop3', message: await parseDetail(simpleParser, source, id) };
    }
    const messages = [];
    for (const entry of entries.sort((a, b) => b.number - a.number).slice(0, limit)) {
      const source = await popSource(await client.TOP(entry.number, 0));
      messages.push(summary(entry.id, await simpleParser(source, { skipTextToHtml: true })));
    }
    return { protocol: 'pop3', messages };
  } catch (error) {
    if (error instanceof CampusError) throw error;
    const authRejected = /^(USER|PASS)\b/.test(error?.command ?? '');
    throw new CampusError(authRejected ? 'MAIL_AUTH_FAILED' : 'MAIL_READ_UNAVAILABLE');
  } finally {
    await client.QUIT().catch(() => {});
  }
}

export async function readMail(options, runtime = {}) {
  const credentials = mailCredentials(runtime.env);
  const reader = runtime.mailReader ?? await loadMailReader();
  const protocol = options.id?.split(':')[0] ?? options.protocol;
  if (protocol === 'pop3') return popInbox(reader, credentials, options);
  try {
    return await imapInbox(reader, credentials, options);
  } catch (error) {
    if (protocol !== 'auto' || error?.code !== 'MAIL_READ_UNAVAILABLE') throw error;
    return popInbox(reader, credentials, options);
  }
}
