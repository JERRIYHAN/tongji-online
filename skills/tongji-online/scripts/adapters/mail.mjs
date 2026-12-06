import { readFile } from 'node:fs/promises';
import { CampusError } from '../core/errors.mjs';

const mailbox = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+$/i;
const smtpHost = 'smtp.tongji.edu.cn';

export async function loadMailer() {
  try { return (await import('nodemailer')).default; }
  catch { throw new CampusError('MAIL_DEPENDENCY_MISSING'); }
}

function validAddress(value) {
  return typeof value === 'string' && value.length <= 254 && mailbox.test(value);
}

async function readDraft(path, address) {
  let draft;
  try {
    const source = await readFile(path, 'utf8');
    if (source.length > 65536) throw new Error();
    draft = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch { throw new CampusError('MAIL_INVALID_DRAFT'); }
  const fields = ['from', 'to', 'cc', 'bcc', 'subject', 'text'];
  if (!draft || typeof draft !== 'object' || Array.isArray(draft) ||
      Object.keys(draft).some(key => !fields.includes(key))) throw new CampusError('MAIL_INVALID_DRAFT');
  const { from, to, cc = [], bcc = [], subject, text } = draft;
  if (from !== address) throw new CampusError('MAIL_FROM_MISMATCH');
  if (!Array.isArray(to) || !to.length || !Array.isArray(cc) || !Array.isArray(bcc) ||
      ![...to, ...cc, ...bcc].every(validAddress) ||
      typeof subject !== 'string' || !subject.trim() || /[\x00-\x1f\x7f]/.test(subject) ||
      typeof text !== 'string') throw new CampusError('MAIL_INVALID_DRAFT');
  return { from, to, cc, bcc, subject, text };
}

export function mailCredentials(env = process.env) {
  const { TONGJI_ONLINE_MAIL_ADDRESS: address, TONGJI_ONLINE_MAIL_PASSWORD: password } = env;
  if (!validAddress(address) || !/@tongji\.edu\.cn$/i.test(address) || !password || /[\r\n\x00]/.test(password)) {
    throw new CampusError('MAIL_CREDENTIALS_REQUIRED');
  }
  return { address, password };
}

export async function mail(command, options, runtime = {}) {
  const { address, password } = mailCredentials(runtime.env);
  const draft = command === 'mail send' ? await readDraft(options.draft, address) : null;
  const createTransport = runtime.createMailTransport ?? (await loadMailer()).createTransport;
  const transport = createTransport({
    host: smtpHost, port: 465, secure: true,
    tls: { servername: smtpHost, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    auth: { user: address, pass: password },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true
  });
  try {
    if (!draft) {
      await transport.verify();
      return { authenticated: true, address };
    }
    const { accepted, rejected } = await transport.sendMail(draft);
    return { status: rejected.length ? 'partially-accepted' : 'accepted', accepted, rejected };
  } catch (error) {
    if (error?.code === 'EAUTH' || error?.code === 'ENOAUTH') throw new CampusError('MAIL_AUTH_FAILED');
    if (!draft) throw new CampusError('MAIL_CONNECTION_FAILED');
    if (error?.responseCode >= 400 && error?.responseCode < 600) throw new CampusError('MAIL_REJECTED');
    throw new CampusError('MAIL_SEND_UNCERTAIN');
  }
}
