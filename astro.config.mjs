// @ts-check
import { defineConfig } from 'astro/config'
import mdx from '@astrojs/mdx'
import vue from '@astrojs/vue'
import tailwindcss from '@tailwindcss/vite'

// The editor package's theme carries a Google Fonts @import; the house
// rule is self-hosted fonts only, so strip that import at build time.
function stripExternalFontImports() {
  return {
    name: 'strip-external-font-imports',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('.css') || !code.includes('fonts.googleapis.com')) return null
      return {
        code: code.replace(
          /@import\s+url\((['"])https:\/\/fonts\.googleapis\.com[^)]*\)\s*;?/g,
          '',
        ),
        map: null,
      }
    },
  }
}

export default defineConfig({
  site: 'https://www.oimlsmart.org',
  base: '/studio',
  output: 'static',
  integrations: [mdx(), vue()],
  vite: {
    plugins: [stripExternalFontImports(), tailwindcss()],
    resolve: { dedupe: ['vue'] },
  },
})
