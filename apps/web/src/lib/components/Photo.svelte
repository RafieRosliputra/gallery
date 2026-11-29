<script lang="ts">
  import { thumbHashToDataURL } from 'thumbhash';
  import type { Asset } from '$lib/api/models';

  let {
    asset,
    mode = 'thumb',
    theme = 'dark',
    alt = '',
    eager = false
  }: {
    asset: Asset;
    mode?: 'thumb' | 'preview';
    theme?: 'light' | 'dark';
    alt?: string;
    eager?: boolean;
  } = $props();

  let loaded = $state(false);
  let failed = $state(false);
  // Old photos get their thumbnail made when first opened: retry a few times
  // while the server makes it (about a minute in all), then give up quietly.
  const RETRY_DELAYS_MS = [4000, 6000, 8000, 12000, 15000, 20000];
  let attempt = $state(0);
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const baseSrc = $derived(mode === 'preview' ? asset.previewUrl : asset.thumbUrl);
  const src = $derived(attempt === 0 ? baseSrc : `${baseSrc}${baseSrc.includes('?') ? '&' : '?'}r=${attempt}`);

  $effect(() => {
    void baseSrc;
    return () => clearTimeout(retryTimer);
  });

  function onError() {
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      failed = true;
      return;
    }
    retryTimer = setTimeout(() => (attempt += 1), delay);
  }

  const placeholder = $derived.by(() => {
    if (!asset.thumbhash) return null;
    try {
      const binary = atob(asset.thumbhash);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return thumbHashToDataURL(bytes);
    } catch {
      return null;
    }
  });

  const fallback = $derived.by(() => {
    let hash = 0;
    for (let i = 0; i < asset.id.length; i += 1) hash = (hash * 31 + asset.id.charCodeAt(i)) % 360;
    const lightness = theme === 'light' ? 78 : 34;
    const saturation = theme === 'light' ? 7 : 9;
    return `hsl(${hash} ${saturation}% ${lightness}%)`;
  });
</script>

<div class="photo" style:background={fallback}>
  {#if placeholder}
    <img class="placeholder" src={placeholder} alt="" aria-hidden="true" draggable="false" />
  {/if}
  {#if !failed}
    <img
      class="image"
      class:loaded
      src={src}
      {alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      draggable="false"
      onload={() => (loaded = true)}
      onerror={onError}
    />
  {/if}
</div>

<style>
  .photo {
    position: absolute;
    inset: 0;
    overflow: hidden;
  }

  .placeholder,
  .image {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .placeholder {
    filter: blur(10px);
    transform: scale(1.08);
  }

  .image {
    opacity: 0;
    transition: opacity 240ms ease;
  }

  .image.loaded {
    opacity: 1;
  }
</style>
