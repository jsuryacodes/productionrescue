import type { Agent } from '@/core/context';
import type { AgentId } from '@/core/types';
import { commsAgent } from './comms-agent';
import { dependencyInvestigator } from './dependency-investigator';
import { githubInvestigator } from './github-investigator';
import { guardian } from './guardian';
import { incidentCommander } from './incident-commander';
import { linearCoordinator } from './linear-coordinator';
import { remediationEngineer } from './remediation-engineer';
import { rootCauseAnalyst } from './root-cause-analyst';
import { securityReviewer } from './security-reviewer';
import { sentryInvestigator } from './sentry-investigator';
import { verificationEngineer } from './verification-engineer';

export const AGENTS: Agent[] = [
  incidentCommander,
  sentryInvestigator,
  githubInvestigator,
  dependencyInvestigator,
  rootCauseAnalyst,
  remediationEngineer,
  verificationEngineer,
  securityReviewer,
  guardian,
  linearCoordinator,
  commsAgent,
];

export const AGENT_REGISTRY = new Map<AgentId, Agent>(AGENTS.map((a) => [a.id, a]));

export function getAgent(id: AgentId): Agent {
  const agent = AGENT_REGISTRY.get(id);
  if (!agent) throw new Error(`Unknown agent: ${id}`);
  return agent;
}

export {
  commsAgent,
  dependencyInvestigator,
  githubInvestigator,
  guardian,
  incidentCommander,
  linearCoordinator,
  remediationEngineer,
  rootCauseAnalyst,
  securityReviewer,
  sentryInvestigator,
  verificationEngineer,
};
