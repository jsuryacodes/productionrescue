import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { faults } from './fault';
import type { GmailProvider } from './types';

/**
 * Gmail — formal incident reporting.
 *
 * The real provider sends through the Gmail REST API using an OAuth refresh token (no SDK
 * dependency, no SMTP credentials on disk). The mock writes the exact MIME body it would
 * have sent to `.rescue-workspace/outbox/`, so the report is a real, inspectable artefact
 * even when nothing is delivered.
 */

const OUTBOX = path.join(process.env.RESCUE_WORKSPACE_DIR ?? path.join(process.env.RESCUE_ROOT ?? process.cwd(), '.rescue-workspace'), 'outbox');

export class GmailMockProvider implements GmailProvider {
  readonly name = 'gmail' as const;
  readonly implementation = 'mock' as const;
  readonly mode: ExecutionMode = 'SIMULATED';
  private readonly sent = new Map<string, { id: string; accepted: string[]; preview?: string }>();
  private counter = 0;

  status(): IntegrationStatus {
    return {
      provider: 'gmail',
      mode: 'SIMULATED',
      implementation: 'mock',
      detail: `No email is delivered. The rendered report is written to ${OUTBOX} so it can be inspected. Set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN and GMAIL_SENDER to send for real.`,
      configuredVia: ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'GMAIL_SENDER', 'RESCUE_REPORT_TO'],
    };
  }

  async sendEmail(input: { to: string[]; subject: string; html: string; text: string; idempotencyKey: string }) {
    faults.maybeThrow('gmail', 'sendEmail');
    const cached = this.sent.get(input.idempotencyKey);
    if (cached) return cached;
    await mkdir(OUTBOX, { recursive: true });
    const file = path.join(OUTBOX, `report-${String(++this.counter).padStart(3, '0')}.html`);
    await writeFile(
      file,
      `<!-- SIMULATED: not delivered -->\n<!-- To: ${input.to.join(', ')} -->\n<!-- Subject: ${input.subject} -->\n${input.html}`,
      'utf8',
    );
    const result = { id: `sim_${this.counter}`, accepted: input.to, preview: file };
    this.sent.set(input.idempotencyKey, result);
    return result;
  }
}

export class GmailApiProvider implements GmailProvider {
  readonly name = 'gmail' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';
  private accessToken?: { value: string; expiresAt: number };
  private readonly sent = new Map<string, { id: string; accepted: string[] }>();

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly refreshToken: string,
    private readonly sender: string,
  ) {}

  status(): IntegrationStatus {
    return {
      provider: 'gmail',
      mode: 'REAL',
      implementation: 'real',
      detail: `Live Gmail API as ${this.sender}. Incident reports are actually delivered.`,
      configuredVia: ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'GMAIL_SENDER', 'RESCUE_REPORT_TO'],
    };
  }

  private async token(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt > Date.now() + 30_000) return this.accessToken.value;
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        refresh_token: this.refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!res.ok) throw new ProviderError('AUTH', `Gmail token refresh failed (${res.status})`, 'gmail');
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new ProviderError('AUTH', 'Gmail token refresh returned no access token', 'gmail');
    this.accessToken = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
    return this.accessToken.value;
  }

  async sendEmail(input: { to: string[]; subject: string; html: string; text: string; idempotencyKey: string }) {
    faults.maybeThrow('gmail', 'sendEmail');
    const cached = this.sent.get(input.idempotencyKey);
    if (cached) return cached;
    const token = await this.token();
    const boundary = `pr_${Math.random().toString(36).slice(2)}`;
    const mime = [
      `From: ${this.sender}`,
      `To: ${input.to.join(', ')}`,
      `Subject: ${input.subject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      input.text,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      '',
      input.html,
      '',
      `--${boundary}--`,
    ].join('\r\n');

    const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') }),
    });
    if (res.status === 401) throw new ProviderError('AUTH', 'Gmail rejected the access token', 'gmail');
    if (res.status === 403) throw new ProviderError('PERMISSION', 'Gmail scope does not permit sending', 'gmail');
    if (res.status === 429) throw new ProviderError('RATE_LIMIT', 'Gmail rate limit exceeded', 'gmail');
    if (!res.ok) throw new ProviderError('UNAVAILABLE', `Gmail send failed (${res.status})`, 'gmail');
    const body = (await res.json()) as { id?: string };
    const result = { id: body.id ?? 'unknown', accepted: input.to };
    this.sent.set(input.idempotencyKey, result);
    return result;
  }
}
