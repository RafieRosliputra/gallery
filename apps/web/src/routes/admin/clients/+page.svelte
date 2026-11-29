<script lang="ts">
  import { base } from '$app/paths';
  import { onMount } from 'svelte';
  import type { AdminClient } from '$lib/api/models';
  import { api } from '$lib/api/client';
  import { copyText } from '$lib/clipboard';
  import { formatCount } from '$lib/format';

  let clients = $state<AdminClient[]>([]);
  let error = $state('');
  let copied = $state('');
  let adding = $state(false);
  let newName = $state('');
  let newSlug = $state('');
  let createError = $state('');
  let creating = $state(false);
  let loaded = $state(false);

  onMount(async () => {
    try {
      clients = await api.getAdminClients();
    } catch (cause) {
      console.error('clients failed', cause);
      error = 'Could not load clients.';
    } finally {
      loaded = true;
    }
  });

  function absolute(path: string): string {
    return `${window.location.origin}${path}`;
  }

  async function copy(label: string, path: string) {
    const ok = await copyText(absolute(path));
    copied = ok ? label : `Could not copy ${label}`;
    window.setTimeout(() => (copied = ''), 2500);
  }

  function slugify(value: string): string {
    return value
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
  }

  function onName() {
    if (!newSlug) newSlug = slugify(newName);
  }

  async function removeClient(client: AdminClient) {
    const albums = client.albums.length;
    const ok = window.confirm(
      `Delete client "${client.name}"?\n\n` +
        (albums > 0 ? `Their ${albums} album(s) will be deleted too and all their /s/... links will stop working.\n` : '') +
        'Photos in the folders are NOT deleted.'
    );
    if (!ok) return;
    try {
      await api.deleteClient(client.id);
      clients = clients.filter((candidate) => candidate.id !== client.id);
      copied = `Client ${client.name} deleted.`;
    } catch (cause) {
      copied = cause instanceof Error ? `Delete failed: ${cause.message}` : 'Delete failed.';
    }
    window.setTimeout(() => (copied = ''), 3000);
  }

  async function createClient(event: SubmitEvent) {
    event.preventDefault();
    if (creating) return;
    createError = '';
    if (!newName.trim() || newSlug.length < 3) {
      createError = 'Name and link (3–60 characters) are required.';
      return;
    }
    creating = true;
    try {
      const response = await api.createClient({ name: newName.trim(), slug: newSlug.trim() });
      clients = [...clients, response.client];
      adding = false;
      newName = '';
      newSlug = '';
      copied = 'Client created.';
      window.setTimeout(() => (copied = ''), 2500);
    } catch (cause) {
      createError = cause instanceof Error ? cause.message : 'Could not create the client.';
    } finally {
      creating = false;
    }
  }
</script>

<svelte:head>
  <title>Clients · JohorStudio admin</title>
</svelte:head>

<header class="head">
  <div class="titles">
    <h1>Clients</h1>
    <span>Click a client to see and manage their albums. “Copy link” copies the portal link to send to the client.</span>
  </div>
  <button type="button" class="new" aria-expanded={adding} onclick={() => (adding = !adding)}>+ New client</button>
</header>

{#if error}<p class="error" role="alert">{error}</p>{/if}

{#if adding}
  <form class="create" onsubmit={createClient}>
    <label>Client name<input type="text" bind:value={newName} oninput={onName} placeholder="Sekolah Rendah Islam Ibnu Nafis" /></label>
    <label>Portal link
      <span class="slug"><span>johorstudio.com/s/</span><input type="text" bind:value={newSlug} placeholder="sriin" /></span>
    </label>
    {#if createError}<span class="create-error" role="alert">{createError}</span>{/if}
    <div class="create-actions">
      <button type="button" class="ghost" onclick={() => (adding = false)}>Cancel</button>
      <button type="submit" class="dark" disabled={creating}>{creating ? 'Saving…' : 'Save client'}</button>
    </div>
  </form>
{/if}
{#if copied}<p class="toast" role="status">{copied}</p>{/if}

{#if clients.length > 0}
  <ul class="list">
    {#each clients as client (client.id)}
      <li class="row">
        <a class="name" href={`${base}/admin/clients/${client.id}`}>
          <strong>{client.name}</strong>
          <span class="meta">/s/<em>{client.slug}</em> · {client.albumCount} {client.albumCount === 1 ? 'album' : 'albums'} · {formatCount(client.assetCount)} photos</span>
        </a>
        <div class="row-actions">
          <button type="button" class="dark" onclick={() => copy(`Link for ${client.name}`, `/s/${client.slug}`)}>Copy link</button>
          <button type="button" class="ghost danger" aria-label={`Delete ${client.name}`} onclick={() => removeClient(client)}>Delete</button>
        </div>
      </li>
    {/each}
  </ul>
{:else if !loaded}<p class="loading" aria-busy="true">Loading clients…</p>
{:else if !error}<p class="loading">No clients yet. Press “+ New client” to start.</p>{/if}

<style>
  .danger {
    color: #8a2a24 !important;
    border-color: #e3b4af !important;
  }

  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }

  .titles {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  h1 {
    font-size: 30px;
    font-weight: 700;
    font-stretch: 85%;
  }

  .titles span {
    font-size: 14px;
    color: var(--steel);
  }

  .new {
    height: 44px;
    padding: 0 18px;
    border: 0;
    border-radius: 6px;
    background: var(--teal-ink);
    color: #fff;
    font-size: 15px;
    font-weight: 600;
  }

  .create {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 12px;
    padding: 16px;
    background: #fff;
    border: 1px solid var(--mist);
    border-radius: 6px;
  }

  .create label {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 14px;
    font-weight: 600;
    flex: 1 1 220px;
  }

  .create input {
    height: 44px;
    border: 1px solid #c4ccce;
    border-radius: 6px;
    padding: 0 12px;
    font-size: 15px;
    font-weight: 400;
    background: #fff;
  }

  .slug {
    display: flex;
    align-items: center;
    border: 1px solid #c4ccce;
    border-radius: 6px;
    height: 44px;
    overflow: hidden;
    font-weight: 400;
  }

  .slug > span {
    padding: 0 8px;
    background: var(--mist);
    color: var(--steel);
    font-size: 13px;
    height: 100%;
    display: flex;
    align-items: center;
    flex: none;
  }

  .slug input {
    border: 0;
    flex: 1;
    min-width: 0;
    height: 100%;
    padding: 0 8px;
  }

  .create-actions {
    display: flex;
    gap: 8px;
    margin-left: auto;
  }

  .create-error {
    flex: 1 1 100%;
    color: #8a2a24;
    font-size: 13px;
  }

  .error,
  .toast {
    margin: 0;
    padding: 10px 12px;
    border-radius: 6px;
    font-size: 14px;
  }

  .error {
    background: #f8e3e1;
    color: #8a2a24;
  }

  .toast {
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
    overflow: hidden;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px;
    border-top: 1px solid #eef1f1;
  }

  .row:first-child {
    border-top: 0;
  }

  .row:hover {
    background: #fafbfb;
  }

  .name {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    color: var(--graphite);
    text-decoration: none;
  }

  .name strong {
    font-size: 16px;
  }

  .name:hover strong {
    color: var(--teal-ink);
    text-decoration: underline;
  }

  .meta {
    font-size: 13px;
    color: var(--steel);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta em {
    font-style: normal;
    color: var(--teal-ink);
    font-weight: 600;
  }

  .row-actions {
    display: flex;
    gap: 6px;
    flex: none;
  }

  .ghost,
  .dark {
    height: 38px;
    padding: 0 12px;
    border-radius: 6px;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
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

  .loading {
    color: var(--steel);
    font-size: 14px;
  }
</style>
