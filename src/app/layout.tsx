import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Production Rescue — Incident Command Center',
  description: 'Autonomous multi-agent engineering rescue: investigate, diagnose, remediate under authorization, and verify independently.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
