<script lang="ts">
  import { base } from '$app/paths';
  import { page } from '$app/state';
  import { goto, replaceState } from '$app/navigation';
  import { onMount, tick } from 'svelte';
  import { api, ApiError } from '$lib/api/client';
  import { loginGate, safeNext } from '$lib/routing/guards';
  import Logo from '$lib/components/Logo.svelte';

  type Mode = 'login' | 'forgot' | 'sent' | 'reset';

  let mode = $state<Mode>('login');
  let resetToken = '';
  let email = $state('');
  let confirm = $state('');
  let notice = $state('');
  let username = $state('rafi');
  let password = $state('');
  let busy = $state(false);
  let error = $state('');
  let checking = $state(true);

  const next = $derived(safeNext(page.url.searchParams.get('next')));

  const title = $derived(mode === 'login' ? 'Admin sign in' : mode === 'reset' ? 'Set a new password' : 'Reset password');

  function show(target: Mode) {
    mode = target;
    error = '';
    notice = '';
    password = '';
    confirm = '';
  }

  function openResetLink(): boolean {
    const token = /^#reset=([A-Za-z0-9_-]+)$/.exec(window.location.hash)?.[1];
    if (!token) return false;
    resetToken = token;
    show('reset');
    // Keep the one-time token out of history and screenshots.
    replaceState(page.url.pathname + page.url.search, {});
    return true;
  }

  onMount(async () => {
    // The router is ready only after the first tick.
    await tick();
    if (openResetLink()) {
      checking = false;
      return;
    }
    try {
      await api.getSession();
      if (loginGate('yes') === 'admin') await goto(next, { replaceState: true });
    } catch {
      // 401 is the expected state; network errors also leave the form usable.
    } finally {
      checking = false;
    }
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    if (mode === 'reset' && password !== confirm) {
      error = 'Passwords do not match.';
      return;
    }
    busy = true;
    error = '';
    notice = '';
    try {
      if (mode === 'forgot') {
        await api.forgotPassword(email.trim());
        show('sent');
      } else if (mode === 'reset') {
        await api.resetPassword(resetToken, password);
        resetToken = '';
        show('login');
        notice = 'Password changed. Sign in with your new password.';
      } else {
        await api.login(username.trim(), password);
        await goto(next, { replaceState: true });
      }
    } catch (cause) {
      error = cause instanceof ApiError ? cause.message : 'Could not reach the server. Try again.';
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window onhashchange={openResetLink} />

<svelte:head>
  <title>{title} · JohorStudio</title>
</svelte:head>

<div class="login">
  <section class="intro" aria-label="JohorStudio">
    <Logo width={200} />
    <div class="swatches" aria-hidden="true">
      {#each ['#6f7b80', '#a99c8f', '#8f9aa0', '#b7c4bf', '#c9bfb4', '#7d8a8f', '#9fb0a8', '#b9aea2'] as color (color)}
        <span style:background={color}></span>
      {/each}
    </div>
    <p class="tagline">Studio gallery.<br />Every photo, one place.</p>
  </section>

  <section class="form-side">
    <form onsubmit={submit} novalidate>
      <div class="heading">
        <h1>{title}</h1>
        <p>johorstudio.com/s</p>
      </div>

      {#if notice}
        <p class="notice" role="status">{notice}</p>
      {/if}

      {#if mode === 'login'}
      <label>
        Username or email
        <input
          type="text"
          name="username"
          autocomplete="username"
          bind:value={username}
          disabled={busy || checking}
        />
      </label>

      <label>
        Password
        <input
          type="password"
          name="password"
          autocomplete="current-password"
          bind:value={password}
          disabled={busy || checking}
        />
      </label>
      {:else if mode === 'forgot'}
      <label>
        Admin email
        <input type="email" name="email" autocomplete="email" required bind:value={email} disabled={busy} />
      </label>
      {:else if mode === 'sent'}
      <p class="notice" role="status">
        If that is the admin email, a reset link is on its way. It works once and expires in 30 minutes. Check Spam too.
      </p>
      {:else}
      <label>
        New password
        <input type="password" name="new-password" autocomplete="new-password" minlength="8" bind:value={password} disabled={busy} />
      </label>

      <label>
        Repeat new password
        <input type="password" name="confirm-password" autocomplete="new-password" minlength="8" bind:value={confirm} disabled={busy} />
      </label>
      {/if}

      {#if error}
        <p class="error" role="alert">{error}</p>
      {/if}

      {#if mode !== 'sent'}
        <button type="submit" class="submit" disabled={busy || checking}>
          {#if mode === 'login'}{busy ? 'Signing in…' : 'Sign in'}
          {:else if mode === 'forgot'}{busy ? 'Sending…' : 'Send reset link'}
          {:else}{busy ? 'Saving…' : 'Save new password'}{/if}
        </button>
      {/if}
      {#if mode === 'login'}
        <button type="button" class="link" onclick={() => show('forgot')}>Forgot password?</button>
        <p class="hint">5 wrong tries = locked for 15 minutes.</p>
      {:else}
        {#if mode === 'reset'}
          <p class="hint">At least 8 characters. Saving signs out every device.</p>
          <button type="button" class="link" onclick={() => show('forgot')}>Request a new link</button>
        {/if}
        <button type="button" class="link" onclick={() => show('login')}>Back to sign in</button>
      {/if}
    </form>
  </section>
</div>

<style>
  .login {
    min-height: 100vh;
    display: flex;
    flex-wrap: wrap;
    font-family: inherit;
    color: var(--graphite);
    background: var(--graphite);
  }

  .intro {
    flex: 1 1 420px;
    min-height: 280px;
    padding: 56px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 32px;
    color: #fff;
  }

  .swatches {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
    max-width: 560px;
    width: 100%;
  }

  .swatches span {
    height: 120px;
    border-radius: 2px;
  }

  .tagline {
    font-size: 40px;
    font-weight: 700;
    font-stretch: 80%;
    line-height: 1.05;
    max-width: 520px;
  }

  .form-side {
    flex: 1 1 420px;
    background: var(--paper);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 48px 24px;
  }

  form {
    width: 100%;
    max-width: 380px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .heading {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  h1 {
    font-size: 30px;
    font-weight: 700;
    font-stretch: 85%;
    line-height: 1.1;
  }

  .heading p {
    font-size: 15px;
    color: var(--steel);
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 14px;
    font-weight: 600;
  }

  input {
    height: 46px;
    border: 1px solid #c4ccce;
    border-radius: 6px;
    padding: 0 14px;
    font-weight: 400;
    font-size: 15px;
    background: #fff;
    color: var(--graphite);
  }

  input:disabled {
    opacity: 0.65;
  }

  .submit {
    height: 48px;
    border: 0;
    border-radius: 6px;
    background: var(--teal-ink);
    color: #fff;
    font-weight: 600;
    font-size: 16px;
  }

  .submit:hover:not(:disabled) {
    background: #185b55;
  }

  .submit:disabled {
    opacity: 0.7;
  }

  .error {
    margin: 0;
    padding: 10px 12px;
    border-radius: 6px;
    background: #f8e3e1;
    color: #8a2a24;
    font-size: 14px;
  }

  .notice {
    margin: 0;
    padding: 10px 12px;
    border-radius: 6px;
    background: #dfeeea;
    color: #174c46;
    font-size: 14px;
  }

  .link {
    align-self: flex-start;
    min-height: 44px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--teal-ink);
    font-size: 14px;
    font-weight: 600;
    text-decoration: underline;
  }

  .hint {
    font-size: 13px;
    color: var(--steel);
  }

  @media (max-width: 560px) {
    .intro {
      padding: 28px 20px;
      min-height: 220px;
    }

    .swatches span {
      height: 64px;
    }

    .tagline {
      font-size: 30px;
    }

    .form-side {
      padding: 32px 20px 48px;
    }
  }
</style>
