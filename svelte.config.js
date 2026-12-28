import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('svelte/compiler').Config} */
const config = {
  // Lets <script lang="ts"> and other preprocessed blocks in .svelte
  // files go through Vite's own pipeline.
  preprocess: vitePreprocess(),
};

export default config;
