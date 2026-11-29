<script lang="ts">
  import { onMount } from 'svelte';
  import type { DateIssueGroup } from '@gallery/shared';
  import { api } from '$lib/api/client';
  import { formatCount } from '$lib/format';

  // Photos dated in the future = the camera clock was wrong. Per folder +
  // camera: take the file time, or set the right date for the first photo
  // (every photo moves by the same amount, so the order stays).
  let groups = $state<DateIssueGroup[]>([]);
  let loaded = $state(false);
  let error = $state('');
  let note = $state('');
  let busy = $state('');
  let picks = $state<Record<string, string>>({});

  const keyOf = (group: DateIssueGroup) => `${group.folderId}|${group.camera ?? ''}`;

  function when(iso: string): string {
    return new Date(iso).toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  /** ISO → value for <input type="datetime-local"> in local time. */
  function localInput(iso: string): string {
    const date = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  async function load() {
    try {
      groups = (await api.getDateIssues()).groups;
      picks = Object.fromEntries(groups.map((group) => [keyOf(group), picks[keyOf(group)] ?? localInput(group.fileFirst)]));
    } catch (cause) {
      console.error('dates failed', cause);
      error = 'Could not load photos with wrong dates.';
    } finally {
      loaded = true;
    }
  }

  onMount(load);

  async function fix(group: DateIssueGroup, mode: 'file' | 'set') {
    const key = keyOf(group);
    if (busy) return;
    let date: string | undefined;
    if (mode === 'set') {
      const value = picks[key];
      const parsed = value ? new Date(value) : null;
      if (!parsed || Number.isNaN(parsed.getTime())) {
        error = 'Pick a date and time first.';
        return;
      }
      date = parsed.toISOString();
    }
    busy = key;
    error = '';
    try {
      const result = await api.fixDates({ folderId: group.folderId, camera: group.camera, mode, ...(date ? { date } : {}) });
      note = `${formatCount(result.fixed)} photos in ${group.path} fixed.`;
      window.setTimeout(() => (note = ''), 4000);
      await load();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not fix the dates.';
    } finally {
      busy = '';
    }
  }
</script>

<svelte:head>
  <title>Wrong dates · JohorStudio admin</title>
</svelte:head>

<header class="head">
  <h1>Wrong dates</h1>
  <span>Photos dated in the future — the camera clock was wrong. Fix each folder + camera once; rescans keep your fix.</span>
</header>

{#if error}<p class="error" role="alert">{error}</p>{/if}
{#if note}<p class="note" role="status">{note}</p>{/if}

{#if !loaded}
  <p class="muted" aria-busy="true">Loading…</p>
{:else if groups.length === 0}
  <p class="muted">No photos with a future date. 👍</p>
{:else}
  <ul class="list">
    {#each groups as group (keyOf(group))}
      {@const key = keyOf(group)}
      <li class="row">
        <div class="info">
          <strong>{group.path}</strong>
          <span class="meta">{group.camera ?? 'Unknown camera'} · {formatCount(group.count)} photos</span>
          <span class="meta">Camera says: <b>{when(group.first)}</b>{group.first !== group.last ? ` → ${when(group.last)}` : ''}</span>
          <span class="meta">File time: <b>{when(group.fileFirst)}</b>{group.fileFirst !== group.fileLast ? ` → ${when(group.fileLast)}` : ''}</span>
        </div>
        <div class="actions">
          <button type="button" class="ghost" disabled={busy !== ''} onclick={() => fix(group, 'file')}>Use file time</button>
          <span class="or">or</span>
          <label class="set">
            <span>First photo was taken at</span>
            <input type="datetime-local" bind:value={picks[key]} />
          </label>
          <button type="button" class="dark" disabled={busy !== ''} onclick={() => fix(group, 'set')}>
            {busy === key ? 'Saving…' : 'Set date'}
          </button>
        </div>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .head {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  h1 {
    font-size: 30px;
    font-weight: 700;
    font-stretch: 85%;
  }

  .head span,
  .muted {
    font-size: 14px;
    color: var(--steel);
  }

  .error,
  .note {
    margin: 0;
    padding: 10px 12px;
    border-radius: 6px;
    font-size: 14px;
  }

  .error {
    background: #f8e3e1;
    color: #8a2a24;
  }

  .note {
    background: var(--teal-soft);
    color: var(--teal-ink);
  }

  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    background: #fff;
    border: 1px solid var(--mist);
    border-radius: 6px;
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 16px;
    justify-content: space-between;
    padding: 14px 16px;
    border-top: 1px solid #eef1f1;
  }

  .row:first-child {
    border-top: 0;
  }

  .info {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    flex: 1 1 280px;
  }

  .info strong {
    font-size: 15px;
    word-break: break-word;
  }

  .meta {
    font-size: 13px;
    color: var(--steel);
  }

  .meta b {
    color: var(--graphite);
    font-weight: 600;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 8px;
  }

  .or {
    font-size: 13px;
    color: var(--steel);
    padding-bottom: 10px;
  }

  .set {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--steel);
  }

  .set input {
    height: 38px;
    border: 1px solid #c4ccce;
    border-radius: 6px;
    padding: 0 8px;
    font-size: 14px;
    color: var(--graphite);
  }

  .ghost,
  .dark {
    height: 38px;
    padding: 0 12px;
    border-radius: 6px;
    font-size: 13px;
  }

  .ghost {
    border: 1px solid #c4ccce;
    background: #fff;
    color: var(--graphite);
  }

  .dark {
    border: 0;
    background: var(--teal-ink);
    color: #fff;
    font-weight: 600;
  }
</style>
