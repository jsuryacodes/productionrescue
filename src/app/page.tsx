'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AuditEvent, Evidence, IncidentState } from '@/core/types';
import { AGENT_META, PHASE_ORDER, PHASE_PLAIN } from './meta';
import { conclusion, displayName, narrateAll, type Beat } from './narrate';

/**
 * The command center.
 *
 * Everything rendered here comes from the incident record the backend produced. There are no
 * simulated progress bars and no optimistic states: if this page shows a fix as applied, a git
 * commit exists; if it shows verification as passed, a second agent ran the suite. Where the
 * system could not do something for real, the page says so rather than hiding it.
 */

type RunStatus = 'IDLE' | 'STARTING' | 'INTAKE' | 'RUNNING' | 'FINISHED' | 'NO_INCIDENT' | 'ERROR';
type IntakeProgress = { stage: string; message: string; detail?: string };
type Integration = { provider: string; mode: string; detail: string; configuredVia: string[]; ready: boolean };
type Scenario = { id: string; name: string; description: string; exercises: string[] };
type Snapshot = {
  id: string;
  kind: 'live' | 'scenario';
  target: string;
  status: RunStatus;
  error?: string;
  refusal?: { reason: string; detail?: string };
  intake: IntakeProgress[];
  state: IncidentState | null;
};

const SIGNALS = [
  { id: 'auto', label: 'Find it for me', hint: 'Run the tests; if they pass, read the open bug reports' },
  { id: 'tests', label: 'A failing test', hint: 'Only investigate what the test suite proves is broken' },
  { id: 'issues', label: 'A reported bug', hint: 'Investigate the newest open issue that looks like a defect' },
] as const;

export default function CommandCenter() {
  const [repo, setRepo] = useState('');
  const [signal, setSignal] = useState<'auto' | 'tests' | 'issues'>('auto');
  const [email, setEmail] = useState('');
  const [pace, setPace] = useState(500);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [status, setStatus] = useState<RunStatus>('IDLE');
  const [error, setError] = useState<string | null>(null);
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [tab, setTab] = useState('story');
  const [follow, setFollow] = useState(true);
  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch('/api/health').then((r) => r.json()).then((d) => setIntegrations(d.integrations ?? [])).catch(() => undefined);
    fetch('/api/scenarios').then((r) => r.json()).then((d) => setScenarios(d.scenarios ?? [])).catch(() => undefined);
  }, []);

  const subscribe = useCallback((id: string) => {
    const source = new EventSource(`/api/incidents/${id}/stream`);
    source.onmessage = (event) => {
      const payload = JSON.parse(event.data) as Snapshot;
      setSnapshot(payload);
      setStatus(payload.status);
      if (payload.error) setError(payload.error);
    };
    source.onerror = () => source.close();
  }, []);

  const start = useCallback(
    async (body: Record<string, unknown>) => {
      setStatus('STARTING');
      setError(null);
      setSnapshot(null);
      try {
        const res = await fetch('/api/incidents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, stepDelayMs: pace, reportTo: email }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? 'Could not start the investigation.');
        subscribe(data.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setStatus('ERROR');
      }
    },
    [pace, email, subscribe],
  );

  const state = snapshot?.state ?? null;
  const beats = useMemo(() => (state ? narrateAll(state) : []), [state?.audit.length, state?.id]);

  useEffect(() => {
    if (follow && feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [beats.length, follow]);

  const busy = status === 'STARTING' || status === 'INTAKE' || status === 'RUNNING';

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden />
          <div>
            <div className="brand-mark">Production Rescue</div>
            <div className="brand-sub">An autonomous engineering team for production incidents</div>
          </div>
        </div>
        {snapshot && (
          <div className="controls">
            <span className="target-chip" title={snapshot.target}>{snapshot.target}</span>
            <label className="toggle">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> follow
            </label>
            <button className="btn" onClick={() => { setSnapshot(null); setStatus('IDLE'); setError(null); }} disabled={busy}>
              New investigation
            </button>
          </div>
        )}
      </header>

      {error && <div className="banner bad">{error}</div>}

      {!snapshot ? (
        <Landing
          repo={repo} setRepo={setRepo}
          signal={signal} setSignal={setSignal}
          email={email} setEmail={setEmail}
          pace={pace} setPace={setPace}
          busy={busy}
          integrations={integrations}
          scenarios={scenarios}
          onStart={start}
        />
      ) : !state ? (
        <IntakeView snapshot={snapshot} onReset={() => { setSnapshot(null); setStatus('IDLE'); }} />
      ) : (
        <>
          <IncidentHeader state={state} status={status} kind={snapshot.kind} />
          <Conclusion state={state} status={status} />
          <PhaseRail state={state} />

          <div className="main">
            <aside className="col col-agents">
              <div className="panel-head">
                Who is working<span className="count">{Object.values(state.agents).filter((a) => a.invocations > 0).length} of {AGENT_META.length}</span>
              </div>
              <div className="scroll">
                {AGENT_META.map((meta) => {
                  const live = state.agents[meta.id];
                  return (
                    <div key={meta.id} className={`agent ${live?.state ?? 'IDLE'}`}>
                      <div className="agent-top">
                        <span className={`agent-dot ${live?.state ?? 'IDLE'}`} />
                        <span className="agent-name">{meta.name}</span>
                      </div>
                      <div className="agent-plain">{meta.plain}</div>
                      {live?.state === 'WORKING' && live.currentTask && <div className="agent-task">{truncate(live.currentTask, 150)}</div>}
                      {live && live.invocations > 0 && (
                        <div className="agent-stats">{live.invocations} turn{live.invocations === 1 ? '' : 's'} · {live.findings} finding{live.findings === 1 ? '' : 's'}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            </aside>

            <section className="col col-feed">
              <div className="panel-head">
                What is happening<span className="count">{state.steps} decisions</span>
              </div>
              <div className="scroll" ref={feedRef}>
                {beats.length === 0 && <div className="empty">Waiting for the first finding…</div>}
                {beats.map((beat) => <BeatRow key={beat.seq} beat={beat} />)}
                {status === 'RUNNING' && <div className="thinking"><span className="pulse" />working…</div>}
              </div>
            </section>

            <section className="col col-detail">
              <div className="tabs">
                <Tab id="story" tab={tab} set={setTab} label="Reasoning" n={state.plannerLog.length} />
                <Tab id="evidence" tab={tab} set={setTab} label="Evidence" n={state.evidence.length} />
                <Tab id="guardian" tab={tab} set={setTab} label="Guardian" n={state.actions.flatMap((a) => a.guardianDecisions).length} />
                <Tab id="fix" tab={tab} set={setTab} label="The fix" n={state.remediation.files.length} />
                <Tab id="checks" tab={tab} set={setTab} label="Checks" n={state.verification.checks.length} />
                <Tab id="chat" tab={tab} set={setTab} label="Agent chat" n={state.messages.length} />
                <Tab id="audit" tab={tab} set={setTab} label="Audit" n={state.audit.length} />
              </div>
              <div className="scroll">
                {tab === 'story' && <ReasoningPanel state={state} />}
                {tab === 'evidence' && <EvidencePanel state={state} />}
                {tab === 'guardian' && <GuardianPanel state={state} />}
                {tab === 'fix' && <FixPanel state={state} />}
                {tab === 'checks' && <ChecksPanel state={state} />}
                {tab === 'chat' && <ChatPanel state={state} />}
                {tab === 'audit' && <AuditPanel state={state} />}
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}

// ───────────────────────────── landing ─────────────────────────────

function Landing(props: {
  repo: string; setRepo: (v: string) => void;
  signal: 'auto' | 'tests' | 'issues'; setSignal: (v: 'auto' | 'tests' | 'issues') => void;
  email: string; setEmail: (v: string) => void;
  pace: number; setPace: (v: number) => void;
  busy: boolean;
  integrations: Integration[];
  scenarios: Scenario[];
  onStart: (body: Record<string, unknown>) => void;
}) {
  const valid = /^(https?:\/\/(www\.)?github\.com\/)?[\w.-]+\/[\w.-]+\/?$/.test(props.repo.trim());
  return (
    <main className="landing">
      <section className="hero">
        <h1>Point it at a repository. Watch it work the incident.</h1>
        <p className="lede">
          Eleven specialist agents investigate a real problem in real code: they gather evidence, argue about what it
          means, ask an independent Guardian for permission before touching anything, write the fix, and then refuse
          to call it fixed until a different agent has proved it.
        </p>

        <form
          className="starter"
          onSubmit={(e) => { e.preventDefault(); if (valid && !props.busy) props.onStart({ repo: props.repo.trim(), signal: props.signal }); }}
        >
          <label htmlFor="repo">Public GitHub repository</label>
          <div className="starter-row">
            <input
              id="repo" name="repo" autoComplete="off" spellCheck={false}
              placeholder="https://github.com/owner/name"
              value={props.repo}
              onChange={(e) => props.setRepo(e.target.value)}
              disabled={props.busy}
            />
            <button className="btn btn-primary" disabled={!valid || props.busy}>
              {props.busy ? 'Working…' : 'Investigate'}
            </button>
          </div>

          <fieldset className="signal-choice">
            <legend>What should count as the incident?</legend>
            {SIGNALS.map((s) => (
              <label key={s.id} className={props.signal === s.id ? 'chosen' : ''}>
                <input type="radio" name="signal" value={s.id} checked={props.signal === s.id} onChange={() => props.setSignal(s.id)} disabled={props.busy} />
                <span className="signal-label">{s.label}</span>
                <span className="signal-hint">{s.hint}</span>
              </label>
            ))}
          </fieldset>

          <div className="starter-extras">
            <label>
              Email the final report to
              <input type="email" placeholder="you@example.com (optional)" value={props.email} onChange={(e) => props.setEmail(e.target.value)} disabled={props.busy} />
            </label>
            <label>
              Pace
              <select value={props.pace} onChange={(e) => props.setPace(Number(e.target.value))} disabled={props.busy}>
                <option value={0}>Full speed</option>
                <option value={500}>Slow enough to watch</option>
                <option value={1200}>Presentation pace</option>
              </select>
            </label>
          </div>
        </form>

        <p className="fineprint">
          Read-only until the Guardian says otherwise. Any code change is made on a new branch and opened as a
          <strong> draft pull request</strong> — never merged, never deployed.
        </p>
      </section>

      <section className="how">
        <h2>What is about to happen</h2>
        <ol className="steps">
          <li><strong>Find a real problem.</strong> Clone the repository, run its own test suite, and — if that passes — read its open bug reports. If nothing is actually broken, it says so instead of inventing something.</li>
          <li><strong>Investigate.</strong> Read the failing code, the commit history, and who else depends on it. Propose several competing explanations, not one.</li>
          <li><strong>Prove the cause.</strong> Gather the specific evidence that tells those explanations apart, and discard the ones that do not survive it.</li>
          <li><strong>Ask permission.</strong> An independent Guardian re-checks everything and can refuse — being confident is not the same as being allowed.</li>
          <li><strong>Fix and verify.</strong> Edit real files, run real tests, then have a <em>different</em> agent prove the new test genuinely fails on the old code.</li>
          <li><strong>Report honestly.</strong> Update the tracker, post to Slack, email the summary — including everything that is still unproven.</li>
        </ol>
      </section>

      <section className="status-strip">
        <h2>Connected systems</h2>
        <p className="muted">Anything without credentials runs on built-in sample data and is labelled as such — never presented as live.</p>
        <div className="integration-grid">
          {props.integrations.map((i) => (
            <div className={`integration-card ${i.mode}`} key={i.provider}>
              <div className="integration-head">
                <span className={`dot ${i.mode}`} />
                <strong>{i.provider === 'runtime' ? 'code workspace' : i.provider}</strong>
                <span className="mode-tag">{i.mode === 'REAL' ? 'live' : i.mode === 'SIMULATED' ? 'sample data' : i.mode.toLowerCase()}</span>
              </div>
              <p>{i.detail}</p>
              {i.mode !== 'REAL' && <code className="env-hint">set {i.configuredVia[0]}</code>}
            </div>
          ))}
        </div>
      </section>

      {props.scenarios.length > 0 && (
        <section className="status-strip">
          <h2>Or run a built-in scenario</h2>
          <p className="muted">Reproducible incidents that need no network — used to demonstrate specific behaviours such as a Guardian refusal or a total integration outage.</p>
          <div className="scenario-grid">
            {props.scenarios.map((s) => (
              <button key={s.id} className="scenario-card" disabled={props.busy} onClick={() => props.onStart({ scenario: s.id })}>
                <strong>{s.name}</strong>
                <span>{s.description}</span>
                <span className="scenario-tags">{s.exercises.slice(0, 2).map((e) => <em key={e}>{e}</em>)}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}

// ───────────────────────────── intake ─────────────────────────────

const INTAKE_LABEL: Record<string, string> = {
  resolving: 'Looking up the repository',
  cloning: 'Downloading the code',
  detecting: 'Working out how to run its tests',
  installing: 'Installing its dependencies',
  testing: 'Running its test suite',
  'reading-issues': 'Reading its open bug reports',
  ready: 'Opening the incident',
};

function IntakeView({ snapshot, onReset }: { snapshot: Snapshot; onReset: () => void }) {
  const done = snapshot.status === 'NO_INCIDENT' || snapshot.status === 'ERROR';
  return (
    <main className="intake">
      <h1>{done ? (snapshot.status === 'NO_INCIDENT' ? 'No incident found' : 'Could not start') : `Looking for a real problem in ${snapshot.target}`}</h1>
      <ol className="intake-steps">
        {snapshot.intake.map((step, i) => {
          const isLast = i === snapshot.intake.length - 1;
          return (
            <li key={i} className={isLast && !done ? 'active' : 'done'}>
              <span className="intake-tick">{isLast && !done ? <span className="pulse" /> : '✓'}</span>
              <div>
                <strong>{INTAKE_LABEL[step.stage] ?? step.message}</strong>
                <span>{step.message}</span>
                {step.detail && <em>{step.detail}</em>}
              </div>
            </li>
          );
        })}
      </ol>

      {snapshot.refusal && (
        <div className={`banner ${snapshot.status === 'NO_INCIDENT' ? 'warn' : 'bad'}`}>
          <strong>{snapshot.refusal.reason}</strong>
          {snapshot.refusal.detail && <p>{snapshot.refusal.detail}</p>}
        </div>
      )}

      {done && <button className="btn btn-primary" onClick={onReset}>Try another repository</button>}
    </main>
  );
}

// ───────────────────────────── header ─────────────────────────────

function IncidentHeader({ state, status, kind }: { state: IncidentState; status: RunStatus; kind: string }) {
  return (
    <div className="incident-head">
      <div className="incident-identity">
        <div className="badge-row">
          <span className={`badge b-${state.severity.toLowerCase()}`}>{state.severity}</span>
          <span className="badge b-info">{PHASE_PLAIN[state.phase] ?? state.phase}</span>
          {status === 'RUNNING' && <span className="badge b-live"><span className="pulse" />live</span>}
          {kind === 'scenario' && <span className="badge b-dim">built-in scenario</span>}
        </div>
        <h1>{state.title}</h1>
        <div className="incident-meta">
          {state.signal.source}:{state.signal.externalId} · {state.affectedSystems.join(', ') || 'scope under investigation'}
        </div>
      </div>
      <div className="headline-stats">
        <Stat label="Evidence" value={String(state.evidence.filter((e) => e.kind === 'FACT').length)} sub="verified facts" />
        <Stat label="Explanations" value={`${state.hypotheses.filter((h) => h.status === 'REFUTED').length} ruled out`} sub={`of ${state.hypotheses.length}`} />
        <Stat label="Tool calls" value={String(state.toolExecutions.length)} sub={`${state.toolExecutions.filter((t) => !t.ok).length} failed`} />
        <Stat
          label="Permission"
          value={state.actions.flatMap((a) => a.guardianDecisions).map((d) => (d.verdict === 'APPROVE' ? '✓' : d.verdict === 'REJECT' ? '✗' : '?')).join(' ') || '—'}
          sub="guardian decisions"
        />
      </div>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

function Conclusion({ state, status }: { state: IncidentState; status: RunStatus }) {
  if (status === 'RUNNING' || status === 'INTAKE') return null;
  const c = conclusion(state);
  const pr = state.remediation.pr;
  return (
    <div className={`conclusion ${c.tone}`}>
      <div className="conclusion-main">
        <h2>{c.headline}</h2>
        <p>{c.body}</p>
        {c.caveats.length > 0 && (
          <div className="caveats">
            <strong>Not yet true:</strong>
            <ul>{c.caveats.map((x) => <li key={x}>{x}</li>)}</ul>
          </div>
        )}
      </div>
      {pr && pr.mode === 'REAL' && (
        <a className="btn btn-primary pr-cta" href={pr.url} target="_blank" rel="noopener noreferrer">
          Review pull request #{pr.number} ↗
        </a>
      )}
    </div>
  );
}

function PhaseRail({ state }: { state: IncidentState }) {
  const reached = new Set(state.audit.filter((e) => e.type === 'PHASE_CHANGED').map((e) => String(e.data?.to)));
  const current = PHASE_ORDER.indexOf(state.phase);
  return (
    <div className="phases">
      {PHASE_ORDER.map((phase, i) => {
        const isCurrent = state.phase === phase;
        const isDone = !isCurrent && (reached.has(phase) || (current > -1 && i < current));
        return (
          <div key={phase} className={`phase ${isCurrent ? 'active' : isDone ? 'done' : ''}`} title={PHASE_PLAIN[phase]}>
            {phase.replace(/_/g, ' ').toLowerCase()}
          </div>
        );
      })}
    </div>
  );
}

// ───────────────────────────── feed ─────────────────────────────

function BeatRow({ beat }: { beat: Beat }) {
  return (
    <div className={`beat ${beat.tone}`}>
      <div className="beat-head">
        <span className="beat-actor">{beat.actor}</span>
        <span className="beat-time">{beat.at.slice(11, 19)}</span>
      </div>
      <div className="beat-text">{beat.text}</div>
      {beat.detail && <div className="beat-detail">{beat.detail}</div>}
    </div>
  );
}

// ───────────────────────────── panels ─────────────────────────────

function Tab({ id, tab, set, label, n }: { id: string; tab: string; set: (v: string) => void; label: string; n: number }) {
  return (
    <button className={`tab ${tab === id ? 'active' : ''}`} onClick={() => set(id)}>
      {label}<span className="n">{n}</span>
    </button>
  );
}

function ReasoningPanel({ state }: { state: IncidentState }) {
  if (state.plannerLog.length === 0) return <div className="empty">No decisions yet.</div>;
  return (
    <>
      <div className="panel-note">
        Nobody wrote the order these agents run in. At every step the system lists what is currently unresolved,
        scores each option, and takes the highest. Change the evidence and the next step changes.
      </div>
      {[...state.plannerLog].reverse().map((p) => (
        <div className="card" key={p.step}>
          <div className="card-title">
            <span className="step-n">step {p.step}</span>
            <span className="step-agent">{p.agent ? displayName(p.agent) : 'stop'}</span>
            <span className="badge b-dim">{p.source === 'llm' ? 'model-chosen' : 'rule-based'}</span>
          </div>
          <div className="card-sub">{p.reason}</div>
          {p.considered && p.considered.length > 1 && (
            <details className="considered">
              <summary>{p.considered.length} options were on the table</summary>
              {p.considered.map((c, i) => (
                <div key={i} className={i === 0 ? 'chosen' : ''}>
                  <span className="score">{c.score}</span> {displayName(c.agent)} — {c.why}
                </div>
              ))}
            </details>
          )}
        </div>
      ))}
    </>
  );
}

function EvidencePanel({ state }: { state: IncidentState }) {
  if (state.evidence.length === 0) return <div className="empty">No evidence gathered yet.</div>;
  return (
    <>
      <div className="panel-note">
        Every claim is labelled. <strong>Fact</strong> means something was observed. <strong>Inference</strong> means
        it was concluded and could still be wrong. Nothing moves from one to the other without new evidence.
      </div>
      {[...state.evidence].reverse().map((e: Evidence) => (
        <div className="card" key={e.id}>
          <div className="card-title">
            <span className={`kind k-${e.kind}`}>{e.kind.toLowerCase()}</span>
            <span className={`badge ${e.mode === 'REAL' ? 'b-ok' : e.mode === 'FAILED' ? 'b-bad' : 'b-dim'}`}>
              {e.mode === 'REAL' ? 'observed live' : e.mode.toLowerCase()}
            </span>
          </div>
          <div className="card-sub pre">{e.claim}</div>
          <div className="card-meta">
            {displayName(e.producedBy)} · {e.source}/{e.sourceType} · confidence {e.confidence.toFixed(2)}
            {e.ref ? ` · ${truncate(e.ref, 60)}` : ''}
          </div>
          {e.disputedBy?.length ? (
            <div className="card-meta bad">disputed by {e.disputedBy.map((d) => displayName(d.agent)).join(', ')}: {e.disputedBy[0]!.reason}</div>
          ) : null}
        </div>
      ))}
    </>
  );
}

function GuardianPanel({ state }: { state: IncidentState }) {
  const rows = state.actions.flatMap((a) => a.guardianDecisions.map((d) => ({ action: a, decision: d })));
  return (
    <>
      <div className="panel-note">
        The Guardian is deliberately separate. It re-derives everything from the record rather than reading the
        engineer&apos;s conclusions, and it can refuse a change whose author is completely certain.
        <strong> Being confident is not the same as being allowed.</strong>
      </div>
      {rows.length === 0 ? (
        <div className="empty">Nothing has needed permission yet.</div>
      ) : (
        rows.map(({ action, decision }) => (
          <div className="card" key={decision.id}>
            <div className={`gd ${decision.verdict}`}>
              <div className="card-title">
                <span className={`badge ${decision.verdict === 'APPROVE' ? 'b-ok' : decision.verdict === 'REJECT' ? 'b-bad' : 'b-warn'}`}>
                  {decision.verdict === 'APPROVE' ? 'permission granted' : decision.verdict === 'REJECT' ? 'refused' : 'more evidence needed'}
                </span>
                <span className="badge b-dim">{action.actionClass.replace(/_/g, ' ').toLowerCase()}</span>
              </div>
              <div className="card-sub"><strong>{action.title}</strong></div>
              <dl className="kv">
                <dt>guardian&apos;s own risk</dt><dd>{decision.independentRisk.level} — {decision.independentRisk.blastRadius}</dd>
                <dt>proposer said</dt><dd className="dim">{action.risk.level} — {action.risk.blastRadius}</dd>
                <dt>reversible</dt><dd>{decision.independentRisk.reversible ? 'yes' : 'no'}</dd>
                <dt>evidence re-read</dt><dd>{decision.reviewed.evidenceIds.length} records, independently</dd>
              </dl>
              <ul className="reasons">{decision.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
              {decision.requiredEvidence.length > 0 && (
                <div className="required">
                  <strong>Required before this can proceed</strong>
                  {decision.requiredEvidence.map((r, i) => (
                    <div key={i}>○ {r.description} <span className="dim">→ {displayName(r.assignTo)}</span></div>
                  ))}
                </div>
              )}
              {decision.reviewed.unsupportedClaims.length > 0 && (
                <div className="card-meta bad">Claims the record does not support: {decision.reviewed.unsupportedClaims.join(' · ')}</div>
              )}
            </div>
          </div>
        ))
      )}
    </>
  );
}

function FixPanel({ state }: { state: IncidentState }) {
  const r = state.remediation;
  return (
    <>
      <div className="card">
        <div className="card-title">
          <span className={`badge ${r.status === 'PR_OPEN' || r.status === 'APPLIED' ? 'b-ok' : r.status === 'FAILED' ? 'b-bad' : 'b-dim'}`}>
            {r.status.replace(/_/g, ' ').toLowerCase()}
          </span>
          <span className="mono dim">{r.repo ?? '—'}</span>
        </div>
        <dl className="kv">
          <dt>branch</dt><dd className="mono">{r.branch ?? 'none yet'}</dd>
          <dt>commit</dt><dd className="mono">{r.commitSha?.slice(0, 12) ?? '—'}</dd>
          <dt>pull request</dt>
          <dd>
            {r.pr ? (
              <>
                {r.pr.mode === 'REAL' ? (
                  <a href={r.pr.url} target="_blank" rel="noopener noreferrer">#{r.pr.number} on GitHub ↗</a>
                ) : (
                  <span>#{r.pr.number}</span>
                )}
                {r.pr.draft ? ' (draft)' : ''}
                {r.pr.mode !== 'REAL' && <div className="warn small">recorded locally — this does not exist on GitHub</div>}
              </>
            ) : (
              'none'
            )}
          </dd>
        </dl>
      </div>

      {r.tests.length > 0 && (
        <div className="card">
          <div className="card-title">Test runs</div>
          {r.tests.map((t) => (
            <div className="check" key={t.id}>
              <span className={`check-icon ${t.passed ? 'pass' : 'fail'}`}>{t.passed ? '✓' : '✗'}</span>
              <div>
                <div className="check-name mono">{t.command}</div>
                <div className="check-detail">
                  {t.total - t.failed} of {t.total} passed · {(t.durationMs / 1000).toFixed(1)}s · run by {displayName(t.runBy)}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {r.files.length === 0 ? (
        <div className="empty">No files have been changed.</div>
      ) : (
        r.files.map((f) => (
          <div className="card" key={f.path}>
            <div className="card-title">
              <span className="mono">{f.path}</span>
              <span className="mono dim"><span className="ok">+{f.additions}</span> <span className="bad">−{f.deletions}</span></span>
            </div>
            {f.diff && <Diff text={f.diff} />}
          </div>
        ))
      )}
    </>
  );
}

function Diff({ text }: { text: string }) {
  return (
    <pre className="diff">
      {text.split('\n').slice(0, 200).map((line, i) => (
        <div
          key={i}
          className={
            line.startsWith('+') && !line.startsWith('+++')
              ? 'add'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'del'
                : line.startsWith('@@')
                  ? 'hunk'
                  : /^(diff |index |--- |\+\+\+ )/.test(line)
                    ? 'meta'
                    : undefined
          }
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}

function ChecksPanel({ state }: { state: IncidentState }) {
  const v = state.verification;
  return (
    <>
      <div className="panel-note">
        Verification is done by a <strong>different agent</strong> than the one that wrote the fix. The check that
        matters most is the second one: it runs the brand-new test against the <em>old</em> code. If the test passes
        there too, it never caught the bug, and verification fails.
      </div>
      <div className="card">
        <div className="card-title">
          <span className={`badge ${v.status === 'PASSED' ? 'b-ok' : v.status === 'FAILED' ? 'b-bad' : 'b-dim'}`}>
            {v.status.replace(/_/g, ' ').toLowerCase()}
          </span>
          {v.verifiedBy && <span className={`badge ${v.independent ? 'b-ok' : 'b-bad'}`}>{v.independent ? 'independent' : 'NOT independent'}</span>}
        </div>
        <dl className="kv">
          <dt>fix written by</dt><dd>{v.remediatedBy ? displayName(v.remediatedBy) : '—'}</dd>
          <dt>checked by</dt><dd>{v.verifiedBy ? displayName(v.verifiedBy) : '—'}</dd>
        </dl>
      </div>
      {v.checks.length === 0 ? (
        <div className="empty">Verification has not run.</div>
      ) : (
        <div className="card">
          {v.checks.map((c) => (
            <div className="check" key={c.id}>
              <span className={`check-icon ${c.passed === null ? 'none' : c.passed ? 'pass' : 'fail'}`}>
                {c.passed === null ? '∅' : c.passed ? '✓' : '✗'}
              </span>
              <div>
                <div className="check-name">{c.name}</div>
                <div className="check-detail">{c.detail}</div>
                <div className="card-meta">{c.description}</div>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function ChatPanel({ state }: { state: IncidentState }) {
  if (state.messages.length === 0) return <div className="empty">No messages yet.</div>;
  const slackLive = state.integrations.find((i) => i.provider === 'slack')?.mode === 'REAL';
  return (
    <>
      <div className="panel-note">
        {slackLive
          ? 'These messages are being delivered to your Slack workspace as they are sent.'
          : 'This is the agents’ actual conversation. Connect Slack and it is delivered to a real channel as well.'}
      </div>
      {state.messages.map((m) => (
        <div className="msg" key={m.id}>
          <div className="msg-head">
            <span className="msg-from">{displayName(m.from)}</span>
            <span className="msg-to">→ {m.to === 'ALL' ? 'everyone' : displayName(m.to)}</span>
            <span className={`msg-type ${m.type}`}>{m.type.replace(/_/g, ' ').toLowerCase()}</span>
            {m.resolved && <span className="badge b-ok">answered</span>}
          </div>
          <div className="msg-subject">{m.subject}</div>
          <div className="msg-body">{m.body}</div>
          {m.slack?.mode === 'FAILED' && <div className="msg-slack bad">Slack delivery failed</div>}
        </div>
      ))}
    </>
  );
}

const HOT = new Set([
  'GUARDIAN_DECISION', 'AUTHORIZATION_DENIED', 'ACTION_EXECUTED', 'ACTION_FAILED',
  'INCIDENT_CLOSED', 'ESCALATED', 'AGENT_FAILED', 'EVIDENCE_DISPUTED',
]);

function AuditPanel({ state }: { state: IncidentState }) {
  return (
    <>
      <div className="panel-note">Every decision, tool call, retry and permission check, in order. Nothing is omitted.</div>
      {state.audit.map((e: AuditEvent) => (
        <div className={`audit-row ${HOT.has(e.type) ? 'hot' : ''}`} key={e.seq} title={e.summary}>
          <span className="audit-seq">{e.seq}</span>
          <span className="audit-type">{e.type.replace(/_/g, ' ').toLowerCase()}</span>
          <span className="audit-summary">{e.summary}</span>
        </div>
      ))}
    </>
  );
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}
