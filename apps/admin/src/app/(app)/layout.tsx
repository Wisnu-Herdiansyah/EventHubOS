import { cookies } from 'next/headers';
import type { ReactNode } from 'react';
import { logoutAction } from '../actions/auth';
import { AppShell } from '@/components/shell/app-shell';
import { api, newIdempotencyKey } from '@/lib/api';
import type { components } from '@/lib/api-types';
import { LegalUpdate } from '@/components/legal-forms';
import { navOrganization, type NavOrganization } from '@/lib/navigation';
import { SIDEBAR_COOKIE, parseSidebar } from '@/lib/preferences';
import { readSessionToken } from '@/lib/session';

type LegalDocument = components['schemas']['LegalDocument'];

async function signedInContext(): Promise<{
  email: string;
  orgs: NavOrganization[];
  platform: boolean;
  /** Versions this Owner still has to accept, and the current pair to accept (ADR-0075). */
  legal: { pending: LegalDocument[]; current: LegalDocument[] };
} | null> {
  if (!(await readSessionToken())) return null;
  try {
    const client = await api();
    const [me, orgs, platform] = await Promise.all([
      client.GET('/v1/me'),
      client.GET('/v1/me/organizations'),
      client.GET('/v1/platform/me'),
    ]);
    if (!me.response.ok || !me.data) return null;
    const pending = me.data.legalPending;
    const current =
      pending.length > 0 ? ((await client.GET('/v1/legal/documents')).data?.data ?? []) : [];
    return {
      legal: { pending, current },
      email: me.data.email,
      orgs: orgs.response.ok && orgs.data ? orgs.data.data.map(navOrganization) : [],
      // EventHub staff see the Platform link (ADR-0045).
      platform: platform.data?.staff === true,
    };
  } catch {
    return null;
  }
}

/**
 * Signed-in pages. When the session is missing or no longer accepted the page itself redirects
 * to sign in; until then the content renders without the shell, so nothing about the account
 * is shown.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const ctx = await signedInContext();
  if (!ctx) {
    return (
      <main id="main" className="content" tabIndex={-1}>
        {children}
      </main>
    );
  }
  const sidebar = parseSidebar((await cookies()).get(SIDEBAR_COOKIE)?.value);
  return (
    <AppShell
      email={ctx.email}
      organizations={ctx.orgs}
      platform={ctx.platform}
      sidebar={sidebar}
      logout={logoutAction}
    >
      {ctx.legal.pending.length > 0 && ctx.legal.current.length > 0 ? (
        <LegalUpdate
          documents={ctx.legal.pending}
          current={ctx.legal.current}
          idempotencyKey={newIdempotencyKey()}
        />
      ) : (
        children
      )}
    </AppShell>
  );
}
