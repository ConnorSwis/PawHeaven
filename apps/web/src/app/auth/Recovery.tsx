import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { passwordProblem, type FieldErrors, type ForgotPasswordInput, type ForgotPasswordResponse, type ResetPasswordInput, type ResetPasswordResponse } from '@pawheaven/contracts';
import { ApiRequestError, api } from '../../lib/fetch';
import { Providers } from '../../lib/providers';
import { Button, ButtonLink, ErrorSummary, Field, Input, Notice, Skeleton, TextLink } from '../../ui';
import { PasswordInput, PasswordRules, Shell, ShowPassword, requestMessage } from './AuthPage';
import { readNext, withNext } from './next';
import { readRecoveryLink, type RecoveryLink } from './recovery-link';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isTimeout = (error: unknown) => error instanceof DOMException && error.name === 'TimeoutError';

/** Moves focus to a result that replaced the form, so it is read out and not missed. */
function useResultFocus(shown: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!shown) return;
    // The form was taller than what replaced it, so start again from the page heading.
    window.scrollTo({ top: 0 });
    ref.current?.focus({ preventScroll: true });
  }, [shown]);
  return ref;
}

function ForgotPasswordForm() {
  const [next, setNext] = useState('/me');
  useEffect(() => setNext(readNext()), []);
  const [email, setEmail] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [summary, setSummary] = useState<string[]>([]);
  const [summaryTitle, setSummaryTitle] = useState('Please fix the following');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState('');
  const emailRef = useRef<HTMLInputElement>(null);
  const sentRef = useResultFocus(sent);

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    if (busy) return;
    const cleanEmail = email.trim();
    const problem = !cleanEmail ? 'Enter your email address.' : EMAIL_PATTERN.test(cleanEmail) ? '' : 'Enter an email address like name@example.com.';
    setFieldError(problem);
    if (problem) {
      setSummaryTitle('Please fix the following');
      setSummary([problem]);
      emailRef.current?.focus();
      return;
    }
    setSummary([]);
    setBusy(true);
    try {
      const result = await api<ForgotPasswordResponse>('/auth/forgot-password', { method: 'POST', json: { email: cleanEmail } satisfies ForgotPasswordInput, signal: AbortSignal.timeout(15_000) });
      setSent(result.message);
    } catch (error) {
      setSummaryTitle('We could not send the link');
      setSummary([isTimeout(error) ? 'Sending is taking too long. Check your connection and try again.' : requestMessage(error, 'send the reset link')]);
    } finally {
      setBusy(false);
    }
  }

  const aside = { heading: 'It happens', text: 'We will email you a link so you can choose a new password and get back to your visits and applications.' };

  if (sent) {
    return (
      <Shell title="Check your inbox" intro="Open the email from us to choose a new password." aside={aside}>
        <div ref={sentRef} tabIndex={-1} className="grid gap-4 focus:outline-none">
          <Notice tone="success" title="Request received.">
            {sent} If it does not arrive in a few minutes, check your spam folder.
          </Notice>
          <ButtonLink variant="primary" href={withNext('/login', next)}>Back to log in</ButtonLink>
          <Button variant="ghost" onClick={() => setSent('')}>Try a different address</Button>
        </div>
      </Shell>
    );
  }

  return (
    <Shell title="Forgot your password?" intro="Enter the email address you use for PawHeaven and we will send you a link to choose a new password." aside={aside}>
      <form onSubmit={submit} noValidate className="grid gap-5">
        <ErrorSummary errors={summary} title={summaryTitle} />
        <Field label="Email address" error={fieldError || undefined}>
          {(a) => <Input {...a} ref={emailRef} type="email" name="email" autoComplete="email" autoCapitalize="none" spellCheck={false} inputMode="email" maxLength={254} value={email} onChange={(e) => { setEmail(e.target.value); setFieldError(''); setSummary([]); }} />}
        </Field>
        <Button type="submit" variant="primary" disabled={busy} className="w-full">{busy ? 'Sending…' : 'Email me a reset link'}</Button>
        <p role="status" className="sr-only">{busy ? 'Sending the reset link' : ''}</p>
      </form>
      <p className="mt-6 text-base text-stone-800">Remembered it? <TextLink href={withNext('/login', next)}>Log in</TextLink></p>
    </Shell>
  );
}

type Stage = 'checking' | 'ready' | 'expired' | 'missing' | 'staff' | 'done';

function ResetPasswordForm() {
  const [stage, setStage] = useState<Stage>('checking');
  const link = useRef<RecoveryLink | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [summary, setSummary] = useState<string[]>([]);
  const [summaryTitle, setSummaryTitle] = useState('Please fix the following');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [signedOutEverywhere, setSignedOutEverywhere] = useState(true);
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const resultRef = useResultFocus(stage !== 'checking' && stage !== 'ready' && stage);

  useEffect(() => {
    function read() {
      const found = readRecoveryLink(window.location.hash);
      // Keep the one-time session out of the address bar and browser history.
      if (window.location.hash) window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      link.current = found;
      setStage(found.kind);
    }
    if (!link.current) read();
    // A second email link pasted into this tab changes only the fragment, which does not reload the page.
    const onHashChange = () => { if (window.location.hash) read(); };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const clear = (field: string) => { setSummary([]); setFieldErrors((current) => ({ ...current, [field]: '' })); };

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    const current = link.current;
    if (busy || current?.kind !== 'ready') return;
    const problems: FieldErrors = {};
    if (!password) problems.password = 'Choose a new password.';
    else if (passwordProblem(password)) problems.password = passwordProblem(password) ?? '';
    if (!confirm) problems.confirm = 'Type your new password again to confirm it.';
    else if (confirm !== password) problems.confirm = 'The two passwords do not match.';
    setFieldErrors(problems);
    if (Object.keys(problems).length) {
      setSummaryTitle('Please fix the following');
      setSummary(Object.values(problems));
      (problems.password ? passwordRef : confirmRef).current?.focus();
      return;
    }
    setSummary([]);
    setBusy(true);
    try {
      const result = await api<ResetPasswordResponse>('/auth/reset-password', { method: 'POST', json: { accessToken: current.accessToken, refreshToken: current.refreshToken, password } satisfies ResetPasswordInput, signal: AbortSignal.timeout(15_000) });
      link.current = null;
      setSignedOutEverywhere(result.signedOutEverywhere);
      setStage('done');
      window.dispatchEvent(new CustomEvent('pawheaven:authchange', { detail: { signedIn: false } }));
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) setStage('expired');
      else if (error instanceof ApiRequestError && error.status === 403) { setMessage(error.message); setStage('staff'); }
      else {
        if (error instanceof ApiRequestError && error.fieldErrors) setFieldErrors(error.fieldErrors);
        setSummaryTitle('We could not change your password');
        setSummary([isTimeout(error) ? 'Saving is taking too long. Check your connection and try again.' : requestMessage(error, 'change your password')]);
      }
    } finally {
      setBusy(false);
    }
  }

  const aside = { heading: 'Nearly back', text: 'Choose a new password, then log in to pick up where you left off.' };

  if (stage === 'done') {
    return (
      <Shell title="Password changed" intro="Your new password is ready to use." aside={aside}>
        <div ref={resultRef} tabIndex={-1} className="grid gap-4 focus:outline-none">
          <Notice tone="success" title="Your password is changed.">
            {signedOutEverywhere ? 'We signed you out on every device. Log in with your new password.' : 'Log in with your new password. We could not sign out your other devices, so if someone else may be using your account, please contact the shelter.'}
          </Notice>
          <ButtonLink variant="primary" href="/login">Go to log in</ButtonLink>
        </div>
      </Shell>
    );
  }

  if (stage === 'expired' || stage === 'missing' || stage === 'staff') {
    const copy = {
      expired: { title: 'This link no longer works', notice: 'It has expired or was already used.', text: 'Reset links work once and only for a short time. Ask for a new one and open the newest email.' },
      missing: { title: 'Reset your password', notice: 'Open this page from your reset email.', text: 'We need the link from that email to know it is you. If you cannot find it, ask for a new one.' },
      staff: { title: 'Staff password reset', notice: 'This is a staff account.', text: message },
    }[stage];
    return (
      <Shell title={copy.title} intro={stage === 'staff' ? 'Your password has not changed.' : 'Your password has not changed. You can ask for a new link.'} aside={aside}>
        <div ref={resultRef} tabIndex={-1} className="grid gap-4 focus:outline-none">
          <Notice tone="warning" title={copy.notice}>{copy.text}</Notice>
          {stage !== 'staff' && <ButtonLink variant="primary" href="/forgot-password">Send me a new link</ButtonLink>}
          <ButtonLink variant={stage === 'staff' ? 'primary' : 'ghost'} href="/login">Back to log in</ButtonLink>
        </div>
      </Shell>
    );
  }

  return (
    <Shell title="Choose a new password" intro="Make it one you have not used here before." aside={aside}>
      {stage === 'checking' ? (
        <div role="status" className="grid gap-4"><span className="sr-only">Checking your link</span><Skeleton className="h-32" /><Skeleton className="h-11" /><Skeleton className="h-11" /></div>
      ) : (
        <form onSubmit={submit} noValidate className="grid gap-5">
          <ErrorSummary errors={summary} title={summaryTitle} />
          <PasswordRules value={password} id="password-rules" />
          <div>
            <Field label="New password" error={fieldErrors.password || undefined}>
              {(a) => <PasswordInput {...a} aria-describedby={[a['aria-describedby'], 'password-rules'].filter(Boolean).join(' ')} ref={passwordRef} show={show} name="new-password" autoComplete="new-password" value={password} onChange={(e) => { setPassword(e.target.value); clear('password'); }} />}
            </Field>
            <ShowPassword show={show} onToggle={() => setShow((value) => !value)} label="Show passwords" />
          </div>
          <Field label="Type the new password again" error={fieldErrors.confirm || undefined}>
            {(a) => <PasswordInput {...a} ref={confirmRef} show={show} name="confirm-password" autoComplete="new-password" value={confirm} onChange={(e) => { setConfirm(e.target.value); clear('confirm'); }} />}
          </Field>
          <Button type="submit" variant="primary" disabled={busy} className="w-full">{busy ? 'Saving…' : 'Save new password'}</Button>
          <p role="status" className="sr-only">{busy ? 'Saving your new password' : ''}</p>
        </form>
      )}
    </Shell>
  );
}

export const ForgotPasswordPage = () => <Providers><ForgotPasswordForm /></Providers>;
export const ResetPasswordPage = () => <Providers><ResetPasswordForm /></Providers>;
