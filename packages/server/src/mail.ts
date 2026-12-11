/** Outgoing email (print confirmations, failure alerts) over SMTP. Inbound email is not supported. */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  attachments?: { filename: string; content: Buffer | string; contentType?: string }[];
}

export interface MailConfig {
  /** e.g. smtp://user:pass@smtp.example.com:587 or smtps://… */
  url: string;
  from: string;
}

export function mailConfigFromEnv(env: NodeJS.ProcessEnv = process.env): MailConfig | undefined {
  const url = env.OPENLABEL_SMTP_URL;
  if (!url) return undefined;
  return { url, from: env.OPENLABEL_MAIL_FROM ?? 'OpenLabel <openlabel@localhost>' };
}

export class Mailer {
  private transport: Promise<import('nodemailer').Transporter> | undefined;
  constructor(private config: MailConfig | undefined) {}

  get enabled(): boolean { return !!this.config; }

  async send(msg: MailMessage): Promise<void> {
    if (!this.config) throw new Error('Email is not configured (set OPENLABEL_SMTP_URL)');
    // The recipient is often record-interpolated (automation actions): require exactly one
    // bare mailbox. A comma list or display-name form would silently add/redirect
    // recipients and carry the full record body to them.
    const to = String(msg.to ?? '').trim();
    if (/[\u0000-\u001f\u007f]/.test(to) || !/^[^\s@<>",;\\]+@[^\s@<>",;\\]+$/.test(to)) throw new Error(`Invalid email recipient: ${JSON.stringify(msg.to).slice(0, 80)}`);
    if (/[\r\n\u0000-\u001f\u007f]/.test(msg.subject ?? '')) throw new Error('Invalid email subject');
    msg = { ...msg, to };
    const config = this.config;
    this.transport ??= import('nodemailer').then((n) => (n.default ?? n).createTransport(config.url));
    try {
      await (await this.transport).sendMail({ from: config.from, ...msg });
    } catch (e) {
      // Do not cache a transport that failed to initialise: later sends and close() start clean.
      const failed = this.transport;
      failed.catch(() => { if (this.transport === failed) this.transport = undefined; });
      throw e;
    }
  }

  async close(): Promise<void> {
    // Drop the cached transport either way: reusing a closed pool would fail every
    // later send even though the mailer is asked to reconnect by a fresh send().
    const transport = this.transport;
    this.transport = undefined;
    try { if (transport) (await transport).close(); } catch { /* transport never opened */ }
  }
}
