import type { NextConfig } from 'next';

const config: NextConfig = {
  // The orchestrator spawns real git/test processes and reads the local target repo.
  // Keep it on the Node.js runtime; never bundle the demo target repo.
  outputFileTracingRoot: process.cwd(),
  // demo-target is fixture *source* the scenarios materialise at runtime, so it must ship.
  // .rescue-workspace is generated output and must not.
  outputFileTracingIncludes: { '/api/**': ['./demo-target/**'] },
  outputFileTracingExcludes: { '*': ['./.rescue-workspace/**'] },
  eslint: { ignoreDuringBuilds: true },
};

export default config;
