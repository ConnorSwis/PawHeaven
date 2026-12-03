import type { SupabaseClient, User } from '@supabase/supabase-js';

export type AccountDeletion =
  | { ok: true }
  | { ok: false; reason: 'failed'; step: 'photos' | 'newsletter' | 'account' };

const REMOVE_BATCH = 100;

/**
 * Permanently deletes a member's own account and the personal data that Supabase would not remove
 * by itself. Rows tied to the account (visits, applications, saved animals and searches, volunteer
 * sign-ups, profile, lost-pet searches) go with it because their foreign keys cascade. Two things
 * do not cascade and are removed here first:
 *   - lost-pet photos, which live in Storage rather than in a table;
 *   - newsletter subscriber rows, which keep a plain email address and only lose their link.
 * Donation records are deliberately left alone: they are the shelter's financial records and carry
 * no link to an account. Every step is safe to repeat, so a failed attempt can simply be retried.
 *
 * Takes the server-side administration client and the lost-pet bucket name so it stays free of
 * Worker bindings and can be tested on its own.
 */
export async function deleteMemberAccount(admin: SupabaseClient, bucket: string, user: Pick<User, 'id' | 'email'>): Promise<AccountDeletion> {
  const fail = (step: 'photos' | 'newsletter' | 'account', error: { message: string }): AccountDeletion => {
    console.error(JSON.stringify({ operation: `account.delete.${step}`, userId: user.id, error: error.message }));
    return { ok: false, reason: 'failed', step };
  };

  // Lost-pet photos: paths recorded on the member's searches, plus anything else in their own folder.
  const folder = `${user.id}/`;
  const paths = new Set<string>();
  const { data: searches, error: searchError } = await admin.from('lost_pet_searches').select('photo_paths').eq('member_id', user.id);
  if (searchError) return fail('photos', searchError);
  for (const row of searches ?? []) {
    for (const path of (row as { photo_paths: string[] | null }).photo_paths ?? []) if (path.startsWith(folder)) paths.add(path);
  }
  const { data: listed, error: listError } = await admin.storage.from(bucket).list(user.id, { limit: 1000 });
  if (listError) return fail('photos', listError);
  for (const file of listed ?? []) if (file.name) paths.add(`${folder}${file.name}`);
  const all = [...paths];
  for (let start = 0; start < all.length; start += REMOVE_BATCH) {
    const { error } = await admin.storage.from(bucket).remove(all.slice(start, start + REMOVE_BATCH));
    if (error) return fail('photos', error);
  }

  // Newsletter: the row tied to this account, and any sign-up made with the same address.
  const { error: linkedError } = await admin.from('email_subscribers').delete().eq('member_id', user.id);
  if (linkedError) return fail('newsletter', linkedError);
  const email = user.email?.trim().toLowerCase();
  if (email) {
    const { error: emailError } = await admin.from('email_subscribers').delete().eq('email', email);
    if (emailError) return fail('newsletter', emailError);
  }

  const { error: accountError } = await admin.auth.admin.deleteUser(user.id, false);
  if (accountError) return fail('account', accountError);
  console.info(JSON.stringify({ operation: 'account.delete', userId: user.id, photosRemoved: all.length }));
  return { ok: true };
}
