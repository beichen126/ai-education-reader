#!/usr/bin/env node
// v1.3.1 release gate (Windows-first, not bash-only).
//   npm run test:release
// Orchestrates: typecheck -> test:all -> build -> critical E2E against a self-managed
// vite preview server, and ALWAYS tears the preview process tree down in a finally
// block — so a failure never leaves a stray 5299/5320 server behind (a regression the
// earlier agents introduced). Set RELEASE_PORT / RELEASE_HOST to move the server.
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { canBindPort, missingE2EScripts, resolveE2EList, resolveNodeInvocation, resolveNpmInvocation, shardE2EList } from './release-runner-utils.mjs'

const PORT = Number(process.env.RELEASE_PORT || 5320)
const HOST = process.env.RELEASE_HOST || '127.0.0.1'
const BASE = process.env.E2E_BASE || `http://${HOST}:${PORT}/ai-education-reader/`
const PREVIEW_ROOT = process.env.RELEASE_PREVIEW_ROOT || 'dist'
// Skip the unit/typecheck/build legs for a quick E2E-only iteration (RELEASE_SKIP_UNIT=1).
const SKIP_UNIT = process.env.RELEASE_SKIP_UNIT === '1'
const EXTRA_E2E = process.env.RELEASE_EXTRA_E2E === '1'

const CORE_E2E = [
  'e2e-youtube',
  'e2e-genui-vocabulary',
  'e2e-selection-speech',
  'e2e-web-images',
  'e2e-firecrawl-web',
  'e2e-pdf-ocr',
  'e2e-android-pdf',
  'e2e-background-chat',
  'e2e-chat-organization',
  'e2e-composer-typing',
  'e2e-composer-files',
  'e2e-context-cancellation',
  'e2e-genui-full',
  'e2e-genui-capacity',
  'e2e-genui-protocol',
  'e2e-genui-prompt-examples',
  'e2e-api-profiles',
  'e2e-deepseek-native',
  'e2e-branch-live-view',
  'e2e-responsive-surfaces',
  'e2e-token-usage',
  'e2e-copy-reasoning',
  'e2e-back-navigation',
  'e2e-math-actions',
  'e2e-webview-pdf-compat',
  'e2e-reading-position',
  'e2e-list-display-math',
  'e2e-markdown-table',
  'e2e-cross-turn-copy',
  'e2e-settings-tabs',
  'e2e-v300',
  'e2e-toc-thumbnails',
  'e2e-mobile-space',
  'e2e-v260',
  'e2e-v240',
  'e2e-artifacts',
  'e2e-document-reader',
  'e2e-document-context',
  'e2e-bookmark-range',
  'e2e-v210-range-control',
  'e2e-document-notes',
  'e2e-pdf-page-conversations',
  'e2e-ai-toc',
  'e2e-ai-toc-json-output',
  'e2e-ai-toc-parallel',
  'e2e-toc-review-mobile',
  'e2e-ai-toc-navigation',
  'e2e-mobile-history',
  'e2e-code-annotation',
  'e2e-branching',
  'e2e-prompt-context',
  'e2e-prompt-keyboard',
  'e2e-prompt-manager',
  'e2e-conversation-modes',
  'e2e-branch-prompt-timeline',
  'e2e-mobile-prompt-navigation',
  'e2e-product-guide',
  'e2e-continuous-scroll',
  'e2e-settings-navigation-lifecycle',
  'e2e-pdf-renderer-ownership',
  'e2e-sidebar-information-architecture',
  'e2e-sidebar-resize',
  'e2e-gallery-layout',
  'e2e-project-materials',
  'e2e-study-cards',
  'e2e-learning-center',
  'e2e-card-backlinks',
  'e2e-v201-regressions',
  'e2e-v202-message-state',
  'e2e-v202-rejection',
  'e2e-v203-note-read-safety',
  'e2e-v203-prompt-simplification',
  'e2e-v203-reader-navigation',
  'e2e-v203-context-preview',
  'e2e-v203-quick-follow-up-anchor',
  'e2e-protocol-overrides',
  'e2e-quick-follow-up',
  'e2e-branching-graph',
  'e2e-branch-stream',
  'e2e-branch-stop',
  'e2e-root-stop',
  'e2e-backup',
  'e2e-chapter-editor-gate',
  'e2e-chapter-delete-versions',
]
const OPTIONAL_E2E = [
  'e2e-opfs-storage',
  'e2e-theme',
  'e2e-native-toc',
  'e2e-ai-toc-calibration',
  'e2e-chapter-builder-v113',
  'e2e-custom-actions',
  'e2e-toc-review-layout',
]
// Approximate seconds for suites that took at least ten seconds on the Pages
// runners (run 44262934622). Short and newly added suites use the default.
const SUITE_SECONDS = {
  'e2e-project-materials': 25,
  'e2e-selection-speech': 10,
  'e2e-responsive-surfaces': 20,
  'e2e-reading-position': 37,
  'e2e-v300': 12,
  'e2e-artifacts': 16,
  'e2e-document-reader': 73,
  'e2e-document-context': 10,
  'e2e-bookmark-range': 25,
  'e2e-document-notes': 13,
  'e2e-ai-toc': 30,
  'e2e-toc-review-mobile': 11,
  'e2e-ai-toc-navigation': 33,
  'e2e-branching': 27,
  'e2e-prompt-manager': 18,
  'e2e-product-guide': 15,
  'e2e-continuous-scroll': 15,
  'e2e-pdf-renderer-ownership': 32,
  'e2e-study-cards': 69,
  'e2e-learning-center': 16,
  'e2e-card-backlinks': 13,
  'e2e-v201-regressions': 18,
  'e2e-branch-stream': 36,
  'e2e-chapter-delete-versions': 35,
}
const E2E = shardE2EList(
  resolveE2EList({ releaseE2E: process.env.RELEASE_E2E, extraE2E: EXTRA_E2E, core: CORE_E2E, optional: OPTIONAL_E2E }),
  process.env.RELEASE_SHARD_INDEX,
  process.env.RELEASE_SHARD_TOTAL,
  SUITE_SECONDS,
)

function run(cmd, args, opts = {}) {
  const invocation = cmd === 'npm'
    ? resolveNpmInvocation()
    : cmd === 'node' ? resolveNodeInvocation() : { command: cmd, prefixArgs: [] }
  const r = spawnSync(invocation.command, [...invocation.prefixArgs, ...args], {
    cwd: process.cwd(), stdio: opts.inherit ? 'inherit' : 'pipe', env: { ...process.env, ...(opts.env || {}) }, shell: false,
  })
  if (r.error) console.error('[release] child process error:', r.error.message)
  return r.status === 0
}

function startServer() {
  // --strictPort (Agent H, H6): if the port is already taken, vite preview FAILS instead of
  // silently moving to the next free port — so the E2E never tests a stale server that is not
  // the one the release gate just started (a previous 5299 leak would otherwise pass silently).
  // Start Vite directly instead of nesting npm inside the release npm process. This keeps the
  // detached process tree stable on Windows as well as POSIX runners.
  const viteBin = path.join(process.cwd(), 'node_modules', 'vite', 'bin', 'vite.js')
  const child = spawn(process.execPath, [viteBin, 'preview', '--port', String(PORT), '--host', HOST, '--strictPort', '--outDir', PREVIEW_ROOT], {
    cwd: process.cwd(), stdio: 'ignore', detached: true, shell: false,
  })
  child.unref()
  return child.pid
}

function stopServer(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      // Windows: kill the process tree (npm -> node -> vite).
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      // POSIX (e.g. Ubuntu CI): the detached child is a process-group leader; kill the group.
      try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* best-effort */ } } }
    }
  } catch { /* best-effort */ }
}

async function waitHttp(url, timeoutMs = 30000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(url); if (r.ok) return true } catch { /* not up yet */ }
    await new Promise((res) => setTimeout(res, 400))
  }
  return false
}

let failures = 0
let serverPid = null
try {
  if (!SKIP_UNIT) {
    console.error('\n==== [release] typecheck ====')
    if (!run('npm', ['run', 'typecheck'], { inherit: true })) { console.error('TYPE CHECK FAILED'); failures++ }
    console.error('\n==== [release] test:all (npm test) ====')
    if (!run('npm', ['test'], { inherit: true })) { console.error('UNIT SUITE FAILED'); failures++ }
    console.error('\n==== [release] build ====')
    if (!run('npm', ['run', 'build'], { inherit: true })) { console.error('BUILD FAILED'); failures++ }
  }

  if (failures === 0 || SKIP_UNIT) {
    console.error('\n==== [release] start preview on ' + HOST + ':' + PORT + ' ====')
    const missing = missingE2EScripts(E2E)
    if (missing.length > 0) {
      console.error('UNKNOWN E2E TEST NAME(S) — refusing to start preview:', missing.join(', '))
      failures++
    } else {
      const portFree = await canBindPort(HOST, PORT)
      if (!portFree) {
        console.error('RELEASE PORT OCCUPIED — refusing to attach to an existing server:', HOST + ':' + PORT)
        failures++
      } else {
        serverPid = startServer()
        const up = await waitHttp(BASE)
        if (!up) {
          console.error('PREVIEW SERVER DID NOT COME UP — aborting E2E')
          failures++
        } else {
          // Ensure the gitignored generated reader fixture exists (e2e-document-reader needs a >30-page PDF).
          try {
            const fs = await import('node:fs')
            if (!fs.existsSync('test/.playwright/outline-big.pdf')) {
              console.error('==== [release] generating reader fixture outline-big.pdf ====')
              run('node', ['scripts/make-outline-pdf.mjs', 'test/.playwright/outline-big.pdf', '40'], { inherit: true })
            }
          } catch { /* non-fatal */ }
          for (const t of E2E) {
            console.error('\n#### [release] ' + t + ' ####')
            if (!run('node', ['scripts/' + t + '.mjs'], { inherit: true, env: { E2E_BASE: BASE } })) {
              console.error(t + ' FAILED')
              failures++
            }
          }
        }
      }
    }
  }

  if (failures > 0) {
    console.error('\n==== [release] FAILED (' + failures + ' failure(s)) ====')
    process.exitCode = 1
  } else {
    console.error('\n==== [release] PASSED ====')
    process.exitCode = 0
  }
} finally {
  stopServer(serverPid)
  console.error('==== [release] preview server stopped ====')
}
