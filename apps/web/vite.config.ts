import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The daemon serves the built files. Its content policy forbids inline scripts and data URLs for code.
export default defineConfig({ plugins: [react()], build: { assetsInlineLimit: 0, modulePreload: { polyfill: false } } })
