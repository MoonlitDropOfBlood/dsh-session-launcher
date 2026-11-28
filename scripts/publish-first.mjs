/**
 * First-time command-line publish for @duke-dsh-plugins/dsh-session-launcher.
 *
 * Usage:
 *   node scripts/publish-first.mjs            # preflight + npm publish
 *   node scripts/publish-first.mjs --dry-run  # preflight + npm publish --dry-run
 *   node scripts/publish-first.mjs --tag      # publish, then create+push v<version>
 *
 * After the first CLI publish, configure the npm Trusted Publisher (npmjs.com
 * → package → Settings → Trusted Publishing: GitHub repo
 * MoonlitDropOfBlood/dsh-session-launcher, workflow .github/workflows/release.yml),
 * then every later v* tag push publishes via OIDC — no static token needed.
 * The workflow skips npm publish when the version already exists, so pushing
 * the first tag after a CLI publish only adds the GitHub Release.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, '..')
const manifest = JSON.parse(readFileSync(path.join(PKG, 'package.json'), 'utf8'))
const NAME = manifest.name
const VERSION = manifest.version
const args = process.argv.slice(2)
const DRY = args.includes('--dry-run')
const TAG = args.includes('--tag')

function run(cmd, opts = {}) {
  const result = spawnSync(cmd, { cwd: PKG, shell: true, encoding: 'utf8', ...opts })
  return {
    code: result.status ?? 1,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

function step(label) { console.log(`\n=== ${label}`) }
function fail(message) { console.error(`\n✗ ${message}`); process.exit(1) }

step(`Preflight: ${NAME}@${VERSION}${DRY ? ' (dry run)' : ''}`)

// 1. Syntax + contract smokes (the same gates CI runs, plus the real compat gate).
for (const script of ['verify-host.mjs', 'verify-client.mjs', 'verify-compat.mjs']) {
  const result = run(`node scripts/${script}`)
  if (result.code !== 0) {
    console.error(result.stdout)
    console.error(result.stderr)
    fail(`${script} failed — fix before publishing`)
  }
  console.log(`  ok ${script}`)
}

// 2. npm login.
const who = run('npm whoami')
if (who.code !== 0) fail('npm is not logged in. Run `npm login` first (account must own the @duke-dsh-plugins scope).')
console.log(`  ok npm user: ${who.stdout}`)

// 3. Version must not already exist on npm.
const existing = run(`npm view "${NAME}@${VERSION}" version`)
if (existing.code === 0 && existing.stdout === VERSION) {
  fail(`${NAME}@${VERSION} is already published. Bump package.json version first, or let the tag workflow handle it.`)
}
console.log('  ok version not yet on npm')

// 4. Git hygiene: clean tree; warn when HEAD is not on origin/main.
const dirty = run('git status --porcelain')
if (dirty.code !== 0) fail('not a git repository — run git init first')
if (dirty.stdout !== '') {
  console.error(dirty.stdout)
  fail('working tree is not clean — commit or stash before publishing')
}
run('git fetch origin main --quiet')
const head = run('git rev-parse HEAD').stdout
const remote = run('git rev-parse origin/main').stdout
if (head !== remote) {
  console.warn('  ! HEAD differs from origin/main — push your commits before/with the release tag')
} else {
  console.log('  ok git tree clean and HEAD pushed')
}

// 5. Publish.
step(DRY ? 'npm publish --dry-run' : 'npm publish --access public')
const publish = run(`npm publish --access public${DRY ? ' --dry-run' : ''}`, { stdio: 'inherit' })
if (publish.code !== 0) fail('npm publish failed — see output above')

if (DRY) {
  console.log('\nDry run complete. Re-run without --dry-run to publish for real.')
  process.exit(0)
}

console.log(`\n✓ Published ${NAME}@${VERSION}`)

// 6. Optional: create + push the release tag (CI adds the GitHub Release and
//    skips npm because the version already exists).
if (TAG) {
  step(`git tag v${VERSION} + push`)
  const tag = run(`git tag "v${VERSION}"`)
  if (tag.code !== 0) fail(`git tag failed: ${tag.stderr}`)
  const push = run(`git push origin "v${VERSION}"`)
  if (push.code !== 0) fail(`git push tag failed: ${push.stderr}`)
  console.log(`✓ Tag v${VERSION} pushed — GitHub Release will be created by CI.`)
} else {
  console.log(`
Next steps:
  1. Configure Trusted Publishing on npmjs.com for ${NAME}:
     GitHub repository: MoonlitDropOfBlood/dsh-session-launcher
     Workflow:          .github/workflows/release.yml
  2. Create the GitHub Release for this first version:
     git tag v${VERSION} && git push origin v${VERSION}
     (CI skips npm — the version already exists — and attaches the tarball.)
  3. Future releases: bump package.json version, commit, then
     git tag v<new-version> && git push origin v<new-version>
`)
}