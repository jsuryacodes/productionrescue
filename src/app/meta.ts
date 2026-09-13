import type { IncidentPhase } from '@/core/types';

/**
 * Client-safe agent roster. Names and plain-English descriptions only — no server imports.
 *
 * `plain` is written for somebody who has never seen this system and does not work in
 * software. It is the text the command center shows first, because a demo where the audience
 * cannot tell what is happening is a demo that failed regardless of what the backend did.
 */
export const AGENT_META = [
  {
    id: 'incident-commander',
    name: 'Incident Commander',
    role: 'Incident lifecycle',
    plain: 'Runs the response. Decides how serious this is, who investigates first, and when the incident can actually be closed.',
  },
  {
    id: 'sentry-investigator',
    name: 'Signal Investigator',
    role: 'Production evidence',
    plain: 'Establishes what is actually going wrong — the error, how often, how many people it hits, and when it started.',
  },
  {
    id: 'github-investigator',
    name: 'Code Investigator',
    role: 'Code & history correlation',
    plain: 'Reads the repository. Works out which change is responsible, and — crucially — whether the broken line is older than the release everyone is blaming.',
  },
  {
    id: 'dependency-investigator',
    name: 'Dependency Investigator',
    role: 'Blast radius & contracts',
    plain: 'Answers "who else depends on this?" before anything is changed. A one-line fix is not small if four other places rely on the old behaviour.',
  },
  {
    id: 'root-cause-analyst',
    name: 'Root Cause Analyst',
    role: 'Hypothesis & root cause',
    plain: 'Writes down several competing explanations, says what evidence would tell them apart, and refuses to pick one until the evidence actually does.',
  },
  {
    id: 'remediation-engineer',
    name: 'Remediation Engineer',
    role: 'The fix',
    plain: 'Writes the actual code change and a test that proves it. Never touches a file without permission, and reverts if the tests fail.',
  },
  {
    id: 'verification-engineer',
    name: 'Verification Engineer',
    role: 'Independent verification',
    plain: 'Checks the fix from scratch rather than taking anyone’s word for it — including proving the new test genuinely fails on the old code.',
  },
  {
    id: 'security-reviewer',
    name: 'Security Reviewer',
    role: 'Security review',
    plain: 'Reads the proposed change for anything dangerous: leaked keys, deleted safety checks, silently swallowed errors.',
  },
  {
    id: 'guardian',
    name: 'Guardian',
    role: 'Authorization & safety',
    plain: 'The independent gate. Re-checks everything itself and can refuse permission — even when the engineer is completely certain. Being confident is not the same as being allowed.',
  },
  {
    id: 'linear-coordinator',
    name: 'Work Tracker',
    role: 'System of record',
    plain: 'Keeps the ticket honest, so the written record matches what was actually proven.',
  },
  {
    id: 'comms-agent',
    name: 'Communications',
    role: 'Status & reporting',
    plain: 'Tells people what happened — and refuses to call an incident fixed until it has been proven fixed.',
  },
] as const;

export type AgentMeta = (typeof AGENT_META)[number];

/** Display order for the phase rail. The system may move between these in any order. */
export const PHASE_ORDER: IncidentPhase[] = [
  'TRIAGE',
  'INVESTIGATION',
  'HYPOTHESIS',
  'REMEDIATION_DESIGN',
  'GUARDIAN_REVIEW',
  'REMEDIATION',
  'VERIFICATION',
  'COMMUNICATION',
  'CLOSED',
];

/** What each phase means, in one line, for the audience rather than the operator. */
export const PHASE_PLAIN: Record<string, string> = {
  TRIAGE: 'Working out how bad this is and who should look at it',
  INVESTIGATION: 'Gathering evidence from the error reports and the code',
  HYPOTHESIS: 'Proposing competing explanations and testing them against evidence',
  REMEDIATION_DESIGN: 'Designing a fix for the cause that was actually confirmed',
  GUARDIAN_REVIEW: 'An independent check deciding whether the fix is allowed to happen',
  REMEDIATION: 'Editing real code on a branch and running the real test suite',
  VERIFICATION: 'A different agent independently proving the fix works',
  COMMUNICATION: 'Updating the ticket and telling people what happened',
  CLOSED: 'Finished — with an honest statement of what is and is not proven',
  BLOCKED: 'Stopped and handed to a human',
  ESCALATED: 'Handed to a human',
};
