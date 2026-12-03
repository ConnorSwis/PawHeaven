/**
 * Reads the address Supabase sends a member back to from a password reset email. A good link carries a
 * one-time session in the fragment; a stale or used one carries an error there instead.
 */
export type RecoveryLink =
  | { kind: 'ready'; accessToken: string; refreshToken: string }
  | { kind: 'expired' }
  | { kind: 'missing' };

export function readRecoveryLink(hash: string): RecoveryLink {
  const values = new URLSearchParams(hash.replace(/^#/, ''));
  if (values.get('error') || values.get('error_code')) return { kind: 'expired' };
  const accessToken = values.get('access_token');
  const refreshToken = values.get('refresh_token');
  const type = values.get('type');
  if (!accessToken || !refreshToken || (type && type !== 'recovery')) return { kind: 'missing' };
  return { kind: 'ready', accessToken, refreshToken };
}
