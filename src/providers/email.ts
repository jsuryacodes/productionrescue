import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProviderError } from '@/core/resilience';
import type { ExecutionMode, IntegrationStatus } from '@/core/types';
import { faults } from './fault';
import type { GmailProvider } from './types';

/**
 * Email delivery for the formal incident report.
 *
 * Resend needs one API key and works from a serverless runtime, where Gmail's OAuth dance and
 * refresh-token storage is a poor fit. `GmailApiProvider` remains available for anyone who
 * would rather send from their own mailbox; both satisfy the same interface.
 */
export class ResendProvider implements GmailProvider {
  readonly name = 'gmail' as const;
  readonly implementation = 'real' as const;
  readonly mode: ExecutionMode = 'REAL';
  private readonly sent = new Map<string, { id: string; accepted: string[] }>();

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  status(): IntegrationStatus {
    return {
      provider: 'gmail',
      mode: 'REAL',
      implementation: 'real',
      detail: `Live email via Resend, sending as ${this.from}. Incident reports are actually delivered.`,
      configuredVia: ['RESEND_API_KEY', 'RESCUE_MAIL_FROM', 'RESCUE_REPORT_TO'],
    };
  }

  async sendEmail(input: { to: string[]; subject: string; html: string; text: string; idempotencyKey: string }) {
    faults.maybeThrow('gmail', 'sendEmail');
    const cached = this.sent.get(input.idempotencyKey);
    if (cached) return cached;

    const recipients = input.to.filter((address) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address));
    if (recipients.length === 0) {
      throw new ProviderError('NOT_FOUND', 'No valid recipient address was provided for the incident report', 'gmail');
    }

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        // Resend honours this key, so a retried step cannot send the report twice.
        'Idempotency-Key': input.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: recipients, subject: input.subject, html: input.html, text: input.text }),
      signal: AbortSignal.timeout(20_000),
    });

    if (res.status === 401 || res.status === 403) throw new ProviderError('AUTH', 'Resend rejected the API key', 'gmail');
    if (res.status === 429) throw new ProviderError('RATE_LIMIT', 'Resend rate limit exceeded', 'gmail');
    if (res.status === 422) {
      const detail = await res.text().catch(() => '');
      throw new ProviderError('PERMISSION', `Resend refused the message: ${detail.slice(0, 200)}`, 'gmail');
    }
    if (!res.ok) throw new ProviderError('UNAVAILABLE', `Resend returned ${res.status}`, 'gmail');

    const body = (await res.json().catch(() => ({}))) as { id?: string };
    const result = { id: body.id ?? 'unknown', accepted: recipients };
    this.sent.set(input.idempotencyKey, result);
    return result;
  }
}

const OUTBOX = path.join(
  process.env.RESCUE_WORKSPACE_DIR ?? (process.env.VERCEL ? '/tmp/rescue-workspace' : path.join(process.env.RESCUE_ROOT ?? process.cwd(), '.rescue-workspace')),
  'outbox',
);

/**
 * No credentials: the report is rendered and written to disk rather than delivered.
 * It is a real artefact you can open — it is simply not sent, and says so.
 */
export class FileOutboxProvider implements GmailProvider {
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
      detail: `No email is delivered. The rendered report is written to ${OUTBOX} so it can be inspected. Set RESEND_API_KEY and RESCUE_MAIL_FROM to send for real.`,
      configuredVia: ['RESEND_API_KEY', 'RESCUE_MAIL_FROM', 'RESCUE_REPORT_TO'],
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
      `<!-- SIMULATED: not delivered -->\n<!-- To: ${input.to.join(', ') || '(no recipient given)'} -->\n<!-- Subject: ${input.subject} -->\n${input.html}`,
      'utf8',
    );
    const result = { id: `sim_${this.counter}`, accepted: input.to, preview: file };
    this.sent.set(input.idempotencyKey, result);
    return result;
  }
}
